// 跨会话记忆召回与巩固（`M009` §5.4 / §5.6 / §7.4 的 v1 实现）。
//
// 三条纪律：
//   1. **只读不拼 SQL**：候选来自 `store.listProfile` / `listMemoryItems` / `listMemoryEvents`，
//      本文件不做任何数据库访问（`patient-store` 规格：`store.mjs` 是唯一写者）。
//   2. **先问该不该召回，再问怎么召回**：意图门挡住无关回合；召回为空就不注入，
//      宁可不提「上次」，不许编（`M009` D7）。
//   3. **词面不引 FTS5 / 向量库**：复用 `config/lexicon` 的切词。词典切不出的连续片段
//      （OOV，≥2 字）也参与词面匹配——记忆里的生活词远比医学词典宽；OOV 不做覆盖率分母，
//      只用来「这一条提到过没有」。
//
// 分数只用于本文件内部排序与审计，**不进上下文**（`M007` D5 同口径）。

import { createHash } from 'node:crypto';
import { getLexicon } from '../retrieval/lexicon.mjs';
import { tokenize } from '../retrieval/lexical.mjs';
import { inferEmotion, extractQuote, extractFeeling } from './warmth.mjs';

export const MEMORY_POLICY_VERSION = 'memory-1';
export const RECALL_TOP_K = 8;
export const RECALL_TOKEN_BUDGET = 240;
export const RECALL_MAX_PER_KIND = 3;
export const RECALL_MIN_SCORE = 0.18;
export const RECALL_LATENCY_BUDGET_MS = 20;
export const RECENT_EVENT_DAYS = 30;

// 意图门（`M009` §5.4 五条）：时间指代 / 安全核对 / 未闭环 / 开场 / 需要个性化的随访。
const TEMPORAL_RE = /上次|上回|之前|以前|那时|那次|当时|后来|还是|那个药|前阵子|前几天|这几天|最近|老样子|上个月/;
const SAFETY_RE = /药|过敏|血压|头晕|头疼|头痛|心慌|胸闷|喘|难受|不舒服|血糖|心率|胸痛|恶心|乏力/;

const SOURCE_TYPE_LABEL = Object.freeze({
  patient_said: '患者说',
  inferred: '推断',
  document: '资料',
  system: '系统',
});

export function sourceLabel(source_type) {
  return SOURCE_TYPE_LABEL[source_type] ?? '记录';
}

const DEFAULT_IMPORTANCE = { safety: 0.9, condition: 0.7, lifestyle: 0.5, interaction: 0.6, relationship: 0.4, open_loop: 0.8 };

const OFF_VALUES = new Set(['off', '0', 'false', 'none']);

/** `MEMORY_RECALL=off` 时 loop 不召回（`P7` 画像与 `P8` 未闭环照旧）。 */
export function resolveRecall(flag) {
  const raw = flag ?? process.env.MEMORY_RECALL;
  if (raw == null || String(raw).trim() === '') return true;
  return !OFF_VALUES.has(String(raw).trim().toLowerCase());
}

// 语义召回（`M009` Phase 4）：初始门槛，未校准；开关默认关（`MEMORY_SEMANTIC`）。
export const SEMANTIC_FLOOR = 0.62;

/** `MEMORY_SEMANTIC=1` 才走语义路；默认关，未跑评测不许开。 */
export function resolveSemantic(flag) {
  const raw = flag ?? process.env.MEMORY_SEMANTIC;
  if (raw == null || String(raw).trim() === '') return false;
  return !OFF_VALUES.has(String(raw).trim().toLowerCase());
}

// 衰减（`M009` §5.6）：半衰期按 kind / event_type 取；安全与未闭环等不衰减。
export const DECAY_ARCHIVE_FLOOR = 0.15;
export const HALF_LIFE_DAYS = Object.freeze({
  safety: Infinity,
  condition: 365,
  lifestyle: 180,
  interaction: Infinity,
  relationship: Infinity,
  open_loop: 90,
  symptom: 180,
  medication: 365,
  reading: 90,
  escalation: 730,
  life_event: 180,
  decision: 365,
  preference: Infinity,
  // 人情味三类：14 天基线（`M009` §5.6 已拍板，只用于这一层）
  quote: 14,
  feeling: 14,
  emotion: 14,
});

// 人情味层（`M009` §5.8）：只有这三类参与 14 天基线、召回抖动与沉底/显式召回。
export const HUMANE_KINDS = Object.freeze(new Set(['quote', 'feeling', 'emotion']));
export const HUMANE_BASELINE_DAYS = 14;
export const HALF_LIFE_JITTER_MIN = 3;
export const HALF_LIFE_JITTER_MAX = 90;
export const EXPLICIT_TOP_K = 3;
export const EXPLICIT_TOKEN_BUDGET = 120;

export const isHumane = (item = {}) => HUMANE_KINDS.has(item.kind);

/** 条目实际用的半衰期：列优先，空则按 kind 默认（临床类不受 14 天影响）。 */
export function halfLifeOf(item = {}) {
  const stored = Number(item.half_life_days);
  if (Number.isFinite(stored) && stored > 0) return stored;
  return HALF_LIFE_DAYS[item.event_type ?? item.kind] ?? 365;
}

/** 不衰减：安全项、S0、待确认、未闭环、交互偏好、关系。 */
export function isDecayExempt(item = {}) {
  return (
    item.kind === 'safety' ||
    item.sensitivity === 'S0' ||
    item.status === 'pending_confirm' ||
    item.kind === 'open_loop' ||
    item.kind === 'interaction' ||
    item.kind === 'relationship' ||
    item.kind === 'preference'
  );
}

/** `importance × 0.5^(age / half_life)`；返回 0–1，供离线归档判定。 */
export function decayScore(item = {}, now = Date.now()) {
  if (isDecayExempt(item)) return 1;
  const halfLife = halfLifeOf(item);
  if (!Number.isFinite(halfLife)) return 1;
  const base = item.valid_from ?? item.occurred_at ?? item.created_at ?? now;
  const ageDays = Math.max(0, (now - base) / 86_400_000);
  const importance = item.importance ?? 0.5;
  return importance * 0.5 ** (ageDays / halfLife);
}

/** 情节的预计归档时间（巩固时顺手记，召回到期即不再取）。 */
export function decayAtOf(event_type, occurred_at = Date.now()) {
  const halfLife = HALF_LIFE_DAYS[event_type];
  return Number.isFinite(halfLife) ? occurred_at + halfLife * 86_400_000 : null;
}

const termSet = (text, lexicon) => {
  const { terms, oov } = tokenize(text ?? '', { lexicon });
  const set = new Set(terms.map((t) => t.term));
  for (const o of oov) set.add(o.text.toLowerCase());
  return set;
};

// 显式回溯（`M009` §5.6「用户明确提及」）：只有这些说法才读沉底池。
const EXPLICIT_RECALL_RE = /上次(我)?(说|提)|我跟你说过|你还记得|我之前说过|上次提过|之前跟你提过/;

/** 程序判定「患者明确回溯」，模型不能要求显式召回。 */
export function detectExplicitRecall(text) {
  return EXPLICIT_RECALL_RE.test(String(text ?? ''));
}

/**
 * 意图门：返回 `{pass, reasons}`。`chitchat` 只有带时间词才召回（`M009` §5.4）。
 * @param {{text?:string, intent?:string, agenda?:string|null, turn_no?:number|null}} input
 */
export function shouldRecall({ text = '', intent = 'followup', agenda = null, turn_no = null } = {}) {
  const reasons = [];
  const said = String(text ?? '');
  if (TEMPORAL_RE.test(said)) reasons.push('temporal');
  if (SAFETY_RE.test(said)) reasons.push('safety');
  if (agenda) reasons.push('agenda');
  if (turn_no === 1) reasons.push('opening');
  if (intent === 'risk') reasons.push('risk');
  else if (intent !== 'chitchat' && !reasons.length) reasons.push('task');
  if (intent === 'chitchat' && !reasons.includes('temporal')) {
    return { pass: false, reasons };
  }
  return { pass: reasons.length > 0 || intent !== 'chitchat', reasons };
}

function ageDays(at, now) {
  if (!Number.isFinite(at)) return null;
  return Math.max(0, (now - at) / 86_400_000);
}

function recencyOf(at, now) {
  const d = ageDays(at, now);
  if (d == null) return 0.5;
  return 0.5 ** (d / RECENT_EVENT_DAYS);
}

function candidateOfProfile(row) {
  return {
    id: row.id,
    source: 'profile',
    kind: row.kind,
    layer: row.layer,
    key: row.key,
    text: row.value,
    source_type: row.source_type,
    at: row.valid_from ?? row.created_at ?? null,
    confidence: row.confidence ?? null,
    importance: row.importance ?? null,
    sensitivity: row.sensitivity ?? null,
    pinned: false,
  };
}

function candidateOfMemory(row, opening = false) {
  return {
    id: row.id,
    source: 'memory',
    kind: row.kind,
    layer: row.layer,
    key: row.key,
    text: row.value_text,
    source_type: row.source_type,
    at: row.valid_from ?? row.created_at ?? null,
    decay_at: row.decay_at ?? null,
    half_life_days: row.half_life_days ?? null,
    humane: HUMANE_KINDS.has(row.kind),
    confidence: row.confidence ?? null,
    importance: row.importance ?? null,
    sensitivity: row.sensitivity ?? null,
    // 关系时间线只在开场置顶（`M009` §5.5「不过度提及」），其他回合靠词面命中
    pinned: row.kind === 'open_loop' || (opening && row.key === 'relationship.timeline'),
  };
}

function candidateOfEvent(row) {
  return {
    id: row.id,
    source: 'event',
    kind: row.event_type,
    layer: null,
    key: row.event_type,
    text: [row.title, row.summary].filter(Boolean).join('：'),
    source_type: 'patient_said',
    at: row.occurred_at ?? row.created_at ?? null,
    decay_at: row.decay_at ?? null,
    confidence: 0.9,
    importance: row.importance ?? 0.6,
    sensitivity: row.sensitivity ?? 'S1',
    pinned: false,
  };
}

/**
 * 召回一次。
 *
 * @param {{store:object, patient_id:string, text?:string, intent?:string, agenda?:string|null,
 *          profile?:Array, excludeIds?:string[], turn_no?:number|null, now?:()=>number, lexicon?:object,
 *          topK?:number, tokenBudget?:number, maxPerKind?:number, minScore?:number}} opts
 * @returns {{gate:{pass:boolean, reasons:string[]}, recalled:Array, dropped:Array,
 *   snapshot:string, took_ms:number, tokens:number, policy_version:string}}
 */
export function recallMemory(opts = {}) {
  return runRecall(prepareRecall(opts), null);
}

/**
 * 可选语义召回（`M009` Phase 4）：在词面之上再算一路余弦，默认关（`MEMORY_SEMANTIC`）。
 *
 * 三条边界：
 *   1. **隐私**：发出去的只有「当前话 + 候选的 key/text」，不带 id、不带患者标识；
 *   2. **不越权**：敏感项仍要求词面命中——语义更像「主动联想」，正是 §5.5 要防的；
 *   3. **降级**：embedder 缺失或调用失败就退回词面，`semantic.error` 记原因，不阻塞召回。
 * 分数只在本文件内排序，不回传调用方，也不进上下文（`M007` D5）。
 */
export async function recallMemorySemantic(opts = {}) {
  const ctx = prepareRecall(opts);
  const floor = opts.semanticFloor ?? SEMANTIC_FLOOR;
  if (!ctx.gate.pass) return { ...runRecall(ctx, null), semantic: { enabled: false, floor } };

  const query = String(opts.text ?? '').trim();
  let semantic = null;
  let error = null;
  if (query && typeof opts.embedder?.embed === 'function') {
    try {
      const texts = [query, ...ctx.candidates.map(candidateText)];
      const { vectors } = await opts.embedder.embed({ texts });
      if (!Array.isArray(vectors) || vectors.length !== texts.length) {
        throw new Error(`embedder 返回条数 ${vectors?.length} 与请求 ${texts.length} 不符`);
      }
      const qv = vectors[0];
      semantic = new Map();
      ctx.candidates.forEach((c, i) => {
        const cos = cosineOf(qv, vectors[i + 1]);
        if (cos >= floor) semantic.set(c.id, cos);
      });
    } catch (e) {
      error = String(e?.message ?? e);
      semantic = null;
    }
  }
  const out = runRecall(ctx, semantic);
  return { ...out, semantic: { enabled: Boolean(semantic), floor, above_floor: semantic ? semantic.size : 0, error } };
}

const candidateText = (c) => [c.key, c.text].filter(Boolean).join(' ');

/** 本地余弦：runtime 不依赖 kb/ 的客户端，只为比较同模型向量。 */
function cosineOf(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const d = Math.sqrt(na) * Math.sqrt(nb);
  return d === 0 ? 0 : dot / d;
}

/** 召回前的公共准备：参数、意图门、候选与快照。语义路与词面路共用，避免两份候选口径。 */
function prepareRecall(opts) {
  const store = opts.store;
  if (!store) throw new Error('recallMemory 需要 store');
  const patient_id = opts.patient_id;
  if (!patient_id) throw new Error('recallMemory 需要 patient_id');

  const now = opts.now ?? (() => Date.now());
  const lexicon = opts.lexicon ?? getLexicon();
  const t0 = now();
  const gate = shouldRecall({ text: opts.text, intent: opts.intent, agenda: opts.agenda, turn_no: opts.turn_no });
  const opening = gate.reasons.includes('opening');
  // 显式召回（`M009` §5.6）：患者明确回溯才读沉底池；程序判定，模型不能要求
  const explicit = opts.explicit === undefined ? detectExplicitRecall(opts.text) : Boolean(opts.explicit);

  let candidates = [];
  let snapshot = '';
  if (gate.pass) {
    const profile = Array.isArray(opts.profile) ? opts.profile : store.listProfile(patient_id);
    const memory = store.listMemoryItems(patient_id);
    const events = store.listMemoryEvents(patient_id, { limit: 30 });
    // 已经在 P7 渲染过的画像条目不再进 P12（`context-memory` design D5：重叠只发生在切片之外）
    const excludeIds = new Set(opts.excludeIds ?? []);
    candidates = [
      ...profile.filter((r) => r.value != null).map(candidateOfProfile),
      ...memory.filter((r) => r.value_text != null).map((r) => candidateOfMemory(r, opening)),
      ...events.map(candidateOfEvent),
    ].filter((c) => !excludeIds.has(c.id));
    snapshot = createHash('sha256')
      .update(candidates.map((c) => `${c.id}:${c.at ?? ''}`).sort().join('|'))
      .digest('hex')
      .slice(0, 16);
  }

  return {
    store,
    patient_id,
    lexicon,
    gate,
    candidates,
    snapshot,
    explicit,
    queryText: opts.text ?? '',
    topK: opts.topK ?? RECALL_TOP_K,
    tokenBudget: opts.tokenBudget ?? RECALL_TOKEN_BUDGET,
    maxPerKind: opts.maxPerKind ?? RECALL_MAX_PER_KIND,
    minScore: opts.minScore ?? RECALL_MIN_SCORE,
    random: typeof opts.random === 'function' ? opts.random : Math.random,
    t0,
    stamp: t0,
    now,
  };
}

/** 打分与截断。`semantic` 为 `id → 余弦`，空表示只走词面。 */
function runRecall(ctx, semantic) {
  const { store, patient_id, gate, candidates, snapshot, lexicon, queryText, topK, tokenBudget, maxPerKind, minScore, t0, stamp, now, explicit, random } = ctx;
  if (!gate.pass) {
    return { gate, recalled: [], dropped: [], snapshot: '', took_ms: now() - t0, tokens: 0, policy_version: MEMORY_POLICY_VERSION, explicit: false };
  }

  const queryTerms = termSet(queryText, lexicon);
  const safetyContext = gate.reasons.includes('safety') || gate.reasons.includes('risk');
  const scored = [];
  const sunkPool = [];
  const dropped = [];

  for (const c of candidates) {
    const sunk = c.decay_at != null && c.decay_at <= stamp;
    // 沉底：主动召回不取；只有显式回溯且是人情味三类才进沉底池（`M009` §5.6）
    if (sunk && !(explicit && c.humane)) {
      dropped.push({ id: c.id, reason: 'decayed' });
      continue;
    }
    const itemTerms = termSet(candidateText(c), lexicon);
    let matched = 0;
    for (const t of queryTerms) if (itemTerms.has(t)) matched += 1;
    const lexicalRel = matched && queryTerms.size ? 0.5 + 0.5 * (matched / queryTerms.size) : 0;
    const semanticRel = semantic?.get(c.id) ?? 0;
    const rel = Math.max(lexicalRel, semanticRel);
    const sensitive = c.sensitivity === 'S2' || c.sensitivity === 'S3';

    // 敏感内容不按新近度/重要度/语义相似度补位（`M009` §5.5 / 验收 G4）
    if (sensitive && lexicalRel === 0) {
      dropped.push({ id: c.id, reason: 'sensitive_no_match' });
      continue;
    }

    if (sunk) {
      // 显式召回：只看词面命中，不按分数补位；带「您上次提过」由渲染层加
      if (rel > 0) sunkPool.push({ ...c, rel });
      else dropped.push({ id: c.id, reason: 'decayed' });
      continue;
    }

    const eligible = rel > 0 || c.pinned || (c.sensitivity === 'S0' && safetyContext);
    if (!eligible) continue;

    const importance = c.importance ?? DEFAULT_IMPORTANCE[c.kind] ?? 0.4;
    const confidence = c.confidence ?? 0.6;
    const pinned = c.pinned ? 1 : 0;
    let score =
      0.45 * rel + 0.2 * recencyOf(c.at, stamp) + 0.2 * importance + 0.1 * confidence + 0.05 * pinned;
    // 人情味三类：召回分乘 `decayed`，越旧越难进 top-8；临床类只按 importance（§5.6）
    const decayed = c.humane ? decayScore({ ...c, valid_from: c.at }, stamp) : null;
    if (c.humane) score *= decayed;
    scored.push({ ...c, score, rel, decayed });
  }

  scored.sort((a, b) => b.score - a.score || String(a.id).localeCompare(String(b.id)));
  const recalled = [];
  const perKind = new Map();
  let tokens = 0;
  for (const c of scored) {
    if (recalled.length >= topK) break;
    if (c.score < minScore) break;
    const used = perKind.get(c.kind) ?? 0;
    if (used >= maxPerKind) {
      dropped.push({ id: c.id, reason: 'kind_cap' });
      continue;
    }
    const t = Math.ceil(String(c.text ?? '').length * 0.7);
    if (recalled.length && tokens + t > tokenBudget) {
      dropped.push({ id: c.id, reason: 'token_budget' });
      continue;
    }
    tokens += t;
    perKind.set(c.kind, used + 1);
    recalled.push(c);
  }

  // 显式召回：top-3 / ≤120 token，必须词面命中（§5.6「显式召回」）
  if (explicit && sunkPool.length) {
    sunkPool.sort((a, b) => b.rel - a.rel || String(a.id).localeCompare(String(b.id)));
    let explicitTokens = 0;
    let explicitCount = 0;
    for (const c of sunkPool) {
      if (explicitCount >= EXPLICIT_TOP_K) break;
      const t = Math.ceil(String(c.text ?? '').length * 0.7);
      if (explicitTokens + t > EXPLICIT_TOKEN_BUDGET) continue;
      explicitTokens += t;
      explicitCount += 1;
      tokens += t;
      recalled.push({ ...c, score: c.rel, explicit_recall: true });
    }
  }

  if (recalled.length && typeof store.touchMemoryUse === 'function') {
    try {
      store.touchMemoryUse(
        recalled.filter((c) => c.source === 'memory').map((c) => c.id),
        stamp
      );
    } catch {
      /* 使用记录失败不影响本回合召回 */
    }
  }

  // 召回抖动（`M009` §5.6）：只抖人情味三类，写回半衰期；停机时显式召回可回主动池
  const humane = recalled.filter((c) => c.source === 'memory' && c.humane);
  if (humane.length && typeof store.setHalfLife === 'function') {
    const jitterOf = (c) => {
      const base = halfLifeOf(c);
      const next = Math.min(
        HALF_LIFE_JITTER_MAX,
        Math.max(HALF_LIFE_JITTER_MIN, base * (0.5 + random()))
      );
      return Math.round(next * 100) / 100;
    };
    const updates = humane.map((c) => {
      const half_life_days = jitterOf(c);
      const after = decayScore({ ...c, valid_from: c.at, half_life_days }, stamp);
      const clears = c.decay_at != null && after >= DECAY_ARCHIVE_FLOOR;
      return { id: c.id, half_life_days, ...(clears ? { decay_at: null } : {}) };
    });
    try {
      const reason = humane.some((c) => c.explicit_recall) ? 'explicit_recall' : 'recall_jitter';
      store.setHalfLife({ patient_id, updates, at: stamp, reason });
    } catch {
      /* 抖动写失败不影响本回合召回 */
    }
  }

  return {
    gate,
    explicit: Boolean(explicit),
    recalled: recalled.map((c, i) => ({
      id: c.id,
      source: c.source,
      kind: c.kind,
      layer: c.layer,
      key: c.key,
      text: c.text,
      source_type: c.source_type,
      source_label: sourceLabel(c.source_type),
      at: c.at,
      confidence: c.confidence,
      sensitivity: c.sensitivity,
      pinned: c.pinned,
      ...(c.explicit_recall ? { explicit_recall: true } : {}),
      rank: i + 1,
    })),
    dropped,
    snapshot,
    took_ms: now() - t0,
    tokens,
    policy_version: MEMORY_POLICY_VERSION,
  };
}

// ---------------------------------------------------------------- 人情味三类写入（`M009` §5.8）

const shortTextHash = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 12);
const INTENSITY_RANK = Object.freeze({ 轻: 1, 中: 2, 强: 3 });

/**
 * 回合末从患者原话派生 `quote` / `feeling` / `emotion`，走 `store.proposeMemory` 单写者。
 *
 * 三条边界（`M009` §5.8）：
 *   1. `quote` 逐字、≤40 字；`feeling` 只取一个分句、不扩写；没有线索就不写；
 *   2. `emotion` 同会话同类只留强度最高一条；`说不清` / `平静` 不落库（不提供信号，只增噪）；
 *   3. 写失败只记进 `failed`，不影响回合（`M009` §6.6）。
 *
 * @param {{store:object, patient_id:string, session_id:string, turn_id?:string|null,
 *          text?:string, at?:number|null, emotion?:object|null}} input
 */
export function writeHumaneMemories({
  store,
  patient_id,
  session_id,
  turn_id = null,
  text = '',
  at = null,
  emotion,
} = {}) {
  if (!store || !patient_id || !session_id) return { ok: false, code: 'invalid_args', written: [], failed: [] };
  const ts = Number.isFinite(at) ? at : Date.now();
  const written = [];
  const failed = [];

  const push = (kind, payload, extra = {}) => {
    try {
      const r = store.proposeMemory({
        patient_id,
        kind,
        source_session_id: session_id,
        source_turn_id: turn_id,
        source_type: payload.source_type ?? 'patient_said',
        half_life_days: HALF_LIFE_DAYS[kind],
        valid_from: ts,
        ...payload,
      });
      written.push({ kind, item_id: r?.item_id ?? null, duplicate: Boolean(r?.duplicate), ...extra });
    } catch (e) {
      failed.push({ kind, message: String(e?.message ?? e) });
    }
  };

  const quote = extractQuote(text);
  if (quote) push('quote', { key: `quote.${shortTextHash(quote)}`, value_text: quote, importance: 0.5 });

  const feeling = extractFeeling(text);
  if (feeling && feeling !== quote) {
    push('feeling', { key: `feeling.${shortTextHash(feeling)}`, value_text: feeling, importance: 0.5 });
  }

  const signal = emotion !== undefined ? emotion : inferEmotion(text);
  if (signal && signal.label !== '说不清' && signal.label !== '平静') {
    const existing = store
      .listMemoryItems(patient_id, { kinds: ['emotion'], limit: 100 })
      .filter((r) => r.source_session_id === session_id && r.value_json?.label === signal.label);
    const top = existing.reduce((m, r) => Math.max(m, INTENSITY_RANK[r.value_json?.intensity] ?? 0), 0);
    if ((INTENSITY_RANK[signal.intensity] ?? 0) > top) {
      push(
        'emotion',
        {
          key: `emotion.${session_id}.${signal.label}`,
          value_text: `${signal.label}·${signal.intensity}`,
          value_json: { label: signal.label, intensity: signal.intensity, modality: signal.modality },
          source_type: signal.source_type,
          importance: 0.5,
          // 同会话同标签已被更弱的信号占用时，覆盖它（取代表情只留最强一条）
          ...(existing.length ? { supersede: true } : {}),
        },
        { label: signal.label, intensity: signal.intensity }
      );
    }
  }

  return { ok: true, written, failed, emotion: signal ?? null };
}

// ---------------------------------------------------------------- 情节派生（`M009` §4.6 / §5.6）

// 画像 / facts 的 kind → 情节类型（`memory-episodes` design D2）
const EPISODE_EVENT_TYPE = Object.freeze({
  symptom: 'symptom',
  medication: 'medication',
  lifestyle: 'life_event',
});

const EPISODE_LABEL = Object.freeze({
  symptom: '症状',
  medication: '用药',
  lifestyle: '生活',
  decision: '一起决定',
});

const EPISODE_IMPORTANCE = Object.freeze({
  symptom: 0.7,
  medication: 0.8,
  life_event: 0.5,
  reading: 0.6,
  decision: 0.7,
});

const SENSITIVE_LEVELS = new Set(['S2', 'S3']);
// 只收患者自述及以上：`inferred`（0.6）是推测，进情节就变成「她说过」（`M009` D10）
const MIN_EPISODE_CONFIDENCE = 0.8;

function episodeFromFactLike(row, source) {
  if (!row) return null;
  const event_type = EPISODE_EVENT_TYPE[row.kind];
  if (!event_type) return null;
  if (row.status && row.status !== 'active') return null;
  if (row.needs_confirm) return null;
  if (row.sensitivity && SENSITIVE_LEVELS.has(row.sensitivity)) return null;
  if (row.confidence != null && row.confidence < MIN_EPISODE_CONFIDENCE) return null;
  const text = String(row.value ?? row.text ?? '').trim();
  if (!text) return null;
  return {
    event_type,
    title: `${EPISODE_LABEL[row.kind]}：${text}`,
    summary: null,
    occurred_at: row.valid_from ?? row.created_at ?? null,
    importance: EPISODE_IMPORTANCE[event_type],
    sensitivity: row.sensitivity ?? 'S1',
    details: { source, ref_id: row.id, layer: row.layer ?? null, key: row.key ?? null },
  };
}

function episodeFromReading(row) {
  if (!row?.confirmed) return null;
  return {
    event_type: 'reading',
    title: `血压：${row.systolic}/${row.diastolic}`,
    summary: row.pulse == null ? null : `脉搏 ${row.pulse}`,
    occurred_at: row.measured_at ?? null,
    importance: EPISODE_IMPORTANCE.reading,
    sensitivity: 'S1',
    details: {
      source: 'reading',
      ref_id: row.id,
      systolic: row.systolic,
      diastolic: row.diastolic,
      pulse: row.pulse ?? null,
    },
  };
}

function episodeFromDecision(d) {
  if (!d || d.type === 'escalation') return null;
  const text = String(d.text ?? d.summary ?? d.topic ?? '').trim();
  if (!text) return null;
  return {
    event_type: 'decision',
    title: `${EPISODE_LABEL.decision}：${text}`,
    summary: d.type && d.type !== 'decision' ? String(d.type) : null,
    occurred_at: d.at ?? null,
    importance: EPISODE_IMPORTANCE.decision,
    sensitivity: d.sensitivity ?? 'S1',
    details: { source: 'session_memory' },
  };
}

// ---------------------------------------------------------------- 关系时间线（`M009` §4.7）

function formatDay(ts) {
  const d = new Date(ts);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 值格式固定：`聊过 N 次｜第一次 MM-DD〔｜上次 MM-DD〕`，便于词面召回与回放。 */
function relationshipTimelineText({ sessions = 0, first_at = null, last_at = null } = {}) {
  if (!sessions) return null;
  const first = first_at == null ? null : formatDay(first_at);
  const last = last_at == null ? null : formatDay(last_at);
  if (sessions === 1) return first ? `聊过 1 次｜第一次 ${first}` : '聊过 1 次';
  return `聊过 ${sessions} 次｜第一次 ${first}｜上次 ${last}`;
}

/**
 * 滚动摘要（`M009` §4.6 C4 / `P5`）：程序抽取最近几轮患者原话，≤120 字。
 * 只做导航、不做结论；精确细节仍靠 `turns` / `memory_events` 回查（D10）。
 */
export function buildRollingSummary({ store, session_id, maxTurns = 8, limit = 120 } = {}) {
  const transcript = store?.getTranscript?.(session_id) ?? [];
  const said = transcript
    .slice(-maxTurns)
    .map((t) => String(t.patient_text ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (!said.length) return null;
  let text = said.map((s) => s.slice(0, 24)).join('；');
  if (text.length > limit) text = `${text.slice(0, limit - 1)}…`;
  return text;
}

/** 每 8 轮 / 会话结束时更新；内容没变就不写（回放与审计都少一行）。 */
export function updateRollingSummary({ store, session_id, turn_no = null, limit = 120 } = {}) {
  if (!store || !session_id) return { ok: false, code: 'invalid_args' };
  const summary = buildRollingSummary({ store, session_id, limit });
  if (!summary) return { ok: false, code: 'empty' };
  const sm = store.getSessionMemory?.(session_id) ?? null;
  if (sm?.rolling_summary === summary) return { ok: true, duplicate: true, summary };
  store.saveSessionMemory(session_id, { rolling_summary: summary, summary_turn_no: turn_no });
  return { ok: true, summary };
}

/**
 * 保守合并（`M009` §5.6）：同患者同类型、标题词面 Jaccard ≥ 0.8 时只写 `memory_links`
 * （`supports`），**不改两条证据本身**；`contradicts` 要证据显式指出，不自动猜。
 */
function linkRelatedEvents(store, patient_id, event_id, episode, at) {
  if (!event_id || typeof store.linkMemoryEvents !== 'function') return [];
  const lexicon = getLexicon();
  const mine = termSet(episode.title, lexicon);
  const prior = store
    .listMemoryEvents(patient_id, { limit: 100 })
    .filter((r) => r.id !== event_id && r.event_type === episode.event_type);
  const links = [];
  for (const r of prior) {
    const theirs = termSet(r.title, lexicon);
    if (!mine.size || !theirs.size) continue;
    let inter = 0;
    for (const t of mine) if (theirs.has(t)) inter += 1;
    const jaccard = inter / (mine.size + theirs.size - inter);
    if (jaccard < 0.8) continue;
    const out = store.linkMemoryEvents({ patient_id, from_id: event_id, to_id: r.id, relation: 'supports', at });
    if (out?.ok) links.push({ to_id: r.id, relation: 'supports' });
  }
  return links;
}

/**
 * 会话结束时的巩固（`M009` §5.6 / §4.6 `key_events`）。
 *
 * 两段：
 *   - 程序确定的未闭环：`next_agenda` → `memory_items(kind=open_loop)`；
 *   - 情节：从本会话已落库的证据派生 `memory_events`——画像与 `facts` 里的症状 / 用药 / 生活、
 *     已确认读数、非转诊决定；`request_escalation` 的决策照旧写 `escalation`。
 *
 * 只收**已确认、有值、非敏感、置信度不低于患者自述档**的证据（`memory-episodes` design D3）；
 * 事件标题是幂等键，同一会话反复巩固不产生第二行。单条写失败只记进 `failed`，
 * 不影响会话关闭（`M009` §5.6 / `memory-episodes` spec）。
 */
export function consolidateSession({ store, session_id, patient_id = null, now = () => Date.now() } = {}) {
  if (!store || !session_id) return { ok: false, code: 'invalid_args' };
  const session = store.getSession(session_id);
  if (!session) return { ok: false, code: 'unknown_session' };
  const pid = patient_id ?? session.patient_id;
  const sm = store.getSessionMemory(session_id);
  const written = [];
  const failed = [];

  if (sm?.next_agenda) {
    const r = store.proposeMemory({
      patient_id: pid,
      kind: 'open_loop',
      key: 'open_loop.next_agenda',
      value_text: sm.next_agenda,
      importance: 0.9,
      source_type: 'system',
      source_session_id: session_id,
    });
    written.push({ kind: 'open_loop', item_id: r?.item_id ?? null, duplicate: Boolean(r?.duplicate), pending: Boolean(r?.pending) });
  }

  // 关系时间线：按聊过的会话数更新一条记忆，开场由召回侧置顶（`memory-relationship`）
  const stats = store.sessionStats?.(pid) ?? null;
  const timeline = relationshipTimelineText(stats ?? {});
  if (timeline) {
    const r = store.proposeMemory({
      patient_id: pid,
      kind: 'relationship',
      key: 'relationship.timeline',
      value_text: timeline,
      importance: 0.4,
      source_type: 'system',
      source_session_id: session_id,
    });
    written.push({ kind: 'relationship', item_id: r?.item_id ?? null, duplicate: Boolean(r?.duplicate), pending: Boolean(r?.pending) });
  }

  for (const d of sm?.decisions ?? []) {
    if (d?.type !== 'escalation') continue;
    const ev = store.appendMemoryEvent({
      patient_id: pid,
      session_id,
      event_type: 'escalation',
      title: `转诊：${d.level}`,
      summary: d.reason ?? null,
      details: d,
      occurred_at: d.at ?? now(),
      importance: 0.9,
      sensitivity: 'S1',
    });
    written.push({ kind: 'event', event_type: 'escalation', event_id: ev?.event_id ?? null, duplicate: Boolean(ev?.duplicate) });
  }

  const episodes = [
    ...(store.listProfileBySession?.(session_id) ?? []).map((r) => episodeFromFactLike(r, 'profile_item')),
    ...(store.listFactsBySession?.(session_id) ?? []).map((r) => episodeFromFactLike(r, 'fact')),
    ...(store.listReadingsBySession?.(session_id) ?? []).map(episodeFromReading),
    ...(sm?.decisions ?? []).map(episodeFromDecision),
  ].filter(Boolean);

  for (const e of episodes) {
    try {
      const occurred_at = e.occurred_at ?? now();
      const ev = store.appendMemoryEvent({
        patient_id: pid,
        session_id,
        event_type: e.event_type,
        title: e.title,
        summary: e.summary ?? null,
        details: e.details,
        occurred_at,
        importance: e.importance,
        sensitivity: e.sensitivity,
        // 预计归档时间（`M009` §5.6）：到期不再召回，行与审计保留
        decay_at: decayAtOf(e.event_type, occurred_at),
      });
      // 保守合并：只连 `supports`，不改两条证据；`contradicts` 要证据显式指出，不自动猜
      const links = linkRelatedEvents(store, pid, ev?.event_id, e, now());
      written.push({
        kind: 'event',
        event_type: e.event_type,
        event_id: ev?.event_id ?? null,
        duplicate: Boolean(ev?.duplicate),
        links,
      });
    } catch (err) {
      failed.push({ event_type: e.event_type, title: e.title, message: String(err?.message ?? err) });
    }
  }

  // 会话结束定稿滚动摘要（`M009` C4）：会话内每 8 轮更新一次，关闭时收尾
  const summary = updateRollingSummary({ store, session_id });
  if (summary.ok) written.push({ kind: 'summary', duplicate: Boolean(summary.duplicate) });

  return { ok: true, written, failed };
}

/**
 * 记忆治理页的只读聚合（`memory-page`）：页面、验收脚本、以后的导出共用一份形状。
 * 只调 store 的读方法，不拼 SQL、不改数据（本文件纪律）；`history` 打开时含
 * `superseded` / `deleted`，供患者核对「系统里还留了什么」。
 */
export function memoryView({ store, patient_id, history = false, limit = 200 } = {}) {
  if (!store) throw new Error('memoryView 需要 store');
  if (!patient_id) throw new Error('memoryView 需要 patient_id');
  const statusOpt = history ? { statuses: null } : {};
  const profile = store.listProfile(patient_id, { limit, ...statusOpt });
  const memory = store.listMemoryItems(patient_id, { limit, ...statusOpt });
  const events = store.listMemoryEvents(patient_id, { limit });
  const audit = store.listMemoryAudit(patient_id, { limit: 50 });
  return {
    ok: true,
    patient_id,
    history: Boolean(history),
    profile,
    memory,
    events,
    audit,
    counts: { profile: profile.length, memory: memory.length, events: events.length, audit: audit.length },
  };
}
