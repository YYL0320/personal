// 患者（`M012` §6.1）：列表与详情，只读；不改画像、不确认待确认项（Q5）。

import { patientDetail, patientsList } from '../../../runtime/admin.mjs';
import { notFound, paging, requireStore, sortOf, success } from '../http.mjs';

const SORTS = ['last_session_at', 'talked_count', 'patient_id'];

export function list(ctx) {
  const store = requireStore(ctx);
  const { page, per_page, offset } = paging(ctx.query);
  const { sort, order } = sortOf(ctx.query, SORTS, 'last_session_at');
  const q = ctx.query.get('q') || null;
  const { rows, total } = patientsList({ store, limit: per_page, offset, q, sort, order });
  return success(rows, { total, page, per_page });
}

export function one(ctx, id) {
  const store = requireStore(ctx);
  const detail = patientDetail({ store, id });
  if (!detail) throw notFound('患者', id);
  return success(detail);
}
