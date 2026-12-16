// 口型引擎（M006 主体）：句子生命周期、四档降级、时间轴求值、形状/幅度/平滑/上限/微笑牵制。
// 与 DOM / three-vrm / AudioContext 解耦：时钟与延迟由调用方注入，单测可纯函数跑。
//
// 关键契约：
//   - 只在 state==='speaking' 输出非零权重；其它状态恒 0（打断后下一帧即归零）
//   - 所有迟到数据带 turnId，不匹配直接丢；音频分片带 seq，乱序先缓存重排
//   - 每句独立判定降级级数：1 自对齐 → 2 时间戳 → 3 频谱 → 4 模拟；一句失败不影响下一句
//   - 查询时刻 tq = 播放时钟 + 80ms − (baseLatency+outputLatency) + 调试偏移
//   - 声学门控是最后一道保险：tq 前后 20ms 都没有有效能量 → 目标直接为 0

import { DEFAULT_CONFIG, resolveCalibration } from './config.mjs';
import { mergeDeep, clamp } from './load.mjs';
import { normalizeReadForm } from './readform.mjs';
import { parsePinyinText } from './pinyin.mjs';
import { planSyllable, shapeAt, zeroShape, VOWELS } from './shape.mjs';
import { createFrameAnalyzer, normalizeRawFrames, spectrumWeights } from './audio.mjs';
import { createSelfAligner } from './align.mjs';
import { createTimestampAdapter, inForcedPause } from './timestamps.mjs';

export function createLipSyncEngine(opts = {}) {
  const cfg = mergeDeep(DEFAULT_CONFIG, opts.config ?? {});
  const clock = typeof opts.clock === 'function' ? opts.clock : () => 0;
  const latencyProvider = opts.latency;
  let calibration = opts.calibration ?? resolveCalibration(null, opts.calibrationFile);

  let mode = opts.mode ?? 'idle';
  let turnId = 1;
  let sentences = [];
  let nextSentenceId = 1;
  let nextSentenceSeq = 0;
  let measuredMsPerSyllable = null;
  let lastFrameTime = null;
  let debugScale = 1;
  let debugOffsetMs = 0;
  let forceSpectrum = false;
  let lastSource = 'none';

  let current = zeroShape();
  let smileScale = 1;

  const counters = {
    fallbacks: 0,
    alignFailed: 0,
    staleAudio: 0,
    sentences: 0,
    spectrumFrames: 0,
    simulatedFrames: 0,
  };

  function readLatencySec() {
    const fallback = cfg.latencyFallbackMs / 1000;
    if (typeof latencyProvider !== 'function') return fallback;
    try {
      const v = latencyProvider();
      if (typeof v === 'number' && Number.isFinite(v)) return v > 0 ? v : fallback;
      if (v && typeof v === 'object') {
        const total = (Number(v.baseLatency) || 0) + (Number(v.outputLatency) || 0);
        return total > 0 ? total : fallback;
      }
    } catch { /* 读不到用保守值 */ }
    return fallback;
  }

  function resetMouth() {
    current = zeroShape();
    smileScale = 1;
  }

  function findSentence(id) {
    return sentences.find((s) => s.id === id) ?? null;
  }

  // ---------- 句子构造与时长先验 ----------
  function assignDurations(plans, style) {
    const slow = cfg.duration.styleSlow[style] ?? 1;
    const rawBase = measuredMsPerSyllable ?? cfg.duration.defaultMs;
    const last = plans.length - 1;
    for (let i = 0; i < plans.length; i++) {
      let ms = rawBase * slow; // 基础 = 实测/缺省语速 × 语气慢速系数
      const p = plans[i];
      if (p.tone === 0 || p.tone === 5) ms *= cfg.duration.neutralRelax; // 轻声放宽
      if (i === last) ms *= cfg.duration.finalRelax;                   // 句末字放宽
      p.priorMs = clamp(ms, cfg.duration.minMs, cfg.duration.maxMs);
      p.durationMs = p.priorMs;
    }
    return slow;
  }

  function buildSentence(input) {
    const id = nextSentenceId++;
    const seq = input.seq ?? nextSentenceSeq++;
    const style = input.style ?? 'normal';
    const simulated = input.timeSource === 'simulated' || input.simulated === true;
    const s = {
      id, seq, turnId, style,
      text: input.text ?? '',
      readForm: null,
      plans: [],
      pauses: [],
      level: 1,
      timeSource: 'self-align',
      fallbackReason: null,
      aligner: null,
      tsAdapter: null,
      analyzer: createFrameAnalyzer({ sampleRate: cfg.sampleRate, frameMs: cfg.frameMs, highWeight: cfg.energy.highWeight }),
      rawFrames: [],
      frames: [],
      volume: new Float32Array(0),
      chunksMeta: [],
      nextSeq: 0,
      pendingChunks: new Map(),
      totalSamples: 0,
      ended: false,
      endedAt: null,
      committed: [],
      rateCount: 0,
      simStart: null,
      simEnd: null,
      hop: Math.round((cfg.sampleRate * cfg.frameMs) / 1000),
      styleSlow: 1,
      createdAt: clock(),
    };

    let reason = null;
    let readForm = input.readForm;
    if (!simulated) {
      if (readForm === undefined) {
        try { readForm = normalizeReadForm(input.text ?? ''); } catch { reason = 'normalize_failed'; readForm = null; }
      } else if (readForm === null) {
        reason = 'normalize_failed';
      }
      if (!reason && (typeof readForm !== 'string' || !readForm.trim())) reason = 'empty_readform';
    }

    let plans = [];
    if (reason) {
      s.level = 3;
      s.timeSource = 'spectrum';
      s.fallbackReason = reason;
    } else if (simulated) {
      try {
        const txt = readForm ?? (input.text ? normalizeReadForm(input.text) : cfg.vowelTest);
        const parsed = parsePinyinText(txt);
        plans = parsed.syllables.map(planSyllable);
        s.pauses = parsed.pauses;
        s.readForm = txt;
      } catch { /* 模拟降级也失败：留空，下面兜底一串元音 */ }
      if (!plans.length) {
        plans = parsePinyinText(cfg.vowelTest).syllables.map(planSyllable);
      }
      s.plans = plans;
      s.styleSlow = assignDurations(plans, style);
      for (const p of plans) p.priorMs = cfg.simulated.pulseMs;
      s.level = 4;
      s.timeSource = 'simulated';
      s.simStart = input.startTime ?? clock() + 0.03;
      s.simEnd = s.simStart + plans.reduce((n, p) => n + p.priorMs, 0) / 1000;
      return s;
    } else {
      s.readForm = readForm;
      try {
        const parsed = parsePinyinText(readForm);
        plans = parsed.syllables.map(planSyllable);
        s.pauses = parsed.pauses;
      } catch {
        reason = 'pinyin_failed';
      }
      if (reason || !plans.length) {
        s.level = 3;
        s.timeSource = 'spectrum';
        s.fallbackReason = reason ?? 'no_syllables';
      } else {
        s.plans = plans;
        s.styleSlow = assignDurations(plans, style);
        const tsRequested = input.timeSource === 'timestamps' || input.timestamps === true;
        if (tsRequested) {
          s.level = 2;
          s.timeSource = 'timestamps';
          s.tsAdapter = createTimestampAdapter({ syllablesPlans: plans });
        } else {
          s.level = 1;
          s.timeSource = 'self-align';
          s.aligner = createSelfAligner({ syllables: plans, config: cfg });
        }
      }
    }
    return s;
  }

  function degrade(s, reason) {
    if (s.level === 3) return;
    s.level = 3;
    s.timeSource = 'spectrum';
    s.fallbackReason = reason;
    s.aligner = null;
    s.committed = [];
    counters.fallbacks++;
    if (String(reason).includes('align') || String(reason).includes('commit')) counters.alignFailed++;
  }

  // ---------- 音频分片（按 seq 重排，按实际排程时刻映射到时间轴） ----------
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

  function processChunk(s, chunk) {
    const pcm = chunk.pcm;
    const startTime = chunk.startTime ?? (() => {
      const last = s.chunksMeta[s.chunksMeta.length - 1];
      return last ? last.startTime + last.samples / last.sampleRate : clock();
    })();
    const sampleRate = chunk.sampleRate ?? cfg.sampleRate;
    const meta = {
      seq: chunk.seq,
      startSample: s.totalSamples,
      samples: pcm.length,
      startTime,
      sampleRate,
    };
    s.chunksMeta.push(meta);
    s.totalSamples += pcm.length;
    const newFrames = s.analyzer.push(pcm);
    for (const f of newFrames) s.rawFrames.push(f);
    s.hop = s.analyzer.hop;
  }

  function refreshFrames(s) {
    const norm = normalizeRawFrames(s.rawFrames, cfg.energy);
    s.frames = norm.frames;
    s.volume = norm.volume;
    s.p95 = norm.p95;
  }

  function updateAlignment(s) {
    if (s.level !== 1 || !s.aligner) return;
    const arrived = s.rawFrames.length;
    const snap = s.aligner.update(s.frames, arrived, { ended: s.ended });
    s.committed = snap.committed;
    // 用已提交音节更新实测语速（M006 §4.2：单音节时长随实测语速自适应）
    for (let i = s.rateCount; i < s.committed.length; i++) {
      const c = s.committed[i];
      const dur = (c.end - c.start) * cfg.frameMs;
      if (dur <= 0) continue;
      const raw = dur / (s.styleSlow || 1);
      measuredMsPerSyllable = measuredMsPerSyllable == null
        ? raw
        : measuredMsPerSyllable + (raw - measuredMsPerSyllable) * cfg.duration.rateAdapt;
      measuredMsPerSyllable = clamp(measuredMsPerSyllable, cfg.duration.minMs, cfg.duration.maxMs);
    }
    s.rateCount = Math.max(s.rateCount, s.committed.length);
    if (snap.failed) degrade(s, snap.failReason || 'align_failed');
  }

  function pushAudio(input = {}) {
    if (input.turnId !== undefined && input.turnId !== turnId) { counters.staleAudio++; return { accepted: false, reason: 'stale_turn' }; }
    const s = findSentence(input.sentenceId);
    if (!s) return { accepted: false, reason: 'unknown_sentence' };
    if (s.turnId !== turnId) { counters.staleAudio++; return { accepted: false, reason: 'stale_turn' }; }
    const pcm = toFloat32(input.pcm);
    if (!pcm.length) return { accepted: false, reason: 'empty_pcm' };
    const seq = input.seq ?? s.nextSeq;
    if (seq < s.nextSeq) return { accepted: false, reason: 'duplicate_seq' };
    if (seq > s.nextSeq) {
      s.pendingChunks.set(seq, { seq, pcm, startTime: input.startTime, sampleRate: input.sampleRate });
      return { accepted: true, queued: true, seq };
    }
    processChunk(s, { seq, pcm, startTime: input.startTime, sampleRate: input.sampleRate });
    s.nextSeq = seq + 1;
    while (s.pendingChunks.has(s.nextSeq)) {
      const next = s.pendingChunks.get(s.nextSeq);
      s.pendingChunks.delete(s.nextSeq);
      processChunk(s, next);
      s.nextSeq += 1;
    }
    refreshFrames(s);
    updateAlignment(s);
    return { accepted: true, seq };
  }

  function endAudio(input = {}) {
    if (input.turnId !== undefined && input.turnId !== turnId) { counters.staleAudio++; return { accepted: false, reason: 'stale_turn' }; }
    const s = findSentence(input.sentenceId);
    if (!s) return { accepted: false, reason: 'unknown_sentence' };
    // 尾包仍乱序：按 seq 升序冲洗（不丢已到音频）
    if (s.pendingChunks.size) {
      const rest = [...s.pendingChunks.values()].sort((a, b) => a.seq - b.seq);
      s.pendingChunks.clear();
      for (const chunk of rest) { processChunk(s, chunk); s.nextSeq = Math.max(s.nextSeq, chunk.seq + 1); }
    }
    const tail = s.analyzer.flush();
    if (tail.length) for (const f of tail) s.rawFrames.push(f);
    refreshFrames(s);
    s.ended = true;
    s.endedAt = clock();
    updateAlignment(s);
    if (s.level === 2 && s.tsAdapter && !s.tsAdapter.getTimeline().ready) {
      // 时间戳一路彻底没来：本句落频谱兜底，下一句仍从第 1 级开始
      degrade(s, 'timestamps_missing');
    }
    return { accepted: true, snapshot: snapshotSentence(s) };
  }

  function beginSentence(input = {}) {
    if (input.turnId !== undefined && input.turnId !== turnId) return null;
    if (input.turnId === undefined) input = { ...input, turnId };
    const s = buildSentence(input);
    s.turnId = turnId;
    sentences.push(s);
    counters.sentences++;
    // 只保留最近的若干句，避免长会话内存堆积
    if (sentences.length > 12) {
      const latestStart = latestAudioStart();
      sentences = sentences.filter((x) => x === s || (x.turnId === turnId && (chunkRange(x)?.[1] ?? -Infinity) > latestStart - 2));
    }
    return s;
  }

  function pushTimestamps(input = {}) {
    if (input.turnId !== undefined && input.turnId !== turnId) return { accepted: false, reason: 'stale_turn' };
    const s = findSentence(input.sentenceId);
    if (!s) return { accepted: false, reason: 'unknown_sentence' };
    if (!s.tsAdapter) {
      if (s.level === 3 || s.level === 4 || !s.plans.length) return { accepted: false, reason: 'no_text_timeline' };
      // 可选时间戳后到：升级为第 2 级时间源（覆盖自对齐）
      s.tsAdapter = createTimestampAdapter({ syllablesPlans: s.plans });
      s.level = 2;
      s.timeSource = 'timestamps';
      s.aligner = null;
      s.committed = [];
    }
    const timeline = s.tsAdapter.push(input.event);
    return { accepted: true, timeline };
  }

  // ---------- 时间轴查询工具 ----------
  function chunkMetaAt(s, sampleIdx) {
    for (const c of s.chunksMeta) {
      if (sampleIdx >= c.startSample && sampleIdx < c.startSample + c.samples) return c;
    }
    return null;
  }

  function sampleTime(s, sampleIdx) {
    const c = chunkMetaAt(s, sampleIdx);
    if (c) return c.startTime + (sampleIdx - c.startSample) / c.sampleRate;
    if (!s.chunksMeta.length) return null;
    const last = s.chunksMeta[s.chunksMeta.length - 1];
    return last.startTime + last.samples / last.sampleRate + (sampleIdx - (last.startSample + last.samples)) / last.sampleRate;
  }

  function frameTime(s, frameIdx) {
    return sampleTime(s, frameIdx * s.hop);
  }

  function chunkRange(s) {
    if (!s.chunksMeta.length) return null;
    let start = Infinity, end = -Infinity;
    for (const c of s.chunksMeta) {
      const d = c.samples / c.sampleRate;
      if (c.startTime < start) start = c.startTime;
      if (c.startTime + d > end) end = c.startTime + d;
    }
    return [start, end];
  }

  function latestAudioStart() {
    let latest = -Infinity;
    for (const s of sentences) {
      const r = chunkRange(s);
      if (r && r[0] > latest) latest = r[0];
    }
    return latest;
  }

  function sentenceRange(s) {
    if (s.level === 4) return [s.simStart, s.simEnd];
    return chunkRange(s);
  }

  function findSentenceAt(t) {
    let best = null, bestStart = -Infinity;
    for (const s of sentences) {
      const r = sentenceRange(s);
      if (!r) continue;
      if (t >= r[0] - 1e-6 && t < r[1] && r[0] >= bestStart) { best = s; bestStart = r[0]; }
    }
    return best;
  }

  function frameAtTime(s, t) {
    for (const c of s.chunksMeta) {
      const dur = c.samples / c.sampleRate;
      if (t >= c.startTime && t < c.startTime + dur) {
        const abs = c.startSample + (t - c.startTime) * c.sampleRate;
        const idx = Math.floor(abs / s.hop);
        const f = s.frames[idx] ?? s.frames[s.frames.length - 1] ?? null;
        return { frame: f, idx, chunk: c };
      }
    }
    // 恰好在最后一帧尾部几毫秒：退回末帧
    const last = s.chunksMeta[s.chunksMeta.length - 1];
    if (last) {
      const end = last.startTime + last.samples / last.sampleRate;
      if (t >= end && t <= end + cfg.frameMs / 1000) {
        const idx = Math.max(0, s.frames.length - 1);
        return { frame: s.frames[idx] ?? null, idx, chunk: last };
      }
    }
    return null;
  }

  function hasEnergyAt(s, t, windowMs) {
    if (!s.chunksMeta.length || !s.frames.length) return false;
    const hit = frameAtTime(s, t);
    if (!hit) return false;
    const k = Math.max(0, Math.ceil(windowMs / cfg.frameMs));
    for (let d = -k; d <= k; d++) {
      const f = s.frames[hit.idx + d];
      if (f && f.active) return true;
    }
    return false;
  }

  function committedIntervals(s) {
    const out = [];
    for (const c of s.committed) {
      const start = frameTime(s, c.start);
      const end = frameTime(s, c.end);
      if (start == null || end == null) continue;
      out.push({ index: c.index, start, end, plan: s.plans[c.index], predicted: false });
    }
    return out.sort((a, b) => a.index - b.index);
  }

  function buildPrescheduled(s, baseTime, fromIndex, maxCount) {
    const out = [];
    let t = baseTime;
    for (let k = 0; k < maxCount && fromIndex + k < s.plans.length; k++) {
      const plan = s.plans[fromIndex + k];
      const dur = plan.priorMs / 1000;
      out.push({ index: fromIndex + k, start: t, end: t + dur, plan, predicted: true });
      t += dur;
    }
    return out;
  }

  // 给定音节区间列表与当前区间，计算咬字/收尾系数（§5.3）
  function articulationFactors(s, cur, ctx, tq, dur) {
    let tail = 1;
    const isLastPlan = cur.index === s.plans.length - 1;
    const next = ctx.find((iv) => iv.index === cur.index + 1);
    let finalOrPause = isLastPlan;
    if (next && next.start - cur.end >= 0.12) finalOrPause = true;
    if (finalOrPause) {
      const remainMs = (cur.end - tq) * 1000;
      if (remainMs <= cfg.tail.ms) {
        const u = clamp(1 - remainMs / cfg.tail.ms, 0, 1);
        const reduce = cfg.tail.reduceStart + (cfg.tail.reduceEnd - cfg.tail.reduceStart) * u;
        tail = 1 - reduce;
      }
    }
    let liaison = 1;
    const prev = ctx.find((iv) => iv.index === cur.index - 1);
    if (prev) {
      const gapMs = (cur.start - prev.end) * 1000;
      const nonBilabial = !cur.plan.bilabial && !prev.plan.bilabial;
      if (nonBilabial && gapMs < cfg.liaison.gapMs && gapMs > -80) {
        const elapsedMs = (tq - cur.start) * 1000;
        if (elapsedMs >= 0 && elapsedMs < cfg.liaison.holdMs) {
          const u = elapsedMs / cfg.liaison.holdMs;
          liaison = cfg.liaison.scale + (1 - cfg.liaison.scale) * u;
        }
      }
    }
    return tail * liaison;
  }

  // ---------- 各时间源求值 ----------
  function evaluateSelfAlign(s, tq) {
    const zero = { shape: zeroShape(), amp: 0, energy: 0, active: false, syll: null, predicted: false };
    if (!s.chunksMeta.length || !s.plans.length) return zero;
    const active = hasEnergyAt(s, tq, cfg.energy.gateWindowMs);
    const committed = committedIntervals(s);
    let cur = null;
    let progress = 0;

    for (const iv of committed) {
      if (tq >= iv.start && tq < iv.end) { cur = iv; progress = (tq - iv.start) / (iv.end - iv.start); break; }
    }

    // 提前响应：下一音节声音早于时间轴出现（≤95ms 且能量足够）→ 立即切到该音节
    if (!cur && active) {
      const next = committed.find((iv) => iv.start > tq);
      if (next && next.start - tq <= cfg.preResponseMs / 1000) {
        cur = { ...next };
        progress = 0;
      }
    }

    let ctx = committed;
    // 顺推预排：音频已到但时间轴未就绪（或有空窗），按语速向后预排最多 3 个音节
    if (!cur && !s.ended) {
      const range = chunkRange(s);
      if (range) {
        const base = committed.length ? committed[committed.length - 1].end : range[0];
        if (tq >= base) {
          const predicted = buildPrescheduled(s, base, committed.length, cfg.duration.prescheduleMax);
          for (const iv of predicted) {
            if (tq >= iv.start && tq < iv.end) {
              cur = iv;
              progress = (tq - iv.start) / (iv.end - iv.start);
              break;
            }
          }
          if (cur) ctx = committed.concat(predicted);
        }
      }
    }
    if (!cur) return zero;
    if (!active) return zero; // 声学门控裁边：tq 附近无有效能量 → 目标 0

    const dur = cur.end - cur.start;
    if (!(dur > 0)) return zero;

    // 双唇音预闭合：下一音节是 b/p/m 时，当前（前一个）音节末尾约 28ms 开始收拢闭唇；
    // 若两音节之间本就有间隔，闭唇最多提前 50ms 进入间隔
    const nextPlan = s.plans[cur.index + 1];
    if (nextPlan?.bilabial) {
      const nextIv = ctx.find((iv) => iv.index === cur.index + 1);
      const nextStart = nextIv?.start ?? null;
      if (nextStart != null && tq < nextStart) {
        const gapMs = (nextStart - cur.end) * 1000;
        const lead = (gapMs <= cfg.liaison.gapMs ? cfg.bilabial.closeRampMs : cfg.bilabial.preCloseMs) / 1000;
        if (nextStart - lead <= tq) return zero;
      }
    }

    const volume = clamp(s.volume?.[frameAtTime(s, tq)?.idx ?? -1] ?? 0, 0, 1);
    const shape = shapeAt(cur.plan, progress, cfg, dur * 1000);
    const baseAmp = clamp(cfg.amplitude.floor + volume * cfg.amplitude.volumeGain, cfg.amplitude.min, cfg.amplitude.max);
    const amp = baseAmp * articulationFactors(s, cur, ctx, tq, dur);
    return { shape, amp, energy: volume, active: true, syll: cur.plan, predicted: !!cur.predicted };
  }

  function evaluateTimestamps(s, tq) {
    const zero = { shape: zeroShape(), amp: 0, energy: 0, active: false, syll: null, predicted: false };
    if (!s.plans.length || !s.chunksMeta.length) return zero;
    const range = chunkRange(s);
    if (!range) return zero;
    const audioStart = range[0];
    const tl = s.tsAdapter?.getTimeline();
    if (!tl) return zero;
    const tMs = (tq - audioStart) * 1000;
    if (inForcedPause(tMs, tl.pauses)) return zero;

    const active = hasEnergyAt(s, tq, cfg.energy.gateWindowMs);
    const intervals = [];
    let predictedCount = 0;
    let cursor = audioStart;
    for (let i = 0; i < s.plans.length; i++) {
      const ms = tl.intervals[i];
      if (ms) {
        let start = audioStart + ms.startMs / 1000;
        let end = audioStart + ms.endMs / 1000;
        if (end < start) [start, end] = [end, start];
        intervals.push({ index: i, start, end, plan: s.plans[i], predicted: false });
        cursor = end;
      } else if (predictedCount < cfg.duration.prescheduleMax && !s.ended) {
        const dur = s.plans[i].priorMs / 1000;
        intervals.push({ index: i, start: cursor, end: cursor + dur, plan: s.plans[i], predicted: true });
        cursor += dur;
        predictedCount++;
      }
    }
    let cur = null, progress = 0;
    for (const iv of intervals) {
      if (tq >= iv.start && tq < iv.end) { cur = iv; progress = (tq - iv.start) / (iv.end - iv.start); break; }
    }
    if (!cur && active) {
      const next = intervals.find((iv) => iv.start > tq);
      if (next && next.start - tq <= cfg.preResponseMs / 1000) { cur = { ...next }; progress = 0; }
    }
    if (!cur || !active) return zero;
    const dur = cur.end - cur.start;
    if (!(dur > 0)) return zero;
    const volume = clamp(s.volume?.[frameAtTime(s, tq)?.idx ?? -1] ?? 0, 0, 1);
    const shape = shapeAt(cur.plan, progress, cfg, dur * 1000);
    const baseAmp = clamp(cfg.amplitude.floor + volume * cfg.amplitude.volumeGain, cfg.amplitude.min, cfg.amplitude.max);
    const amp = baseAmp * articulationFactors(s, cur, intervals, tq, dur);
    return { shape, amp, energy: volume, active: true, syll: cur.plan, predicted: !!cur.predicted };
  }

  function evaluateSpectrum(s, tq) {
    const zero = { shape: zeroShape(), amp: 0, energy: 0, active: false, syll: null, predicted: false };
    if (!s.chunksMeta.length || !s.frames.length) return zero;
    if (!hasEnergyAt(s, tq, cfg.energy.gateWindowMs)) return zero;
    const hit = frameAtTime(s, tq);
    if (!hit || !hit.frame) return zero;
    const volume = clamp(hit.frame.volume ?? hit.frame.eff ?? 0, 0, 1);
    if (volume <= 0) return zero;
    const w = spectrumWeights(volume, hit.frame, cfg.spectrum.weights);
    const shape = { A: w.A, I: w.I, U: w.U, E: w.E, O: w.O };
    return { shape, amp: 1, energy: volume, active: true, syll: null, predicted: false };
  }

  function evaluateSimulated(s, tq) {
    const zero = { shape: zeroShape(), amp: 0, energy: 0, active: false, syll: null, predicted: false };
    if (tq < s.simStart || tq >= s.simEnd) return zero;
    let t = s.simStart;
    for (const plan of s.plans) {
      const dur = plan.priorMs / 1000;
      if (tq >= t && tq < t + dur) {
        const p = (tq - t) / dur;
        // 脉冲：中间张、首尾收，按音节节拍做 5 元音脉冲
        const env = Math.pow(Math.sin(Math.PI * clamp(p, 0, 1)), 0.55);
        const shape = shapeAt(plan, p, cfg, dur * 1000);
        const amp = 0.86 * env;
        return { shape, amp, energy: 0.8 * env, active: true, syll: plan, predicted: false };
      }
      t += dur;
    }
    return zero;
  }

  // ---------- 幅度/均衡/上限/平滑 ----------
  function applyCapsAndBalance(shape, amp) {
    const raw = {};
    // 调试幅度倍率进上限约束之前：无论怎么调，单通道 ≤0.96、总和 ≤1.06 都成立
    const amt = amp * debugScale;
    for (const v of VOWELS) raw[v] = shape[v] * amt * (calibration.balance?.[v] ?? 1);
    let maxW = 0, sumW = 0;
    for (const v of VOWELS) { if (raw[v] > maxW) maxW = raw[v]; sumW += raw[v]; }
    let k = 1;
    if (maxW > cfg.caps.channelMax) k = Math.min(k, cfg.caps.channelMax / maxW);
    if (sumW > cfg.caps.sumMax) k = Math.min(k, cfg.caps.sumMax / sumW);
    const out = {};
    for (const v of VOWELS) out[v] = clamp(raw[v] * k, 0, 1);
    return out;
  }

  function stepSmoothing(target, dt, smileTarget) {
    const dtc = clamp(dt, 0, 0.05);
    for (const v of VOWELS) {
      const rate = target[v] > current[v] ? cfg.smoothing.attack : cfg.smoothing.release;
      const k = 1 - Math.exp(-rate * dtc);
      current[v] += (target[v] - current[v]) * k;
      if (current[v] < 1e-5) current[v] = 0;
    }
    if (smileTarget < smileScale) {
      const k = 1 - Math.exp(-cfg.smile.dropRate * dtc);
      smileScale += (smileTarget - smileScale) * k;
    } else if (smileTarget > smileScale) {
      const restoreSec = cfg.smile.restoreMs / 1000;
      smileScale = Math.min(smileTarget, smileScale + (restoreSec > 0 ? dtc / restoreSec : 1));
    }
  }

  function frame(timeSec, dtOverride) {
    const now = timeSec === undefined ? clock() : timeSec;
    let dt;
    if (dtOverride !== undefined) dt = dtOverride;
    else if (lastFrameTime == null) dt = 1 / 60;
    else dt = clamp(now - lastFrameTime, 0, 0.05);
    lastFrameTime = now;

    const outZero = (source) => {
      lastSource = source;
      return { ...zeroShape(), weights: zeroShape(), smileScale: 1, energy: 0, timeSource: source, level: 0, state: mode, active: false, turnId };
    };

    if (mode !== 'speaking') {
      resetMouth();
      return outZero('none');
    }
    if (!sentences.length) {
      // 还在 speaking 但一句都还没来：目标 0，允许释放
      stepSmoothing(zeroShape(), dt, 1);
      lastSource = 'none';
      return { A: current.A, I: current.I, U: current.U, E: current.E, O: current.O, weights: { ...current }, smileScale, energy: 0, timeSource: 'none', level: 0, state: mode, active: false, turnId };
    }

    const latencySec = readLatencySec();
    const tq = now + cfg.lookaheadMs / 1000 - latencySec + debugOffsetMs / 1000;
    const s = findSentenceAt(tq);

    let ev = { shape: zeroShape(), amp: 0, energy: 0, active: false, syll: null, predicted: false };
    let source = 'none';
    let level = 0;

    if (s) {
      const useSpectrum = forceSpectrum && s.level !== 4;
      if (useSpectrum) {
        source = 'spectrum';
        level = 3;
        ev = evaluateSpectrum(s, tq);
      } else if (s.level === 4) {
        source = 'simulated';
        level = 4;
        ev = evaluateSimulated(s, tq);
      } else if (s.level === 3) {
        source = 'spectrum';
        level = 3;
        ev = evaluateSpectrum(s, tq);
      } else if (s.level === 2) {
        source = 'timestamps';
        level = 2;
        ev = evaluateTimestamps(s, tq);
      } else {
        source = 'self-align';
        level = 1;
        ev = evaluateSelfAlign(s, tq);
      }
    }

    const target = ev.active && ev.amp > 0 ? applyCapsAndBalance(ev.shape, ev.amp) : zeroShape();
    // 判断是否发元音（控制微笑牵制）看原始求值结果，不看封顶后的值
    const activeVowel = ev.active && ev.amp > 0;
    const suppress = calibration.smileSuppress ?? cfg.smile.suppress;
    const smileTarget = activeVowel ? 1 - suppress : 1;
    stepSmoothing(target, dt, smileTarget);

    if (source === 'spectrum') counters.spectrumFrames++;
    if (source === 'simulated') counters.simulatedFrames++;
    lastSource = source;

    return {
      A: current.A, I: current.I, U: current.U, E: current.E, O: current.O,
      weights: { ...current },
      smileScale,
      energy: ev.energy ?? 0,
      timeSource: source,
      level,
      state: mode,
      active: activeVowel,
      turnId,
    };
  }

  // ---------- 对外状态 ----------
  function setState(next) {
    const allowed = ['idle', 'listening', 'thinking', 'speaking'];
    if (!allowed.includes(next)) return;
    mode = next;
    if (next !== 'speaking') resetMouth();
  }

  function beginTurn() {
    turnId += 1;
    sentences = [];
    nextSentenceSeq = 0;
    lastFrameTime = null;
    resetMouth();
    return turnId;
  }

  function interrupt() {
    return beginTurn();
  }

  function startSimulation(text, startAt) {
    const s = buildSentence({ text, readForm: text, timeSource: 'simulated', simulated: true, startTime: startAt ?? clock() + 0.03 });
    s.turnId = turnId;
    sentences.push(s);
    counters.sentences++;
    mode = 'speaking';
    return s;
  }

  function snapshotSentence(s) {
    return {
      id: s.id, turnId: s.turnId, seq: s.seq, level: s.level, timeSource: s.timeSource,
      fallbackReason: s.fallbackReason, syllables: s.plans.length,
      committed: s.committed.length, ended: s.ended, failed: s.aligner?.failed ?? false,
      readForm: s.readForm,
    };
  }

  function activeSentenceNow() {
    const t = clock();
    const nowS = findSentenceAt(t);
    if (nowS) return nowS;
    return sentences.length ? sentences[sentences.length - 1] : null;
  }

  function diagnostics() {
    const s = activeSentenceNow();
    const forced = forceSpectrum && s && s.level !== 4;
    return {
      turnId,
      state: mode,
      timeSource: forced ? 'spectrum' : lastSource !== 'none' ? lastSource : s ? s.timeSource : 'none',
      level: forced ? 3 : s?.level ?? 0,
      sentence: s ? snapshotSentence(s) : null,
      counters: { ...counters },
      debug: { amplitudeScale: debugScale, offsetMs: debugOffsetMs, forceSpectrum },
    };
  }

  return {
    config: cfg,
    get turnId() { return turnId; },
    get state() { return mode; },
    setState,
    beginTurn,
    interrupt,
    beginSentence,
    pushAudio,
    endAudio,
    pushTimestamps,
    startSimulation,
    frame,
    diagnostics,
    setCalibration(cal) { calibration = cal ?? calibration; },
    get calibration() { return calibration; },
    setAmplitudeScale(v) {
      if (!Number.isFinite(v)) return;
      debugScale = clamp(v, cfg.debug.minScale, cfg.debug.maxScale);
    },
    setDebugOffset(ms) {
      if (!Number.isFinite(ms)) return;
      debugOffsetMs = clamp(ms, -cfg.debug.maxOffsetMs, cfg.debug.maxOffsetMs);
    },
    setForceSpectrum(on) { forceSpectrum = !!on; },
    /** 测试与调试用：读引擎内部时钟无关的快照 */
    _sentences: () => sentences,
    _measuredMsPerSyllable: () => measuredMsPerSyllable,
  };
}
