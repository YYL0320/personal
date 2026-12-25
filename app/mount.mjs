// 患者端挂载层（app-mount）：把 `runtime/` 的会话、回合、harness 接到 HTTP 端点上。
//
// 三条边界，别在这里越界：
//   1. 会话生命周期 / 落库 / 判门 / 预算都在 `runtime/`，这里只装配与计时；
//   2. 一个进程只持有一个 patient-store 句柄（WAL 下多写者会互相等锁）；
//   3. 30 分钟单元不续期（`M005` D2）：到点只把当前回合说完，随后关会话。

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from '../runtime/store.mjs';
import { loadConfig } from '../runtime/config.mjs';
import { createTransport } from '../runtime/transport.mjs';
import { createToolRunner } from '../runtime/tools.mjs';
import { createKnowledgeRetriever } from '../runtime/retrieval.mjs';
import { runHarnessTurn } from '../runtime/loop.mjs';
import { consolidateSession } from '../runtime/memory.mjs';
import { createOutbox, registerPostTurnHandlers } from '../runtime/outbox.mjs';
import { one } from '../runtime/db.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const DEFAULT_PATIENT_DB = process.env.PATIENT_DB_PATH || join(ROOT, 'data', 'patient.sqlite');

const MINUTE = 60 * 1000;

/**
 * @param {{file?:string, now?:()=>number, transport?:object, kb?:object, config?:object,
 *          store?:object, log?:Function}} opts
 */
export function createMount(opts = {}) {
  const now = opts.now ?? (() => Date.now());
  const log = opts.log ?? (() => {});
  const config = opts.config ?? loadConfig();
  const transport = opts.transport ?? createTransport();
  const store = opts.store ?? openStore({ file: opts.file ?? DEFAULT_PATIENT_DB, now, snapshot_dir: opts.snapshot_dir });
  const kb = opts.kb ?? null;

  // 35 分钟硬断的残留：启动时先清扫，不假装还能续（`M005` S8）
  store.expireStaleSessions(now());

  // 回合后写入队列（`M011` §6.10.5）：一个进程一份，跨回合复用；handler 幂等
  const outbox = createOutbox({ store, now, log });
  registerPostTurnHandlers(outbox, { store, now, log });
  // 上次进程退出时残留的 pending 条目：捡回来，等下一次 flush 落库
  outbox.recover();

  let retriever = null;
  /** 检索器与其池只建一次：倒排按池缓存，每回合新建池等于把 20ms 预算烧掉。 */
  function getRetriever() {
    if (retriever) return retriever;
    if (!kb) return null;
    const r = kb.retrieval();
    retriever = createKnowledgeRetriever({
      queryImpl: r.search,
      poolFactory: () => r.pool,
      condition: [config.condition.code],
      dataDir: kb.info().dataDir,
      now,
    });
    return retriever;
  }

  const minutesOf = (session) => (now() - session.started_at) / MINUTE;

  /** 会话结束时的记忆巩固（`M009` §5.6）：失败只记日志，不改变关闭结果。 */
  function consolidate(session_id) {
    try {
      const r = consolidateSession({ store, session_id, now });
      log('consolidate', { session_id, written: r?.written ?? null });
      return r;
    } catch (e) {
      log('consolidate_error', { session_id, message: e?.message ?? String(e) });
      return { ok: false };
    }
  }

  /** 新单元的第一句：先看上一单元留下的议程，没有就交给前端的默认问候。 */
  function openerFor(patient_id, session_id) {
    const prev = one(
      store.db,
      `SELECT s.next_agenda AS agenda, m.next_agenda AS memory_agenda
         FROM sessions s LEFT JOIN session_memory m ON m.session_id = s.id
        WHERE s.patient_id = ? AND s.id <> ?
        ORDER BY s.started_at DESC LIMIT 1`,
      patient_id,
      session_id
    );
    const agenda = prev?.memory_agenda || prev?.agenda || null;
    return agenda ? `上次我们说到：${agenda}` : null;
  }

  function lastSpoken(session_id) {
    const lastTurn = store.recentTurns(session_id, 1)[0];
    return lastTurn?.spoken_text?.trim() || null;
  }

  /**
   * 打开或续接一个 30 分钟单元。
   * @returns {{session_id:string, patient_id:string, resumed:boolean, opener:string|null,
   *            recent:Array, minutes_left:number, closing:boolean, started_at:number}}
   */
  function openForPatient(patient_id = 'p_default') {
    const { session, resumed } = store.openSession({ patient_id, intent: 'followup' });
    const minutes = minutesOf(session);
    const transcript = store.getTranscript(session.id);
    const recent = store.recentTurns(session.id, 6).map((t) => ({
      turn_no: t.turn_no,
      patient_text: t.patient_text ?? transcript.find((x) => x.turn_no === t.turn_no)?.patient_text ?? null,
      spoken_text: t.spoken_text ?? '',
    }));
    return {
      session_id: session.id,
      patient_id,
      resumed,
      opener: resumed ? lastSpoken(session.id) : openerFor(patient_id, session.id),
      recent,
      minutes_left: Math.max(0, Math.round((session.expires_at - now()) / MINUTE)),
      closing: minutes >= 28,
      started_at: session.started_at,
    };
  }

  /**
   * 跑一个患者回合。返回形状只带前端需要的东西，审计留在库里。
   * @param {{session_id:string, patient_text:string, is_active?:()=>boolean}} input
   */
  async function runTurn({ session_id, patient_text, is_active } = {}) {
    const session = store.getSession(session_id);
    if (!session) return { ok: false, code: 'session_missing', status: 404 };
    if (session.status === 'closed') return { ok: false, code: 'session_closed', status: 409 };

    const minutes = minutesOf(session);
    // 35 分钟是硬断：超过就不再接这一句（30–35 之间的这一回合允许说完）
    if (minutes >= 35) {
      consolidate(session_id);
      store.closeSession({ session_id, reason: 'timeout' });
      return { ok: false, code: 'session_closed', status: 409 };
    }

    const windowName = minutes >= 28 ? 'W_CLOSING' : 'W_BASE';
    const ret = getRetriever();
    const tools = createToolRunner({
      store,
      session_id,
      patient_id: session.patient_id,
      retrieve: ret ? (q, o) => ret.retrieve(q, o) : null,
      now,
    });

    let out;
    try {
      out = await runHarnessTurn({
        store,
        transport,
        tools,
        session,
        config,
        patient_text,
        intent: 'followup',
        window: windowName,
        minutes: Math.min(30, Math.max(0, minutes)),
        now,
        is_active,
        log,
        outbox,
      });
    } catch (e) {
      log('mount_error', { message: e?.message ?? String(e) });
      return { ok: false, code: 'turn_failed', status: 500, error: String(e?.message ?? e) };
    }

    store.touchSession(session_id, now());
    const ended = minutes >= 30;
    if (ended) {
      consolidate(session_id);
      store.closeSession({ session_id, reason: 'timeout' });
    }
    const after = store.getSession(session_id);

    return {
      ok: Boolean(out.ok),
      text: out.text ?? '',
      error_code: out.error_code ?? null,
      turn_no: out.turn?.turn_no ?? null,
      // 温度档位（`M009` §5.9）：前端每句 TTS 都带同一档，同一回合不漂移
      warmth_tier: out.warmth_tier ?? null,
      aborted: Boolean(out.aborted),
      pending: Boolean(out.pending),
      ended,
      closing: minutes >= 28,
      session: {
        id: session_id,
        status: after?.status ?? session.status,
        minutes_left: after ? Math.max(0, Math.round((after.expires_at - now()) / MINUTE)) : 0,
      },
      timings: out.timings ?? null,
      budget: out.budget ?? null,
      notes: out.notes ?? [],
      // 编排记录（`M011` §6.10）：路由 / 取数耗时 / 素材池 / outbox 统计
      orchestration: out.orchestration ?? null,
    };
  }

  function closeSession({ session_id, reason = 'user_closed' } = {}) {
    if (!session_id) return { ok: false, code: 'invalid_args' };
    // 关会话前把待写条目落完，再做记忆巩固（顺序敏感：巩固读的是已落库证据）
    outbox.flush();
    consolidate(session_id);
    return store.closeSession({ session_id, reason });
  }

  /**
   * 打断取消（`M011` §6.10.4）：只丢该回合尚未提交的 outbox 条目，已落库的保持幂等。
   */
  function cancelTurn({ session_id, turn_no = null } = {}) {
    if (!session_id) return { ok: false, code: 'invalid_args', status: 400 };
    const dropped = outbox.cancelTurn({ session_id, turn_no });
    log('cancel_turn', { session_id, turn_no, dropped });
    return { ok: true, dropped };
  }

  return {
    store,
    config,
    transport,
    outbox,
    openForPatient,
    runTurn,
    closeSession,
    cancelTurn,
    flushOutbox: () => outbox.flush(),
    close: () => store.close?.(),
  };
}
