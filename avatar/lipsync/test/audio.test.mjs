// M006 §8.3：声学门控（能量 / 高频差分 / 95 分位归一化 / 三频段）单测

import test from 'node:test';
import assert from 'node:assert/strict';
import { createFrameAnalyzer, normalizeRawFrames, spectrumWeights } from '../audio.mjs';
import { DEFAULT_CONFIG } from '../config.mjs';
import { SR, silence, tone, concatPcm, highNoise, analyzeFrames, sumWeights, near } from './helpers.mjs';

const ENERGY = DEFAULT_CONFIG.energy;

test('声学：弱高频（清辅音）靠 1.8× 高频差分保住，低频同幅不被抬', () => {
  const anLow = createFrameAnalyzer({ sampleRate: SR, frameMs: 10, highWeight: 1.8 });
  const anHigh = createFrameAnalyzer({ sampleRate: SR, frameMs: 10, highWeight: 1.8 });
  const fLow = anLow.push(tone(10, { freq: 220, amp: 0.1, wobble: false }))[0];
  const fHigh = anHigh.push(highNoise(10, { amp: 0.1 }))[0];
  assert.ok(fLow.total > 0);
  near(fLow.effRaw, fLow.total, 1e-9, '低频：有效能量=总能量');
  assert.ok(fHigh.effRaw > fHigh.total * 1.3, '高频：有效能量被 1.8× 高频项抬高');
  assert.ok(fHigh.effRaw > fLow.effRaw * 1.5, '同幅度高频弱音的有效能量显著高于低频');

  // 线性：幅度 ×4，effRaw ×4
  const an4 = createFrameAnalyzer({ sampleRate: SR, frameMs: 10, highWeight: 1.8 });
  const f4 = an4.push(tone(10, { freq: 220, amp: 0.4, wobble: false }))[0];
  near(f4.effRaw, fLow.effRaw * 4, 1e-4, 'effRaw 与幅度成线性');
});

test('声学：分帧不足一帧留 carry，flush 补尾帧，reset 清状态', () => {
  const an = createFrameAnalyzer({ sampleRate: SR, frameMs: 10 });
  assert.equal(an.hop, 240);
  assert.equal(an.push(new Float32Array(300)).length, 1, '300 样本 = 1 整帧 + 60 尾');
  assert.equal(an.push(new Float32Array(100)).length, 0, '60+100 < 240 不凑整帧');
  assert.equal(an.push(new Float32Array(200)).length, 1, '再来 200 凑出第 2 帧');
  const tail = an.flush();
  assert.equal(tail.length, 1, '尾部剩 120 样本补成 1 帧');
  assert.equal(an.flush().length, 0, 'flush 后 carry 清空');
  an.push(new Float32Array(240));
  an.reset();
  assert.equal(an.flush().length, 0, 'reset 清掉 carry');
});

test('声学：95 分位归一化——静音帧归零并可被门控，能量帧压到 0..1', () => {
  const pcm = concatPcm([silence(200), tone(180), silence(200)]);
  const frames = analyzeFrames(pcm, { energy: ENERGY });
  assert.equal(frames.length, 58, '200+180+200ms = 58 帧');
  for (let i = 0; i < 20; i++) {
    assert.equal(frames[i].eff, 0, `前导静音第 ${i} 帧应为 0`);
    assert.equal(frames[i].active, false);
  }
  let activeCount = 0;
  let maxEff = 0;
  for (let i = 20; i < 38; i++) {
    if (frames[i].active) activeCount++;
    if (frames[i].eff > maxEff) maxEff = frames[i].eff;
  }
  assert.equal(activeCount, 18, '180ms 音段 18 帧全部过门控（弱能量帧也不被裁）');
  assert.ok(maxEff <= 1 && maxEff >= 0.9, `满幅归一化到 ≤1（实际 ${maxEff}）`);
  for (let i = 38; i < 58; i++) assert.equal(frames[i].active, false, '尾静音归零');

  // minP95 地板：整体电平极低时不吃放大（低于门限全部不活跃）
  const quiet = normalizeRawFrames(
    Array.from({ length: 20 }, () => ({ total: 1e-4, high: 1e-5, low: 1e-4, mid: 1e-5, effRaw: 1e-4 })),
    ENERGY,
  );
  assert.equal(quiet.p95, ENERGY.minP95);
  assert.ok(quiet.frames.every((f) => !f.active), '低于门限的有效能量不被门控当成声音');
  // gateFloorRatio 6%：p95 的 5% 不活跃、7% 活跃
  const gangRaw = [
    { total: 0.05, high: 0, low: 0, mid: 0, effRaw: 0.05 },
    { total: 0.07, high: 0, low: 0, mid: 0, effRaw: 0.07 },
  ];
  for (let i = 0; i < 19; i++) gangRaw.push({ total: 1, high: 0, low: 0, mid: 0, effRaw: 1 });
  const gang = normalizeRawFrames(gangRaw, ENERGY);
  assert.equal(gang.p95, 1, 'p95 取到满幅帧');
  assert.equal(gang.frames[0].active, false, '5% < 6% 门限');
  assert.equal(gang.frames[1].active, true, '7% ≥ 6% 门限');
});

test('声学：三频段近似——高频→I、中频→E、低频→A/O，静音全零', () => {
  const w = DEFAULT_CONFIG.spectrum.weights;
  const high = spectrumWeights(1, { low: 0, mid: 0, high: 1 }, w);
  const mid = spectrumWeights(1, { low: 0, mid: 1, high: 0 }, w);
  const low = spectrumWeights(1, { low: 1, mid: 0, high: 0 }, w);
  assert.ok(high.I > 0.5 && high.I > high.E * 2, '高频主导 I（齿音）');
  assert.ok(mid.E > mid.I && mid.E > mid.A, '中频主导 E');
  assert.ok(low.A > low.I * 2 && low.O > low.I * 2, '低频给 A/O，不给 I');
  assert.ok(low.A > 0.4 && low.O > 0.4);
  const zero = spectrumWeights(0, { low: 1, mid: 1, high: 1 }, w);
  assert.equal(sumWeights(zero), 0, '音量 0 → 全零');
  const nullFrame = spectrumWeights(1, null, w);
  assert.equal(sumWeights(nullFrame), 0, '无帧 → 全零');
  // 任何合法输入下权重非负且有限
  for (const v of [0.2, 0.5, 0.9]) {
    for (const f of [{ low: 1, mid: 0, high: 0 }, { low: 0, mid: 1, high: 0 }, { low: 0.2, mid: 0.3, high: 0.5 }]) {
      const o = spectrumWeights(v, f, w);
      for (const k of ['A', 'I', 'U', 'E', 'O']) {
        assert.ok(Number.isFinite(o[k]) && o[k] >= 0, `${k} 非负有限`);
      }
    }
  }
});
