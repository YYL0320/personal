// ⑦ 发布：fail-closed 门槛 + 原子接管。
//
// 门槛（design D9 / M002 §8）：块数对齐、每块有向量、状态齐，三条全过才 published。
// 少一条就整篇不发布——因为「有一块没向量」意味着检索时那一块永远排不到，
// 而用户看不到的东西不该被算作「已入库」。
//
// 接管（design D11）：新版 published 与旧版全树 superseded 必须在同一个事务里。
// 切换窗口里两版都可检索，同一段话会命中两次、引用还会指向两个不同版本。

import * as db from './db.mjs';
import * as state from './state.mjs';

/**
 * @returns {{ok:boolean, reasons:string[], detail:object}}
 */
export function gate(h, { doc_id, doc_version, model_version }) {
  const reasons = [];
  const doc = db.getDocument(h, doc_id, doc_version);
  if (!doc) return { ok: false, reasons: ['document_missing'], detail: {} };

  const sectionCount = db.countSections(h, doc_id, doc_version);
  const chunkCount = db.countChunks(h, doc_id, doc_version);
  const vectorCount = model_version ? db.countVectorsForVersion(h, doc_id, doc_version, model_version) : -1;

  if (doc.status !== 'indexed') reasons.push(`status_is_${doc.status}`);
  if (sectionCount === 0) reasons.push('no_sections');
  if (chunkCount === 0) reasons.push('no_chunks');
  if (doc.failed_stage) reasons.push('has_failure');

  // 每节至少一块：空节说明切块把某节整个丢了
  const sections = db.listSections(h, doc_id, doc_version);
  const chunks = db.listChunks(h, doc_id, doc_version);
  const perSection = new Map();
  for (const c of chunks) perSection.set(c.section_id, (perSection.get(c.section_id) ?? 0) + 1);
  const emptySections = sections.filter((s) => !perSection.get(s.section_id));
  if (emptySections.length) reasons.push(`empty_sections:${emptySections.length}`);

  if (vectorCount !== chunkCount) reasons.push(`vectors_${vectorCount}_of_${chunkCount}`);

  return {
    ok: reasons.length === 0,
    reasons,
    detail: { sectionCount, chunkCount, vectorCount, emptySections: emptySections.map((s) => s.title_path) },
  };
}

/**
 * 发布并接管。先后顺序：先把旧版下线，再让新版上线——两步在同一个事务里，
 * 任何一步抛错整个事务回滚，旧版会回到 published。
 */
export function publish(h, { doc_id, doc_version, actor = 'pipeline', reason = 'gate_passed' }) {
  return db.tx(h, () => {
    const prev = db.getPublishedVersion(h, doc_id);
    let superseded = null;
    if (prev && prev.doc_version !== doc_version) {
      state.transition(h, {
        doc_id,
        doc_version: prev.doc_version,
        to: 'superseded',
        actor,
        reason: `被 v${doc_version} 接管`,
      });
      state.transitionChunks(h, {
        doc_id,
        doc_version: prev.doc_version,
        to: 'superseded',
        actor,
        reason: `被 v${doc_version} 接管`,
      });
      superseded = prev.doc_version;
    }
    state.transition(h, { doc_id, doc_version, to: 'published', actor, reason });
    return { doc_id, doc_version, superseded };
  });
}
