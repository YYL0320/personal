// 会话（`M012` §6.2–§6.5）：列表、详情分 tab、回合分页、单回合详情、回放（dev + 本机）。
// 患者原话只在 `?tab=dialog` 返回；列表与其余 tab 不出现原话。

import { sessionDetail, sessionsList, turnDetail } from '../../../runtime/admin.mjs';
import {
  HttpError,
  invalidArgs,
  notFound,
  notImplemented,
  paging,
  requireStore,
  sortOf,
  success,
} from '../http.mjs';

const SORTS = ['started_at', 'ended_at', 'turn_count'];
const STATUSES = ['opening', 'active', 'closing', 'closed', 'aborted'];
const TABS = ['overview', 'dialog', 'turns', 'tools', 'retrieval', 'context', 'evidence', 'memory', 'outbox'];

export function list(ctx) {
  const store = requireStore(ctx);
  const { page, per_page, offset } = paging(ctx.query);
  const { sort, order } = sortOf(ctx.query, SORTS, 'started_at');
  const status = ctx.query.get('status') || null;
  if (status && !STATUSES.includes(status)) throw invalidArgs(`status 只接受 ${STATUSES.join(' / ')}`, 'status');
  const hasTurnsRaw = ctx.query.get('has_turns');
  const has_turns = hasTurnsRaw == null || hasTurnsRaw === '' ? null : ['1', 'true'].includes(hasTurnsRaw);
  const filter = {
    store,
    limit: per_page,
    offset,
    sort,
    order,
    patient_id: ctx.query.get('patient_id') || null,
    status,
    from: ctx.query.get('from') ? Number(ctx.query.get('from')) : null,
    to: ctx.query.get('to') ? Number(ctx.query.get('to')) : null,
    has_turns,
    verdict: ctx.query.get('verdict') || null,
    error_code: ctx.query.get('error_code') || null,
    ended_reason: ctx.query.get('ended_reason') || null,
  };
  const { rows, total } = sessionsList(filter);
  return success(rows, { total, page, per_page });
}

export function one(ctx, id) {
  const store = requireStore(ctx);
  const tab = ctx.query.get('tab') || 'overview';
  if (!TABS.includes(tab)) throw invalidArgs(`tab 只接受 ${TABS.join(' / ')}`, 'tab');
  const detail = sessionDetail({ store, id, tab });
  if (!detail) throw notFound('会话', id);
  return success(detail);
}

export function turns(ctx, id) {
  const store = requireStore(ctx);
  const { page, per_page, offset } = paging(ctx.query, { defaultPerPage: 50 });
  if (!store.getSession(id)) throw notFound('会话', id);
  return success(store.listTurnsPaged({ session_id: id, limit: per_page, offset }), {
    total: store.countTurnsOf(id),
    page,
    per_page,
  });
}

export function turn(ctx, id) {
  const store = requireStore(ctx);
  const detail = turnDetail({ store, id });
  if (!detail) throw notFound('回合', id);
  return success(detail);
}

/**
 * 回放（`M012` §6.4）：只在 `HARNESS_DEV=1` 且本机开放；幂等键仍是 `(session_id, turn_no)`。
 * 真正的重放逻辑复用 `app/server.mjs` 的 `harnessReplay`（经 `ctx.replay` 注入），不另写一份。
 */
export async function replay(ctx, id) {
  if (ctx.env.HARNESS_DEV !== '1') {
    throw new HttpError(403, 'harness_dev_off', '回放只在 HARNESS_DEV=1 时开放；改 .env 后重启服务');
  }
  const store = requireStore(ctx);
  if (!store.getSession(id)) throw notFound('会话', id);
  if (typeof ctx.replay !== 'function') {
    throw notImplemented('回放执行器没有挂载', 'admin-console-p2');
  }
  const body = ctx.body ?? {};
  let turn_id = body.turn_id ?? null;
  if (!turn_id && body.turn_no != null) {
    const t = store.getTurnByNo(id, Number(body.turn_no));
    if (!t) throw notFound('回合', String(body.turn_no));
    turn_id = t.id;
  }
  if (turn_id) {
    const t = store.getTurn(turn_id);
    if (!t || t.session_id !== id) throw notFound('回合', turn_id);
  }
  const out = await ctx.replay({ turn_id });
  if (out?.ok === false) {
    throw new HttpError(out.status ?? 500, out.code ?? 'replay_failed', out.error ?? out.message ?? '回放失败');
  }
  return success(out);
}
