// 浏览器侧播放 / 渲染适配（M006 §4.5 / §6）：把口型引擎和 WebAudio 排程、VRM 写入接起来。
//
// 职责：
//   - 句子生命周期：beginSentence 先归一化读法，同一份 read-form 同时交给 TTS 与引擎
//   - PCM 分片：按句内 seq 重排 → 用实际排程时刻（AudioContext 时钟）入 WebAudio 队列
//     → 把同一个 startTime 交给引擎做时间轴（分片晚到、排程顺延 → 口型跟着实际播放走）
//   - 渲染：frame() 取引擎当前帧并写入 VRM 表情通道（缺通道时 attach 返回 valid=false）
//   - 打断：interrupt() 停掉已排程音源 + 引擎清句 + 口型归零（turnId++ 使迟到分片作废）
//   - 调试：幅度 0.5×–1.5× / 偏移 ±120ms / 强制频谱 / 模拟口型（只给调试页用，患者页面不放控件）

import { createLipSyncEngine } from './engine.mjs';
import { resolveCalibration } from './config.mjs';
import { normalizeReadForm } from './readform.mjs';
import { createMouthWriter, detectVrmVersion } from './channels.mjs';
import { clamp } from './load.mjs';

export { detectVrmVersion };

function toFloat32(pcm) {
  if (pcm instanceof Float32Array) return pcm;
  if (pcm instanceof Int16Array) {
    const out = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 32768;
    return out;
  }
  if (Array.isArray(pcm)) return Float32Array.from(pcm);
  return new Float32Array(0);
}

function safeReadForm(text) {
  try {
    return normalizeReadForm(text ?? '');
  } catch {
    return null;
  }
}

/**
 * @param {object} opts
 * @param {AudioContext} opts.audioContext 播放与时钟的来源
 * @param {object} [opts.config] 覆盖 config.json 的参数
 * @param {string} [opts.modelId] 形象 id（对应 calibration.json 的 models 键）
 * @param {number} [opts.sampleRate] TTS PCM 采样率（默认 24000）
 * @param {Function} [opts.latency] 自定义输出延迟读取（秒）；默认读 baseLatency + outputLatency
 */
export function createLipSyncPlayer({
  audioContext,
  config,
  modelId = null,
  sampleRate = 24000,
  latency,
  calibration,
} = {}) {
  const ac = audioContext;
  if (!ac) throw new Error('createLipSyncPlayer: 需要 audioContext');

  const engine = createLipSyncEngine({
    config,
    calibration: calibration ?? resolveCalibration(modelId),
    clock: () => ac.currentTime,
    latency: latency ?? (() => ({
      baseLatency: Number(ac.baseLatency) || 0,
      outputLatency: Number(ac.outputLatency) || 0,
    })),
  });

  const sentences = new Map(); // sentenceId → { id, turnId, nextSeq, pending, started }
  const sources = new Set();
  let playHead = 0;
  let writer = null;
  let writerInfo = null;
  let attachArgs = null; // 记住 attach 入参：换模型重建写入器 / 重设标定
  let currentModel = modelId;

  // ---------- 音频排程 ----------
  function scheduleOne(rec, seq, f32, { silent = false, startTime } = {}) {
    const now = ac.currentTime;
    if (playHead < now + 0.03) playHead = now + 0.07;
    const start = startTime ?? playHead;
    const dur = f32.length / sampleRate;
    if (!silent) {
      const buf = ac.createBuffer(1, f32.length, sampleRate);
      buf.copyToChannel(f32, 0);
      const src = ac.createBufferSource();
      src.buffer = buf;
      src.connect(ac.destination);
      src.start(start);
      sources.add(src);
      src.onended = () => sources.delete(src);
    }
    playHead = Math.max(playHead, start + dur);
    const r = engine.pushAudio({ sentenceId: rec.id, seq, pcm: f32, startTime: start, sampleRate });
    rec.started = true;
    return { at: start, engine: r };
  }

  function drain(rec, { force = false } = {}) {
    let scheduled = null;
    while (rec.pending.has(rec.nextSeq)) {
      const item = rec.pending.get(rec.nextSeq);
      rec.pending.delete(rec.nextSeq);
      scheduled = scheduleOne(rec, rec.nextSeq, item.f32, item.opts);
      rec.nextSeq += 1;
    }
    if (force && rec.pending.size) {
      // 收尾时仍缺 seq：按现有 seq 升序补齐（不丢已到音频，与引擎 endAudio 的冲洗一致）
      const rest = [...rec.pending.values()].sort((a, b) => a.seq - b.seq);
      rec.pending.clear();
      for (const item of rest) {
        scheduled = scheduleOne(rec, item.seq, item.f32, item.opts);
        rec.nextSeq = Math.max(rec.nextSeq, item.seq + 1);
      }
    }
    return scheduled;
  }

  function stopSources({ resetHead = true } = {}) {
    for (const s of sources) { try { s.stop(); } catch { /* 已经结束 */ } }
    sources.clear();
    if (resetHead) playHead = 0;
  }

  // ---------- 模型 / 写入器 ----------
  function buildWriter() {
    if (!attachArgs) return null;
    const ver = attachArgs.vrmVersion ?? detectVrmVersion(attachArgs.vrm, attachArgs.gltf);
    writer = createMouthWriter({
      expressionManager: attachArgs.expressionManager,
      vrmVersion: ver,
      calibration: engine.calibration,
      baseline: attachArgs.baseline,
    });
    writerInfo = { valid: writer.valid, missing: [...writer.missing], vrmVersion: ver, modelId: currentModel };
    return writerInfo;
  }

  const player = {
    engine,
    get modelId() { return currentModel; },
    get playHead() { return playHead; },

    /** 换模型：只换标定表，不改代码。 */
    setModel(id) {
      currentModel = id;
      engine.setCalibration(resolveCalibration(id));
      if (attachArgs) buildWriter();
      return engine.calibration;
    },

    /**
     * 挂上 VRM 表情（写入器）。可多次调用（换脸时重建）。
     * @returns {{valid:boolean, missing:string[], vrmVersion:'0'|'1', modelId:string|null}}
     */
    attach({ expressionManager, vrm, gltf, vrmVersion, baseline } = {}) {
      attachArgs = { expressionManager, vrm, gltf, vrmVersion, baseline };
      return buildWriter();
    },

    detach() {
      attachArgs = null;
      writer = null;
      writerInfo = null;
    },

    get writerInfo() { return writerInfo; },

    // ---------- 状态 / 回合 ----------
    setState(mode) { engine.setState(mode); },

    /** 新一轮助手回复开始：停掉上一轮残余、清句、抬 turnId、口型归零。 */
    beginTurn() {
      stopSources({ resetHead: true });
      sentences.clear();
      engine.beginTurn();
      return engine.turnId;
    },

    /** 打断（患者插话 / 换形象 / 停止键）：停音源 + 清句 + 归零，迟到分片按 turnId 作废。 */
    interrupt() {
      stopSources({ resetHead: true });
      sentences.clear();
      engine.interrupt();
      return engine.turnId;
    },

    // ---------- 句子 / 分片 ----------
    /**
     * 开一句。返回的 readForm 与引擎音节序列同源：调用方应把它交给 TTS。
     * @param {string} text 助手回复原文
     * @param {{style?:string, readForm?: string|null}} [opts] readForm=null 可强制走频谱兜底
     */
    beginSentence(text, opts = {}) {
      const readForm = opts.readForm !== undefined ? opts.readForm : safeReadForm(text);
      const s = engine.beginSentence({ text, readForm, style: opts.style });
      if (!s) return null;
      sentences.set(s.id, { id: s.id, turnId: s.turnId, nextSeq: 0, pending: new Map(), started: false });
      return { sentenceId: s.id, turnId: s.turnId, readForm: readForm ?? text, level: s.level, timeSource: s.timeSource };
    },

    /**
     * 推一片 PCM（Int16Array / Float32Array）。按句内 seq 重排后排队播放并交引擎。
     * @returns {{scheduled:boolean, queued?:boolean, duplicate?:boolean, stale?:boolean, at?:number}}
     */
    pushChunk(sentenceId, seq, pcm, opts = {}) {
      const rec = sentences.get(sentenceId);
      if (!rec || rec.turnId !== engine.turnId) return { scheduled: false, stale: true };
      const f32 = toFloat32(pcm);
      if (!f32.length) return { scheduled: false, empty: true };
      if (seq < rec.nextSeq) return { scheduled: false, duplicate: true };
      if (seq > rec.nextSeq) {
        if (!rec.pending.has(seq)) rec.pending.set(seq, { seq, f32, opts });
        return { scheduled: false, queued: true };
      }
      // 当前片排上，紧接着把已经缓存的连续后续片也排掉
      const first = scheduleOne(rec, seq, f32, opts);
      rec.nextSeq = seq + 1;
      while (rec.pending.has(rec.nextSeq)) {
        const item = rec.pending.get(rec.nextSeq);
        rec.pending.delete(rec.nextSeq);
        scheduleOne(rec, rec.nextSeq, item.f32, item.opts);
        rec.nextSeq += 1;
      }
      return { scheduled: true, at: first.at, engine: first.engine };
    },

    /** 句子音频流结束（冲洗乱序尾包 + 引擎判定对齐 / 降级）。 */
    endAudio(sentenceId) {
      const rec = sentences.get(sentenceId);
      if (!rec || rec.turnId !== engine.turnId) return { accepted: false, stale: true };
      drain(rec, { force: true });
      rec.ended = true;
      return engine.endAudio({ sentenceId });
    },

    // ---------- 渲染 ----------
    /** 每帧调用：取引擎输出并写入 VRM 表情通道（未挂 writer 时只返回帧）。 */
    frame(timeSec) {
      const f = engine.frame(timeSec);
      if (writer) writer.apply(f);
      return f;
    },

    /** 当前 AudioContext 时钟（秒），与引擎时钟同源。 */
    now() { return ac.currentTime; },

    /** 已排程音频的结束时刻（AudioContext 时钟）。 */
    endTime() { return playHead; },
    /** 是否还在出声（用于 UI 把 speaking 切回 idle）。 */
    isPlaying() {
      if (sources.size) return true;
      return ac.currentTime < playHead - 0.01;
    },

    // ---------- 调试 ----------
    setAmplitudeScale(v) { engine.setAmplitudeScale(v); },
    setDebugOffset(ms) { engine.setDebugOffset(ms); },
    setForceSpectrum(on) { engine.setForceSpectrum(on); },
    diagnostics() { return engine.diagnostics(); },

    /** 模拟口型（第 4 级，无音频，按音节节拍脉冲）：调试页 / 无网络演示。 */
    simulate(text, { startAt } = {}) {
      stopSources({ resetHead: true });
      engine.interrupt();
      engine.setState('speaking');
      const rf = safeReadForm(text) ?? text;
      const s = engine.startSimulation(rf, startAt ?? ac.currentTime + 0.06);
      return s;
    },

    /** 元音测试串（config.json 的 vowelTest：「啊，一，乌，诶，哦，八，木。」）走模拟口型。 */
    playVowelTest(opts) {
      return player.simulate(engine.config.vowelTest, opts);
    },

    dispose() {
      stopSources();
      sentences.clear();
      player.detach();
    },
  };

  return player;
}
