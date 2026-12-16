// 声波分析（M006 §4.1 / §6.1 第 3 级）：
// 每 10ms 一帧算「总能量 + 高频差分能量 + 三频段」。
// 有效能量 = max(总能量, 1.8 × 高频差分能量)——总能量管元音，高频差分保 s/sh/x/q/t/k 这类
// 总能量很低的清辅音。阈值按句内 95 分位自适应归一化，只用相对量，不吃绝对电平。

import { clamp } from './load.mjs';

export function createFrameAnalyzer({ sampleRate = 24000, frameMs = 10, highWeight = 1.8 } = {}) {
  const hop = Math.round((sampleRate * frameMs) / 1000);
  const aLow = 1 - Math.exp((-2 * Math.PI * 500) / sampleRate);
  const aHigh = 1 - Math.exp((-2 * Math.PI * 1600) / sampleRate);
  let lp1 = 0;
  let lp2 = 0;
  let carry = new Float32Array(0);

  function analyzeBlock(block, count) {
    let sx = 0, sl = 0, sm = 0, sh = 0;
    for (let i = 0; i < count; i++) {
      const x = block[i] ?? 0;
      lp1 += aLow * (x - lp1);
      lp2 += aHigh * (x - lp2);
      const low = lp1;
      const mid = lp2 - lp1;
      const high = x - lp2;
      sx += x * x; sl += low * low; sm += mid * mid; sh += high * high;
    }
    const n = Math.max(1, count);
    const total = Math.sqrt(sx / n);
    const high = Math.sqrt(sh / n);
    return {
      total,
      high,
      low: Math.sqrt(sl / n),
      mid: Math.sqrt(sm / n),
      effRaw: Math.max(total, highWeight * high),
    };
  }

  return {
    hop,
    /** 喂入 Float32 样本，返回新凑齐的完整 10ms 帧。 */
    push(samples) {
      if (!samples || !samples.length) return [];
      let buf;
      if (carry.length) {
        buf = new Float32Array(carry.length + samples.length);
        buf.set(carry, 0);
        buf.set(samples, carry.length);
      } else {
        buf = samples;
      }
      const frames = [];
      let off = 0;
      while (off + hop <= buf.length) {
        frames.push(analyzeBlock(buf.subarray(off, off + hop), hop));
        off += hop;
      }
      carry = off < buf.length ? buf.slice(off) : new Float32Array(0);
      return frames;
    },
    /** 流结束时不足一帧的尾巴：补零成最后一帧。 */
    flush() {
      if (!carry.length) return [];
      const pad = new Float32Array(hop);
      pad.set(carry, 0);
      const n = carry.length;
      carry = new Float32Array(0);
      return [analyzeBlock(pad, n)];
    },
    reset() {
      lp1 = 0; lp2 = 0; carry = new Float32Array(0);
    },
  };
}

/**
 * 句内自适应归一化：95 分位为满幅，有效能量归一化到 0..1。
 * 返回新数组（不改 raw 帧），每帧带 eff / highNorm / volume / active。
 */
export function normalizeRawFrames(rawFrames, { quantile = 0.95, minP95 = 0.012, gateFloorRatio = 0.06 } = {}) {
  const n = rawFrames.length;
  if (!n) {
    return { frames: [], p95: minP95, volume: new Float32Array(0), active: [] };
  }
  const sorted = Float32Array.from(rawFrames.map((f) => f.effRaw)).sort();
  const idx = Math.min(n - 1, Math.max(0, Math.floor((n - 1) * quantile)));
  const p95 = Math.max(sorted[idx], minP95);
  const frames = new Array(n);
  const volume = new Float32Array(n);
  const active = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = rawFrames[i];
    const vol = clamp(f.effRaw / p95, 0, 1);
    volume[i] = vol;
    const act = vol >= gateFloorRatio;
    active[i] = act;
    frames[i] = { ...f, eff: vol, highNorm: clamp(f.high / p95, 0, 1), volume: vol, active: act };
  }
  return { frames, p95, volume, active };
}

/** 取时间点 t（绝对时间）对应的帧；超过尾部的线性插值不外推。 */
export function frameIndexAt(t, frameStartTime, frameMs) {
  return Math.floor((t - frameStartTime) / (frameMs / 1000));
}

/**
 * 三频段能量 → 5 通道近似（第 3 级频谱兜底，M006 §6.1）。
 * 不追求分辨字，只保证「有声就动、有理有据地动」，其余机制（门控/平滑/上限/微笑牵制）与主路径复用。
 */
export function spectrumWeights(volume, frame, weightsCfg) {
  if (!frame || volume <= 0) return { A: 0, I: 0, U: 0, E: 0, O: 0 };
  const tot = frame.low + frame.mid + frame.high + 1e-7;
  const l = frame.low / tot;
  const m = frame.mid / tot;
  const h = frame.high / tot;
  const w = weightsCfg ?? { A: 0.55, I: 0.72, U: 0.62, E: 0.5, O: 0.58 };
  const v = clamp(volume, 0, 1);
  return {
    A: v * w.A * (0.35 + 0.65 * l + 0.3 * m),
    I: v * w.I * (0.12 + 0.88 * h),
    U: v * w.U * (0.12 + 0.85 * clamp(l * m * 1.8, 0, 1)),
    E: v * w.E * (0.15 + 0.9 * m),
    O: v * w.O * (0.15 + 0.9 * l * (1 - m)),
  };
}
