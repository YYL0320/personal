// 浏览器侧播放 / 渲染适配（player.mjs）单测：用假 AudioContext 验证排程 / 重排 / 写入 / 打断 / 模拟

import test from 'node:test';
import assert from 'node:assert/strict';
import { createLipSyncPlayer } from '../player.mjs';
import { SR, silence, tone, concatPcm } from './helpers.mjs';

class FakeSource {
  constructor(ac) { this.ac = ac; this.buffer = null; this.onended = null; this.stopped = false; }
  connect() {}
  start(t) { this.startAt = t; this.ac.started.push(this); }
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.ac.stopped.push(this);
    this.onended?.();
  }
}

class FakeAC {
  constructor() {
    this.currentTime = 0;
    this.baseLatency = 0.01;
    this.outputLatency = 0.02;
    this.destination = {};
    this.started = [];
    this.stopped = [];
  }
  createBuffer(ch, len, sr) {
    const data = new Float32Array(len);
    return {
      numberOfChannels: ch, length: len, sampleRate: sr, duration: len / sr,
      copyToChannel(d) { data.set(d); },
      getChannelData() { return data; },
    };
  }
  createBufferSource() { return new FakeSource(this); }
}

function toInt16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) out[i] = Math.round(Math.max(-1, Math.min(1, f32[i])) * 32767);
  return out;
}

function fakeEm(names) {
  const values = new Map(names.map((n) => [n, 0]));
  return {
    values,
    getExpression(name) { return values.has(name) ? {} : null; },
    setValue(name, v) { values.set(name, v); },
  };
}

const wake = () => new Promise((r) => setTimeout(r, 0));

test('播放适配：readForm 与 TTS 同源；分片按 seq 重排后按顺序排程，帧写入 VRM 通道', async () => {
  const ac = new FakeAC();
  const lp = createLipSyncPlayer({ audioContext: ac, modelId: 'a' });
  const em = fakeEm(['a', 'i', 'u', 'e', 'o', 'fun', 'joy']);
  const info = lp.attach({ expressionManager: em, vrmVersion: '0' });
  assert.equal(info.valid, true);
  assert.equal(info.vrmVersion, '0');
  assert.equal(info.modelId, 'a');

  const sent = lp.beginSentence('啊');
  assert.equal(sent.level, 1);
  assert.equal(sent.timeSource, 'self-align');
  // 读法归一化只做一次：readForm 交给 TTS，同时进引擎
  const r2 = lp.beginSentence('95%');
  assert.equal(r2.readForm, '百分之九十五');

  // 音频：100ms 静音 + 500ms 音 + 100ms 静音 = 700ms，切成 3 片
  const pcm = toInt16(concatPcm([silence(100), tone(500), silence(100)]));
  const n = pcm.length;
  const parts = [pcm.subarray(0, Math.floor(n * 0.4)), pcm.subarray(Math.floor(n * 0.4), Math.floor(n * 0.75)), pcm.subarray(Math.floor(n * 0.75))];
  // 乱序到达：先到 seq=1、seq=2（缓存），再到 seq=0（连排）
  assert.deepEqual(lp.pushChunk(sent.sentenceId, 1, parts[1]), { scheduled: false, queued: true });
  assert.deepEqual(lp.pushChunk(sent.sentenceId, 2, parts[2]), { scheduled: false, queued: true });
  const r0 = lp.pushChunk(sent.sentenceId, 0, parts[0]);
  assert.equal(r0.scheduled, true);
  assert.equal(ac.started.length, 3, '三片都排上了音源');
  const times = ac.started.map((s) => s.startAt);
  assert.ok(times[0] >= 0.07 - 1e-9);
  assert.ok(Math.abs(times[1] - (times[0] + parts[0].length / SR)) < 1e-9, '第二片紧跟第一片（seq 顺序）');
  assert.ok(Math.abs(times[2] - (times[1] + parts[1].length / SR)) < 1e-9);
  // 重复 seq 丢弃
  assert.equal(lp.pushChunk(sent.sentenceId, 0, parts[0]).duplicate, true);
  assert.equal(lp.endAudio(sent.sentenceId).accepted, true);
  // 重排后三片按 0,1,2 入引擎
  const s = lp.engine._sentences().find((x) => x.id === sent.sentenceId);
  assert.deepEqual(s.chunksMeta.map((c) => c.seq), [0, 1, 2]);

  // 模拟播放推进 0.07 → 0.50s，每步 ~16.7ms 渲染一帧；记录过程中达到的峰值
  lp.setState('speaking');
  const audioStart = times[0];
  let peakA = 0;
  let peakFun = 0;
  let peakI = 0;
  let sawActive = false;
  for (let t = audioStart; t <= audioStart + 0.45; t += 1 / 60) {
    ac.currentTime = t;
    const f = lp.frame();
    if (f.active) sawActive = true;
    peakA = Math.max(peakA, em.values.get('a'));
    peakFun = Math.max(peakFun, em.values.get('fun'));
    peakI = Math.max(peakI, em.values.get('i'));
  }
  // 音段中有张嘴：A 通道接近张满；微笑通道始终被压在基线（0.1）以下；I 几乎不动
  assert.equal(sawActive, true);
  assert.ok(peakA > 0.5, `a 通道应张嘴（实际峰值 ${peakA.toFixed(3)}）`);
  assert.ok(peakFun <= 0.1 + 1e-9, `微笑被牵制（实际峰值 ${peakFun.toFixed(3)}）`);
  assert.ok(peakI < 0.2);
});

test('播放适配：打断停音源、清句、归零；迟到分片按 turnId 作废；静音排程（频谱调试）', async () => {
  const ac = new FakeAC();
  const lp = createLipSyncPlayer({ audioContext: ac, modelId: 'a' });
  const em = fakeEm(['a', 'i', 'u', 'e', 'o', 'fun', 'joy']);
  lp.attach({ expressionManager: em, vrmVersion: '0' });
  lp.setState('speaking');
  const sent = lp.beginSentence('啊');
  const pcm = toInt16(concatPcm([silence(100), tone(1900), silence(100)]));
  lp.pushChunk(sent.sentenceId, 0, pcm);
  lp.endAudio(sent.sentenceId);
  assert.equal(ac.started.length, 1);
  let f = null;
  for (let t = 0.07; t <= 0.30; t += 1 / 60) { ac.currentTime = t; f = lp.frame(); }
  assert.equal(f.active, true);
  assert.ok(em.values.get('a') > 0.5);

  const oldTurn = lp.engine.turnId;
  lp.interrupt();
  assert.equal(lp.engine.turnId, oldTurn + 1);
  assert.equal(ac.stopped.length, 1, '已排程音源被停掉');
  assert.equal(lp.isPlaying(), false);
  // 打断后下一帧口型归零
  ac.currentTime = 0.4;
  f = lp.frame();
  assert.equal((f.A ?? 0) + (f.I ?? 0) + (f.U ?? 0) + (f.E ?? 0) + (f.O ?? 0), 0);
  assert.equal(em.values.get('a'), 0);
  // 旧句子的迟到分片：不再排程、不入引擎
  const late = lp.pushChunk(sent.sentenceId, 1, pcm);
  assert.equal(late.scheduled, false);
  assert.equal(late.stale, true);
  assert.equal(ac.started.length, 1, '迟到分片不出声');
  assert.equal(lp.endAudio(sent.sentenceId).stale, true);

  // 新回合 + 静音排程（用于频谱兜底调试：有 PCM 但不真正出声）
  lp.beginTurn();
  assert.equal(lp.engine.turnId, oldTurn + 2);
  const s2 = lp.beginSentence('', { readForm: null });
  assert.equal(s2.level, 3, 'readForm=null → 频谱兜底');
  const before = ac.started.length;
  const r = lp.pushChunk(s2.sentenceId, 0, pcm, { silent: true });
  assert.equal(r.scheduled, true);
  assert.equal(ac.started.length, before, '静音排程不建音源');
  assert.ok(r.at >= 0.07 - 1e-9);
  assert.equal(lp.endAudio(s2.sentenceId).accepted, true);
  // 调度时刻已入账：播放时钟推进到音段中段，频谱路输出非零（有声就动）
  const tMid = r.at + 300 / 1000 - 0.05;
  ac.currentTime = tMid;
  f = lp.frame();
  assert.equal(f.timeSource, 'spectrum');
  assert.ok(f.active && f.energy > 0.3);
});

test('播放适配：模拟口型（元音测试）出形、换模型换标定', async () => {
  const ac = new FakeAC();
  const lp = createLipSyncPlayer({ audioContext: ac, modelId: 'a' });
  const cal = lp.setModel('victoria');
  assert.equal(cal.modelId, 'victoria');
  assert.equal(lp.modelId, 'victoria');
  const s = lp.playVowelTest({ startAt: 1.0 });
  assert.equal(s.level, 4);
  // 模拟从 1.0 开始，每音 180ms；「啊，一，乌，诶，哦，八，木。」
  ac.currentTime = 1.0 + 0.03; let f = lp.frame();
  assert.equal(f.timeSource, 'simulated');
  ac.currentTime = 1.0 + 0.06; f = lp.frame();
  ac.currentTime = 1.0 + 0.09; f = lp.frame();
  assert.equal(f.active, true, '第一个音啊在张嘴');
  assert.ok(f.A > 0.3, `A=${f.A}`);
  // 推进到第二个音「一」中段
  ac.currentTime = 1.0 + 0.18 + 0.09; f = lp.frame();
  assert.ok(f.I > f.A, '第二个音一 → I 为主');
  // 离开整个模拟句之后归零（7 个音 × 180ms = 1.26s，先越过句末再给足释放时间）
  for (let t = 1.0 + 1.3; t <= 1.0 + 1.9; t += 1 / 60) { ac.currentTime = t; f = lp.frame(); }
  assert.equal(f.active, false);
  assert.ok((f.A + f.I + f.U + f.E + f.O) < 0.05);
});
