// M006 §8.3：引擎（打断 / turnId / seq 重排 / 四档降级 / 预排 / 预闭合 / 幅度与均衡 / 微笑牵制）单测

import test from 'node:test';
import assert from 'node:assert/strict';
import { createLipSyncEngine } from '../engine.mjs';
import { loadConfig, resolveCalibration } from '../config.mjs';
import { SR, silence, tone, concatPcm } from './helpers.mjs';

const T0 = 10;
const DT = 1 / 60;

async function makeEngine(overrides) {
  const config = overrides ? await loadConfig(overrides) : undefined;
  return createLipSyncEngine({
    config,
    clock: () => 0,
    latency: () => 0.08, // 与 lookaheadMs 相抵：tq === 传入的 timeSec
    calibration: resolveCalibration(null),
  });
}

/** 把 PCM 一次性灌成一句并结束（自对齐等整句可离线）。 */
function speak(engine, text, pcm, { startTime = T0, timeSource, style } = {}) {
  const s = engine.beginSentence({ text, timeSource, style });
  const res = engine.pushAudio({ sentenceId: s.id, seq: 0, pcm, startTime });
  const end = engine.endAudio({ sentenceId: s.id });
  return { s, res, end };
}

/** 在同一时刻连推若干帧让平滑收敛到目标。 */
function settle(engine, t, frames = 60) {
  let f = null;
  for (let i = 0; i < frames; i++) f = engine.frame(t, DT);
  return f;
}

const sum = (f) => (f.A ?? 0) + (f.I ?? 0) + (f.U ?? 0) + (f.E ?? 0) + (f.O ?? 0);

const UTTER_3 = () => concatPcm([
  silence(200), tone(180), silence(40), tone(180), silence(40), tone(180), silence(200),
]);

test('引擎：非 speaking 态恒零；说话中切走状态下一帧即归零', async () => {
  const eng = await makeEngine();
  assert.equal(eng.state, 'idle');
  // idle 下即使灌了音频有句子，输出也恒零
  const { s } = speak(eng, '啊一乌', UTTER_3());
  let f = eng.frame(T0 + 0.29, DT);
  assert.equal(sum(f), 0);
  assert.equal(f.active, false);
  assert.equal(f.timeSource, 'none');

  eng.setState('speaking');
  f = settle(eng, T0 + 0.29);
  assert.equal(f.timeSource, 'self-align');
  assert.equal(f.level, 1);
  assert.equal(f.active, true);
  assert.ok(f.A > 0.7, `首音节「啊」应张嘴 A（实际 ${f.A}）`);
  assert.ok(f.I < 0.1 && f.U < 0.1);

  eng.setState('listening');
  f = eng.frame(T0 + 0.29, DT);
  assert.equal(sum(f), 0, '离开 speaking 下一帧权重归零');
  assert.equal(f.state, 'listening');
  assert.equal(f.timeSource, 'none');
  assert.equal(s.level, 1);
});

test('引擎：打断 turnId 递增 → 清句、口型归零；迟到数据按 turnId 丢弃', async () => {
  const eng = await makeEngine();
  eng.setState('speaking');
  const { s } = speak(eng, '啊一乌', UTTER_3());
  let f = settle(eng, T0 + 0.29);
  assert.ok(f.A > 0.7);

  const oldTurn = eng.turnId;
  const newTurn = eng.interrupt();
  assert.equal(newTurn, oldTurn + 1);
  assert.equal(eng._sentences().length, 0, '打断清空句子');
  f = eng.frame(T0 + 0.29, DT);
  assert.equal(sum(f), 0, '打断后下一帧即归零');
  assert.equal(f.turnId, newTurn);
  assert.equal(eng.diagnostics().sentence, null);

  // 迟到的音频 / 收尾 / 新句（旧 turnId）一律丢
  const staleAudio = eng.pushAudio({ sentenceId: s.id, seq: 9, pcm: tone(100), turnId: oldTurn });
  assert.equal(staleAudio.accepted, false);
  assert.equal(staleAudio.reason, 'stale_turn');
  const staleEnd = eng.endAudio({ sentenceId: s.id, turnId: oldTurn });
  assert.equal(staleEnd.reason, 'stale_turn');
  assert.equal(eng.beginSentence({ text: '啊', turnId: oldTurn }), null);
  assert.equal(eng.diagnostics().counters.staleAudio, 2);

  // 新 turn 正常说话
  const s2 = eng.beginSentence({ text: '啊' });
  assert.equal(s2.turnId, newTurn);
  eng.pushAudio({ sentenceId: s2.id, seq: 0, pcm: concatPcm([silence(100), tone(180), silence(150)]), startTime: T0 + 2 });
  eng.endAudio({ sentenceId: s2.id });
  f = settle(eng, T0 + 2.19);
  assert.equal(f.timeSource, 'self-align');
  assert.ok(f.A > 0.7, '新 turn 的句子正常出嘴型');
});

test('引擎：音频分片按 seq 重排，重复 seq 丢弃', async () => {
  const eng = await makeEngine();
  eng.setState('speaking');
  const full = UTTER_3();
  const cut = Math.round(SR * 0.3);
  const s = eng.beginSentence({ text: '啊一乌' });
  const r1 = eng.pushAudio({ sentenceId: s.id, seq: 1, pcm: full.subarray(cut), startTime: T0 + cut / SR });
  assert.equal(r1.accepted, true);
  assert.equal(r1.queued, true, '跳号分片先缓存');
  const r0 = eng.pushAudio({ sentenceId: s.id, seq: 0, pcm: full.subarray(0, cut), startTime: T0 });
  assert.equal(r0.accepted, true);
  const dup = eng.pushAudio({ sentenceId: s.id, seq: 0, pcm: full.subarray(0, cut), startTime: T0 });
  assert.equal(dup.accepted, false);
  assert.equal(dup.reason, 'duplicate_seq');
  assert.equal(s.totalSamples, full.length, '两片都入账（乱序补齐）');
  assert.deepEqual(s.chunksMeta.map((c) => c.seq), [0, 1], '按 seq 顺序处理');
  eng.endAudio({ sentenceId: s.id });
  assert.equal(s.committed.length, 3);
  const f = settle(eng, T0 + 0.29);
  assert.ok(f.A > 0.7);
});

test('引擎：自对齐失败按句降级频谱兜底；下一句重新从第 1 级开始', async () => {
  const eng = await makeEngine();
  eng.setState('speaking');
  // 文本 6 个音节，音频只说了 2 个音节就结束 → 流结束未对齐 → 本句降级频谱
  const shortAudio = concatPcm([silence(200), tone(180), silence(40), tone(180), silence(300)]);
  const { s } = speak(eng, '啊一乌啊一乌', shortAudio);
  assert.equal(s.level, 3);
  assert.equal(s.timeSource, 'spectrum');
  assert.ok(String(s.fallbackReason).includes('ended'), `fallbackReason=${s.fallbackReason}`);
  const diag = eng.diagnostics();
  assert.equal(diag.counters.fallbacks, 1);
  assert.equal(diag.counters.alignFailed, 1);
  assert.equal(s.committed.length, 0, '降级时清掉已提交的半截对齐');

  const f = settle(eng, T0 + 0.29);
  assert.equal(f.timeSource, 'spectrum');
  assert.equal(f.level, 3);
  assert.ok(f.active && sum(f) > 0.3, '频谱兜底：有声就动');
  assert.ok(eng.diagnostics().counters.spectrumFrames > 0);

  // 下一句重新从第 1 级开始，且能正常自对齐
  const s2 = eng.beginSentence({ text: '啊一' });
  assert.equal(s2.level, 1, '降级按句，不因上一句失败而永久降级');
  assert.equal(s2.timeSource, 'self-align');
  eng.pushAudio({
    sentenceId: s2.id, seq: 0, startTime: T0 + 2,
    pcm: concatPcm([silence(200), tone(180), silence(40), tone(180), silence(200)]),
  });
  eng.endAudio({ sentenceId: s2.id });
  const f2 = settle(eng, T0 + 2.29);
  assert.equal(f2.timeSource, 'self-align');
  assert.equal(f2.level, 1);
  assert.ok(f2.A > 0.7);
});

test('引擎：时间戳路径（第 2 级）——按显式区间出形，标点显式静音强制闭嘴，缺失则降级', async () => {
  // 正常：两词两音节
  const eng = await makeEngine();
  eng.setState('speaking');
  const s = eng.beginSentence({ text: '啊一', timeSource: 'timestamps' });
  assert.equal(s.level, 2);
  assert.equal(s.timeSource, 'timestamps');
  eng.pushAudio({ sentenceId: s.id, seq: 0, pcm: concatPcm([tone(400), silence(100)]), startTime: T0 });
  eng.pushTimestamps({ sentenceId: s.id, event: { kind: 'word', seq: 0, word: '啊', start: 0, end: 180 } });
  eng.pushTimestamps({ sentenceId: s.id, event: { kind: 'word', seq: 1, word: '一', start: 180, end: 400 } });
  eng.endAudio({ sentenceId: s.id });
  let f = settle(eng, T0 + 0.09);
  assert.equal(f.timeSource, 'timestamps');
  assert.equal(f.level, 2);
  assert.ok(f.A > 0.6 && f.I < 0.2, '第一段是「啊」→ A');
  f = settle(eng, T0 + 0.27);
  assert.ok(f.I > 0.5 && f.A < 0.1, '第二段是「一」→ I');

  // 显式标点静音区间内即使音频有声也强制闭嘴（右开）
  const eng2 = await makeEngine();
  eng2.setState('speaking');
  const s2 = eng2.beginSentence({ text: '啊一', timeSource: 'timestamps' });
  eng2.pushAudio({ sentenceId: s2.id, seq: 0, pcm: tone(400), startTime: T0 });
  eng2.pushTimestamps({ sentenceId: s2.id, event: { kind: 'word', seq: 0, word: '啊', start: 0, end: 120 } });
  eng2.pushTimestamps({ sessionId: undefined, sentenceId: s2.id, event: { kind: 'pause', start: 0, end: 100 } });
  eng2.pushTimestamps({ sentenceId: s2.id, event: { kind: 'word', seq: 1, word: '一', start: 120, end: 300 } });
  eng2.endAudio({ sentenceId: s2.id });
  f = eng2.frame(T0 + 0.05, DT);
  assert.equal(f.active, false, '标点静音区间里不出嘴型');
  assert.equal(sum(f), 0);
  f = eng2.frame(T0 + 0.11, DT);
  assert.equal(f.active, true, '离开静音区间后立即有声就动（右开边界 100ms）');

  // 时间戳一路彻底没来：收尾时降级频谱
  const eng3 = await makeEngine();
  eng3.setState('speaking');
  const { s: s3 } = speak(eng3, '啊一', concatPcm([tone(400)]), { timeSource: 'timestamps' });
  assert.equal(s3.level, 3);
  assert.equal(s3.fallbackReason, 'timestamps_missing');
  f = settle(eng3, T0 + 0.1);
  assert.equal(f.timeSource, 'spectrum');
  assert.ok(f.active);
});

test('引擎：模拟口型（第 4 级）——起止边界外为零，音节中有声有色', async () => {
  const eng = await makeEngine();
  const s = eng.startSimulation('啊一乌', T0);
  assert.equal(eng.state, 'speaking');
  assert.equal(s.level, 4);
  assert.equal(s.timeSource, 'simulated');

  let f = eng.frame(T0 - 0.05, DT);
  assert.equal(f.active, false);
  assert.equal(sum(f), 0);

  f = settle(eng, T0 + 0.09);
  assert.equal(f.timeSource, 'simulated');
  assert.equal(f.level, 4);
  assert.equal(f.active, true);
  assert.ok(f.A > 0.5, '第一个音「啊」A 为主');
  f = settle(eng, T0 + 0.27);
  assert.ok(f.I > 0.5 && f.A < 0.1, '第二个音「一」I 为主');

  // 句末之后降回零
  f = settle(eng, T0 + 0.6, 80);
  assert.equal(f.active, false);
  assert.ok(sum(f) < 0.02);
});

test('引擎：调试旋钮——幅度 0.5×–1.5×、偏移 ±120ms 钳位、强制频谱、上限与均衡注入', async () => {
  const eng = await makeEngine();
  eng.setState('speaking');
  speak(eng, '啊一乌', UTTER_3());

  // 幅度倍率：0.5× 明显小于 1.5×，且 1.5× 不越单通道 / 总通道上限
  eng.setAmplitudeScale(0.5);
  const f05 = settle(eng, T0 + 0.29, 90);
  eng.setAmplitudeScale(1.5);
  const f15 = settle(eng, T0 + 0.29, 90);
  assert.ok(f05.A > 0.2 && f05.A < f15.A, `0.5× A=${f05.A} < 1.5× A=${f15.A}`);
  for (const v of ['A', 'I', 'U', 'E', 'O']) assert.ok(f15[v] <= 0.96 + 1e-6, `单通道 ≤ 0.96（${v}=${f15[v]}）`);
  assert.ok(sum(f15) <= 1.06 + 1e-6, `总通道 ≤ 1.06（sum=${sum(f15)}）`);

  // 钳位
  eng.setAmplitudeScale(9);
  assert.equal(eng.diagnostics().debug.amplitudeScale, 1.5);
  eng.setAmplitudeScale(0.01);
  assert.equal(eng.diagnostics().debug.amplitudeScale, 0.5);
  eng.setDebugOffset(500);
  assert.equal(eng.diagnostics().debug.offsetMs, 120);
  eng.setDebugOffset(-500);
  assert.equal(eng.diagnostics().debug.offsetMs, -120);
  eng.setDebugOffset(NaN);
  assert.equal(eng.diagnostics().debug.offsetMs, -120, '非数值忽略');
  eng.setDebugOffset(0);

  // 均衡系数注入：A 系数减半 → 稳定输出约减半（未触顶时）
  eng.setAmplitudeScale(0.6);
  eng.setCalibration({ balance: { A: 1, I: 1, U: 1, E: 1, O: 1 }, smileSuppress: 0.8, smileBaseline: 0.1, calibrated: false });
  const base = settle(eng, T0 + 0.29, 90);
  assert.ok(base.A > 0.3 && base.A < 0.9, `未触顶的 A=${base.A}`);
  eng.setCalibration({ balance: { A: 0.5, I: 1, U: 1, E: 1, O: 1 }, smileSuppress: 0.8, smileBaseline: 0.1, calibrated: false });
  const half = settle(eng, T0 + 0.29, 90);
  assert.ok(Math.abs(half.A / base.A - 0.5) < 0.03, `均衡 A×0.5 → 输出比 ${half.A / base.A}`);

  // 强制频谱切换
  eng.setForceSpectrum(true);
  const fs = eng.frame(T0 + 0.29, DT);
  assert.equal(fs.timeSource, 'spectrum');
  assert.equal(fs.level, 3);
  assert.equal(eng.diagnostics().timeSource, 'spectrum');
  assert.equal(eng.diagnostics().level, 3);
  eng.setForceSpectrum(false);
  const fn = eng.frame(T0 + 0.29, DT);
  assert.equal(fn.timeSource, 'self-align');
});

test('引擎：声学门控——静音必闭嘴（预排也不能对着静音张嘴），±20ms 窗口外立即闭合', async () => {
  const eng = await makeEngine();
  eng.setState('speaking');
  // 只给前半 780ms（尚未 endAudio）：audio = silence200+tone180+silence400
  const pcm = concatPcm([silence(200), tone(180), silence(400)]);
  const s = eng.beginSentence({ text: '啊一乌' });
  eng.pushAudio({ sentenceId: s.id, seq: 0, pcm, startTime: T0 });
  assert.equal(s.committed.length, 1, '首音节已提交');
  // 0.30s：真实音节内有声
  let f = settle(eng, T0 + 0.3);
  assert.equal(f.active, true);
  // 0.50s：落在预排第 2 个音节区间（0.38–0.56），但音频是静音 → 门控挡住
  f = settle(eng, T0 + 0.5, 90);
  assert.equal(f.active, false, '预排只在有真实有效能量时才张嘴');
  assert.ok(sum(f) < 0.02);
  // 0.40s：刚过音节尾约 20ms，±20ms 窗口内仍有尾帧能量时不至于瞬间归零；
  // 再往后（0.44s）窗口内已无有效能量 → 必闭嘴
  f = settle(eng, T0 + 0.44, 60);
  assert.equal(f.active, false);
  assert.ok(sum(f) < 0.02);
});

test('引擎：顺推预排补空窗，真实边界到达后立即覆盖', async () => {
  const eng = await makeEngine();
  eng.setState('speaking');
  const whole = UTTER_3();
  const headLen = Math.round(SR * 0.53); // 200 + 180 + 150ms：还听不出首音节结束
  const s = eng.beginSentence({ text: '啊一乌' });
  eng.pushAudio({ sentenceId: s.id, seq: 0, pcm: whole.subarray(0, headLen), startTime: T0 });
  assert.equal(s.committed.length, 0, '首音节真实结尾 380ms 未过提交边界 330ms，不提前提交');

  // 0.29s：真实音频还在「啊」，时间轴未就绪 → 按预排落在第 2 个音「一」
  let f = settle(eng, T0 + 0.29, 60);
  assert.equal(f.timeSource, 'self-align');
  assert.equal(f.active, true);
  assert.ok(f.I > 0.5 && f.A < 0.15, `预排第 2 音应为 I（实际 A=${f.A}, I=${f.I}）`);

  // 后半到达并收尾：真实边界提交 [20,38],[42,60],[64,82] → 同一时刻 0.29s 覆盖回「啊」
  eng.pushAudio({ sentenceId: s.id, seq: 1, pcm: whole.subarray(headLen), startTime: T0 + headLen / SR });
  eng.endAudio({ sentenceId: s.id });
  assert.equal(s.committed.length, 3);
  f = settle(eng, T0 + 0.29, 60);
  assert.ok(f.A > 0.7 && f.I < 0.15, `真实边界覆盖预排（实际 A=${f.A}, I=${f.I}）`);
  // 末音节（乌）在 0.73s 应是 U 为主
  f = settle(eng, T0 + 0.73, 60);
  assert.ok(f.U > 0.5 && f.A < 0.15, `「乌」应为 U（实际 U=${f.U}, A=${f.A}）`);
});

test('引擎：双唇音预闭合——下一音节是 b/p/m 时提前收拢闭嘴', async () => {
  const eng = await makeEngine();
  eng.setState('speaking');
  const pcm = concatPcm([silence(200), tone(180), silence(20), tone(180), silence(200)]);
  const { s } = speak(eng, '啊爸', pcm);
  assert.equal(s.committed.length, 2);
  const b0 = s.committed[0];
  const b1 = s.committed[1];
  assert.equal(s.plans[1].bilabial, true, '爸（b）判为双唇音');
  const nextStart = T0 + b1.start * 0.01;
  const gapMs = (b1.start - b0.end) * 10;
  assert.ok(gapMs <= 45, `两音节间隔 ${gapMs}ms 走闭唇连读档`);
  const lead = 0.028; // closeRampMs 28ms

  // 预闭合开始前：正常出「啊」
  let f = settle(eng, nextStart - lead - 0.012, 60);
  assert.equal(f.active, true, '预闭合前仍在张嘴上');
  // 进入预闭合窗（仍在第一音节有效能量内）：目标直接为 0
  f = settle(eng, nextStart - lead + 0.002, 80);
  assert.equal(f.active, false, '双唇预闭合窗口内闭嘴');
  assert.ok(sum(f) < 0.02);
});

test('引擎：微笑通道牵制到 20%，停顿 200ms 内回基线', async () => {
  const eng = await makeEngine();
  eng.setState('speaking');
  speak(eng, '啊一乌', UTTER_3());
  let f = settle(eng, T0 + 0.29, 90);
  assert.ok(Math.abs(f.smileScale - 0.2) < 0.01, `发元音时微笑压到 0.2（实际 ${f.smileScale}）`);
  // 句末静音区：不做预排（已 endAudio）→ 目标 0 → 微笑回基线（单帧 dt 上限 50ms）
  // 每 50ms 回 0.05/0.2 = 0.25：0.2 → 0.45 → 0.70 → 0.95 → 1
  f = eng.frame(T0 + 0.9, 0.05);
  assert.ok(Math.abs(f.smileScale - 0.45) < 1e-6, `50ms 后 0.45（实际 ${f.smileScale}）`);
  f = eng.frame(T0 + 0.9, 0.05);
  assert.ok(Math.abs(f.smileScale - 0.7) < 1e-6, `100ms 后 0.7（实际 ${f.smileScale}）`);
  f = eng.frame(T0 + 0.9, 0.05);
  f = eng.frame(T0 + 0.9, 0.05);
  assert.ok(Math.abs(f.smileScale - 1) < 1e-6, `200ms 回基线（实际 ${f.smileScale}）`);
});
