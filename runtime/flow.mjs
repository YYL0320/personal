// 任务卡推进（`M009` §4.3 规则 2/3 / `task-flow-advance`）。
//
// 三条纪律：
//   1. **程序推进，模型不改**：`ask_no` 只由本文件根据已落库证据与 `stop_after` 决定；
//   2. **成功判定只看证据**：读数看本会话已确认的 `readings`，其余看 `facts` 的 kind；
//      配置的 `success` 文案只给人看，不参与判定；
//   3. **missing 只记在 `session_memory.decisions` 的 `flow_state` 里**（带 `missing_marks`），
//      不写 `facts`，也不制造临床情节。

const READING_ID = /^(reading|bp|blood_pressure)$/i;

/** 每一问对应哪类证据：优先 `id`，旧配置没有 `id` 时按 `question` 文本兜底。 */
export function askEvidenceKind(ask = {}) {
  const id = String(ask.id ?? '');
  if (READING_ID.test(id) || /读|血压/.test(id)) return 'reading';
  if (/medication|med/i.test(id)) return 'medication';
  if (/symptom/i.test(id)) return 'symptom';
  if (/lifestyle|life/i.test(id)) return 'lifestyle';
  const q = String(ask.question ?? '');
  if (/读|血压/.test(q)) return 'reading';
  if (/药/.test(q)) return 'medication';
  if (/症状|不舒服|头晕|胸闷|心慌/.test(q)) return 'symptom';
  if (/生活|吃|睡|运动|口味/.test(q)) return 'lifestyle';
  return null;
}

/** 本会话已满足的问答 id（证据来自 `readings` / `facts`，不信任模型自述）。 */
export function collectFilled({ store, session_id, askSequence = [] } = {}) {
  if (!store || !session_id) return [];
  const readings = store.listReadingsBySession?.(session_id) ?? [];
  const facts = store.listFactsBySession?.(session_id) ?? [];
  const hasReading = readings.some((r) => r.confirmed === 1 || r.confirmed === true);
  const factKinds = new Set(facts.map((f) => f.kind));
  const filled = [];
  for (const ask of askSequence) {
    const kind = askEvidenceKind(ask);
    if (!kind) continue;
    if (kind === 'reading' ? hasReading : factKinds.has(kind)) filled.push(String(ask.id));
  }
  return filled;
}

const EMPTY = Object.freeze({ ask_no: 1, done: false, filled: [], missing: {}, missing_marks: [] });

/** 读当前 flow 状态；没有就返回第一问。 */
export function getFlowState(store, session_id) {
  const sm = store?.getSessionMemory?.(session_id);
  const list = Array.isArray(sm?.decisions) ? sm.decisions : [];
  const state = [...list].reverse().find((d) => d?.type === 'flow_state');
  if (!state) return { ...EMPTY };
  return {
    ask_no: Math.max(1, Number(state.ask_no) || 1),
    done: Boolean(state.done),
    filled: Array.isArray(state.filled) ? state.filled : [],
    missing: state.missing && typeof state.missing === 'object' ? state.missing : {},
    missing_marks: Array.isArray(state.missing_marks) ? state.missing_marks : [],
  };
}

/**
 * 回合结束后推进一次：
 *   - 当前问的证据已满足 → `ask_no + 1`；
 *   - 没满足 → `missing[id] + 1`，到 `stop_after`（缺省 2）记一条 `missing_mark` 并进下一问；
 *   - 所有问都过完 → `done=true`，不再推进。
 * 返回推进后的状态，失败不抛（调用方兜底）。
 */
export function advanceFlow({ store, session_id, askSequence = [], at = Date.now() } = {}) {
  const state = getFlowState(store, session_id);
  if (!askSequence.length) return { ...state, advanced: false, missing_now: [] };
  if (state.done) return { ...state, advanced: false, missing_now: [] };

  const askNo = Math.min(Math.max(1, state.ask_no), askSequence.length);
  const ask = askSequence[askNo - 1];
  const filledNow = new Set(collectFilled({ store, session_id, askSequence }));
  const filled = [...new Set([...state.filled, ...filledNow])];
  const missing = { ...state.missing };
  const missing_marks = [...state.missing_marks];
  const missingNow = [];
  let next = askNo;
  let done = false;

  if (filledNow.has(String(ask.id))) {
    next = askNo + 1;
    delete missing[ask.id];
  } else {
    missing[ask.id] = (missing[ask.id] ?? 0) + 1;
    if (missing[ask.id] >= (Number(ask.stop_after) > 0 ? Number(ask.stop_after) : 2)) {
      missingNow.push(String(ask.id));
      missing_marks.push({ ask_id: String(ask.id), question: ask.question ?? null, at });
      delete missing[ask.id];
      next = askNo + 1;
    }
  }

  if (next > askSequence.length) {
    next = askSequence.length;
    done = true;
  }

  const nextState = { type: 'flow_state', ask_no: next, done, filled, missing, missing_marks, at };
  const sm = store.getSessionMemory?.(session_id);
  const decisions = (Array.isArray(sm?.decisions) ? sm.decisions : []).filter((d) => d?.type !== 'flow_state');
  store.saveSessionMemory(session_id, { decisions: [...decisions, nextState] });

  return { ask_no: next, done, filled, missing, missing_marks, advanced: true, missing_now: missingNow };
}
