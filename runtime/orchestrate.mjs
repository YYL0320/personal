// 单回合编排的取数段（`M011` §6.10.1–§6.10.3 / 变更单 `turn-orchestration`）。
//
// 两件事：
//   1. `takeTurnSnapshot`：回合开始**一次读**，把本轮要用的东西全取出来（R11：同回合只取一次快照）；
//   2. `prefetchTurnContext`：记忆召回 / 状态回落 / 情绪线索 / 素材候选并行，汇合后定温度。
//
// 三条边界：
//   - 每路失败只降级该路，不许把异常抛给回合（`M011` §6.10.7）；
//   - 素材池 v1 只出候选口子、恒空、不注入（§6.10.2 虚线）；
//   - 这里不新增模型调用，也不写库。

import {
  recallMemory,
  recallMemorySemantic,
  detectExplicitRecall,
  MEMORY_POLICY_VERSION,
} from './memory.mjs';
import { estimateWarmth, inferEmotion } from './warmth.mjs';
import { driftAffect, neutralAffect, affectCapTier } from './affect.mjs';

/** 记忆召回失败时的空结果：形状与成功时一致，上层不必判空。 */
export function emptyRecall() {
  return {
    recalled: [],
    dropped: [],
    gate: { pass: false, reasons: [] },
    snapshot: '',
    took_ms: 0,
    tokens: 0,
    policy_version: MEMORY_POLICY_VERSION,
    explicit: false,
  };
}

/**
 * 回合快照：每路只读一次，单路失败只留空。
 *
 * @param {{store:object, session:object, sessionRow:object, turnNo:number, log?:Function}} input
 */
export function takeTurnSnapshot({ store, session, sessionRow, turnNo, log = () => {} } = {}) {
  const reads = {};
  const failures = [];
  const read = (name, fn, fallback) => {
    reads[name] = (reads[name] ?? 0) + 1;
    try {
      return fn();
    } catch (e) {
      failures.push(name);
      log('snapshot_read_failed', { source: name, message: e?.message ?? String(e) });
      return fallback;
    }
  };

  const transcript = read('transcript', () => store.getTranscript(session.id), []);
  const recentRows = read(
    'recent',
    () => store.recentTurns(session.id, 6, { before_turn_no: turnNo }),
    []
  );
  const recent = recentRows.map((t) => ({
    ...t,
    patient_text: transcript.find((x) => x.turn_no === t.turn_no)?.patient_text ?? null,
  }));

  const profile = read('profile', () => store.listProfile(session.patient_id), []);
  const sessionMemory = read('session_memory', () => store.getSessionMemory(session.id), null);
  const affectRow = read(
    'affect',
    () => (typeof store.getAffect === 'function' ? store.getAffect(session.patient_id) : null),
    null
  );
  const emotionItems = read(
    'emotion_items',
    () => (typeof store.listMemoryItems === 'function'
      ? store.listMemoryItems(session.patient_id, { kinds: ['emotion'], limit: 12 })
      : []),
    []
  );
  const sessionStats = read(
    'session_stats',
    () => (typeof store.sessionStats === 'function' ? store.sessionStats(session.patient_id) : null),
    null
  );
  const evidence = read(
    'evidence',
    () => (typeof store.listEvidence === 'function'
      ? store.listEvidence(session.id, { before_turn_no: turnNo, limit: 12 })
      : []),
    []
  );
  const unlandedWrites = read(
    'unlanded_writes',
    () => (typeof store.listUnlandedWrites === 'function' ? store.listUnlandedWrites() : []),
    []
  );
  // 滚动摘要优先取会话记忆（`M009` C4），旧数据回退 `sessions.summary_text`
  reads.summary = 1;
  const rollingSummary = sessionMemory?.rolling_summary ?? sessionRow.summary_text ?? null;

  return {
    taken_at: sessionRow ? sessionRow.started_at ?? null : null,
    turn_no: turnNo,
    transcript,
    recent,
    profile,
    sessionMemory,
    affectRow,
    emotionItems,
    sessionStats,
    evidence,
    unlandedWrites,
    rollingSummary,
    reads,
    failures,
  };
}

/**
 * 并行取数：记忆 / 状态 / 情绪 / 素材候选同时发起，汇合后定温度。
 *
 * @param {{snapshot:object, patient_text?:string, intent?:string, window?:string,
 *          config?:object, now?:()=>number, log?:Function,
 *          recall?:{enabled?:boolean, semantic?:boolean, embedder?:object|null,
 *                   excludeIds?:string[], agenda?:string|null, turn_no?:number|null},
 *          embedderFactory?:()=>Promise<object|null>}} input
 */
export async function prefetchTurnContext(input = {}) {
  const {
    snapshot,
    patient_text = '',
    intent = 'followup',
    window = 'W_BASE',
    config = null,
    now = () => Date.now(),
    log = () => {},
    recall = {},
  } = input;

  const t0 = now();
  const failures = [];
  const notes = [];
  const route_ms = {};

  const timed = (id, fn) => async () => {
    const started = now();
    try {
      const value = await fn();
      route_ms[id] = now() - started;
      return { ok: true, value };
    } catch (e) {
      route_ms[id] = now() - started;
      failures.push(id);
      log('prefetch_failed', { route: id, message: e?.message ?? String(e) });
      return { ok: false, error: e, value: null };
    }
  };

  // ---- 记忆召回（主动 / 显式）：失败空召回，不凑数 ----
  const recallEnabled = recall.enabled !== false;
  const memoryTask = timed('memory', async () => {
    if (!recallEnabled) return emptyRecall();
    const wantSemantic = Boolean(recall.semantic);
    let embedder = recall.embedder ?? null;
    if (wantSemantic && !embedder && typeof input.embedderFactory === 'function') {
      embedder = await input.embedderFactory();
      if (!embedder) notes.push('memory_semantic_unavailable');
    }
    // store 必传：召回要在 store 上读候选池；快照只管编排层要用的字段
    if (!input.store) throw new Error('prefetch 需要 store（记忆召回在 store 上读候选）');
    const args = {
      store: input.store,
      patient_id: recall.patient_id ?? null,
      text: patient_text,
      intent,
      agenda: recall.agenda ?? null,
      profile: snapshot?.profile ?? [],
      excludeIds: recall.excludeIds ?? [],
      turn_no: recall.turn_no ?? snapshot?.turn_no ?? null,
      // 显式回溯（`M009` §5.6）：程序判定，给召回侧读沉底池的许可
      explicit: detectExplicitRecall(patient_text),
      now,
    };
    const out = wantSemantic
      ? await recallMemorySemantic({ ...args, embedder })
      : recallMemory(args);
    return out;
  });

  // ---- 状态回落（读时算、不写库）----
  const affectTask = timed('affect', () =>
    driftAffect(snapshot?.affectRow ?? {}, config?.affect, now())
  );

  // ---- 情绪线索（只接文本；缺失不猜）----
  const emotionTask = timed('emotion', () => inferEmotion(patient_text));

  // ---- 素材候选（v1 虚线：只留口子，恒空，不注入）----
  const lifeTask = timed('life_pool', () => []);

  const [memoryRes, affectRes, emotionRes, lifeRes] = await Promise.all([
    memoryTask(),
    affectTask(),
    emotionTask(),
    lifeTask(),
  ]);

  const memory = memoryRes.ok ? memoryRes.value : emptyRecall();
  // 状态读不到就回中间态（不是基础态）：只少一点温度上限，不假装她今天状态好
  const affect = affectRes.ok ? affectRes.value : neutralAffect(config?.affect);
  const emotion = emotionRes.ok ? emotionRes.value : null;
  if (!emotionRes.ok) notes.push('emotion_unavailable');

  // ---- 汇合后定温度：风险已在闸门短路，走到这里只可能是常规回合 ----
  let warmth = { tier: 1, target: 1, prev_tier: null, inputs: {}, notes: ['warmth_default'] };
  const warmthStarted = now();
  try {
    warmth = estimateWarmth({
      text: patient_text,
      intent,
      window,
      emotion,
      emotionItems: snapshot?.emotionItems ?? [],
      relationSessions: snapshot?.sessionStats?.sessions ?? 0,
      riskHit: false,
      prevTier: snapshot?.sessionMemory?.warmth_tier ?? null,
      // 状态只压上限（`M011` §6.9.4）
      affectCap: affectCapTier(affect),
    });
  } catch (e) {
    failures.push('warmth');
    notes.push('warmth_failed');
    log('warmth_error', { message: e?.message ?? String(e) });
  }
  route_ms.warmth = now() - warmthStarted;

  const routes = {
    persona: 'assemble',
    memory: recallEnabled ? 'prefetch' : 'disabled',
    affect: 'prefetch',
    emotion: 'prefetch',
    warmth: 'prefetch_join',
    life_pool: 'skipped',
  };

  return {
    memory,
    affect,
    emotion,
    warmth,
    lifePool: { injected: false, candidates: [], reason: 'v1_not_injected' },
    routes,
    failures,
    notes,
    took_ms: now() - t0,
    route_ms,
  };
}
