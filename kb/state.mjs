// 状态机的唯一写入口。
//
// 纪律（M002 §8.3 / design D9）：任何 status 变更都必须经过 transition()，
// 它在同一个事务里做两件事——改状态、写 status_log。裸 UPDATE 一律算 bug，
// 因为 status_log 一旦缺记录，事后查不出缺的是哪一次。
//
// 唯一的另一个写入口是 retireChunks()：块级状态与材料级状态分开记，
// 但同样只能从这里走。

import * as db from './db.mjs';

/** 八个标签：七个流程态 + 横向诊断态 failed。 */
export const DOC_STATUS = Object.freeze([
  'received',
  'normalized',
  'chunked',
  'indexed',
  'published',
  'superseded',
  'retired',
  'failed',
]);

/** 块级四态。 */
export const CHUNK_STATUS = Object.freeze(['active', 'superseded', 'retired', 'quarantined']);

/**
 * 允许的迁移。不在表里的迁移被拒绝——「人工不得跳步」就是靠这张表，
 * 而不是靠调用方自觉。
 */
const ALLOWED = Object.freeze({
  received: ['normalized', 'failed'],
  normalized: ['chunked', 'failed'],
  chunked: ['indexed', 'failed'],
  indexed: ['published', 'failed'],
  published: ['superseded', 'retired'],
  failed: ['received', 'normalized', 'chunked', 'indexed', 'failed'],
  retired: ['published'],
  superseded: [],
});

export class StateError extends Error {
  constructor(message, code = 'state_transition_denied', status = 409) {
    super(message);
    this.code = code;
    this.status = status;
    this.retryable = false;
  }
}

export function canTransition(from, to) {
  const list = ALLOWED[from];
  return !!list && list.includes(to);
}

/**
 * 推进一篇材料的状态。返回 {from, to}。
 *
 * @param {object} h  db 句柄
 * @param {object} p
 * @param {string} p.doc_id
 * @param {number} p.doc_version
 * @param {string} p.to        目标状态
 * @param {string} [p.actor]   'pipeline' | 'operator' | 'system'
 * @param {string} [p.reason]  失败原因或人工动作原因
 * @param {string} [p.failed_stage]
 * @param {boolean|null} [p.retryable]
 */
export function transition(h, p) {
  const { doc_id, doc_version, to, actor = 'pipeline' } = p;
  if (!DOC_STATUS.includes(to)) {
    throw new StateError(`未知状态 ${to}`);
  }
  return db.tx(h, () => {
    const cur = db.getDocument(h, doc_id, doc_version);
    if (!cur) throw new StateError(`文档不存在 ${doc_id}@${doc_version}`, 'not_found');
    const from = cur.status;
    if (from === to) {
      // 幂等：同状态重复推进不产生第二条日志，也不算错
      return { from, to, skipped: true };
    }
    if (!canTransition(from, to)) {
      throw new StateError(`不允许的迁移 ${from} → ${to}`, 'state_transition_denied');
    }
    db.setDocumentStatus(h, {
      doc_id,
      doc_version,
      status: to,
      failed_stage: to === 'failed' ? (p.failed_stage ?? cur.failed_stage ?? 'unknown') : null,
      failed_reason: to === 'failed' ? (p.reason ?? 'unknown') : null,
      retryable: to === 'failed' ? (p.retryable ?? false) : null,
    });
    db.insertStatusLog(h, {
      doc_id,
      doc_version,
      chunk_id: null,
      from_status: from,
      to_status: to,
      reason: p.reason ?? null,
      actor,
      at: Date.now(),
    });
    return { from, to, skipped: false };
  });
}

/** 块级状态，单独一批（材料级状态与块级状态不共用一个日志字段）。 */
export function transitionChunks(h, { doc_id, doc_version, to, actor = 'pipeline', reason = null }) {
  if (!CHUNK_STATUS.includes(to)) throw new StateError(`未知块状态 ${to}`);
  return db.tx(h, () => {
    const before = db.listChunks(h, doc_id, doc_version).filter((c) => c.status !== to);
    if (before.length === 0) return 0;
    db.setChunkStatus(h, { doc_id, doc_version, status: to });
    db.insertStatusLog(h, {
      doc_id,
      doc_version,
      // 单块时给出具体 id，批量时留 null；`affected` 说明这一批动了几块。
      // 一次换版可能下线上千块，逐块写日志会把 status_log 撑爆而且没人这么查。
      chunk_id: before.length === 1 ? before[0].chunk_id : null,
      from_status: [...new Set(before.map((c) => c.status))].sort().join(','),
      to_status: to,
      affected: before.length,
      reason,
      actor,
      at: Date.now(),
    });
    return before.length;
  });
}

/** 人工动作的三种：撤回 / 重新发布 / 隔离。三者都必须给原因。 */
export const MANUAL_ACTIONS = Object.freeze({
  retire: { to: 'retired', actor: 'operator' },
  publish: { to: 'published', actor: 'operator' },
  quarantine: { to: 'retired', actor: 'operator', chunkStatus: 'quarantined' },
});

export class ManualActionError extends Error {
  constructor(message, code = 'manual_action_denied', status = 400) {
    super(message);
    this.code = code;
    this.status = status;
    this.retryable = false;
  }
}

/**
 * 把同一材料的其它已发布版本整树下线（接管）。调用方负责事务边界。
 *
 * 为什么放在这里而不是 `publish.mjs`：人工 `publish` 和流水线发布都要接管，
 * 只让流水线接管的话，operator 对 v2 手发一次 publish，两版会同时 published、
 * 同一段话在检索里命中两次、引用还指向两个版本。接管是状态机的性质，不是某条流水线的。
 */
export function supersedeOlderVersions(h, { doc_id, keep_version, actor, reason }) {
  const prev = db.getPublishedVersion(h, doc_id);
  if (!prev || prev.doc_version === keep_version) return null;
  const why = reason || `被 v${keep_version} 接管`;
  transition(h, { doc_id, doc_version: prev.doc_version, to: 'superseded', actor, reason: why });
  transitionChunks(h, { doc_id, doc_version: prev.doc_version, to: 'superseded', actor, reason: why });
  return prev.doc_version;
}

/**
 * 人工动作：要原因、要写日志、要原子。
 * quarantine 特殊：材料级走 retired（不可检索），块级另标 quarantined 留证据。
 */
export function applyManualAction(h, { doc_id, doc_version, action, reason, actor = 'operator' }) {
  const spec = MANUAL_ACTIONS[action];
  if (!spec) throw new ManualActionError(`未知动作 ${action}`, 'unknown_action');
  if (!reason || !String(reason).trim()) {
    throw new ManualActionError('人工动作必须给 reason', 'reason_required');
  }
  const cur = db.getDocument(h, doc_id, doc_version);
  if (!cur) throw new ManualActionError('文档不存在', 'not_found');

  return db.tx(h, () => {
    let superseded = null;
    if (action === 'publish') {
      // 人工发布同样要接管旧版，理由见 supersedeOlderVersions
      superseded = supersedeOlderVersions(h, {
        doc_id,
        keep_version: doc_version,
        actor,
        reason: `被 v${doc_version} 人工接管`,
      });
    }
    const r = transition(h, { doc_id, doc_version, to: spec.to, actor, reason });
    if (spec.chunkStatus) {
      transitionChunks(h, { doc_id, doc_version, to: spec.chunkStatus, actor, reason });
    } else if (spec.to === 'retired') {
      // 撤回：块跟着不可检索（视图已按材料状态过滤，这里只是让块级状态与材料一致）
      transitionChunks(h, { doc_id, doc_version, to: 'retired', actor, reason });
    }
    return { ...r, superseded };
  });
}
