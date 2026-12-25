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
import { statSync } from 'node:fs';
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

// ---------------------------------------------------------------- 长期记忆常量（C3）
//
// `memory_items` 放画像之外的长期记忆（`M009` §4.7 / §7.1）。画像 L0/L1/L2 仍写 `profile_items`，
// 两者在召回时读同一个候选池，不合并表（`context-memory` design D1）。

export const MEMORY_KINDS = Object.freeze([
  'safety',
  'condition',
  'lifestyle',
  'interaction',
  'relationship',
  'open_loop',
  // 人情味三类（`M009` §5.8 / `memory-warmth`）：原话、感受、情绪信号
  'quote',
  'feeling',
  'emotion',
]);

// 敏感度默认值（`M009` §5.1）：S0 安全事实、S1 病情与生活、S2 敏感生活、S3 第三人。
// 原话与感受可能很私人，但仍按 S1 起步，需要更严时由调用方显式抬到 S2。
const SENSITIVITY_BY_KIND = Object.freeze({
  safety: 'S0',
  condition: 'S1',
  lifestyle: 'S1',
  interaction: 'S1',
  relationship: 'S1',
  open_loop: 'S1',
  quote: 'S1',
  feeling: 'S1',
  emotion: 'S1',
});

const IMPORTANCE_BY_KIND = Object.freeze({
  safety: 0.9,
  condition: 0.7,
  lifestyle: 0.5,
  interaction: 0.6,
  relationship: 0.4,
  open_loop: 0.8,
  quote: 0.5,
  feeling: 0.5,
  emotion: 0.5,
});

// 必须回读/轻确认的 kind：未确认只落 pending_confirm，不落值（`M009` §5.2）。
const CONFIRM_REQUIRED_KINDS = new Set(['safety', 'interaction']);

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

  /**
   * 关系时间线（`M009` §4.7）：只数真正聊过的会话（`turn_count > 0`）。
   * 空开空关不算一次见面；口径在 `runtime/memory.mjs` 用，SQL 只在本文件。
   */
  function sessionStats(patient_id) {
    const r = db.one(
      h,
      `SELECT COUNT(*) AS sessions, MIN(started_at) AS first_at, MAX(started_at) AS last_at
       FROM sessions WHERE patient_id = ? AND turn_count > 0`,
      patient_id
    );
    return { sessions: r?.sessions ?? 0, first_at: r?.first_at ?? null, last_at: r?.last_at ?? null };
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

  /**
   * 画像读：P7 切片与 legacy `read_profile` 共用；只读，不写。
   *
   * 默认只返回 `active` / `pending_confirm`：`superseded` 是历史，进 P7 就变成
   * 「一边更正、一边继续引用旧值」（`M009` §5.3 / §10.2 过期率必须为 0）。
   * 查历史要显式传 `statuses`。
   */
  function listProfile(patient_id, { layer = null, limit = 50, statuses = ['active', 'pending_confirm'] } = {}) {
    const where = ['patient_id = ?'];
    const args = [patient_id];
    if (layer) {
      where.push('layer = ?');
      args.push(layer);
    }
    if (Array.isArray(statuses)) {
      where.push(`status IN (${statuses.map(() => '?').join(',')})`);
      args.push(...statuses);
    }
    args.push(limit);
    const rows = db.all(
      h,
      `SELECT * FROM profile_items WHERE ${where.join(' AND ')} ORDER BY layer, key LIMIT ?`,
      ...args
    );
    return rows.map((r) => ({ ...r, needs_confirm: !!r.needs_confirm }));
  }

  // -------------------------------------------------------------- 情节巩固的会话读窗口
  //
  // 巩固只消费本会话产生的证据行（`memory-episodes`）；业务判断（收哪些、怎么映射）
  // 在 `runtime/memory.mjs`，这里只负责按 `source_session_id` 取出来。

  function listProfileBySession(session_id) {
    return db
      .all(h, 'SELECT * FROM profile_items WHERE source_session_id = ? ORDER BY layer, key', session_id)
      .map((r) => ({ ...r, needs_confirm: !!r.needs_confirm }));
  }

  function listFactsBySession(session_id) {
    return db.all(h, 'SELECT * FROM facts WHERE source_session_id = ? ORDER BY created_at, id', session_id);
  }

  function listReadingsBySession(session_id) {
    return db
      .all(h, 'SELECT * FROM readings WHERE source_session_id = ? ORDER BY measured_at, id', session_id)
      .map((r) => ({ ...r, confirmed: !!r.confirmed }));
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

  // -------------------------------------------------------------- 长期记忆（C3）

  /** 审计：写/删记忆各留一行，只记 id 与原因，不记被删内容（`M009` §5.6）。 */
  function auditMemory({ patient_id, action, ids = [], reason = null, context_hash = null, at = clock() }) {
    const id = rid('ma');
    db.run(
      h,
      `INSERT INTO memory_audit (id, patient_id, actor, action, memory_ids_json, reason, context_hash, at)
       VALUES (?,?,?,?,?,?,?,?)`,
      id,
      patient_id,
      'program',
      action,
      json(ids),
      reason,
      context_hash,
      at
    );
    return id;
  }

  function hydrateMemory(r) {
    if (!r) return null;
    return {
      ...r,
      value_json: unjson(r.value_json),
      needs_confirm: !!r.needs_confirm,
      use_count: r.use_count ?? 0,
    };
  }

  function duplicateMemoryOf(row) {
    return {
      ok: true,
      item_id: row.id,
      status: row.status,
      confidence: row.confidence,
      needs_confirm: !!row.needs_confirm,
      duplicate: true,
    };
  }

  function confirmMemoryRow(row, value_text, value_json, confidence, at) {
    db.run(
      h,
      `UPDATE memory_items SET value_text = ?, value_json = ?, confidence = ?, needs_confirm = 0,
         status = 'active', updated_at = ? WHERE id = ?`,
      value_text,
      value_json,
      confidence,
      at,
      row.id
    );
    return { ok: true, item_id: row.id, status: 'active', confidence, needs_confirm: false, duplicate: false, confirmed: true };
  }

  /**
   * 记忆写入的唯一条路（`M009` §5.2）：模型只能提议，校验与落库都在这里。
   *   - `safety` / `interaction` 未确认 → `pending_confirm` 且不落值；
   *   - 其余 kind 静默写，`confidence` 由 `source_type` 赋值（调用方传分数不用）；
   *   - 同 `(患者, kind, key)` 新值走取代链，旧值不物理删。
   */
  function writeMemoryTx(item, at) {
    const kind = item.kind;
    if (!MEMORY_KINDS.includes(kind)) {
      return fail('invalid_args', `kind 只能是 ${MEMORY_KINDS.join(' / ')}`, { reason: 'bad_kind' });
    }
    if (!item.patient_id || !item.key) {
      return fail('invalid_args', 'patient_id / kind / key 必填', { reason: 'missing_field' });
    }
    const source_type = item.source_type ?? 'patient_said';
    if (!(source_type in CONFIDENCE_BY_SOURCE)) {
      return fail('invalid_args', '未知 source_type', { reason: 'bad_source_type' });
    }
    const layer = item.layer ?? null;
    if (layer != null && !['L0', 'L1', 'L2'].includes(layer)) {
      return fail('invalid_args', 'layer 只能为空或 L0/L1/L2', { reason: 'bad_layer' });
    }

    const pending = CONFIRM_REQUIRED_KINDS.has(kind) && item.confirmed !== true;
    // 已确认的安全/偏好记忆置信度就是 1；其余按出处分档（`M009` §5.1）
    const confidence = pending ? null : (CONFIRM_REQUIRED_KINDS.has(kind) ? 1 : CONFIDENCE_BY_SOURCE[source_type]);
    const value_text = pending ? null : (item.value_text ?? null);
    const value_json = pending ? null : json(item.value_json ?? null);
    const sensitivity = item.sensitivity ?? SENSITIVITY_BY_KIND[kind];
    const importance = item.importance ?? IMPORTANCE_BY_KIND[kind];

    // 同一来源会话的同一件事重复写 → 幂等；`supersede:true` 表示「同一会话内要覆盖旧值」
    // （人情味情绪只留最强一条，见 `memory-warmth`），此时跳过幂等、走取代链。
    const byIdem = item.source_session_id && item.supersede !== true
      ? db.one(
          h,
          'SELECT * FROM memory_items WHERE source_session_id = ? AND kind = ? AND key = ?',
          item.source_session_id,
          kind,
          item.key
        )
      : null;
    if (byIdem) {
      if (!pending && byIdem.status === 'pending_confirm') {
        return confirmMemoryRow(byIdem, value_text, value_json, confidence, at);
      }
      return duplicateMemoryOf(byIdem);
    }

    const alive = db.one(
      h,
      `SELECT * FROM memory_items WHERE patient_id = ? AND kind = ? AND key = ?
         AND status IN ('active','pending_confirm')`,
      item.patient_id,
      kind,
      item.key
    );
    let supersedes_id = item.supersedes_id ?? null;
    let id = item.id ?? null;

    if (alive) {
      if (alive.status === 'pending_confirm') {
        return pending ? duplicateMemoryOf(alive) : confirmMemoryRow(alive, value_text, value_json, confidence, at);
      }
      if (alive.value_text === value_text && (alive.value_json ?? null) === value_json && alive.confidence === confidence) {
        return duplicateMemoryOf(alive);
      }
      db.run(h, "UPDATE memory_items SET valid_to = ?, status = 'superseded', updated_at = ? WHERE id = ?", at, at, alive.id);
      supersedes_id = alive.id;
    }

    id = id ?? rid('mi');
    db.run(
      h,
      `INSERT INTO memory_items (id, patient_id, kind, layer, key, value_text, value_json, confidence,
         importance, sensitivity, source_type, source_session_id, source_turn_id, valid_from,
         supersedes_id, status, needs_confirm, created_at, updated_at, half_life_days)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id,
      item.patient_id,
      kind,
      layer,
      item.key,
      value_text,
      value_json,
      confidence,
      importance,
      sensitivity,
      source_type,
      item.source_session_id ?? null,
      item.source_turn_id ?? null,
      item.valid_from ?? at,
      supersedes_id,
      pending ? 'pending_confirm' : 'active',
      pending ? 1 : 0,
      at,
      at,
      // 半衰期逐条存（`M009` §5.6）：开始为空，按 kind 默认；召回抖动时写回
      Number.isFinite(Number(item.half_life_days)) ? Number(item.half_life_days) : null
    );
    if (supersedes_id) {
      db.run(
        h,
        'INSERT INTO memory_links (from_id, to_id, relation, created_at) VALUES (?,?,?,?) ON CONFLICT DO NOTHING',
        id,
        supersedes_id,
        'supersedes',
        at
      );
    }
    auditMemory({ patient_id: item.patient_id, action: 'write', ids: [id], reason: item.reason ?? null, at });
    return {
      ok: true,
      item_id: id,
      status: pending ? 'pending_confirm' : 'active',
      confidence,
      needs_confirm: pending,
      duplicate: false,
    };
  }

  function proposeMemory(item = {}) {
    const at = clock();
    try {
      inject('memory', item);
      return db.tx(h, () => writeMemoryTx(item, at));
    } catch (e) {
      const outbox_id = enqueueOutbox({
        session_id: item.source_session_id ?? null,
        kind: 'memory_item',
        payload: item,
        error: textOf(e),
      });
      return { ok: true, pending: true, outbox_id, duplicate: false };
    }
  }

  /** 召回候选来源：默认只给活着的（`active` / `pending_confirm`），历史要显式要。 */
  function listMemoryItems(patient_id, { statuses = ['active', 'pending_confirm'], kinds = null, limit = 500 } = {}) {    const where = ['patient_id = ?'];
    const args = [patient_id];
    if (Array.isArray(statuses) && statuses.length) {
      where.push(`status IN (${statuses.map(() => '?').join(',')})`);
      args.push(...statuses);
    }
    if (Array.isArray(kinds) && kinds.length) {
      where.push(`kind IN (${kinds.map(() => '?').join(',')})`);
      args.push(...kinds);
    }
    args.push(limit);
    return db
      .all(h, `SELECT * FROM memory_items WHERE ${where.join(' AND ')} ORDER BY valid_from DESC, id LIMIT ?`, ...args)
      .map(hydrateMemory);
  }

  /** 情节记忆：巩固时写，召回时按时间倒序取。 `(患者, 会话, 类型, 标题)` 幂等。 */
  function appendMemoryEvent(event = {}) {
    const at = clock();
    const id = event.id ?? rid('me');
    const occurred_at = event.occurred_at ?? at;
    db.run(
      h,
      `INSERT INTO memory_events (id, patient_id, session_id, event_type, title, summary, details_json,
         occurred_at, source_turn_ids, importance, sensitivity, decay_at, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT DO NOTHING`,
      id,
      event.patient_id,
      event.session_id ?? null,
      event.event_type,
      event.title,
      event.summary ?? null,
      json(event.details ?? null),
      occurred_at,
      json(event.source_turn_ids ?? null),
      event.importance ?? null,
      event.sensitivity ?? null,
      event.decay_at ?? null,
      at
    );
    const row = db.one(
      h,
      'SELECT * FROM memory_events WHERE patient_id = ? AND session_id IS ? AND event_type = ? AND title = ?',
      event.patient_id,
      event.session_id ?? null,
      event.event_type,
      event.title
    );
    return { ok: true, event_id: row?.id ?? id, duplicate: row?.id !== id };
  }

  function listMemoryEvents(patient_id, { limit = 50, since = null } = {}) {
    const rows = since == null
      ? db.all(h, 'SELECT * FROM memory_events WHERE patient_id = ? ORDER BY occurred_at DESC, id LIMIT ?', patient_id, limit)
      : db.all(
          h,
          'SELECT * FROM memory_events WHERE patient_id = ? AND occurred_at >= ? ORDER BY occurred_at DESC, id LIMIT ?',
          patient_id,
          since,
          limit
        );
    return rows.map((r) => ({ ...r, details: unjson(r.details_json), source_turn_ids: unjson(r.source_turn_ids) }));
  }

  /**
   * 她的状态（`M011` §6.9 / `affect-state`）：每患者一行，两维连续量。
   * 回落由 `runtime/affect.mjs` 读时算，本文件只存「最后一次调整后的值」。
   */
  function getAffect(patient_id) {
    if (!patient_id) return null;
    return db.one(h, 'SELECT * FROM affect_state WHERE patient_id = ?', patient_id) ?? null;
  }

  function saveAffect({ patient_id, comfort, energy, turn_id = null, reason = 'affect_adjust', at = clock() } = {}) {
    if (!patient_id || !Number.isFinite(Number(comfort)) || !Number.isFinite(Number(energy))) {
      return fail('invalid_args', 'saveAffect 需要 patient_id 与数值 comfort/energy', { reason: 'missing_field' });
    }
    try {
      return db.tx(h, () => {
        db.run(
          h,
          `INSERT INTO affect_state (patient_id, comfort, energy, updated_at, last_turn_id, last_reason)
           VALUES (?,?,?,?,?,?)
           ON CONFLICT(patient_id) DO UPDATE SET
             comfort = excluded.comfort, energy = excluded.energy,
             updated_at = excluded.updated_at, last_turn_id = excluded.last_turn_id,
             last_reason = excluded.last_reason`,
          patient_id,
          Number(comfort),
          Number(energy),
          at,
          turn_id,
          reason
        );
        const audit_id = auditMemory({ patient_id, action: 'update', ids: turn_id ? [turn_id] : [], reason, at });
        return { ok: true, audit_id };
      });
    } catch (e) {
      return fail('db_error', textOf(e));
    }
  }

  /** 召回命中后回写使用记录（衰减与「用过没有」的依据）。 */
  function touchMemoryUse(ids = [], at = clock()) {
    if (!ids.length) return { ok: true, touched: 0 };
    const r = db.run(
      h,
      `UPDATE memory_items SET last_used_at = ?, use_count = use_count + 1
       WHERE id IN (${ids.map(() => '?').join(',')})`,
      at,
      ...ids
    );
    return { ok: true, touched: r.changes };
  }

  /**
   * 召回抖动的写回（`M009` §5.6 / `memory-warmth`）：
   * 每条只改 `half_life_days`（与可选的 `decay_at` 清除），幅度由 `runtime/memory.mjs`
   * 算好再传进来——本文件不认识衰减公式，也不重新算时间。
   * @param {{patient_id:string, updates:Array<{id:string, half_life_days:number, decay_at?:number|null}>,
   *          at?:number, reason?:string}} input
   */
  function setHalfLife({ patient_id, updates = [], at = clock(), reason = 'recall_jitter' } = {}) {
    if (!patient_id || !Array.isArray(updates) || !updates.length) {
      return fail('invalid_args', 'setHalfLife 需要 patient_id 与非空 updates', { reason: 'missing_field' });
    }
    try {
      return db.tx(h, () => {
        const ids = [];
        for (const u of updates) {
          if (!u?.id || !Number.isFinite(Number(u.half_life_days))) continue;
          const clearDecay = u.decay_at === null;
          db.run(
            h,
            `UPDATE memory_items SET half_life_days = ?, updated_at = ?${clearDecay ? ', decay_at = NULL' : ''}
             WHERE patient_id = ? AND id = ?`,
            Number(u.half_life_days),
            at,
            patient_id,
            u.id
          );
          ids.push(u.id);
        }
        if (!ids.length) return { ok: true, updated: 0, audit_id: null };
        const audit_id = auditMemory({ patient_id, action: 'update', ids, reason, at });
        return { ok: true, updated: ids.length, audit_id };
      });
    } catch (e) {
      return fail('db_error', textOf(e));
    }
  }

  /** 患者列表（衰减批处理用；只给 id，不碰内容）。 */
  function listPatients({ limit = 500 } = {}) {
    return db.all(h, 'SELECT id FROM patient ORDER BY id LIMIT ?', limit).map((r) => r.id);
  }

  /**
   * 衰减归档（`M009` §5.6）：只置 `decay_at`，不删行、不改 `status`；
   * 召回到此为止，历史与审计照旧。已归档的不重复写。
   */
  function archiveMemory({ patient_id, ids = [], at = clock(), reason = 'decay' } = {}) {
    if (!patient_id || !ids.length) {
      return fail('invalid_args', 'archiveMemory 需要 patient_id 与非空 ids', { reason: 'missing_field' });
    }
    try {
      return db.tx(h, () => {
        const r = db.run(
          h,
          `UPDATE memory_items SET decay_at = ?, updated_at = ?
           WHERE patient_id = ? AND id IN (${ids.map(() => '?').join(',')}) AND decay_at IS NULL`,
          at,
          at,
          patient_id,
          ...ids
        );
        const audit_id = auditMemory({ patient_id, action: 'update', ids, reason, at });
        return { ok: true, archived: r.changes, audit_id };
      });
    } catch (e) {
      return fail('db_error', textOf(e));
    }
  }

  /** 情节的预计归档时间回填（只填空值，不改已有）。 */
  function markEventDecay({ patient_id, ids = [], decay_at } = {}) {
    if (!patient_id || !ids.length || !Number.isFinite(decay_at)) {
      return fail('invalid_args', 'markEventDecay 需要 patient_id、ids 与 decay_at', { reason: 'missing_field' });
    }
    try {
      const r = db.run(
        h,
        `UPDATE memory_events SET decay_at = ?
         WHERE patient_id = ? AND id IN (${ids.map(() => '?').join(',')}) AND decay_at IS NULL`,
        decay_at,
        patient_id,
        ...ids
      );
      return { ok: true, marked: r.changes };
    } catch (e) {
      return fail('db_error', textOf(e));
    }
  }

  /** 保守合并：只写链接，不改两条证据本身（`M009` §5.6）。 */
  function linkMemoryEvents({ patient_id, from_id, to_id, relation = 'supports', at = clock() } = {}) {
    if (!patient_id || !from_id || !to_id || from_id === to_id) {
      return fail('invalid_args', 'linkMemoryEvents 需要 patient_id 与两个不同 id', { reason: 'missing_field' });
    }
    const rows = db.all(h, 'SELECT id FROM memory_events WHERE patient_id = ? AND id IN (?, ?)', patient_id, from_id, to_id);
    if (rows.length !== 2) return fail('not_found', '两个情节必须同属一个患者', { reason: 'not_found' });
    try {
      db.run(
        h,
        'INSERT INTO memory_links (from_id, to_id, relation, created_at) VALUES (?,?,?,?) ON CONFLICT DO NOTHING',
        from_id,
        to_id,
        relation,
        at
      );
      return { ok: true, link: { from_id, to_id, relation } };
    } catch (e) {
      return fail('db_error', textOf(e));
    }
  }

  /** 读出某条情节的链接（验收与页面核对用）。 */
  function listMemoryLinks(from_id) {
    return db.all(h, 'SELECT from_id, to_id, relation, created_at FROM memory_links WHERE from_id = ?', from_id);
  }

  /**
   * 派生情节清理（`M009` §5.6「派生数据要重算或标 stale」）：
   * 证据行被删后，`details_json.ref_id` 指向它的情节一并物理删除——情节无状态列，
   * 且它本身就是派生数据；保留它等于「删了记忆、情节还在」。
   */
  function purgeDerivedEvents(patient_id, ref_ids) {
    if (!ref_ids.length) return 0;
    const wanted = new Set(ref_ids);
    const rows = db.all(h, 'SELECT id, details_json FROM memory_events WHERE patient_id = ?', patient_id);
    const victim = rows
      .filter((r) => {
        const d = unjson(r.details_json);
        return d && wanted.has(d.ref_id);
      })
      .map((r) => r.id);
    if (!victim.length) return 0;
    db.run(
      h,
      `DELETE FROM memory_events WHERE patient_id = ? AND id IN (${victim.map(() => '?').join(',')})`,
      patient_id,
      ...victim
    );
    return victim.length;
  }

  /**
   * 遗忘：软删除 + 审计，不物理删（`M009` §5.6）。
   * `valid_to` 同步置为删除时刻，历史查询还能看见「什么时候失效的」，但召回与 P7 都不会再取。
   * 由这些条目派生的情节跟着删，`derived_events` 报删了几条。
   */
  function deleteMemory({ patient_id, ids = [], reason = 'patient_request' } = {}) {
    if (!patient_id || !ids.length) {
      return fail('invalid_args', 'deleteMemory 需要 patient_id 与非空 ids', { reason: 'missing_field' });
    }
    const at = clock();
    try {
      return db.tx(h, () => {
        const r = db.run(
          h,
          `UPDATE memory_items SET status = 'deleted', needs_confirm = 0, valid_to = ?, updated_at = ?
           WHERE patient_id = ? AND id IN (${ids.map(() => '?').join(',')}) AND status <> 'deleted'`,
          at,
          at,
          patient_id,
          ...ids
        );
        const derived_events = r.changes ? purgeDerivedEvents(patient_id, ids) : 0;
        const audit_id = auditMemory({ patient_id, action: 'delete', ids, reason, at });
        return { ok: true, deleted: r.changes, derived_events, audit_id };
      });
    } catch (e) {
      return fail('db_error', textOf(e));
    }
  }

  /** 画像删除：与 `deleteMemory` 同口径（软删除 + 审计 + 派生情节清理）。 */
  function deleteProfile({ patient_id, ids = [], reason = 'patient_request' } = {}) {
    if (!patient_id || !ids.length) {
      return fail('invalid_args', 'deleteProfile 需要 patient_id 与非空 ids', { reason: 'missing_field' });
    }
    const at = clock();
    try {
      return db.tx(h, () => {
        const r = db.run(
          h,
          `UPDATE profile_items SET status = 'deleted', needs_confirm = 0, valid_to = ?, updated_at = ?
           WHERE patient_id = ? AND id IN (${ids.map(() => '?').join(',')}) AND status <> 'deleted'`,
          at,
          at,
          patient_id,
          ...ids
        );
        const derived_events = r.changes ? purgeDerivedEvents(patient_id, ids) : 0;
        const audit_id = auditMemory({ patient_id, action: 'delete', ids, reason, at });
        return { ok: true, deleted: r.changes, derived_events, audit_id };
      });
    } catch (e) {
      return fail('db_error', textOf(e));
    }
  }

  /** 情节删除：派生数据物理删，审计留 id 与原因（不记标题与内容）。 */
  function deleteMemoryEvents({ patient_id, ids = [], reason = 'patient_request' } = {}) {
    if (!patient_id || !ids.length) {
      return fail('invalid_args', 'deleteMemoryEvents 需要 patient_id 与非空 ids', { reason: 'missing_field' });
    }
    const at = clock();
    try {
      return db.tx(h, () => {
        const r = db.run(
          h,
          `DELETE FROM memory_events WHERE patient_id = ? AND id IN (${ids.map(() => '?').join(',')})`,
          patient_id,
          ...ids
        );
        const audit_id = auditMemory({ patient_id, action: 'delete', ids, reason, at });
        return { ok: true, deleted: r.changes, audit_id };
      });
    } catch (e) {
      return fail('db_error', textOf(e));
    }
  }

  function listMemoryAudit(patient_id, { limit = 50 } = {}) {
    return db
      .all(h, 'SELECT * FROM memory_audit WHERE patient_id = ? ORDER BY at DESC, rowid DESC LIMIT ?', patient_id, limit)
      .map((r) => ({ ...r, memory_ids: unjson(r.memory_ids_json) ?? [] }));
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
      // 温度档位（`M009` §5.9 / `memory-warmth`）：按会话记上一档，供下一回合滞回
      warmth_tier: patch.warmth_tier !== undefined ? patch.warmth_tier : (cur?.warmth_tier ?? null),
    };
    db.run(
      h,
      `INSERT OR REPLACE INTO session_memory (session_id, rolling_summary, summary_turn_no, open_loops_json,
         decisions_json, tool_ledger_json, next_agenda, memory_snapshot_version, warmth_tier)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      session_id,
      next.rolling_summary,
      next.summary_turn_no,
      next.open_loops_json,
      next.decisions_json,
      next.tool_ledger_json,
      next.next_agenda,
      next.memory_snapshot_version,
      next.warmth_tier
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

  /**
   * 证据台账读窗口（`M009` §4.5 / C6）。
   * `before_turn_no` 给 P13 用：回合开始时只该看见「之前回合」查过的东西；
   * 行不可变，回放用同一口径重建即可（`evidence-ledger` design D4）。
   */
  function listEvidence(session_id, { before_turn_no = null, limit = 20 } = {}) {
    const rows =
      before_turn_no == null
        ? db.all(h, 'SELECT * FROM evidence_ledger WHERE session_id = ? ORDER BY at, id', session_id)
        : db.all(
            h,
            `SELECT e.*, t.turn_no FROM evidence_ledger e JOIN turns t ON t.id = e.turn_id
             WHERE e.session_id = ? AND t.turn_no < ? ORDER BY e.at, e.id`,
            session_id,
            before_turn_no
          );
    return limit > 0 ? rows.slice(-limit) : rows;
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

  /** outbox 队列的推进口（`turn-orchestration`）：成功 → landed，失败累计次数。 */
  function landOutbox(id) {
    if (!id) return { ok: false, code: 'invalid_args' };
    db.run(
      h,
      "UPDATE outbox SET status = 'landed', attempts = attempts + 1, last_error = NULL, updated_at = ? WHERE id = ?",
      clock(),
      id
    );
    return { ok: true, status: 'landed' };
  }

  /**
   * 第 `maxAttempts` 次仍失败 → `failed`（不再重试，下一回合进 `P11.unlanded_writes`）。
   * `attempts` 是本次 drain 已经试过的次数；不传就按库里已有次数 +1。
   */
  function failOutbox(id, error, attempts = null, maxAttempts = OUTBOX_MAX_ATTEMPTS) {
    if (!id) return { ok: false, code: 'invalid_args' };
    const row = db.one(h, 'SELECT attempts FROM outbox WHERE id = ?', id);
    const next = Number.isFinite(attempts) ? attempts : (row?.attempts ?? 0) + 1;
    const status = next >= maxAttempts ? 'failed' : 'pending';
    db.run(
      h,
      'UPDATE outbox SET status = ?, attempts = ?, last_error = ?, updated_at = ? WHERE id = ?',
      status,
      next,
      textOf(error),
      clock(),
      id
    );
    return { ok: true, status, attempts: next };
  }

  /** 打断取消：只删本回合还没落库的条目，已 `landed` 的不回滚。 */
  function dropOutboxTurn({ session_id = null, turn_no = null } = {}) {
    if (!session_id) return 0;
    const rows =
      turn_no == null
        ? db.all(h, "SELECT id FROM outbox WHERE session_id = ? AND status = 'pending'", session_id)
        : db.all(h, "SELECT id FROM outbox WHERE session_id = ? AND turn_no = ? AND status = 'pending'", session_id, turn_no);
    for (const r of rows) db.run(h, 'DELETE FROM outbox WHERE id = ?', r.id);
    return rows.length;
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

  // -------------------------------------------------------------- 管理后台只读（`M012` §13.3）
  //
  // 后台只读聚合的 SQL 也留在本文件（单写者约束）：`app/admin` 只调 `runtime/admin.mjs`，
  // 后者只调这里。列表一律 LIMIT/OFFSET，仪表盘一律带时间窗；不返回患者原话与 outbox 正文。

  function getPatient(id) {
    return db.one(h, 'SELECT * FROM patient WHERE id = ?', id);
  }

  /** 健康页患者库卡：文件大小、schema 版本、外键违规数（只读 PRAGMA）。 */
  function dbHealth() {
    let bytes = null;
    try {
      bytes = statSync(h.file).size;
    } catch {
      /* 文件句柄还在但取不到大小时给 null，不假装 0 */
    }
    const version = db.schemaVersion(h);
    let fk = [];
    try {
      fk = db.all(h, 'PRAGMA foreign_key_check');
    } catch {
      fk = [];
    }
    return {
      file: h.file,
      bytes,
      schema_version: version,
      latest_version: db.latestVersion(),
      fk_violations: fk.length,
      applied: db.listApplied(h),
    };
  }

  const PATIENT_SORTS = { last_session_at: 'last_session_at', talked_count: 'talked_count', patient_id: 'p.id' };

  function listPatientsDetailed({ limit = 25, offset = 0, q = null, sort = 'last_session_at', order = 'desc' } = {}) {
    const col = PATIENT_SORTS[sort] ?? PATIENT_SORTS.last_session_at;
    const dir = String(order).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const like = q ? `%${q}%` : null;
    return db.all(
      h,
      `SELECT p.id, p.name, p.birth_year, p.created_at,
              (SELECT MAX(s.started_at) FROM sessions s WHERE s.patient_id = p.id) AS last_session_at,
              (SELECT COUNT(*) FROM sessions s WHERE s.patient_id = p.id AND s.turn_count > 0) AS talked_count,
              (SELECT COUNT(*) FROM profile_items pi
                WHERE pi.patient_id = p.id AND pi.status = 'pending_confirm') AS pending_confirm,
              (SELECT COUNT(*) FROM memory_items mi
                WHERE mi.patient_id = p.id AND mi.kind = 'open_loop'
                  AND mi.status IN ('active','pending_confirm') AND mi.decay_at IS NULL) AS open_loops
         FROM patient p
        WHERE (? IS NULL OR p.id LIKE ? OR p.name LIKE ?)
        ORDER BY ${col} ${dir}, p.id
        LIMIT ? OFFSET ?`,
      like,
      like,
      like,
      limit,
      offset
    );
  }

  function countPatients({ q = null } = {}) {
    const like = q ? `%${q}%` : null;
    return db.one(h, 'SELECT COUNT(*) AS n FROM patient WHERE (? IS NULL OR id LIKE ? OR name LIKE ?)', like, like, like)?.n ?? 0;
  }

  function listConditions(patient_id) {
    return db
      .all(h, 'SELECT * FROM conditions WHERE patient_id = ? ORDER BY is_primary DESC, condition_code', patient_id)
      .map((r) => ({ ...r, is_primary: !!r.is_primary }));
  }

  /** 患者列表一次取齐病种，避免逐个患者再查一次。 */
  function listConditionsFor(ids = []) {
    if (!Array.isArray(ids) || !ids.length) return [];
    return db
      .all(
        h,
        `SELECT * FROM conditions WHERE patient_id IN (${ids.map(() => '?').join(',')})
          ORDER BY is_primary DESC, condition_code`,
        ...ids
      )
      .map((r) => ({ ...r, is_primary: !!r.is_primary }));
  }

  /** 仪表盘记忆卡：跨患者汇总，口径同 `memoryCounts`。 */
  function memoryTotals() {
    const n = (sql) => db.one(h, sql)?.n ?? 0;
    return {
      profile: n("SELECT COUNT(*) AS n FROM profile_items WHERE status IN ('active','pending_confirm')"),
      profile_pending: n("SELECT COUNT(*) AS n FROM profile_items WHERE status = 'pending_confirm'"),
      memory: n(
        "SELECT COUNT(*) AS n FROM memory_items WHERE status IN ('active','pending_confirm') AND decay_at IS NULL"
      ),
      memory_pending: n(
        "SELECT COUNT(*) AS n FROM memory_items WHERE status = 'pending_confirm' AND decay_at IS NULL"
      ),
      decayed: n('SELECT COUNT(*) AS n FROM memory_items WHERE decay_at IS NOT NULL'),
      events: n('SELECT COUNT(*) AS n FROM memory_events'),
    };
  }

  function listFacts(patient_id, { limit = 200 } = {}) {
    return db.all(h, 'SELECT * FROM facts WHERE patient_id = ? ORDER BY valid_from DESC, id LIMIT ?', patient_id, limit);
  }

  function listReadings(patient_id, { limit = 200 } = {}) {
    return db
      .all(h, 'SELECT * FROM readings WHERE patient_id = ? ORDER BY measured_at DESC, id LIMIT ?', patient_id, limit)
      .map((r) => ({ ...r, confirmed: !!r.confirmed }));
  }

  /** 记忆卡片口径（`M012` §5.1）：活跃按 `status` + `decay_at IS NULL`，沉底按 `decay_at` 非空。 */
  function memoryCounts(patient_id) {
    const n = (sql, ...args) => db.one(h, sql, ...args)?.n ?? 0;
    return {
      profile: n(
        "SELECT COUNT(*) AS n FROM profile_items WHERE patient_id = ? AND status IN ('active','pending_confirm')",
        patient_id
      ),
      profile_pending: n(
        "SELECT COUNT(*) AS n FROM profile_items WHERE patient_id = ? AND status = 'pending_confirm'",
        patient_id
      ),
      memory: n(
        "SELECT COUNT(*) AS n FROM memory_items WHERE patient_id = ? AND status IN ('active','pending_confirm') AND decay_at IS NULL",
        patient_id
      ),
      memory_pending: n(
        "SELECT COUNT(*) AS n FROM memory_items WHERE patient_id = ? AND status = 'pending_confirm' AND decay_at IS NULL",
        patient_id
      ),
      decayed: n('SELECT COUNT(*) AS n FROM memory_items WHERE patient_id = ? AND decay_at IS NOT NULL', patient_id),
      events: n('SELECT COUNT(*) AS n FROM memory_events WHERE patient_id = ?', patient_id),
      open_loops: n(
        "SELECT COUNT(*) AS n FROM memory_items WHERE patient_id = ? AND kind = 'open_loop' AND status IN ('active','pending_confirm') AND decay_at IS NULL",
        patient_id
      ),
    };
  }

  const SESSION_SORTS = { started_at: 's.started_at', ended_at: 's.ended_at', turn_count: 's.turn_count' };
  const LAST_VERDICT = '(SELECT t.verdict FROM turns t WHERE t.session_id = s.id ORDER BY t.turn_no DESC LIMIT 1)';
  const LAST_ERROR = '(SELECT t.error_code FROM turns t WHERE t.session_id = s.id ORDER BY t.turn_no DESC LIMIT 1)';

  /** 会话筛选条件：列表与计数共用一份，避免两处 where 漂移。 */
  function sessionFilter(filter = {}) {
    const w = [];
    const a = [];
    const { patient_id = null, status = null, from = null, to = null, has_turns = null, verdict = null,
      error_code = null, ended_reason = null } = filter;
    if (patient_id) {
      w.push('s.patient_id = ?');
      a.push(patient_id);
    }
    if (status) {
      w.push('s.status = ?');
      a.push(status);
    }
    if (from != null) {
      w.push('s.started_at >= ?');
      a.push(Number(from));
    }
    if (to != null) {
      w.push('s.started_at < ?');
      a.push(Number(to));
    }
    if (has_turns === true) w.push('s.turn_count > 0');
    if (has_turns === false) w.push('s.turn_count = 0');
    if (verdict) {
      w.push(`${LAST_VERDICT} = ?`);
      a.push(verdict);
    }
    if (error_code) {
      w.push(`${LAST_ERROR} = ?`);
      a.push(error_code);
    }
    if (ended_reason) {
      w.push('s.ended_reason = ?');
      a.push(ended_reason);
    }
    return { where: w.length ? `WHERE ${w.join(' AND ')}` : '', args: a };
  }

  function listSessionsFiltered({ limit = 25, offset = 0, sort = 'started_at', order = 'desc', ...filter } = {}) {
    const { where, args } = sessionFilter(filter);
    const col = SESSION_SORTS[sort] ?? SESSION_SORTS.started_at;
    const dir = String(order).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    return db.all(
      h,
      `SELECT s.id, s.patient_id, p.name AS patient_name, s.started_at, s.ended_at, s.expires_at,
              s.status, s.ended_reason, s.turn_count, s.query_privacy,
              ${LAST_VERDICT} AS last_verdict, ${LAST_ERROR} AS last_error_code
         FROM sessions s LEFT JOIN patient p ON p.id = s.patient_id
         ${where}
        ORDER BY ${col} ${dir}, s.id
        LIMIT ? OFFSET ?`,
      ...args,
      limit,
      offset
    );
  }

  function countSessionsFiltered(filter = {}) {
    const { where, args } = sessionFilter(filter);
    return db.one(h, `SELECT COUNT(*) AS n FROM sessions s ${where}`, ...args)?.n ?? 0;
  }

  function listTurnsPaged({ session_id, limit = 25, offset = 0 } = {}) {
    return db
      .all(h, 'SELECT * FROM turns WHERE session_id = ? ORDER BY turn_no LIMIT ? OFFSET ?', session_id, limit, offset)
      .map(hydrateTurn);
  }

  function countTurnsOf(session_id) {
    return db.one(h, 'SELECT COUNT(*) AS n FROM turns WHERE session_id = ?', session_id)?.n ?? 0;
  }

  function listToolCalls(turn_id) {
    return db.all(h, 'SELECT * FROM turn_tool_calls WHERE turn_id = ? ORDER BY seq', turn_id);
  }

  function getContextManifest(turn_id) {
    const r = db.one(h, 'SELECT * FROM context_manifest WHERE turn_id = ? ORDER BY at DESC LIMIT 1', turn_id);
    return r ? { ...r, dropped: unjson(r.dropped_json) } : null;
  }

  function listAllMemoryAudit({ limit = 25, offset = 0, patient_id = null } = {}) {
    const where = patient_id ? 'WHERE patient_id = ?' : '';
    const args = patient_id ? [patient_id] : [];
    return db
      .all(h, `SELECT * FROM memory_audit ${where} ORDER BY at DESC, rowid DESC LIMIT ? OFFSET ?`, ...args, limit, offset)
      .map((r) => ({ ...r, memory_ids: unjson(r.memory_ids_json) ?? [] }));
  }

  function countAllMemoryAudit({ patient_id = null } = {}) {
    const where = patient_id ? 'WHERE patient_id = ?' : '';
    const args = patient_id ? [patient_id] : [];
    return db.one(h, `SELECT COUNT(*) AS n FROM memory_audit ${where}`, ...args)?.n ?? 0;
  }

  /** outbox 列表：只给 kind 与计数，**不返回 `payload_json` 正文**（`M012` §11.1）。 */
  function listOutboxPaged({ limit = 25, offset = 0, status = null, session_id = null } = {}) {
    const w = [];
    const a = [];
    if (status) {
      w.push('status = ?');
      a.push(status);
    }
    if (session_id) {
      w.push('session_id = ?');
      a.push(session_id);
    }
    const where = w.length ? `WHERE ${w.join(' AND ')}` : '';
    return db.all(
      h,
      `SELECT id, session_id, turn_no, kind, attempts, status, last_error, created_at, updated_at
         FROM outbox ${where} ORDER BY created_at DESC, id LIMIT ? OFFSET ?`,
      ...a,
      limit,
      offset
    );
  }

  function countOutbox({ status = null, session_id = null } = {}) {
    const w = [];
    const a = [];
    if (status) {
      w.push('status = ?');
      a.push(status);
    }
    if (session_id) {
      w.push('session_id = ?');
      a.push(session_id);
    }
    const where = w.length ? `WHERE ${w.join(' AND ')}` : '';
    return db.one(h, `SELECT COUNT(*) AS n FROM outbox ${where}`, ...a)?.n ?? 0;
  }

  /** 仪表盘分母：新开会话按 `started_at`；回合按 `created_at`；两者窗口口径不同，调用方要分开标。 */
  function dashboardCounts({ from, to }) {
    const sessions = db.one(
      h,
      `SELECT COUNT(*) AS n, COUNT(DISTINCT patient_id) AS patients
         FROM sessions WHERE started_at >= ? AND started_at < ?`,
      from,
      to
    );
    const withTurns = db.one(
      h,
      'SELECT COUNT(*) AS n FROM sessions WHERE started_at >= ? AND started_at < ? AND turn_count > 0',
      from,
      to
    );
    const turns = db.one(
      h,
      `SELECT COUNT(*) AS n,
              SUM(CASE WHEN committed_at IS NOT NULL THEN 1 ELSE 0 END) AS committed,
              SUM(CASE WHEN error_code IS NOT NULL THEN 1 ELSE 0 END) AS failures,
              SUM(CASE WHEN interrupted = 1 THEN 1 ELSE 0 END) AS interrupted
         FROM turns WHERE created_at >= ? AND created_at < ?`,
      from,
      to
    );
    return {
      sessions: { new: sessions?.n ?? 0, with_turns: withTurns?.n ?? 0, patients: sessions?.patients ?? 0 },
      turns: {
        total: turns?.n ?? 0,
        committed: turns?.committed ?? 0,
        failures: turns?.failures ?? 0,
        interrupted: turns?.interrupted ?? 0,
      },
    };
  }

  function dashboardVerdicts({ from, to }) {
    return db.all(
      h,
      `SELECT verdict, COUNT(*) AS n FROM turns
        WHERE created_at >= ? AND created_at < ? AND verdict IS NOT NULL
        GROUP BY verdict ORDER BY n DESC`,
      from,
      to
    );
  }

  /** 延迟样本：只取已提交且 `latency_ms` 非空的回合；分位数在调用方算。 */
  function listTurnLatencies({ from, to, limit = 5000 } = {}) {
    return db
      .all(
        h,
        `SELECT latency_ms FROM turns
          WHERE created_at >= ? AND created_at < ? AND latency_ms IS NOT NULL AND committed_at IS NOT NULL
          ORDER BY created_at DESC LIMIT ?`,
        from,
        to,
        limit
      )
      .map((r) => r.latency_ms);
  }

  /** 检索轨迹：回合级摘要，不是每次工具调用（`M012` §8.6）。 */
  function traceFilter({ session_id = null, patient_id = null, verdict = null, has_results = null, from = null, to = null } = {}) {
    const w = ['t.retrieval_json IS NOT NULL'];
    const a = [];
    if (session_id) {
      w.push('t.session_id = ?');
      a.push(session_id);
    }
    if (patient_id) {
      w.push('s.patient_id = ?');
      a.push(patient_id);
    }
    if (verdict) {
      w.push('t.verdict = ?');
      a.push(verdict);
    }
    if (has_results === true) w.push(`INSTR(t.retrieval_json, '"result_ids":[]') = 0`);
    if (has_results === false) w.push(`INSTR(t.retrieval_json, '"result_ids":[]') > 0`);
    if (from != null) {
      w.push('t.created_at >= ?');
      a.push(Number(from));
    }
    if (to != null) {
      w.push('t.created_at < ?');
      a.push(Number(to));
    }
    return { where: `WHERE ${w.join(' AND ')}`, args: a };
  }

  function listRetrievalTraces({ limit = 25, offset = 0, ...filter } = {}) {
    const { where, args } = traceFilter(filter);
    const rows = db.all(
      h,
      `SELECT t.id, t.session_id, s.patient_id, t.turn_no, t.created_at, t.verdict, t.health, t.latency_ms,
              t.retrieval_json
         FROM turns t JOIN sessions s ON s.id = t.session_id
         ${where}
        ORDER BY t.created_at DESC, t.turn_no DESC
        LIMIT ? OFFSET ?`,
      ...args,
      limit,
      offset
    );
    return rows.map((r) => {
      const rj = unjson(r.retrieval_json) ?? {};
      const ids = Array.isArray(rj.result_ids) ? rj.result_ids : [];
      return {
        turn_id: r.id,
        session_id: r.session_id,
        patient_id: r.patient_id,
        turn_no: r.turn_no,
        at: r.created_at,
        verdict: rj.verdict ?? r.verdict ?? null,
        index_snapshot: rj.index_snapshot ?? null,
        result_count: ids.length,
        result_ids: ids,
        health: r.health,
        latency_ms: r.latency_ms,
      };
    });
  }

  function countRetrievalTraces(filter = {}) {
    const { where, args } = traceFilter(filter);
    return (
      db.one(
        h,
        `SELECT COUNT(*) AS n FROM turns t JOIN sessions s ON s.id = t.session_id ${where}`,
        ...args
      )?.n ?? 0
    );
  }

  function citationFilter({ session_id = null, patient_id = null, from = null, to = null } = {}) {
    const w = [];
    const a = [];
    if (session_id) {
      w.push('e.session_id = ?');
      a.push(session_id);
    }
    if (patient_id) {
      w.push('s.patient_id = ?');
      a.push(patient_id);
    }
    if (from != null) {
      w.push('e.at >= ?');
      a.push(Number(from));
    }
    if (to != null) {
      w.push('e.at < ?');
      a.push(Number(to));
    }
    return { where: w.length ? `WHERE ${w.join(' AND ')}` : '', args: a };
  }

  /** 引用记录：`evidence_ledger` 的读取投影；P1 没有 `chunk_id` 列，引用回指一律 not_resolvable。 */
  function listCitationRecords({ limit = 25, offset = 0, ...filter } = {}) {
    const { where, args } = citationFilter(filter);
    return db.all(
      h,
      `SELECT e.id, e.session_id, e.turn_id, e.result_id, e.verdict, e.index_snapshot, e.at,
              t.turn_no, s.patient_id
         FROM evidence_ledger e
         JOIN sessions s ON s.id = e.session_id
         LEFT JOIN turns t ON t.id = e.turn_id
         ${where}
        ORDER BY e.at DESC, e.id
        LIMIT ? OFFSET ?`,
      ...args,
      limit,
      offset
    );
  }

  function countCitationRecords(filter = {}) {
    const { where, args } = citationFilter(filter);
    return (
      db.one(h, `SELECT COUNT(*) AS n FROM evidence_ledger e JOIN sessions s ON s.id = e.session_id ${where}`, ...args)
        ?.n ?? 0
    );
  }

  return {
    db: h,
    now: clock,
    ensurePatient,
    getSession,
    sessionStats,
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
    listProfileBySession,
    listFactsBySession,
    listReadingsBySession,
    proposeMemory,
    listMemoryItems,
    appendMemoryEvent,
    listMemoryEvents,
    touchMemoryUse,
    setHalfLife,
    getAffect,
    saveAffect,
    listPatients,
    archiveMemory,
    markEventDecay,
    linkMemoryEvents,
    listMemoryLinks,
    deleteMemory,
    deleteProfile,
    deleteMemoryEvents,
    listMemoryAudit,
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
    landOutbox,
    failOutbox,
    dropOutboxTurn,
    listUnlandedWrites,
    listOutbox,
    // 管理后台只读（`M012` §13.3）
    getPatient,
    dbHealth,
    listPatientsDetailed,
    countPatients,
    listConditions,
    listConditionsFor,
    memoryTotals,
    listFacts,
    listReadings,
    memoryCounts,
    listSessionsFiltered,
    countSessionsFiltered,
    listTurnsPaged,
    countTurnsOf,
    listToolCalls,
    getContextManifest,
    listAllMemoryAudit,
    countAllMemoryAudit,
    listOutboxPaged,
    countOutbox,
    dashboardCounts,
    dashboardVerdicts,
    listTurnLatencies,
    listRetrievalTraces,
    countRetrievalTraces,
    listCitationRecords,
    countCitationRecords,
  };
}
