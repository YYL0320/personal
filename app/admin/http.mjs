// 后台数据端点的公共件（`M012` §12.1 / §4.4）：错误类型、信封、分页与排序白名单。
//
// 形状与 P0 保持一致（顶层 `code`）：`{ok:false,error,code,request_id}`；
// 成功是 `{ok:true,data,total,page,per_page,generated_at}`。

import { randomBytes } from 'node:crypto';

export class HttpError extends Error {
  constructor(status, code, message = '', detail = null) {
    super(message || code);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export const invalidArgs = (message, field = null) =>
  new HttpError(400, 'invalid_args', message, field ? { field } : null);
export const invalidSort = (sort, allowed) =>
  new HttpError(400, 'invalid_sort', `排序字段 ${sort} 不在白名单`, { allowed });
export const notFound = (what, id = null) =>
  new HttpError(404, 'not_found', `${what} 不存在`, id ? { id } : null);
export const notReady = (message, hint = null) => new HttpError(503, 'not_ready', message, hint ? { hint } : null);
export const notImplemented = (message, change = null) =>
  new HttpError(501, 'not_implemented', message, change ? { change } : null);
export const conflict = (message) => new HttpError(409, 'conflict', message);

export const requestId = () => `req_${randomBytes(4).toString('hex')}`;

export const DEFAULT_PER_PAGE = 25;
export const MAX_PER_PAGE = 200;

/** `page` 从 1 开始；`per_page` 默认 25、上限 200；越界夹紧，不报错。 */
export function paging(query, { defaultPerPage = DEFAULT_PER_PAGE } = {}) {
  const page = Math.max(1, Math.floor(Number(query.get('page')) || 1));
  const raw = Math.floor(Number(query.get('per_page')) || defaultPerPage);
  const per_page = Math.min(MAX_PER_PAGE, Math.max(1, raw));
  return { page, per_page, offset: (page - 1) * per_page, limit: per_page };
}

/** 排序白名单：不在白名单的字段回 400 `invalid_sort`，不静默回退。 */
export function sortOf(query, allowed, fallback) {
  const sort = query.get('sort') || fallback;
  if (!allowed.includes(sort)) throw invalidSort(sort, allowed);
  const order = String(query.get('order') || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
  return { sort, order };
}

export function intParam(query, name, fallback = null) {
  const v = query.get(name);
  if (v == null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw invalidArgs(`${name} 必须是数字`, name);
  return Math.floor(n);
}

export function boolParam(query, name) {
  const v = query.get(name);
  if (v == null || v === '') return null;
  const s = String(v).toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  throw invalidArgs(`${name} 只接受 true/false`, name);
}

export function requireStore(ctx) {
  if (!ctx.store) throw notReady('患者库还没建：先跑一回合，或检查 PATIENT_DB_PATH', 'data/patient.sqlite');
  return ctx.store;
}

export function requireKb(ctx) {
  if (!ctx.kb) throw notReady('知识库模块没起来，/api/kb/* 也不可用', 'kb/index.mjs');
  return ctx.kb;
}

export function success(data, { total = null, page = 1, per_page = null, generated_at = Date.now(), extra = {} } = {}) {
  const body = { ok: true, ...extra, data };
  if (total != null) body.total = total;
  if (total != null) {
    body.page = page;
    body.per_page = per_page;
  }
  body.generated_at = generated_at;
  return body;
}
