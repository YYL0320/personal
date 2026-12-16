// 单测公用：合成 PCM（24k / 16-bit 等价 float32）、时钟、断言工具。

import { createFrameAnalyzer, normalizeRawFrames } from '../audio.mjs';

export const SR = 24000;

export function silence(ms, sr = SR) {
  return new Float32Array(Math.round((sr * ms) / 1000));
}

/** 合成正弦/高频（近似清辅音）音段。amp 为峰值。 */
export function tone(ms, { freq = 220, amp = 0.5, sr = SR, wobble = true } = {}) {
  const n = Math.round((sr * ms) / 1000);
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const carrier = Math.sin((2 * Math.PI * freq * i) / sr);
    const env = wobble ? 0.72 + 0.28 * Math.sin((2 * Math.PI * 5 * i) / sr) : 1;
    a[i] = amp * carrier * env;
  }
  return a;
}

/** 把若干 PCM 段拼成一个 Float32Array。 */
export function concatPcm(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Float32Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

export function sumWeights(f) {
  return (f.A ?? 0) + (f.I ?? 0) + (f.U ?? 0) + (f.E ?? 0) + (f.O ?? 0);
}

/** 宽松近似断言 */
export function near(actual, expected, tol, msg) {
  if (Math.abs(actual - expected) > tol) {
    throw new Error(`${msg ?? 'near'}: expected ${expected} ± ${tol}, got ${actual}`);
  }
}

/** PCM → 归一化后的 10ms 帧（与引擎同一路径：analyzer.push/flush + normalizeRawFrames）。 */
export function analyzeFrames(pcm, { sampleRate = SR, frameMs = 10, energy } = {}) {
  const an = createFrameAnalyzer({ sampleRate, frameMs, highWeight: energy?.highWeight ?? 1.8 });
  const raw = [];
  const hop = an.hop;
  for (let i = 0; i < pcm.length; i += hop) raw.push(...an.push(pcm.subarray(i, i + hop)));
  raw.push(...an.flush());
  return normalizeRawFrames(raw, energy ?? { quantile: 0.95, minP95: 0.012, gateFloorRatio: 0.06 }).frames;
}

/** 高频近似（近 Nyquist 交替 +1/-1），模拟清辅音的高频差分能量。 */
export function highNoise(ms, { amp = 0.1, sr = SR } = {}) {
  const n = Math.round((sr * ms) / 1000);
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = (i % 2 ? 1 : -1) * amp;
  return a;
}
