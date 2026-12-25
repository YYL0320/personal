// 她的状态（`M011` §6.9 / `affect-state`）：舒服度与精力两个连续量。
//
// 四条纪律：
//   1. **状态是她的，不是话的**：不表示患者情绪、不是温度档、不是临床判断；
//   2. **回落不写库**：指数回落无记忆性，读时算；只有真正调整才推进 `updated_at`；
//   3. **模型可选给、程序必校验**：不给就不写，越界截断、夹紧、量化都在这里；
//   4. **只压上限**：状态只把温度压低，绝不抬高（`M011` §6.9.4）。

export const AFFECT_DELTA_LIMIT = 0.3;
export const AFFECT_STRONG_LIMIT = 0.6;

const round2 = (n) => Math.round(n * 100) / 100;
const round1 = (n) => Math.round(n * 10) / 10;

/** 按维度 id 取注册项；没有就返回 null（未知维度一律丢弃）。 */
export function dimOf(cfg, id) {
  return (cfg?.dimensions ?? []).find((d) => d.id === id) ?? null;
}

/** 没有历史状态时的基础态（不写库）。 */
export function baselineAffect(cfg) {
  const out = {};
  for (const d of cfg?.dimensions ?? []) out[d.id] = d.baseline;
  return out;
}

/** 读状态失败时的中间态（`M011` §6.10.7）：中性值 + T1，不假装知道她今天怎么样。 */
export function neutralAffect(cfg) {
  const dims = cfg?.dimensions ?? [];
  if (!dims.length) return baselineAffect(cfg);
  const out = {};
  for (const d of dims) out[d.id] = d.neutral;
  return out;
}

const quantize = (value, dim) => round2(Math.round(value / dim.step) * dim.step);
const clamp = (value, dim) => Math.min(dim.max, Math.max(dim.min, value));

/**
 * 2 小时回落：`x(t) = neutral + (x0 − neutral) × 0.5^(h / drift_hours)`。
 * 只读不写；返回两位小数，供注入与上限判定。
 * @param {{comfort?:number, energy?:number, updated_at?:number}} state
 * @param {object} cfg `loadConfig().affect`
 * @param {number} at
 */
export function driftAffect(state = {}, cfg, at = Date.now()) {
  const hours = Math.max(0, (at - (state.updated_at ?? at)) / 3_600_000);
  const driftHours = Number(cfg?.drift_hours) > 0 ? Number(cfg.drift_hours) : 2;
  const factor = 0.5 ** (hours / driftHours);
  const out = {};
  for (const d of cfg?.dimensions ?? []) {
    const x0 = Number.isFinite(Number(state[d.id])) ? Number(state[d.id]) : d.baseline;
    out[d.id] = round2(d.neutral + (x0 - d.neutral) * factor);
  }
  return out;
}

/**
 * 校验并应用模型提议的增量（每回合最多一次，由调用方保证只调一次）。
 * @param {{state:object, delta?:object|null, cfg:object, strongEmotion?:boolean,
 *          at?:number, turnId?:string|null}} input
 * @returns {{applied:boolean, before:object, after:object, delta:object,
 *            clamp_reason:object|null, strong_emotion:boolean, dropped:string[]}}
 */
export function applyAffectDelta({
  state = {},
  delta = null,
  cfg,
  strongEmotion = false,
  at = Date.now(),
  turnId = null,
} = {}) {
  const before = {};
  for (const d of cfg?.dimensions ?? []) {
    before[d.id] = round2(Number.isFinite(Number(state[d.id])) ? Number(state[d.id]) : d.baseline);
  }
  if (!delta || typeof delta !== 'object') {
    return { applied: false, before, after: { ...before }, delta: {}, clamp_reason: null, strong_emotion: strongEmotion, dropped: [] };
  }

  const limit = strongEmotion ? AFFECT_STRONG_LIMIT : AFFECT_DELTA_LIMIT;
  const accepted = {};
  const dropped = [];
  const clampReason = {};
  const after = { ...before };

  for (const [id, raw] of Object.entries(delta)) {
    const dim = dimOf(cfg, id);
    if (!dim) {
      dropped.push(id);
      continue;
    }
    const n = Number(raw);
    if (!Number.isFinite(n) || n === 0) continue;
    // 单维上限：普通 0.3 / 强情绪 0.6，超出截断
    const capped = Math.min(limit, Math.max(-limit, n));
    const stepDelta = quantize(capped, dim);
    if (stepDelta === 0) continue;
    const next = clamp(before[id] + stepDelta, dim);
    const real = round2(next - before[id]);
    if (real === 0) {
      clampReason[id] = before[id] <= dim.min ? 'min' : 'max';
      continue;
    }
    accepted[id] = real;
    after[id] = round2(next);
    if (Math.abs(before[id] + stepDelta - next) > 1e-9) {
      clampReason[id] = next <= dim.min ? 'min' : 'max';
    }
  }

  const applied = Object.keys(accepted).length > 0;
  return {
    applied,
    before,
    after: applied ? after : { ...before },
    delta: accepted,
    clamp_reason: Object.keys(clampReason).length ? clampReason : null,
    strong_emotion: Boolean(strongEmotion),
    dropped,
    at,
    turn_id: turnId,
  };
}

/**
 * 状态对温度的上限（只压不抬，`M011` §6.9.4）：精力 <0.15 → T1、<0.3 → T2；
 * 舒服度 <−0.3 → T1（<−0.6 同样 T1，且生活素材不可用，v1 本就不注入）。
 */
export function affectCapTier(affect = {}) {
  const energy = Number(affect.energy);
  const comfort = Number(affect.comfort);
  if (Number.isFinite(energy) && energy < 0.15) return 1;
  if (Number.isFinite(energy) && energy < 0.3) return 2;
  if (Number.isFinite(comfort) && comfort < -0.3) return 1;
  return null;
}

/** `P14` 的渲染文本（≤40 token）：数值一位小数，说明只给微调幅度。 */
export function renderAffectLine(affect = {}) {
  const comfort = round1(Number(affect.comfort));
  const energy = round1(Number(affect.energy));
  const c = Number.isFinite(comfort) ? comfort.toFixed(1) : '0.2';
  const e = Number.isFinite(energy) ? energy.toFixed(1) : '0.8';
  return `[状态·数据] 舒服度 ${c}；精力 ${e}。如本回合情绪明显可微调，各维 ±0.1–0.3。`;
}
