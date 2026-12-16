// VRM 通道映射与写入（M006 §2.1 / §5.3）。
// 内部只用 A / I / U / E / O；落到具体模型按 VRM 版本映射：
//   VRM 0.x: a / i / u / e / o，微笑类 fun（闭口微笑）/ joy（张嘴笑）
//   VRM 1.0: aa / ih / ou / ee / oh，微笑类 relaxed / happy
// 只写模型实际存在的预设；缺元音通道的候选直接判不合格（validateChannels），不做半残适配。

import { clamp } from './load.mjs';
import { resolveCalibration } from './config.mjs';

export const VOWEL_KEYS = ['A', 'I', 'U', 'E', 'O'];

export function detectVrmVersion(vrm, gltf) {
  if (gltf?.parser?.json?.extensions?.VRMC_vrm) return '1';
  if (vrm?.meta?.metaVersion === '1') return '1';
  if (vrm?.meta?.metaVersion === '0') return '0';
  return '0';
}

export function normalizeVersion(v) {
  const s = String(v ?? '0').toLowerCase();
  return s.includes('1') ? '1' : '0';
}

export function resolveChannelMap(vrmVersion = '0', calibration = resolveCalibration(null)) {
  const version = normalizeVersion(vrmVersion);
  const table = calibration?.vrmVersions ?? resolveCalibration(null).vrmVersions;
  const entry = table?.[version] ?? table?.['0'];
  return {
    version,
    vowels: { ...entry.vowels },
    smile: [...(entry.smile ?? [])],
  };
}

/**
 * 按模型实际暴露的预设挑选可用映射。
 * 背景：three-vrm 3.x 会把 VRM 0.x 文件的预设名归一成 VRM 1.0 的预设名
 * （实测 8 个候选 metaVersion 均为 '0'，但 expressionManager 里只有 aa/ih/ou/ee/oh + relaxed/happy，
 *  没有 a/i/u/e/o / fun/joy）。所以不能只看文件版本号，必须以实际可写的名字为准（M006 §2.1）。
 * @param {{vrmVersion?: string, calibration?: object, expressionNames?: Iterable<string>, has?: (name:string)=>boolean}} opts
 * @returns {{version: '0'|'1', map: {version:string, vowels:object, smile:string[]}, missing: string[]}}
 */
export function pickChannelMap({ vrmVersion = '0', calibration, expressionNames, has } = {}) {
  const cal = calibration ?? resolveCalibration(null);
  const nameSet = expressionNames ? new Set(expressionNames) : null;
  const check = typeof has === 'function'
    ? has
    : (name) => (nameSet ? nameSet.has(name) : true);
  const order = [...new Set([normalizeVersion(vrmVersion), '1', '0'])];
  let best = null;
  for (const v of order) {
    const map = resolveChannelMap(v, cal);
    const missing = VOWEL_KEYS.map((k) => map.vowels[k]).filter((name) => !check(name));
    const cand = { version: v, map, missing };
    if (!best || missing.length < best.missing.length) best = cand;
    if (missing.length === 0) break;
  }
  return best;
}

/**
 * 判断这个模型的预设是否凑齐 5 个元音通道；缺哪个列哪个。
 * @param {string[]} expressionNames 模型实际拥有的表情预设名
 */
export function validateChannels(expressionNames, vrmVersion = '0', calibration) {
  const picked = pickChannelMap({ vrmVersion, calibration, expressionNames });
  return {
    ok: picked.missing.length === 0,
    missing: picked.missing,
    map: picked.map,
    namingVersion: picked.version,
  };
}

/**
 * 创建口型写入器。
 * @param {object} opts
 * @param {{setValue:Function,getExpression?:Function}} opts.expressionManager three-vrm expressionManager
 * @param {'0'|'1'} [opts.vrmVersion]
 * @param {object} [opts.calibration] resolveCalibration() 的输出（含 balance / smileSuppress / smileBaseline）
 * @param {number|Record<string,number>} [opts.baseline] 微笑类通道基线（默认取 calibration.smileBaseline）
 */
export function createMouthWriter({ expressionManager, vrmVersion = '0', calibration, baseline }) {
  const cal = calibration ?? resolveCalibration(null);
  const em = expressionManager;

  const has = (name) => {
    if (!em) return false;
    if (typeof em.getExpression === 'function') return !!em.getExpression(name);
    return true;
  };

  // 以模型实际可写的预设名为准（VRM 0.x 文件经 three-vrm 3.x 后暴露的是 aa/ih/... 名字）
  const picked = pickChannelMap({ vrmVersion, calibration: cal, has });
  const map = picked.map;
  const missing = picked.missing;
  const missingSet = new Set(missing);
  const smileEntries = map.smile.map((name) => {
    let base = typeof baseline === 'number'
      ? baseline
      : baseline && typeof baseline === 'object' && baseline[name] !== undefined
        ? baseline[name]
        : cal.smileBaseline ?? 0.1;
    return { name, base: clamp(Number(base) || 0, 0, 1), exists: has(name) };
  });

  const applied = { vowels: {}, smile: {} };

  return {
    map,
    missing,
    valid: missing.length === 0,
    smileEntries,
    /** 写入一帧：内部 5 元音权重 + smileScale（微笑通道压到基线的 20% / 恢复）。 */
    apply(frame = {}) {
      if (!em) return applied;
      for (const key of VOWEL_KEYS) {
        const name = map.vowels[key];
        if (missingSet.has(name)) continue;
        const w = frame[key] ?? frame.weights?.[key] ?? 0;
        const v = clamp(Number(w) || 0, 0, 1);
        em.setValue(name, v);
        applied.vowels[key] = v;
      }
      const scale = clamp(frame.smileScale ?? 1, 0, 1);
      for (const entry of smileEntries) {
        if (!entry.exists) continue;
        const v = entry.base * scale;
        em.setValue(entry.name, v);
        applied.smile[entry.name] = v;
      }
      return applied;
    },
    applied,
  };
}
