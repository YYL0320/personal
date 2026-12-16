// 拼音声韵 → 5 个元音通道（A / I / U / E / O）（M006 §5.1）。
// 这里只有「形状」：通道之间的相对比例（0..1）。音量、保底张度、上限、均衡系数在引擎里乘上去。
// 所有映射数值都是初始值，L0-B 用「元音测试」（啊、一、乌、诶、哦、八、木）逐项校准。

import { clamp } from './load.mjs';

export const VOWELS = ['A', 'I', 'U', 'E', 'O'];

export function zeroShape() {
  return { A: 0, I: 0, U: 0, E: 0, O: 0 };
}
export function pureShape(v) {
  const o = zeroShape();
  o[v] = 1;
  return o;
}
export function scaleShape(s, k) {
  return { A: s.A * k, I: s.I * k, U: s.U * k, E: s.E * k, O: s.O * k };
}
export function mixShape(a, b, t) {
  const k = clamp(t, 0, 1);
  return {
    A: a.A + (b.A - a.A) * k,
    I: a.I + (b.I - a.I) * k,
    U: a.U + (b.U - a.U) * k,
    E: a.E + (b.E - a.E) * k,
    O: a.O + (b.O - a.O) * k,
  };
}
export function sumShape(s) {
  return s.A + s.I + s.U + s.E + s.O;
}

const S = {
  A: pureShape('A'),
  I: pureShape('I'),
  U: pureShape('U'),
  E: pureShape('E'),
  O: pureShape('O'),
  // 撮口（ü）：5 通道里没有撮口通道，用 U 为主混少量 I，不当普通 u，也不等于 i
  UU: { A: 0, I: 0.2, U: 0.8, E: 0, O: 0 },
  // 舌尖元音（zhi/chi/shi/zi/ci/si/ri）：比普通 i 收敛，较小的 I 混少量 E
  APICAL: { A: 0, I: 0.45, U: 0, E: 0.2, O: 0 },
  // 鼻韵尾收拢方向：向中性收，轻偏 E / I
  CODA: { A: 0, I: 0.15, U: 0, E: 0.3, O: 0 },
  ER: { A: 0, I: 0.2, U: 0, E: 0.8, O: 0 },
};

// 韵母表：keys 为起始 → 收尾的口型序列（过渡在音节中段 24%–80%），coda 为鼻韵尾。
export const FINAL_TABLE = {
  a: { keys: [S.A] },
  o: { keys: [S.O] },
  e: { keys: [S.E] },
  i: { keys: [S.I] },
  u: { keys: [S.U] },
  'ü': { keys: [S.UU] },
  er: { keys: [S.ER] },

  ai: { keys: [S.A, S.I] },
  ei: { keys: [S.E, S.I] },
  ao: { keys: [S.A, S.O] },
  ou: { keys: [S.O, S.U] },
  an: { keys: [S.A], coda: 'n' },
  en: { keys: [S.E], coda: 'n' },
  ang: { keys: [S.A], coda: 'ng' },
  eng: { keys: [S.E], coda: 'ng' },

  ia: { keys: [S.I, S.A] },
  ie: { keys: [S.I, S.E] },
  iao: { keys: [S.I, S.A, S.O] },
  iu: { keys: [S.I, S.O, S.U] },
  iou: { keys: [S.I, S.O, S.U] },
  ian: { keys: [S.I, S.E], coda: 'n' },
  in: { keys: [S.I], coda: 'n' },
  iang: { keys: [S.I, S.A], coda: 'ng' },
  ing: { keys: [S.I], coda: 'ng' },
  iong: { keys: [S.I, S.O, S.U], coda: 'ng' },

  ua: { keys: [S.U, S.A] },
  uo: { keys: [S.U, S.O] },
  uai: { keys: [S.U, S.A, S.I] },
  ui: { keys: [S.U, S.E, S.I] },
  uei: { keys: [S.U, S.E, S.I] },
  uan: { keys: [S.U, S.A], coda: 'n' },
  un: { keys: [S.U, S.E], coda: 'n' },
  uen: { keys: [S.U, S.E], coda: 'n' },
  uang: { keys: [S.U, S.A], coda: 'ng' },
  ueng: { keys: [S.U, S.E], coda: 'ng' },
  ong: { keys: [S.O, S.U], coda: 'ng' },

  'üe': { keys: [S.UU, S.E] },
  'üan': { keys: [S.UU, S.A], coda: 'n' },
  'ün': { keys: [S.UU, S.E], coda: 'n' },
};

export const INITIAL_ONSETS = {
  b: { type: 'bilabial' },
  p: { type: 'bilabial' },
  m: { type: 'bilabial' },
  f: { type: 'labiodental', shape: { A: 0, I: 0.18, U: 0.12, E: 0, O: 0 } },       // 轻收下唇
  d: { type: 'alveolar', shape: { A: 0, I: 0.16, U: 0, E: 0.12, O: 0 } },          // 微露齿
  t: { type: 'alveolar', shape: { A: 0, I: 0.16, U: 0, E: 0.12, O: 0 } },
  n: { type: 'alveolar', shape: { A: 0, I: 0.16, U: 0, E: 0.12, O: 0 } },
  l: { type: 'alveolar', shape: { A: 0, I: 0.16, U: 0, E: 0.12, O: 0 } },
  z: { type: 'alveolar', shape: { A: 0, I: 0.16, U: 0, E: 0.12, O: 0 } },
  c: { type: 'alveolar', shape: { A: 0, I: 0.16, U: 0, E: 0.12, O: 0 } },
  s: { type: 'alveolar', shape: { A: 0, I: 0.16, U: 0, E: 0.12, O: 0 } },
  zh: { type: 'retroflex', shape: { A: 0, I: 0.16, U: 0, E: 0.12, O: 0 } },
  ch: { type: 'retroflex', shape: { A: 0, I: 0.16, U: 0, E: 0.12, O: 0 } },
  sh: { type: 'retroflex', shape: { A: 0, I: 0.16, U: 0, E: 0.12, O: 0 } },
  r: { type: 'retroflex', shape: { A: 0, I: 0.16, U: 0, E: 0.12, O: 0 } },
  j: { type: 'palatal', shape: { A: 0, I: 0.16, U: 0, E: 0.12, O: 0 } },
  q: { type: 'palatal', shape: { A: 0, I: 0.16, U: 0, E: 0.12, O: 0 } },
  x: { type: 'palatal', shape: { A: 0, I: 0.16, U: 0, E: 0.12, O: 0 } },
  g: { type: 'velar', shape: { A: 0.1, I: 0, U: 0, E: 0.14, O: 0 } },               // 口腔后部微张
  k: { type: 'velar', shape: { A: 0.1, I: 0, U: 0, E: 0.14, O: 0 } },
  h: { type: 'velar', shape: { A: 0.1, I: 0, U: 0, E: 0.14, O: 0 } },
  w: { type: 'w', shape: { A: 0, I: 0, U: 0.22, E: 0, O: 0 } },
  y: { type: 'y', shape: { A: 0, I: 0.22, U: 0, E: 0, O: 0 } },
};

/** 韵母时长权重（时间戳适配器把多字词按它拆成单字区间；初始值）。 */
export const FINAL_DURATION_WEIGHT = {
  a: 0.9, o: 0.9, e: 0.9, i: 0.8, u: 0.9, 'ü': 0.95, er: 1.0, '-i': 0.7,
  ai: 1.0, ei: 1.0, ao: 1.0, ou: 1.0, an: 1.05, en: 0.95, ang: 1.02, eng: 0.95,
  ia: 1.0, ie: 1.0, iao: 1.12, iu: 1.12, iou: 1.12, ian: 1.1, in: 0.9, iang: 1.1,
  ing: 0.92, iong: 1.12, ua: 1.0, uo: 1.0, uai: 1.12, ui: 1.12, uei: 1.12,
  uan: 1.1, un: 1.0, uen: 1.0, uang: 1.1, ueng: 1.05, ong: 1.05,
  'üe': 1.05, 'üan': 1.1, 'ün': 1.0,
};

/**
 * 音节对象（pinyin.mjs 的输出）→ 口型计划。
 * 词典未命中（unknown / fallback）不给声母起音，只留主元音。
 */
export function planSyllable(syllable) {
  const fallback = !!syllable.unknown || syllable.source === 'fallback';
  const onset = fallback ? null : INITIAL_ONSETS[syllable.initial] ?? null;
  let keys;
  let coda = null;
  if (syllable.apical && !fallback) {
    keys = [S.APICAL];
  } else {
    const desc = FINAL_TABLE[syllable.final];
    if (desc) {
      keys = desc.keys;
      coda = desc.coda ?? null;
    } else {
      keys = [S.E]; // 未知韵母退回中性元音
    }
  }
  if (coda === 'ng' && syllable.final === 'ing') coda = 'ng';
  return {
    char: syllable.char,
    pinyin: syllable.pinyin,
    tone: syllable.tone,
    initial: syllable.initial,
    final: syllable.final,
    apical: !!syllable.apical,
    source: syllable.source,
    phrase: syllable.phrase ?? null,
    unknown: fallback,
    onset,
    bilabial: onset?.type === 'bilabial',
    keys,
    coda,
    allowsLow: onset?.type === 'bilabial' || syllable.initial === 'n',
    finalWeight: syllable.apical ? FINAL_DURATION_WEIGHT['-i'] : FINAL_DURATION_WEIGHT[syllable.final] ?? 0.95,
  };
}

/**
 * 求音节进度 p（0..1）处的相对形状（不含音量/幅度）。
 * 顺序：韵腹滑动（中段 24%–80%）→ 鼻韵尾收拢 → 声母起音覆盖前 25ms（双唇音闭唇后 10ms 内弹开）。
 */
export function shapeAt(plan, p, config, durMs) {
  const ct = clamp(p, 0, 1);
  const keys = plan.keys;
  let shape;
  if (keys.length === 1) {
    shape = keys[0];
  } else {
    const gs = config.shape.glideStart;
    const ge = config.shape.glideEnd;
    if (ct <= gs) shape = keys[0];
    else if (ct >= ge) shape = keys[keys.length - 1];
    else {
      const u = (ct - gs) / (ge - gs);
      const seg = u * (keys.length - 1);
      const i = Math.min(keys.length - 2, Math.floor(seg));
      shape = mixShape(keys[i], keys[i + 1], seg - i);
    }
  }

  if (plan.coda) {
    const isN = plan.coda === 'n';
    const start = isN ? config.shape.codaNStart : config.shape.codaNgStart;
    const end = isN ? config.shape.codaNEnd : config.shape.codaNgEnd;
    if (ct > start) {
      const amount = config.shape.codaAmount[plan.coda] ?? 0;
      const t = clamp((ct - start) / (end - start), 0, 1) * amount;
      shape = mixShape(shape, S.CODA, t);
    }
  }

  const elapsed = ct * (durMs ?? plan.durationMs ?? config.duration.defaultMs);
  if (plan.onset && !plan.unknown) {
    if (plan.onset.type === 'bilabial') {
      const releaseMs = config.bilabial.releaseMs;
      if (elapsed < releaseMs) shape = scaleShape(shape, clamp(elapsed / releaseMs, 0, 1));
    } else if (plan.onset.shape) {
      const onsetMs = config.onsetMs;
      if (elapsed < onsetMs) {
        const t = clamp(elapsed / onsetMs, 0, 1);
        shape = mixShape(plan.onset.shape, shape, t);
      }
    }
  }
  return shape;
}

export { S as SHAPES };
