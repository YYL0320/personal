// 检索侧的只读模块（design D10）。
//
// M003 同进程 import 这个模块拿块，不走 HTTP——1500 块 × 1024 维的暴力余弦
// 预算只有 3ms，一次序列化就能吃掉它。
//
// 出口只有三个，全部落在 v_searchable 上。这里不导出 db 句柄、不提供
// 「关掉过滤」的参数：一旦能关，fail-closed 就只剩口号。

import * as db from './db.mjs';
import { verifyBasis } from './basis.mjs';

/** 11 项交付契约（M002 §14.1）。缺一项就是 bug，不是「调用方自己补」。 */
export const DELIVERY_FIELDS = Object.freeze([
  'chunk_id',
  'section_id',
  'doc_id',
  'doc_version',
  'title_path',
  'span',
  'basis_hash',
  'text',
  'vector',
  'tier',
  'origin',
  'authority',
  'conditions',
  'section_first_sentence',
  'adjacent_prev',
  'adjacent_next',
  'dup_of',
]);

/**
 * 每一行都过一遍基底校验：`span` 是相对基底的偏移，基底一换，偏移就指向别处。
 * 校验不过的块**照样返回**（好让调用方看见它为什么不可用），但 `usable` 是 false，
 * 引用一律不许拿 `usable:false` 的块去回溯原文——那不是「大概还能用」，是不能用。
 */
function toBlock(h, row, { model_version = null, dataDir = null } = {}) {
  const v = model_version ? db.getVector(h, row.chunk_id, model_version) : db.getLatestVector(h, row.chunk_id);
  const basis = dataDir ? verifyBasis(dataDir, row) : { ok: false, reason: 'basis_not_checked' };
  return {
    chunk_id: row.chunk_id,
    section_id: row.section_id,
    doc_id: row.doc_id,
    doc_version: row.doc_version,
    title_path: row.title_path,
    span: row.span,
    basis_hash: row.basis_hash,
    basis_ok: basis.ok,
    basis_reason: basis.ok ? null : basis.reason,
    usable: basis.ok,
    text: row.text,
    vector: v ? { model: v.model, model_version: v.model_version, dim: v.dim } : null,
    vec: v ? v.vec : null,
    tier: row.tier,
    origin: row.origin,
    authority: row.authority,
    conditions: row.conditions,
    section_first_sentence: row.section_first_sentence,
    adjacent_prev: row.adjacent_prev,
    adjacent_next: row.adjacent_next,
    dup_of: row.dup_of,
  };
}

/** 可检索块清单。`dataDir` 缺省时不校验基底，块的 `usable` 为 false 并标明原因。 */
export function listBlocks(h, { model_version = null, limit = 5000, dataDir = null } = {}) {
  return db.listSearchable(h, limit).map((r) => toBlock(h, r, { model_version, dataDir }));
}

export function getBlock(h, chunk_id, { model_version = null, dataDir = null, requireUsable = false } = {}) {
  const row = db.getSearchableChunk(h, chunk_id);
  if (!row) return null;
  const b = toBlock(h, row, { model_version, dataDir });
  return requireUsable && !b.usable ? null : b;
}

/** 可检索块数。这是「状态泄漏 0」的分母。 */
export function countBlocks(h) {
  return db.countSearchable(h);
}

/** 只给验收脚本用：确认视图之外没有第二个入口。 */
export function leakageReport(h) {
  const inView = db.countSearchable(h);
  const { outside, total } = db.countLeaks(h);
  return { inView, outside, total, leaked: total - outside - inView };
}
