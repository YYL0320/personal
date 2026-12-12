// ⑤ 去重与版本登记。
//
// 三层（M002 §5）：
//   ① 原件哈希  —— 同一文件传两次，数据库 UNIQUE 挡
//   ② 内容哈希  —— 同内容不同封装（BOM/CRLF/HTML 包装），UNIQUE 挡
//   ③ 块文本哈希 —— 同一段话出现在多篇材料，保留并打 dup_of，绝不删
//
// 前两层在库里，这一层只负责「查一下、给出可读的结论」，判定权在数据库。

import * as db from './db.mjs';

/**
 * 登记决策：这次提交是「新文章 / 新版 / 重复 / 没变」。
 *
 * @returns {{mode:'new'|'version'|'duplicate_file'|'duplicate_content'|'unchanged',
 *            doc_id:string, doc_version:number, existing?:object}}
 */
export function plan(h, { as_new_version_of, sha256_original, content_hash }) {
  const bySha = db.findDocumentBySha(h, sha256_original);
  if (bySha) {
    return {
      mode: 'duplicate_file',
      doc_id: bySha.doc_id,
      doc_version: bySha.doc_version,
      existing: bySha,
    };
  }

  const byContent = db.findDocumentByContentHash(h, content_hash);
  if (byContent) {
    if (as_new_version_of && byContent.doc_id === as_new_version_of) {
      return { mode: 'unchanged', doc_id: byContent.doc_id, doc_version: byContent.doc_version, existing: byContent };
    }
    return {
      mode: 'duplicate_content',
      doc_id: byContent.doc_id,
      doc_version: byContent.doc_version,
      existing: byContent,
    };
  }

  if (as_new_version_of) {
    const base = db.getDocument(h, as_new_version_of);
    if (!base) {
      return { mode: 'missing_base', doc_id: as_new_version_of, doc_version: 0 };
    }
    return { mode: 'version', doc_id: as_new_version_of, doc_version: db.maxDocVersion(h, as_new_version_of) + 1 };
  }

  return { mode: 'new', doc_id: sha256_original.slice(0, 16), doc_version: 1 };
}

/** 块级去重：同文本在别的文档里出现过就留指向，不删、不合并。 */
export function markDuplicate(h, { text_hash, doc_id }) {
  return db.findChunkByTextHash(h, text_hash, doc_id);
}

/**
 * 节级差量（design D12）：按 (title_path, text_hash) 比。
 *
 * 为什么不把 span 也算进键：段落内容没变而前面多了一段时，span 会整体平移，
 * 算进去会让后面所有节都判成「变了」，差量等于没做。内容相同就意味着节内
 * 块的相对布局相同，把旧块整体平移 delta 即可，chunk_id 也不变（它只吃
 * doc_id + title_path + text）。
 *
 * @returns {{reused: Array<{old:object, next:object, delta:number}>, changed: Array, added: Array, removed: Array}}
 */
export function diffSections(prevSections, nextSections) {
  const key = (s) => `${s.title_path.join('\u0001')}\u0000${s.text_hash}`;
  const pool = new Map();
  for (const s of prevSections) {
    const k = key(s);
    if (!pool.has(k)) pool.set(k, []);
    pool.get(k).push(s);
  }

  const reused = [];
  const added = [];
  const matchedOld = new Set();
  for (const s of nextSections) {
    const k = key(s);
    const bucket = pool.get(k);
    const old = bucket?.shift();
    if (old) {
      matchedOld.add(`${old.section_id}@${old.doc_version}`);
      reused.push({ old, next: s, delta: s.body_start - old.body_start });
    } else {
      added.push(s);
    }
  }

  const removed = prevSections.filter((s) => !matchedOld.has(`${s.section_id}@${s.doc_version}`));
  return { reused, changed: added, added, removed };
}
