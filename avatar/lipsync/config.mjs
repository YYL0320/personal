// 配置分层（M006 §2.3 / §9）：
//   1) 引擎默认参数：config.json（全局，所有模型共用）
//   2) 每模型标定表：calibration.json（通道映射、元音均衡系数、微笑牵制系数、位移实测值）
// 换模型只换第二层，不改代码；换语气只改 TTS instruct，不改口型配置。

import { loadLocalJson, mergeDeep } from './load.mjs';

export const DEFAULT_CONFIG = await loadLocalJson('./config.json');
export const DEFAULT_CALIBRATION = await loadLocalJson('./calibration.json');

/** 载入引擎配置并叠加调用方覆盖项（单测/调试用）。 */
export async function loadConfig(overrides) {
  return mergeDeep(DEFAULT_CONFIG, overrides ?? {});
}

/**
 * 取某模型的标定表（已与 defaults 合并）。
 * 返回的形状就是引擎与写入器消费的形状：
 *   { modelId, balance:{A,I,U,E,O}, smileSuppress, smileBaseline, calibrated,
 *     displacementMm, vrmVersions }
 * modelId 为空或者不在表里时退回 defaults，并标 calibrated=false。
 */
export function resolveCalibration(modelId, file = DEFAULT_CALIBRATION) {
  const base = file?.defaults ?? {};
  const entry = (modelId && file?.models?.[modelId]) || {};
  const merged = mergeDeep(base, entry);
  return {
    modelId: modelId ?? null,
    balance: { A: 1, I: 1, U: 1, E: 1, O: 1, ...(merged.balance ?? {}) },
    smileSuppress: merged.smileSuppress ?? 0.8,
    smileBaseline: merged.smileBaseline ?? 0.1,
    calibrated: merged.calibrated === true,
    displacementMm: merged.displacementMm ?? null,
    vrmVersions: file?.vrmVersions ?? DEFAULT_CALIBRATION.vrmVersions,
  };
}
