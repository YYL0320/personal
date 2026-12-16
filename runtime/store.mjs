// 患者数据的唯一写者。
//
// 三条硬约束（`patient-store` 规格）：
//   1. 患者表的所有 SQL 都在本文件；业务层与工具层只调方法，不持有句柄、不拼 SQL；
//   2. 回合是一致性单位：`turns` / `facts` / `profile_items` / `readings` 同一事务；
//   3. 写失败不阻塞说话：DB 异常转 outbox 并返回 `pending:true`，重放超过 3 次标 `failed`。
//
// 门控也在这里（不是在各工具里）：L0 未回读确认只落 `pending_confirm` 且不带 value；
// L1 的 `confidence` 由本模块按 `source_type` 赋值；L2 必带 `source_session_id`。

import { createHash, randomUUID } from 'node:crypto';
import * as db from './db.mjs';

export const SESSION_TTL_MS = 30 * 60 * 1000;
export const CLOSING_HINT_MS = 28 * 60 * 1000;
export const RECENT_TURNS = 6;
export const OUTBOX_MAX_ATTEMPTS = 3;

// L1 置信度表：模型不自评分数（`M008` §5.3），只按出处分档。
export const CONFIDENCE_BY_SOURCE = Object.freeze({
  patient_said: 0.9,
  inferred: 0.6,
  document: 1,
  system: 1,
});

// 事实类 kind 决定画像层：症状/用药是病情（L1），生活是 L2。L0 只有首访剧本能写。
const LAYER_BY_KIND = Object.freeze({ symptom: 'L1', medication: 'L1', lifestyle: 'L2' });

// ---------------------------------------------------------------- 小工具

const json = (v) => (v == null ? null : JSON.stringify(v));
const unjson = (v) => (v == null ? null : JSON.parse(v));
const bool = (v) => (v == null ? null : v ? 1 : 0);
const rid = (prefix) => `${prefix}_${randomUUID()}`;
const shortHash = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
const textOf = (e) => String(e?.message ?? e);

const fail = (code, message, extra = {}) => ({
  ok: false,
  error: { code, message, retryable: false, hint: 'none', ...extra },
});

function hydrateTurn(r) {
  if (!r) return null;
  return {
    ...r,
    interrupted: !!r.interrupted,
    step_log: unjson(r.step_log) ?? [],
    retrieval: unjson(r.retrieval_json),
    usage: unjson(r.usage_json),
  };
}

// ---------------------------------------------------------------- 构造

/**
 * 打开患者库并返回 store。
 * @param {{file?:string, snapshot_dir?:string, now?:()=>number, fault?:(stage:string, payload:any)=>void}} [opts]
 */
export function openStore(opts = {}) {
  const file = opts.file ?? process.env.PATIENT_DB_PATH ?? db.DEFAULT_DB_PATH;
  const h = db.open(file, { snapshot_dir: opts.snapshot_dir });
  const store = createStore(h, opts);
  store.file = file;
  store.close = () => db.close(h);
  return store;
}

/**
 * 在已有句柄上装配 store（单测与验收用；生产走 `openStore`）。
 * `fault(stage, payload)` 是故障注入钩子，只在单测/验收里给，用来验证回滚与 outbox。
 */
export function createStore(h, { now = Date.now, fault = null } = {}) {
  const clock = typeof now === 'function' ? now : () => now;
  const inject = (stage, payload) => {
    if (fault) fault(stage, payload);
  };

  // -------------------------------------------------------------- patient

  function ensurePatient({ id = 'p_default', name = '', birth_year = null, emergency_contact = null } = {}) {
    const at = clock();
    db.run(
      h,
      `INSERT INTO patient (id, name, birth_year, emergency_contact, created_at) VALUES (?,?,?,?,?)
       ON CONFLICT (id) DO NOTHING`,
      id,
      name,
      birth_year,
      emergency_contact,
      at
    );
    return db.one(h, 'SELECT * FROM patient WHERE id = ?', id);
  }

  // -------------------------------------------------------------- session

  function getSession(id) {
    return db.one(h, 'SELECT * FROM sessions WHERE id = ?', id);
  }

  /** 启动/定时清扫：过期的未关闭会话一律 closed(abandoned)，不假装续上（`M005` S8）。 */
  function expireStaleSessions(at = clock()) {
    const r = db.run(
      h,
      `UPDATE sessions SET status = 'closed', ended_at = ?, ended_reason = 'abandoned'
       WHERE status IN ('opening','active','closing') AND expires_at <= ?`,
      at,
      at
    );
    return r.changes;
  }

  /**
   * 打开（或续上）一个 30 分钟对话单元。
   * 30 分钟内重连复用同一 session；过期先关旧再开新，不续期（`M005` D2）。
   */
  function openSession({
    patient_id = 'p_default',
    intent = null,
    trigger_reason = null,
    script_id = null,
    opener_text = null,
    query_privacy = 'derived',
  } = {}) {
    const at = clock();
    ensurePatient({ id: patient_id });
    db.run(
      h,
      `UPDATE sessions SET status = 'closed', ended_at = ?, ended_reason = 'abandoned'
       WHERE patient_id = ? AND status IN ('opening','active','closing') AND expires_at <= ?`,
      at,
      patient_id,
      at
    );
    const live = db.one(
      h,
      `SELECT * FROM sessions WHERE patient_id = ? AND status IN ('opening','active','closing') AND expires_at > ?
       ORDER BY started_at DESC LIMIT 1`,
      patient_id,
      at
    );
    if (live) {
      db.run(h, "UPDATE sessions SET status = 'active', last_activity_at = ? WHERE id = ?", at, live.id);
      return { ok: true, session: getSession(live.id), resumed: true };
    }
    const id = rid('s');
    db.run(
      h,
      `INSERT INTO sessions (id, patient_id, started_at, expires_at, last_activity_at, intent,
         trigger_reason, opener_text, script_id, status, query_privacy)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      id,
      patient_id,
      at,
      at + SESSION_TTL_MS,
      at,
      intent,
      trigger_reason,
      opener_text,
      script_id,
      'active',
      query_privacy
    );
    return { ok: true, session: getSession(id), resumed: false };
  }

  function touchSession(session_id, at = clock()) {
    db.run(h, 'UPDATE sessions SET last_activity_at = ? WHERE id = ?', at, session_id);
  }

  function closeSession({ session_id, reason = 'user_closed' }) {
    const at = clock();
    db.run(
      h,
      `UPDATE sessions SET status = 'closed', ended_at = ?, ended_reason = ?, last_activity_at = ?
       WHERE id = ? AND status <> 'closed'`,
      at,
      reason,
      at,
      session_id
    );
    return { ok: true, session: getSession(session_id) };
  }

  // -------------------------------------------------------------- turn

  function getTurn(id) {
    return hydrateTurn(db.one(h, 'SELECT * FROM turns WHERE id = ?', id));
  }

  function getTurnByNo(session_id, turn_no) {
    return hydrateTurn(db.one(h, 'SELECT * FROM turns WHERE session_id = ? AND turn_no = ?', session_id, turn_no));
  }

  function nextTurnNo(session_id) {
    const r = db.one(h, 'SELECT MAX(turn_no) AS n FROM turns WHERE session_id = ?', session_id);
    return (r?.n ?? 0) + 1;
  }

  /** 先插 turn 再开播（`M005` D8）：崩了也能看见「有回合、无结果」。 */
  function insertTurn({ session_id, turn_no = null, spoken_text = '', trace_id = null } = {}) {
    const at = clock();
    const id = rid('t');
    const no = turn_no ?? nextTurnNo(session_id);
    db.run(
      h,
      'INSERT INTO turns (id, session_id, turn_no, spoken_text, trace_id, created_at) VALUES (?,?,?,?,?,?)',
      id,
      session_id,
      no,
      spoken_text,
      trace_id,
      at
    );
    return { ok: true, turn: getTurn(id) };
  }

  /** 审计行：一次工具往返一行，按 `(turn_id, seq)` 幂等。 */
  function recordToolCall({
    turn_id,
    seq,
    actor = 'model',
    tool,
    code = 'ok',
    args_hash = null,
    ms = null,
    window = null,
    partial = null,
    cached = null,
    finish_reason = null,
    usage = null,
  }) {
    db.run(
      h,
      `INSERT INTO turn_tool_calls (turn_id, seq, actor, tool, args_hash, code, ms, window, partial,
         cached, finish_reason, usage_json, at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT DO NOTHING`,
      turn_id,
      seq,
      actor,
      tool,
      args_hash,
      code,
      ms,
      window,
      bool(partial),
      bool(cached),
      finish_reason,
      json(usage),
      clock()
    );
    return db.one(h, 'SELECT * FROM turn_tool_calls WHERE turn_id = ? AND seq = ?', turn_id, seq);
  }

  /** `step_log` 只由审计行派生，工具不许各自再写一份（`M007` §4.3 ⑥）。 */
  function deriveStepLog(turn_id) {
    return db
      .all(h, 'SELECT seq, actor, tool, code FROM turn_tool_calls WHERE turn_id = ? ORDER BY seq', turn_id)
      .map((r) => ({ seq: r.seq, actor: r.actor, tool: r.tool, code: r.code }));
  }

  function enqueueOutbox({ session_id = null, turn_no = null, kind, payload = null, error = null }) {
    const at = clock();
    const id = rid('ob');
    db.run(
      h,
      `INSERT INTO outbox (id, session_id, turn_no, kind, payload_json, attempts, status, last_error,
         created_at, updated_at)
       VALUES (?,?,?,?,?,0,'pending',?,?,?)`,
      id,
      session_id,
      turn_no,
      kind,
      json(payload),
      error,
      at,
      at
    );
    return id;
  }

  /**
   * 一事务提交一个回合：`turns` + `facts` + `profile_items` + `readings` + 审计行。
   * `(session_id, turn_no)` 冲突即返回既有行（幂等），不产生第二行。
   * 事务里任一写失败 → 整体回滚 + 入 outbox，调用方拿到 `pending:true`，回合不炸。
   */
  function commitTurn(input = {}) {
    const { session_id, turn_no } = input;
    if (!session_id || turn_no == null) return fail('invalid_args', 'commitTurn 需要 session_id 与 turn_no', { reason: 'missing_field' });

    // 已提交过 → 幂等返回；只有「先插 turn 再开播」留下的未提交行才继续收尾（M005 D8）
    const existing = getTurnByNo(session_id, turn_no);
    if (existing?.committed_at) return { ok: true, turn: existing, step_log: existing.step_log, duplicate: true };
    const pre = existing ?? null;

    const at = clock();
    const turn_id = pre?.id ?? input.turn_id ?? rid('t');
    const results = { facts: [], profile: [], readings: [] };

    try {
      db.tx(h, () => {
        const session = db.one(h, 'SELECT * FROM sessions WHERE id = ?', session_id);
        if (!session) throw new Error(`unknown session: ${session_id}`);

        inject('turn', input);
        if (!pre) {
          db.run(
            h,
            'INSERT INTO turns (id, session_id, turn_no, trace_id, created_at) VALUES (?,?,?,?,?)',
            turn_id,
            session_id,
            turn_no,
            input.trace_id ?? null,
            at
          );
        }

        for (const f of input.facts ?? []) {
          inject('facts', f);
          results.facts.push(writeFactTx(session, f, at));
        }
        for (const r of input.readings ?? []) {
          inject('readings', r);
          results.readings.push(writeReadingTx(session, r, at));
        }
        for (const p of input.profile ?? []) {
          inject('profile', p);
          results.profile.push(writeProfileTx({ patient_id: session.patient_id, ...p }, at));
        }
        for (const c of input.tool_calls ?? []) {
          inject('audit', c);
          recordToolCall({ turn_id, ...c });
        }

        const step_log = deriveStepLog(turn_id);
        db.run(
          h,
          `UPDATE turns SET spoken_text = ?, interrupted = ?, latency_ms = ?, retrieval_json = ?,
             verdict = ?, health = ?, prompt_version = ?, pack_hash = ?, error_code = ?, step_log = ?,
             trace_id = ?, usage_json = ?, committed_at = ?
           WHERE id = ?`,
          input.spoken_text ?? '',
          bool(input.interrupted) ?? 0,
          input.latency_ms ?? null,
          json(input.retrieval),
          input.verdict ?? null,
          input.health ?? null,
          input.prompt_version ?? null,
          input.pack_hash ?? null,
          input.error_code ?? null,
          json(step_log),
          input.trace_id ?? null,
          json(input.usage),
          at,
          turn_id
        );
        db.run(
          h,
          'UPDATE sessions SET turn_count = MAX(turn_count, ?), last_activity_at = ? WHERE id = ?',
          turn_no,
          at,
          session_id
        );
      });
    } catch (e) {
      const outbox_id = enqueueOutbox({
        session_id,
        turn_no,
        kind: 'commit_turn',
        payload: input,
        error: textOf(e),
      });
      return { ok: true, pending: true, outbox_id, error_code: 'db_error', message: textOf(e) };
    }

    return { ok: true, turn: getTurn(turn_id), step_log: deriveStepLog(turn_id), duplicate: false, results };
  }

  // -------------------------------------------------------------- 画像门控

  function writeFactTx(session, f, at) {
    const key = f.key ?? shortHash(f.text ?? '');
    const id = f.id ?? rid('f');
    db.run(
      h,
      `INSERT INTO facts (id, patient_id, condition_code, kind, key, text, valid_from, source_session_id, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT DO NOTHING`,
      id,
      session.patient_id,
      f.condition_code ?? null,
      f.kind,
      key,
      f.text,
      f.valid_from ?? at,
      f.source_session_id ?? session.id,
      at
    );
    const row = db.one(h, 'SELECT * FROM facts WHERE source_session_id = ? AND kind = ? AND key = ?',
      f.source_session_id ?? session.id, f.kind, key);
    return { fact_id: row.id, duplicate: row.id !== id };
  }

  function writeReadingTx(session, r, at) {
    const id = r.id ?? rid('rd');
    const measured_at = r.measured_at ?? at;
    const source_session_id = r.source_session_id ?? session.id;
    db.run(
      h,
      `INSERT INTO readings (id, patient_id, condition_code, systolic, diastolic, pulse, measured_at,
         source_session_id, confirmed, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT DO NOTHING`,
      id,
      session.patient_id,
      r.condition_code ?? null,
      r.systolic,
      r.diastolic,
      r.pulse ?? null,
      measured_at,
      source_session_id,
      bool(r.confirmed) ?? 0,
      at
    );
    const row = db.one(
      h,
      `SELECT * FROM readings WHERE source_session_id = ? AND measured_at = ? AND systolic = ? AND diastolic = ?
         AND COALESCE(pulse, -1) = ?`,
      source_session_id,
      measured_at,
      r.systolic,
      r.diastolic,
      r.pulse ?? -1
    );
    return { reading_id: row.id, needs_confirm: !row.confirmed, duplicate: row.id !== id };
  }

  /**
   * 三层门控在这里，不在工具里（`M005` S7 / `M009` §5.2）：
   *   L0 未回读确认 → status=pending_confirm 且不落 value；
   *   L1 → confidence 由 source_type 赋值并回带，模型传什么分数都不用；
   *   L2 → 缺 source_session_id 直接拒，不落无出处记录。
   */
  function writeProfileTx(item, at) {
    const layer = item.layer ?? LAYER_BY_KIND[item.kind] ?? null;
    if (!['L0', 'L1', 'L2'].includes(layer)) return fail('invalid_args', 'layer 只能是 L0/L1/L2', { reason: 'bad_layer' });
    if (!item.patient_id || !item.kind || !item.key) {
      return fail('invalid_args', 'patient_id / kind / key 必填', { reason: 'missing_field' });
    }
    const source_type = item.source_type ?? 'patient_said';
    if (!(source_type in CONFIDENCE_BY_SOURCE)) {
      return fail('invalid_args', '未知 source_type', { reason: 'bad_source_type' });
    }
    if (layer === 'L2' && !item.source_session_id) {
      return fail('invalid_args', 'L2 生活画像必须带来源会话', { reason: 'l2_source_required' });
    }

    const pending = layer === 'L0' && item.confirmed !== true;
    const confidence = layer === 'L0' ? null : CONFIDENCE_BY_SOURCE[source_type];
    const value = pending ? null : (item.value ?? null);

    // 同一 (来源会话, kind, key) 重复写 → 幂等，返回既有行
    const byIdem = item.source_session_id
      ? db.one(h, 'SELECT * FROM profile_items WHERE source_session_id = ? AND kind = ? AND key = ?',
        item.source_session_id, item.kind, item.key)
      : null;
    if (byIdem) {
      if (!pending && byIdem.status === 'pending_confirm') return confirmPending(byIdem, value, confidence, at);
      return duplicateOf(byIdem);
    }

    // 同一 (患者, 层, key) 已有一条活着的：确认、替换或不重复写
    const alive = db.one(
      h,
      `SELECT * FROM profile_items WHERE patient_id = ? AND layer = ? AND key = ?
         AND status IN ('active','pending_confirm')`,
      item.patient_id,
      layer,
      item.key
    );
    if (alive) {
      if (alive.status === 'pending_confirm') {
        return pending ? duplicateOf(alive) : confirmPending(alive, value, confidence, at);
      }
      if (alive.value === value && alive.confidence === confidence) return duplicateOf(alive);
      // 值变了：旧值标 superseded 保历史，新值 supersedes_id 指回去，不物理覆盖（M009 §5.3）
      db.run(h, "UPDATE profile_items SET valid_to = ?, status = 'superseded', updated_at = ? WHERE id = ?",
        at, at, alive.id);
      item = { ...item, supersedes_id: alive.id };
    }

    const id = item.id ?? rid('pi');
    db.run(
      h,
      `INSERT INTO profile_items (id, patient_id, layer, kind, key, value, confidence, needs_confirm, status,
         source_type, source_session_id, valid_from, supersedes_id, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id,
      item.patient_id,
      layer,
      item.kind,
      item.key,
      value,
      confidence,
      pending ? 1 : 0,
      pending ? 'pending_confirm' : 'active',
      source_type,
      item.source_session_id ?? null,
      item.valid_from ?? at,
      item.supersedes_id ?? null,
      at,
      at
    );
    return { ok: true, item_id: id, layer, confidence, needs_confirm: pending, duplicate: false };
  }

  function confirmPending(row, value, confidence, at) {
    db.run(
      h,
      `UPDATE profile_items SET value = ?, confidence = ?, needs_confirm = 0, status = 'active', updated_at = ?
       WHERE id = ?`,
      value,
      confidence,
      at,
      row.id
    );
    return { ok: true, item_id: row.id, layer: row.layer, confidence, needs_confirm: false, duplicate: false, confirmed: true };
  }

  function duplicateOf(row) {
    return {
      ok: true,
      item_id: row.id,
      layer: row.layer,
      confidence: row.confidence,
      needs_confirm: !!row.needs_confirm,
      duplicate: true,
    };
  }

  function proposeProfileItem(item = {}) {
    const at = clock();
    try {
      inject('profile', item);
      return db.tx(h, () => writeProfileTx(item, at));
    } catch (e) {
      const outbox_id = enqueueOutbox({
        session_id: item.source_session_id ?? null,
        kind: 'profile_item',
        payload: item,
        error: textOf(e),
      });
      return { ok: true, pending: true, outbox_id, duplicate: false };
    }
  }

  function recordReading(input = {}) {
    const { session_id } = input;
    const session = session_id ? db.one(h, 'SELECT * FROM sessions WHERE id = ?', session_id) : null;
    if (!session) return fail('invalid_args', 'recordReading 需要已知 session_id', { reason: 'unknown_session' });
    const at = clock();
    try {
      inject('reading', input);
      return db.tx(h, () => ({ ok: true, ...writeReadingTx(session, input, at) }));
    } catch (e) {
      const outbox_id = enqueueOutbox({
        session_id,
        kind: 'reading',
        payload: input,
        error: textOf(e),
      });
      return { ok: true, pending: true, outbox_id, duplicate: false };
    }
  }

  // -------------------------------------------------------------- 读窗口

  /** 画像读：P7 切片与 legacy `read_profile` 共用；只读，不写。 */
  function listProfile(patient_id, { layer = null, limit = 50 } = {}) {
    const rows = layer
      ? db.all(
          h,
          `SELECT * FROM profile_items WHERE patient_id = ? AND layer = ? AND status <> 'deleted'
           ORDER BY layer, key LIMIT ?`,
          patient_id,
          layer,
          limit
        )
      : db.all(
          h,
          `SELECT * FROM profile_items WHERE patient_id = ? AND status <> 'deleted'
           ORDER BY layer, key LIMIT ?`,
          patient_id,
          limit
        );
    return rows.map((r) => ({ ...r, needs_confirm: !!r.needs_confirm }));
  }

  /** 患者原话进 `sessions.transcript_json`（`turns` 只存她说的，`M005` S4）。 */
  function appendTranscript(session_id, entry) {
    const s = getSession(session_id);
    if (!s) return null;
    const list = unjson(s.transcript_json) ?? [];
    list.push(entry);
    db.run(h, 'UPDATE sessions SET transcript_json = ? WHERE id = ?', json(list), session_id);
    return list;
  }

  function getTranscript(session_id) {
    return unjson(getSession(session_id)?.transcript_json) ?? [];
  }

  /** 最近 K 轮窗口：按 `(session_id, turn_no)` 倒序取，连同工具审计一起给。 */
  // `before_turn_no` 是给回放用的：回放第 N 回合要的是「N 之前」的最近 6 轮，
  // 不是「全库最近 6 轮再过滤」——后者在 20 回合的场景里会取到第 15–20 轮，hash 必错（D6）
  function recentTurns(session_id, k = RECENT_TURNS, { before_turn_no = null } = {}) {
    const rows =
      before_turn_no == null
        ? db.all(h, 'SELECT * FROM turns WHERE session_id = ? ORDER BY turn_no DESC LIMIT ?', session_id, k)
        : db.all(h, 'SELECT * FROM turns WHERE session_id = ? AND turn_no < ? ORDER BY turn_no DESC LIMIT ?', session_id, before_turn_no, k);
    rows.reverse();
    return rows.map((t) => ({
      ...hydrateTurn(t),
      tool_calls: db.all(h, 'SELECT * FROM turn_tool_calls WHERE turn_id = ? ORDER BY seq', t.id),
    }));
  }

  // -------------------------------------------------------------- 会话记忆 / 台账

  function getSessionMemory(session_id) {
    const r = db.one(h, 'SELECT * FROM session_memory WHERE session_id = ?', session_id);
    if (!r) return null;
    return {
      ...r,
      open_loops: unjson(r.open_loops_json) ?? [],
      decisions: unjson(r.decisions_json) ?? [],
      tool_ledger: unjson(r.tool_ledger_json) ?? [],
    };
  }

  /** 8 列最小表（`M009` §7.1）：只整行写，不在这里做记忆逻辑（那是 C3）。 */
  function saveSessionMemory(session_id, patch = {}) {
    const cur = getSessionMemory(session_id);
    const next = {
      rolling_summary: patch.rolling_summary !== undefined ? patch.rolling_summary : (cur?.rolling_summary ?? null),
      summary_turn_no: patch.summary_turn_no !== undefined ? patch.summary_turn_no : (cur?.summary_turn_no ?? null),
      open_loops_json: json(patch.open_loops !== undefined ? patch.open_loops : (cur?.open_loops ?? null)),
      decisions_json: json(patch.decisions !== undefined ? patch.decisions : (cur?.decisions ?? null)),
      tool_ledger_json: json(patch.tool_ledger !== undefined ? patch.tool_ledger : (cur?.tool_ledger ?? null)),
      next_agenda: patch.next_agenda !== undefined ? patch.next_agenda : (cur?.next_agenda ?? null),
      memory_snapshot_version:
        patch.memory_snapshot_version !== undefined
          ? patch.memory_snapshot_version
          : (cur?.memory_snapshot_version ?? null),
    };
    db.run(
      h,
      `INSERT OR REPLACE INTO session_memory (session_id, rolling_summary, summary_turn_no, open_loops_json,
         decisions_json, tool_ledger_json, next_agenda, memory_snapshot_version)
       VALUES (?,?,?,?,?,?,?,?)`,
      session_id,
      next.rolling_summary,
      next.summary_turn_no,
      next.open_loops_json,
      next.decisions_json,
      next.tool_ledger_json,
      next.next_agenda,
      next.memory_snapshot_version
    );
    return { ok: true, session_memory: getSessionMemory(session_id) };
  }

  /** 证据台账只落 id 与判决，不落全文、不落分数（`M005` S9）。 */
  function appendEvidence({ session_id, turn_id, result_id, verdict = null, index_snapshot = null }) {
    const id = rid('ev');
    db.run(
      h,
      `INSERT INTO evidence_ledger (id, session_id, turn_id, result_id, verdict, index_snapshot, at)
       VALUES (?,?,?,?,?,?,?)`,
      id,
      session_id,
      turn_id,
      result_id,
      verdict,
      index_snapshot,
      clock()
    );
    return { ok: true, evidence_id: id };
  }

  function listEvidence(session_id) {
    return db.all(h, 'SELECT * FROM evidence_ledger WHERE session_id = ? ORDER BY at, id', session_id);
  }

  function appendContextManifest({ turn_id, context_hash, dropped = null }) {
    const id = rid('cm');
    db.run(
      h,
      'INSERT INTO context_manifest (id, turn_id, context_hash, dropped_json, at) VALUES (?,?,?,?,?)',
      id,
      turn_id,
      context_hash,
      json(dropped),
      clock()
    );
    return { ok: true, manifest_id: id };
  }

  // -------------------------------------------------------------- outbox

  /**
   * 重放待写条目。`handlers[kind](payload)` 由上层提供（C2 的写工具）。
   * 单条失败只累计次数：超过 3 次标 failed，不再重试、不无限循环（`M005` §5.2）。
   */
  function replayOutbox(handlers = {}) {
    const rows = db.all(h, "SELECT * FROM outbox WHERE status = 'pending' ORDER BY created_at, id");
    const out = { landed: 0, failed: 0, retried: 0, unhandled: 0 };
    for (const row of rows) {
      const fn = handlers[row.kind];
      if (typeof fn !== 'function') {
        out.unhandled++;
        continue;
      }
      try {
        fn(row.payload_json == null ? null : JSON.parse(row.payload_json));
        db.run(
          h,
          "UPDATE outbox SET status = 'landed', attempts = attempts + 1, last_error = NULL, updated_at = ? WHERE id = ?",
          clock(),
          row.id
        );
        out.landed++;
      } catch (e) {
        const attempts = row.attempts + 1;
        const status = attempts > OUTBOX_MAX_ATTEMPTS ? 'failed' : 'pending';
        db.run(
          h,
          'UPDATE outbox SET status = ?, attempts = ?, last_error = ?, updated_at = ? WHERE id = ?',
          status,
          attempts,
          textOf(e),
          clock(),
          row.id
        );
        if (status === 'failed') out.failed++;
        else out.retried++;
      }
    }
    return out;
  }

  /** 下一回合 `P11.unlanded_writes` 的来源：只给 kind 与计数，不把内容再念一遍。 */
  function listUnlandedWrites() {
    return db
      .all(
        h,
        "SELECT kind, COUNT(*) AS count FROM outbox WHERE status = 'failed' GROUP BY kind ORDER BY kind"
      )
      .map((r) => ({ kind: r.kind, count: r.count }));
  }

  function listOutbox(status = null) {
    return status
      ? db.all(h, 'SELECT * FROM outbox WHERE status = ? ORDER BY created_at, id', status)
      : db.all(h, 'SELECT * FROM outbox ORDER BY created_at, id');
  }

  return {
    db: h,
    now: clock,
    ensurePatient,
    getSession,
    openSession,
    touchSession,
    closeSession,
    expireStaleSessions,
    getTurn,
    getTurnByNo,
    nextTurnNo,
    insertTurn,
    recordToolCall,
    deriveStepLog,
    commitTurn,
    proposeProfileItem,
    recordReading,
    listProfile,
    appendTranscript,
    getTranscript,
    recentTurns,
    getSessionMemory,
    saveSessionMemory,
    appendEvidence,
    listEvidence,
    appendContextManifest,
    enqueueOutbox,
    replayOutbox,
    listUnlandedWrites,
    listOutbox,
  };
}
