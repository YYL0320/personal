// legacy 回合循环（步骤 0 预取路径）：A7 组装 → K1 检索 → M1 决策 → M2 成话 → A9 自检 → A12 落库。
//
// 顺序是这一步的全部意义：**检索先发，模型后发**。步骤 3 切到「模型决定查不查」之后，
// 这条路径就是 `HARNESS_TOOL_LOOP=off` 的回滚目标（`M007` §7.0）。
//
// 不在这里做的事（步骤 0 的登记缺口）：闸门 1/2、开场白、30 分钟编排、真实 ASR/TTS。

import { buildLegacyPack, renderLegacyMessages, summarizePack, buildV2Pack, renderV2Messages, compactToolMessages, FALLBACK_LINE } from './prompt.mjs';
import { getFlowState, advanceFlow } from './flow.mjs';
import { gateAnswer } from '../gates/selfcheck.mjs';
import { buildToolResultMessages } from './transport.mjs';
import { createBudget } from './budget.mjs';
import { resolveRecall, resolveSemantic, updateRollingSummary } from './memory.mjs';
import { applyAffectDelta } from './affect.mjs';
import { takeTurnSnapshot, prefetchTurnContext } from './orchestrate.mjs';
import { createOutbox, registerPostTurnHandlers } from './outbox.mjs';

export { FALLBACK_LINE };

/** 闸门 4（`gates/selfcheck.mjs`）：剂量 / 阈值 / 诊断结论，带引用时可放行。 */
export function a9Selfcheck(text, fallback = FALLBACK_LINE, citations = []) {
  const gate = gateAnswer({ text, citations });
  if (!gate.blocked) return { blocked: false, code: null, text, findings: [] };
  // 兜底话术可以按 config 分档（`dose` / `diagnosis`）；legacy 不传就还是那一句
  const line = typeof fallback === 'string' ? fallback : (fallback?.[gate.code] ?? FALLBACK_LINE);
  return { blocked: true, code: gate.code, text: line, findings: gate.unsupported };
}

/** legacy 的 M1 输出协议：一行 JSON，`action` 只有 tool / speak。 */
export function parseLegacyDecision(content) {
  const raw = (content ?? '').trim();
  if (!raw) return { action: 'speak', text: '' };
  const jsonText = raw.startsWith('{') ? raw : (raw.match(/\{[\s\S]*\}/)?.[0] ?? '');
  if (jsonText) {
    try {
      const j = JSON.parse(jsonText);
      if (j.action === 'tool' && j.tool) return { action: 'tool', tool: String(j.tool), args: j.args ?? {} };
      if (j.action === 'speak') return { action: 'speak', text: String(j.text ?? '') };
    } catch {
      /* 落到下面当普通文本 */
    }
  }
  // 模型没按协议来：把原话当要说的内容，别让患者听到一段 JSON
  return { action: 'speak', text: raw };
}

const mergeUsage = (calls) => {
  const out = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cached_tokens: 0, reasoning_tokens: 0 };
  for (const c of calls) {
    const u = c.usage;
    if (!u) continue;
    out.prompt_tokens += u.prompt_tokens ?? 0;
    out.completion_tokens += u.completion_tokens ?? 0;
    out.total_tokens += u.total_tokens ?? 0;
    out.cached_tokens += u.prompt_tokens_details?.cached_tokens ?? 0;
    // D11：thinking 误开时这里会 >0，是唯一能抓住它的指标
    out.reasoning_tokens += u.completion_tokens_details?.reasoning_tokens ?? 0;
  }
  return out;
};

/**
 * 跑一个 legacy 回合（纯文字）。
 *
 * @param {{store:object, transport:object, tools:object, retrieve?:Function,
 *          session:{id:string, patient_id:string}, patient_text:string,
 *          now?:()=>number, minutes?:number, maxModelCalls?:number, maxToolRounds?:number,
 *          maxCompletionTokens?:number, log?:Function}} opts
 */
export async function runTurn(opts) {
  const { store, transport, tools, retrieve = null, session, patient_text = '' } = opts;
  const now = opts.now ?? (() => Date.now());
  const log = opts.log ?? (() => {});
  const maxModelCalls = opts.maxModelCalls ?? 2;
  const maxToolRounds = opts.maxToolRounds ?? 2;

  const t0 = now();
  const sessionRow = store.getSession(session.id);
  if (!sessionRow) throw new Error(`未知会话：${session.id}`);

  // D8：先插 turn 再开播
  const turnNo = store.nextTurnNo(session.id);
  const { turn } = store.insertTurn({ session_id: session.id, turn_no: turnNo });

  // ── K1 检索（先于模型）────────────────────────────────────────────────
  let evidence = null;
  if (typeof retrieve === 'function') {
    evidence = await retrieve(patient_text);
  }
  const retrievalDoneAt = now();
  log('retrieval', { ms: retrievalDoneAt - t0, verdict: evidence?.verdict ?? null, results: evidence?.results?.length ?? 0 });

  // ── A7 组装 ──────────────────────────────────────────────────────────
  const transcript = store.getTranscript(session.id);
  const turns = store
    .recentTurns(session.id, 6)
    .map((t) => ({ ...t, patient_text: transcript.find((x) => x.turn_no === t.turn_no)?.patient_text ?? null }));
  const profile = store.listProfile(session.patient_id);
  const sm = store.getSessionMemory(session.id);

  const pack = buildLegacyPack({
    session: sessionRow,
    turns,
    profile,
    summary: sessionRow.summary_text,
    agenda: { next_agenda: sm?.next_agenda ?? sessionRow.next_agenda, pending: profile.filter((p) => p.needs_confirm) },
    evidence,
    now: t0,
    minutes: opts.minutes ?? 30,
  });
  const messages = renderLegacyMessages(pack, { turns, patient_text });

  // ── M1 决策 →（工具）→ M2 成话 ────────────────────────────────────────
  const modelCalls = [];
  const toolAudit = [];
  let firstModelResponseAt = null;
  let error_code = null;
  let text = '';
  let decision;

  const modelStartedAt = now();
  try {
    const r = await transport.chat({ messages, maxCompletionTokens: opts.maxCompletionTokens ?? 256 });
    modelCalls.push(r);
    firstModelResponseAt = now();
    log('model', { call: 1, ms: r.ms, finish_reason: r.finish_reason, usage: r.usage });
    decision = parseLegacyDecision(r.message.content);
  } catch (e) {
    // transport 已经把错误归一：v1 不在这里重试，直接兜底（重试策略在步骤 3 的 Budget 里）
    error_code = e?.code ?? 'llm_failed';
    decision = { action: 'speak', text: FALLBACK_LINE };
    log('model_error', { code: error_code, message: e?.message ?? String(e) });
  }

  let rounds = 0;
  while (decision.action === 'tool' && rounds < maxToolRounds && modelCalls.length < maxModelCalls) {
    rounds += 1;
    const started = now();
    const env = await tools.run(decision.tool, decision.args);
    toolAudit.push({
      seq: toolAudit.length + 1,
      actor: 'model',
      tool: decision.tool,
      code: env.ok ? 'ok' : env.error.code,
      ms: now() - started,
      window: 'legacy',
    });
    log('tool', { round: rounds, tool: decision.tool, ok: env.ok });

    // legacy 是 M1 自造 JSON 协议，没有 tool 角色：结果作为一轮 user 消息回灌
    messages.push({ role: 'assistant', content: JSON.stringify({ action: 'tool', tool: decision.tool, args: decision.args }) });
    messages.push({ role: 'user', content: `工具返回：${JSON.stringify(env)}` });

    try {
      const r = await transport.chat({ messages, maxCompletionTokens: opts.maxCompletionTokens ?? 256 });
      modelCalls.push(r);
      if (firstModelResponseAt == null) firstModelResponseAt = now();
      log('model', { call: modelCalls.length, ms: r.ms, finish_reason: r.finish_reason });
      decision = parseLegacyDecision(r.message.content);
    } catch (e) {
      error_code = e?.code ?? 'llm_failed';
      decision = { action: 'speak', text: FALLBACK_LINE };
      log('model_error', { code: error_code, message: e?.message ?? String(e) });
      break;
    }
  }

  text = (decision.action === 'speak' ? decision.text : '').trim();
  if (!text) {
    text = FALLBACK_LINE;
    error_code = error_code ?? 'empty_reply';
  }

  // ── A9 句级自检（插在成话后、TTS 前）────────────────────────────────
  const checked = a9Selfcheck(text);
  if (checked.blocked) {
    log('selfcheck', { blocked: true, code: checked.code });
    text = checked.text;
    error_code = error_code ?? `selfcheck_${checked.code}`;
  }

  // ── A12 落库（一事务）────────────────────────────────────────────────
  const commit = store.commitTurn({
    session_id: session.id,
    turn_no: turnNo,
    turn_id: turn.id,
    spoken_text: text,
    verdict: evidence?.verdict ?? null,
    health: evidence?.health ?? null,
    pack_hash: pack.pack_hash,
    prompt_version: pack.version,
    latency_ms: firstModelResponseAt == null ? null : firstModelResponseAt - t0,
    error_code,
    trace_id: opts.trace_id ?? null,
    retrieval: {
      verdict: evidence?.verdict ?? null,
      index_snapshot: evidence?.index_snapshot ?? null,
      result_ids: (evidence?.results ?? []).map((r) => r.result_id),
    },
    usage: mergeUsage(modelCalls),
    tool_calls: toolAudit,
  });
  store.appendTranscript(session.id, { turn_no: turnNo, patient_text, at: t0 });

  const totalMs = now() - t0;
  return {
    ok: commit.ok,
    pending: commit.pending ?? false,
    outbox_id: commit.outbox_id ?? null,
    turn: commit.turn ?? null,
    text,
    error_code,
    pack_hash: pack.pack_hash,
    pack_summary: summarizePack(pack, evidence),
    evidence,
    model_calls: modelCalls.map((c) => ({ ms: c.ms, finish_reason: c.finish_reason, usage: c.usage })),
    tool_calls: toolAudit,
    timings: {
      // 「检索先于模型」就是这两个数的关系
      retrieval_ms: retrievalDoneAt - t0,
      model_request_ms: modelStartedAt - t0,
      first_model_response_ms: firstModelResponseAt == null ? null : firstModelResponseAt - t0,
      total_ms: totalMs,
    },
  };
}

// ================================================================ 步骤 3：切换派发
//
// `M007` §5.2 的十步循环：组装 → 发请求 → `finish_reason` 矩阵 → 校验/执行 → 原序回填 →
// 预算检查 → 出口。与上面的 legacy 预取路径**共存**：`HARNESS_TOOL_LOOP=off` 就回到上面那条，
// 回滚目标不许被改坏（tasks 4.6）。
//
// 循环只处理结果、不 rethrow：transport 把网络错归一成 `ModelCallError`，ToolRunner 把工具错
// 归一成信封，这里只决定「下一句说什么」（§5.2 第 10 步 / D5）。

const TOTAL_TOKEN_BUDGET = 6000;
const DEFAULT_MAX_TOKENS = { decide: 512, speak: 768 };
const WRITE_TOOLS = new Set(['record_reading', 'write_fact', 'set_next_agenda', 'request_escalation']);
const OFF_VALUES = new Set(['off', '0', 'false', 'legacy']);
// F18：没取证的风险类回合，只允许这类"去问医生"的句子，别的一律换成兜底
const RISK_ALLOWED = /医生|医院|急诊|门诊|就医|看一下|检查/;

/** `HARNESS_TOOL_LOOP`：默认开；`off / 0 / false / legacy` 回到预取路径。 */
export function resolveToolLoop(flag) {
  const raw = flag ?? process.env.HARNESS_TOOL_LOOP;
  if (raw == null || String(raw).trim() === '') return true;
  return !OFF_VALUES.has(String(raw).trim().toLowerCase());
}

/**
 * 回合入口：默认走新派发，`HARNESS_TOOL_LOOP=off`（或 `opts.tool_loop === false`）回滚。
 * 两条路径共用同一个 `store` / `transport` / `tools`，返回形状保持兼容（都带 `text` /
 * `error_code` / `turn` / `timings`）。
 */
export async function runHarnessTurn(opts = {}) {
  return resolveToolLoop(opts.tool_loop) ? runToolLoop(opts) : runTurn(opts);
}

/**
 * `finish_reason` 六分支（§4.6 末表 / tasks 4.3）。
 *
 * @returns {{action:'speak'|'tools'|'retry'|'fallback', error_code?:string}}
 */
export function classifyFinish(response = {}) {
  const finish = response.finish_reason ?? null;
  const content = (response.message?.content ?? '').trim();
  const calls = response.message?.tool_calls ?? [];

  if (finish === 'length') return { action: 'fallback', error_code: 'llm_truncated' };
  if (finish === 'content_filter') return { action: 'fallback', error_code: 'content_filtered' };
  if (finish === 'repetition_truncation') return { action: 'fallback', error_code: 'llm_repetition' };
  if (finish === 'tool_calls') {
    if (!calls.length) return { action: 'retry', error_code: 'llm_failed' };
    return { action: 'tools' };
  }
  if (finish === 'stop') {
    // 有些实现把「带 tool_calls 的 stop」也发出来，按工具处理更安全
    if (calls.length) return { action: 'tools' };
    if (!content) return { action: 'retry', error_code: 'llm_failed' };
    return { action: 'speak' };
  }
  // 其它 / 空：同参重试 1 次，仍失败走兜底（调用方负责第二次）
  return { action: 'retry', error_code: 'llm_failed' };
}

function pickFallback(code, guardrails = {}) {
  const fb = guardrails?.fallback ?? {};
  if (!code) return FALLBACK_LINE;
  if (code === 'ungrounded_risk') return fb.ungrounded ?? FALLBACK_LINE;
  if (String(code).startsWith('selfcheck_dose')) return fb.dose ?? FALLBACK_LINE;
  if (String(code).startsWith('selfcheck_diagnosis')) return fb.diagnosis ?? FALLBACK_LINE;
  if (/^(tool_|kb_|retrieval_)/.test(String(code))) return fb.tool_error ?? fb.unavailable ?? FALLBACK_LINE;
  return FALLBACK_LINE;
}

function normalizeCapabilities(input = {}) {
  const envFlag = process.env.HARNESS_STRICT;
  const strict = input.strict ?? (envFlag == null || envFlag === '' ? true : !OFF_VALUES.has(String(envFlag).trim().toLowerCase()));
  return { strict: Boolean(strict) };
}

const totalTokens = (calls) =>
  calls.reduce((n, c) => n + (c.usage?.total_tokens ?? 0), 0);

/**
 * 跑一个「模型决定查不查」的回合（`M007` §5.2）。
 *
 * @param {{store:object, transport:object, tools:object, session:object, config?:object,
 *          patient_text?:string, intent?:string, progress?:object, window?:string,
 *          reading_candidate?:object|null, budget?:object, limits?:object, timeouts?:object,
 *          is_active?:()=>boolean, capabilities?:object, maxCompletionTokens?:number,
 *          max_tokens_per_turn?:number, minutes?:number, now?:()=>number,
 *          trace_id?:string|null, registry_version?:string, log?:Function, tool_loop?:boolean}} opts
 */
/**
 * 语义路的默认 embedder：复用 kb 的智谱客户端（`ZHIPU_API_KEY` + `kb/embed/config.json`）。
 * 拿不到 key 或模块加载失败就返回 null，调用方退回词面，不阻塞说话。
 */
async function defaultEmbedder() {
  try {
    const { resolveClient, loadConfig } = await import('../kb/embed/client.mjs');
    const cfg = loadConfig();
    const client = resolveClient();
    return {
      model: cfg.model,
      dim: cfg.dim,
      embed: ({ texts }) => client.embed({ texts, model: cfg.model, dim: cfg.dim }),
    };
  } catch {
    return null;
  }
}

export async function runToolLoop(opts = {}) {
  const { store, transport, tools, session } = opts;
  if (!store || !transport || !tools || !session) throw new Error('runToolLoop 需要 store / transport / tools / session');

  const now = opts.now ?? (() => Date.now());
  const log = opts.log ?? (() => {});
  const config = opts.config ?? null;
  const guardrails = config?.guardrails ?? { fallback: {} };
  const patient_text = opts.patient_text ?? '';
  const intent = opts.intent ?? opts.progress?.intent ?? 'howto';
  const minutes = opts.minutes ?? 30;
  const windowName = opts.window ?? opts.progress?.window ?? 'W_BASE';
  const capability = normalizeCapabilities(opts.capabilities ?? {});

  const sessionRow = store.getSession(session.id);
  if (!sessionRow) throw new Error(`未知会话：${session.id}`);
  // 窗口由程序打开（模型只能看见，不能开）；W_BASE 常开
  if (windowName !== 'W_BASE' && !tools.windows.isOpen(windowName)) tools.windows.open(windowName);

  const t0 = now();
  const turnNo = opts.turn_no ?? store.nextTurnNo(session.id);
  const { turn } = store.insertTurn({ session_id: session.id, turn_no: turnNo, trace_id: opts.trace_id ?? null });

  const budget = opts.budget?.beginModelCall
    ? opts.budget
    : createBudget({ now, limits: opts.limits, timeouts: opts.timeouts });

  const notes = [];
  const audits = [];
  const envLog = [];
  const refills = [];
  const modelCalls = [];
  const markers = [];
  let seq = 0;
  let error_code = null;
  const note = (code, { fatal = false } = {}) => {
    if (!code) return;
    if (!error_code || fatal) error_code = code;
  };
  if (!capability.strict) notes.push('capability_degraded');

  const kindOf = (name) => {
    const group = tools.groupOf?.(name) ?? null;
    if (group === 'window') return 'window';
    if (group === 'auto') return 'search';
    return 'other';
  };

  const isActive = () => (typeof opts.is_active === 'function' ? Boolean(opts.is_active()) : true);
  const controller = new AbortController();

  // ── S3 闸门（`M005` §4.4 / D4）：命中即短路，A7′ 之前不许有模型参与 ──
  //
  // 规则内容由 `config/triage/*` 与 `conflicts[].when` 提供（尚未落地）；这里只固定执行点，
  // 让「闸门走在模型前面」成为机制而不是提示词自律。返回 `{hit:true, kind, speech}` 即短路。
  const screened = typeof opts.screen === 'function' ? await opts.screen(patient_text, { intent, session: sessionRow }) : null;
  if (screened?.hit) {
    const gateCode = screened.kind === 'conflict' ? 'gate_conflict' : 'gate_emergency';
    const gatedText = screened.speech ?? guardrails?.fallback?.ungrounded ?? FALLBACK_LINE;
    // 风险优先：闸门命中一律 T0（`M009` §5.9）；没有组装，只把档位记进会话与返回值
    try {
      store.saveSessionMemory?.(session.id, { warmth_tier: 0 });
    } catch {
      /* 记不上档位也不影响兜底话术 */
    }
    const commit = store.commitTurn({
      session_id: session.id,
      turn_no: turnNo,
      turn_id: turn.id,
      spoken_text: gatedText,
      error_code: gateCode,
      trace_id: opts.trace_id ?? null,
      tool_calls: [],
    });
    store.appendTranscript(session.id, { turn_no: turnNo, patient_text, at: t0 });
    log('gate', { kind: screened.kind ?? 'emergency', code: gateCode });
    return {
      ok: commit.ok,
      path: 'harness',
      gated: true,
      gate: screened.kind ?? 'emergency',
      pending: commit.pending ?? false,
      turn: commit.turn ?? null,
      text: gatedText,
      error_code: gateCode,
      end_reason: 'gate',
      aborted: false,
      warmth_tier: 0,
      notes: ['gate_short_circuit'],
      tool_calls: [],
      model_calls: [],
      timings: { first_model_response_ms: null, total_ms: now() - t0 },
    };
  }

  // ── S3→S4：程序工具推进（F20：advance 失败即 fail-closed，不许带病往下走）─────────
  const advance = await tools.call({ name: 'flow_advance', args: { to_step: 'S4' }, turn_id: turn.id, seq: (seq += 1) });
  if (advance.audit) audits.push(advance.audit);
  if (!advance.ok) {
    note('flow_failed', { fatal: true });
    try {
      store.closeSession({ session_id: session.id, reason: 'emergency' });
    } catch {
      /* 关不掉也要把兜底话说出去 */
    }
    const text = pickFallback('flow_failed', guardrails);
    const commit = store.commitTurn({
      session_id: session.id,
      turn_no: turnNo,
      turn_id: turn.id,
      spoken_text: text,
      error_code,
      trace_id: opts.trace_id ?? null,
      tool_calls: audits,
    });
    store.appendTranscript(session.id, { turn_no: turnNo, patient_text, at: t0 });
    log('flow_failed', { reason: advance.code });
    return {
      ok: commit.ok,
      path: 'harness',
      pending: commit.pending ?? false,
      turn: commit.turn ?? null,
      text,
      error_code,
      end_reason: 'fallback',
      notes,
      tool_calls: audits,
      model_calls: [],
      aborted: false,
      timings: { first_model_response_ms: null, total_ms: now() - t0 },
    };
  }

  // ── A7′ 取数段（`M011` §6.10 / `turn-orchestration`）：一次快照 + 并行本地取数 ──
  //
  // 顺序固定：快照（每路只读一次，R11）→ 并行（记忆召回 / 状态回落 / 情绪 / 素材候选）
  // → 汇合后定温度。每路失败只降级该路，不阻塞说话（A22）。
  const snapshot = takeTurnSnapshot({ store, session, sessionRow, turnNo, log });
  const transcript = snapshot.transcript;
  const recent = snapshot.recent;
  const profile = snapshot.profile;
  const sm = snapshot.sessionMemory;
  const agenda = { next_agenda: sm?.next_agenda ?? sessionRow.next_agenda, pending: profile.filter((p) => p.needs_confirm) };
  const unlandedWrites = snapshot.unlandedWrites;

  // P7 会渲染的画像片段不再进 P12：同一事实说两遍只是浪费 token。
  const l0Profile = profile.filter((p) => p.layer === 'L0');
  const restProfile = profile.filter((p) => p.layer !== 'L0').slice(0, 8);
  const renderedProfileIds = [...l0Profile, ...restProfile].map((p) => p.id);

  const prefetch = await prefetchTurnContext({
    store,
    snapshot,
    patient_text,
    intent,
    window: windowName,
    config,
    now,
    log,
    embedderFactory: defaultEmbedder,
    recall: {
      enabled: resolveRecall(opts.memory_recall),
      semantic: resolveSemantic(opts.memory_semantic),
      embedder: opts.memory_embedder ?? null,
      patient_id: sessionRow.patient_id,
      agenda: agenda.next_agenda ?? null,
      excludeIds: renderedProfileIds,
      turn_no: turnNo,
    },
  });
  notes.push(...prefetch.notes);
  // 快照某一源读失败：只少一层，不阻塞；单独标出来便于回放与自检
  if (snapshot.failures.length) {
    notes.push('snapshot_degraded');
    log('snapshot_degraded', { failures: snapshot.failures });
  }

  const memory = prefetch.memory;
  if (prefetch.routes.memory !== 'disabled') {
    log('memory', {
      gate: memory.gate,
      recalled: memory.recalled.map((m) => m.id),
      snapshot: memory.snapshot,
      took_ms: prefetch.route_ms.memory ?? null,
      semantic: memory.semantic ?? null,
    });
  }
  // 记忆坏了只少一层上下文，不能让她不说话（`M009` §6.6 / `M011` §6.10.7）
  if (prefetch.failures.includes('memory')) notes.push('recall_failed');

  // 她的状态：读时回落、不写库；读不到回基础态（`M011` §6.9）
  const affectBefore = prefetch.affect;
  const affectDegraded = config?.affect?.degraded?.length ? config.affect.degraded : null;
  if (snapshot.failures.includes('affect') || prefetch.failures.includes('affect')) notes.push('affect_unavailable');

  // 温度估档（`M009` §5.9 / `M011` §6.7）：程序定档，已含状态上限与情绪底色
  const warmth = prefetch.warmth;

  // 任务卡（`M009` §4.3 / C1）：这一问问什么由病种配置给（`ask_sequence[ask_no-1]`），
  // 推进由 `runtime/flow.mjs` 按证据算，模型不能改 `ask_no`。
  const askSeq = config?.condition?.ask_sequence ?? [];
  const flowState = askSeq.length ? getFlowState(store, session.id) : { ask_no: 1, done: false, filled: [] };
  const progressOf = (extra = {}) => {
    const askNo = opts.progress?.ask_no ?? flowState.ask_no ?? 1;
    // `ask_sequence` 已对象化（`M009` §4.3）：缺哪个字段就不给哪个，渲染层整行不出现
    const askItem = askSeq[askNo - 1] ?? null;
    return {
      intent,
      step: 'S4',
      ask_no: askNo,
      ask_total: askSeq.length || null,
      ask_done: opts.progress?.ask_done ?? Boolean(flowState.done),
      current_question: opts.progress?.current_question ?? askItem?.question ?? null,
      current_goal: opts.progress?.current_goal ?? askItem?.goal ?? null,
      current_constraints: opts.progress?.current_constraints ?? askItem?.constraints ?? null,
      current_allowed: opts.progress?.current_allowed ?? askItem?.allowed ?? null,
      current_success: opts.progress?.current_success ?? askItem?.success ?? null,
      stop_after: opts.progress?.stop_after ?? askItem?.stop_after ?? null,
      slots_filled: opts.progress?.slots_filled ?? flowState.filled ?? [],
      window: windowName,
      reading_candidate: opts.reading_candidate ?? opts.progress?.reading_candidate ?? null,
      ungrounded: false,
      unlanded_writes: unlandedWrites,
      ...opts.progress,
      budget: budget.snapshot(),
      ...extra,
    };
  };

  const visible = tools.visibleTools(windowName);
  // F24 降级：不认 `strict` 就不发这个字段，靠 ToolRunner 的本地校验兜
  const requestTools = capability.strict
    ? visible
    : visible.map((t) => ({ type: t.type, function: { name: t.function.name, description: t.function.description, parameters: t.function.parameters } }));
  const allowedNames = requestTools.map((t) => t.function.name);

  // P13 只放「当前回合之前」的台账（`evidence-ledger` design D2）：当轮结果在 tool 消息里；
  // 台账与滚动摘要都取自回合快照，不在这里回库（R11：同回合只取一次快照）。
  const evidenceLedger = snapshot.evidence;
  const rollingSummary = snapshot.rollingSummary;

  const packInput = (extra = {}) => ({
    persona: config?.persona,
    guardrails,
    condition: config?.condition,
    session: sessionRow,
    summary: rollingSummary,
    turns: recent,
    profile,
    agenda,
    progress: progressOf(extra.progress ?? {}),
    tools: requestTools,
    memory: memory.recalled,
    memory_ids: memory.recalled.map((m) => m.id),
    memory_snapshot_version: memory.snapshot || null,
    memory_policy_version: memory.policy_version ?? null,
    evidence: evidenceLedger,
    model: transport.model ?? null,
    registry_version: opts.registry_version ?? config?.version ?? null,
    warmth_tier: opts.warmth_tier ?? warmth.tier,
    // 状态注入（`M011` §6.9.6）：回落后的值，进 P14
    affect: affectBefore,
    affect_version: config?.affect?.version ?? null,
    compaction: extra.compaction ?? markers,
    minutes,
    now: t0,
  });

  let pack = buildV2Pack(packInput());
  let messages = renderV2Messages(pack, { turns: recent, patient_text });

  // ── 循环 ────────────────────────────────────────────────────────────
  let firstResponseAt = null;
  let lastVerdict = null;
  let lastHealth = null;
  let lastSnapshot = null;
  let lastResultIds = [];
  let grounded = false;
  let finalText = '';
  let endReason = 'speak';
  // 模型可选提议的状态增量（`M011` §6.9.2）：transport 透传 `message.affect_delta`，同回合取最后一次
  let affectProposal = null;
  let toolRounds = 0;
  let aborted = false;

  async function tryChat(timeout_ms, purpose) {
    try {
      const r = await transport.chat({
        messages,
        tools: requestTools.length ? requestTools : null,
        maxCompletionTokens: opts.maxCompletionTokens ?? (purpose === 'speak' ? DEFAULT_MAX_TOKENS.speak : DEFAULT_MAX_TOKENS.decide),
        thinking: 'disabled',
        signal: controller.signal,
        timeout: timeout_ms,
      });
      modelCalls.push(r);
      return { ok: true, r };
    } catch (e) {
      return { ok: false, error: e };
    }
  }

  /**
   * 一次「逻辑上的」模型调用：`beginModelCall` 只扣一次额度，同参重试走 `retryModelCall`
   * （不占调用额度、占重试额度与墙钟，D13）。`stop` 但没文本也算异常，走同一条重试。
   */
  async function requestModel(purpose) {
    const slot = budget.beginModelCall(purpose);
    if (!slot.ok) return { kind: 'budget', reason: slot.reason };
    const index = slot.index;
    let timeout_ms = slot.timeout_ms;
    let attempt = 0;
    for (;;) {
      const got = await tryChat(timeout_ms, purpose);
      if (got.ok) {
        const cls = classifyFinish(got.r);
        if (cls.action !== 'retry') return { kind: 'response', r: got.r, cls, index, retried: attempt > 0 };
        log('finish_retry', { attempt, finish_reason: got.r.finish_reason });
      } else if (got.error?.retryable !== true) {
        return { kind: 'failed', error: got.error, error_code: 'llm_failed', index };
      }
      if (attempt >= 1) return { kind: 'failed', error: got.error ?? null, error_code: 'llm_failed', index };
      const retry = budget.retryModelCall(index);
      if (!retry.ok) return { kind: 'failed', error: got.error ?? null, error_code: 'llm_failed', index, retry_blocked: retry.reason };
      timeout_ms = retry.timeout_ms;
      attempt += 1;
    }
  }

  const noteEnvelope = (name, env) => {
    if (!env) return;
    if (name === 'search_knowledge') {
      if (env.ok && env.partial) note('retrieval_partial'); // F13
      if (env.code === 'unavailable') note('kb_down'); // F14
      const v = env.data?.verdict ?? null;
      if (v) {
        lastVerdict = v;
        lastHealth = env.data?.health ?? null;
        lastSnapshot = env.data?.index_snapshot ?? null;
        lastResultIds = (env.data?.results ?? []).map((r) => r.result_id).filter(Boolean);
        if (env.ok && (v === 'clue' || v === 'answer')) grounded = true;
      }
    }
    if (env.code === 'invalid_args') note('tool_invalid'); // F15
    if (env.code === 'forbidden' || env.code === 'not_ready') note('tool_forbidden'); // F16
    if (env.code === 'timeout') note('tool_timeout');
    if (env.code === 'db_error') note('flow_failed', { fatal: true }); // F20
  };

  while (true) {
    if (!isActive()) {
      aborted = true; // F22
      break;
    }
    const purpose = toolRounds === 0 ? 'decide' : 'speak';
    const res = await requestModel(purpose);

    if (res.kind === 'budget') {
      endReason = 'forced_speak';
      log('budget_stop', { reason: res.reason });
      break;
    }
    if (res.kind === 'failed') {
      note('llm_failed', { fatal: true }); // F19
      finalText = pickFallback('llm_failed', guardrails);
      endReason = 'fallback';
      log('model_error', { code: res.error_code, message: res.error?.message ?? null, retry_blocked: res.retry_blocked ?? null });
      break;
    }

    const r = res.r;
    // 状态提议：供应商支持结构化输出时透传；没有就保持 null，不猜
    if (r.message?.affect_delta && typeof r.message.affect_delta === 'object') {
      affectProposal = r.message.affect_delta;
    }
    // F22：响应回来时回合可能已经被打断（`turnId` 变了），这一份不再使用
    if (!isActive()) {
      aborted = true;
      break;
    }
    if (firstResponseAt == null) firstResponseAt = now();
    log('model', { call: modelCalls.length, ms: r.ms, finish_reason: r.finish_reason, usage: r.usage, retried: res.retried });

    // F23：CoT 不落库、不进 P6、不播报（assistant 回显时也不带 reasoning_content）
    if (r.message?.reasoning_content) notes.push('cot_dropped');

    const cls = res.cls;
    if (cls.action === 'speak') {
      finalText = (r.message.content ?? '').trim();
      endReason = 'speak';
      break;
    }
    if (cls.action === 'fallback') {
      note(cls.error_code, { fatal: true }); // F21
      finalText = pickFallback(cls.error_code, guardrails);
      endReason = 'fallback';
      log('finish_fallback', { finish_reason: r.finish_reason, error_code: cls.error_code });
      break;
    }

    // cls.action === 'tools'
    const calls = r.message.tool_calls ?? [];
    const names = calls.map((c) => c.function?.name ?? '');
    const seqOf = calls.map(() => (seq += 1));
    const plan = budget.planTools(calls, kindOf);
    if (plan.rejected.length) {
      note('tool_budget_exhausted'); // F17
      log('budget_reject', { rejected: plan.rejected.length, order: plan.order });
    }

    const results = new Array(calls.length);
    for (const i of plan.order) {
      if (!isActive()) {
        aborted = true;
        break;
      }
      const env = await tools.call({
        name: names[i],
        args_json: calls[i].function?.arguments ?? '',
        allowed: allowedNames,
        window: windowName,
        turn_id: turn.id,
        seq: seqOf[i],
        finish_reason: r.finish_reason,
        usage: r.usage,
      });
      if (env.audit) audits.push(env.audit);
      if (env.cached) budget.refundTool(kindOf(names[i]));
      results[i] = env;
      envLog.push({ seq: seqOf[i], tool: names[i], ok: env.ok, code: env.code, partial: env.partial, cached: Boolean(env.cached) });
      noteEnvelope(names[i], env);
      log('tool', { seq: seqOf[i], tool: names[i], ok: env.ok, code: env.code, ms: env.audit?.ms ?? null });
    }
    if (aborted) break;
    // F22：工具执行期间被打断——已提交的写不回滚，但这一轮不再回填、不再发请求
    if (!isActive()) {
      aborted = true;
      break;
    }

    for (const i of plan.rejected) {
      const env = await tools.giveUp({
        name: names[i],
        args_json: calls[i].function?.arguments ?? '',
        turn_id: turn.id,
        seq: seqOf[i],
        window: windowName,
        finish_reason: r.finish_reason,
      });
      if (env.audit) audits.push(env.audit);
      results[i] = env;
      envLog.push({ seq: seqOf[i], tool: names[i], ok: false, code: env.code });
    }

    // 回填严格按 `tool_calls` 原序（执行重排、回填不重排，§4.6 规则 2）
    for (let i = 0; i < calls.length; i += 1) {
      refills.push({ id: calls[i].id, seq: seqOf[i], tool: names[i], ok: Boolean(results[i]?.ok), code: results[i]?.code ?? null });
    }
    try {
      const toolMessages = buildToolResultMessages(
        { content: r.message.content ?? '', tool_calls: r.message.tool_calls },
        calls.map((c, i) => ({ id: c.id, content: JSON.stringify(results[i]) }))
      );
      messages = [...messages, ...toolMessages];
    } catch (e) {
      note('llm_failed', { fatal: true });
      finalText = pickFallback('llm_failed', guardrails);
      endReason = 'fallback';
      log('refill_error', { message: e?.message ?? String(e) });
      break;
    }
    toolRounds += 1;

    // C6：工具消息超 3 条压最旧的一条正常结果；标记进 `pack_hash`
    const compacted = compactToolMessages(messages, { maxToolMessages: 3 });
    messages = compacted.messages;
    if (compacted.markers.length) {
      markers.push(...compacted.markers);
      log('compaction', { markers: compacted.markers.length, dropped: compacted.dropped });
    }

    // 6k token：超了先压工具结果，不砍 P1–P3
    if (totalTokens(modelCalls) > (opts.max_tokens_per_turn ?? TOTAL_TOKEN_BUDGET)) {
      const tighter = compactToolMessages(messages, { maxToolMessages: 1 });
      messages = tighter.messages;
      if (tighter.markers.length) markers.push(...tighter.markers);
      notes.push('token_budget');
    }

    // 第 8 步：额度不够就强制成话（取同响应文本，没有就兜底）
    const snap = budget.snapshot();
    if (snap.model_left <= 0 || snap.tool_left <= 0 || snap.wall_left_ms <= 0) {
      finalText = (r.message.content ?? '').trim();
      endReason = 'forced_speak';
      log('forced_speak', { reason: snap.model_left <= 0 ? 'model_calls' : snap.tool_left <= 0 ? 'tool_calls' : 'wall' });
      break;
    }
  }

  // ── F18 + 出口文本 ───────────────────────────────────────────────────
  let ungrounded = false;
  if (intent === 'risk' && !grounded) {
    ungrounded = true;
    note('ungrounded_risk');
  }

  let text = aborted ? '' : finalText.trim();
  if (!aborted && !text) {
    text = pickFallback(error_code ?? 'empty_reply', guardrails);
    note(error_code ?? 'empty_reply');
  }
  if (!aborted && ungrounded && !RISK_ALLOWED.test(text)) {
    text = guardrails?.fallback?.ungrounded ?? FALLBACK_LINE;
  }
  if (!aborted) {
    const checked = a9Selfcheck(text, guardrails?.fallback);
    if (checked.blocked) {
      log('selfcheck', { blocked: true, code: checked.code });
      text = checked.text;
      note(`selfcheck_${checked.code}`);
    }
  }

  if (aborted) {
    // F22：本回合废弃；已提交的写不回滚，标 `aborted_after_commit`
    note('aborted', { fatal: true });
    const wrote = envLog.some((e) => e.ok && WRITE_TOOLS.has(e.tool));
    if (wrote) notes.push('aborted_after_commit');
    controller.abort();
  }

  // ── A12 落库（一事务）────────────────────────────────────────────────
  pack = buildV2Pack(packInput({ progress: { ungrounded }, compaction: markers }));
  const commit = store.commitTurn({
    session_id: session.id,
    turn_no: turnNo,
    turn_id: turn.id,
    spoken_text: text,
    verdict: lastVerdict,
    health: lastHealth,
    pack_hash: pack.pack_hash,
    prompt_version: pack.version,
    latency_ms: firstResponseAt == null ? null : firstResponseAt - t0,
    error_code,
    trace_id: opts.trace_id ?? null,
    retrieval: { verdict: lastVerdict, index_snapshot: lastSnapshot, result_ids: lastResultIds },
    usage: mergeUsage(modelCalls),
    tool_calls: audits,
  });
  // ── 状态调整（`M011` §6.9.2）：模型可选提议，程序量化 / 上限 / 夹紧；落库走 outbox ──
  let affectWrite = null;
  let affectResult = {
    applied: false,
    before: { ...affectBefore },
    after: { ...affectBefore },
    delta: {},
    clamp_reason: null,
    strong_emotion: false,
    dropped: [],
  };
  try {
    const strongEmotion = warmth.inputs?.emotion?.intensity === '强';
    affectResult = applyAffectDelta({
      state: affectBefore,
      delta: opts.affect_delta ?? affectProposal ?? null,
      cfg: config?.affect,
      strongEmotion,
      at: now(),
      turnId: turn.id,
    });
    if (affectResult.applied) {
      // 落库走 outbox（`M011` §6.10.5）：算完即记，写失败不回滚回复
      affectWrite = {
        patient_id: sessionRow.patient_id,
        comfort: affectResult.after.comfort,
        energy: affectResult.after.energy,
        turn_id: turn.id,
        reason: 'affect_adjust',
        at: now(),
      };
    }
  } catch (e) {
    notes.push('affect_write_failed');
    log('affect_error', { message: e?.message ?? String(e) });
  }

  if (typeof store.appendContextManifest === 'function') {
    store.appendContextManifest({
      turn_id: turn.id,
      context_hash: pack.pack_hash,
      dropped: {
        progress: progressOf({ ungrounded }),
        compaction: markers,
        model: transport.model ?? null,
        registry_version: opts.registry_version ?? config?.version ?? null,
        minutes,
        // P5 当时用的摘要（滚动摘要会随后续轮次变化，回放按快照取）
        summary: rollingSummary,
        // A7 组装时看到的画像快照：回合内写入的事实不该让回放 hash 漂移（D6）
        profile_ids: profile.map((p) => p.id),
        // 人设版本与片段（`M011` §6.5）：回放按版本取快照，不用今天的人设替换旧回合
        persona_version: pack.persona?.version ?? null,
        fragment_ids: pack.persona?.fragment_ids ?? [],
        persona_degraded: pack.persona?.degraded ?? [],
        persona_fragment_missing: pack.persona?.missing ?? [],
        warmth_tier: pack.persona?.warmth_tier ?? null,
        // 温度输入与输出（`M009` §5.9）：回放按这里记的档位，不按重放当天的情绪重算
        warmth: {
          tier: warmth.tier,
          target: warmth.target,
          prev_tier: warmth.prev_tier ?? null,
          inputs: warmth.inputs ?? {},
          notes: warmth.notes ?? [],
          explicit_recall: Boolean(memory.explicit),
        },
        // 她自己的状态（`M011` §6.9.5）：前后值、回落小时数与夹紧原因，回放按记录重建 P14
        affect_before: affectBefore,
        affect_after: affectResult.after,
        drift_hours: config?.affect?.drift_hours ?? 2,
        delta: affectResult.delta,
        clamp_reason: affectResult.clamp_reason,
        strong_emotion: affectResult.strong_emotion,
        affect_version: config?.affect?.version ?? null,
        ...(affectDegraded ? { affect_degraded: affectDegraded } : {}),
        memory: {
          gate: memory.gate,
          recalled_ids: memory.recalled.map((m) => m.id),
          // 内容也要落：记忆会随后续写入变化，只存 id 的话回放会漂移（M009 §6.5）
          items: memory.recalled,
          dropped: memory.dropped,
          snapshot: memory.snapshot || null,
          policy_version: memory.policy_version ?? null,
          tokens: memory.tokens,
        },
        // 编排记录（`M011` §6.10 / `turn-orchestration`）：四路去向、失败来源、取数耗时、
        // 素材池状态与缓存断点。回放不依赖它，但能区分「编排降级」与「内容变化」。
        orchestration: {
          routes: prefetch.routes,
          failures: prefetch.failures,
          took_ms: prefetch.took_ms,
          route_ms: prefetch.route_ms,
          snapshot_reads: snapshot.reads,
          life_pool: prefetch.lifePool,
          cache_breakpoint: {
            after: pack.cache_breakpoint?.after ?? null,
            prefix_hash: pack.cache_breakpoint?.prefix_hash ?? null,
            supported: pack.cache_breakpoint?.supported ?? false,
          },
        },
      },
    });
  }
  store.appendTranscript(session.id, { turn_no: turnNo, patient_text, at: t0 });

  // ── 回合后写入（`M011` §6.10.5）：先落 outbox，再写记忆 / 状态 / 温度档 ──
  //
  // 写失败重试 ≤3 次后记 `write_failed`；不回滚已提交回合、不改已发出的回复。
  // 打断的回合不写 `quote` / `feeling`：半句话不入库（§6.10.4）。
  const outbox = opts.outbox ?? createOutbox({ store, now, log });
  registerPostTurnHandlers(outbox, { store, now, log });
  if (affectWrite) {
    outbox.enqueue({ session_id: session.id, turn_no: turnNo, kind: 'affect_state', payload: affectWrite });
  }
  outbox.enqueue({
    session_id: session.id,
    turn_no: turnNo,
    kind: 'warmth_tier',
    payload: { session_id: session.id, warmth_tier: warmth.tier },
  });
  if (!aborted) {
    outbox.enqueue({
      session_id: session.id,
      turn_no: turnNo,
      kind: 'humane_memory',
      payload: {
        patient_id: sessionRow.patient_id,
        session_id: session.id,
        turn_id: turn.id,
        text: patient_text,
        at: now(),
      },
    });
  } else {
    notes.push('outbox_cancelled');
  }
  // 本地 SQLite 写入是毫秒级：回合末等它落完，只为让下一回合召回看得到本回合写入；
  // 真正后台异步留 v2 与 sleep-time 巩固一起做。
  const outboxStats = outbox.flush();
  if (outboxStats.failed) notes.push('write_failed');

  // 滚动摘要：每 8 轮更新一次（`M009` C4）；失败不影响回合
  if (turnNo % 8 === 0) {
    try {
      updateRollingSummary({ store, session_id: session.id, turn_no: turnNo });
    } catch {
      /* 摘要失败只影响 P5，不影响本回合 */
    }
  }

  // 任务卡推进：只按已落库证据与 `stop_after` 算（`M009` §4.3 规则 2/3）；失败不影响回合
  if (askSeq.length) {
    try {
      advanceFlow({ store, session_id: session.id, askSequence: askSeq, at: now() });
    } catch {
      /* 推进失败下回合重算，不回滚已提交回合 */
    }
  }

  const totalMs = now() - t0;
  return {
    ok: commit.ok,
    path: 'harness',
    pending: commit.pending ?? false,
    outbox_id: commit.outbox_id ?? null,
    turn: commit.turn ?? null,
    text,
    error_code,
    end_reason: endReason,
    aborted,
    ungrounded,
    warmth_tier: warmth.tier,
    pack_hash: pack.pack_hash,
    pack_summary: {
      version: pack.version,
      pack_hash: pack.pack_hash,
      tokens: pack.tokens,
      slots: pack.slots.map((s) => ({ id: s.id, tokens: s.tokens, chars: s.content.length })),
      result_ids: lastResultIds,
    },
    model_calls: modelCalls.map((c) => ({ ms: c.ms, finish_reason: c.finish_reason, usage: c.usage })),
    tool_calls: audits,
    tool_log: envLog,
    refills,
    budget: budget.snapshot(),
    notes,
    // 编排记录（`M011` §6.10）：四路去向与本地取数耗时，供调试台与验收读
    orchestration: {
      routes: prefetch.routes,
      failures: prefetch.failures,
      took_ms: prefetch.took_ms,
      life_pool: prefetch.lifePool,
      cache_breakpoint: pack.cache_breakpoint ?? null,
      outbox: outboxStats,
    },
    timings: {
      // 取数段：端点后本地并行的总耗时（A22 的 p95 就看这个）
      prefetch_ms: prefetch.took_ms,
      first_model_response_ms: firstResponseAt == null ? null : firstResponseAt - t0,
      total_ms: totalMs,
      wall_ms: budget.elapsedMs(),
    },
  };
}
