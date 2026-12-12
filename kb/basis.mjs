// 唯一文本基底的落盘与校验。
//
// `char_span` 是相对归一后文本的偏移（UTF-16 code unit），所以基底必须能
// 原样取回。库里只存 content_hash，正文落在 data/base/<doc_id>/v<N>.md——
// 它在 .gitignore 里，属于可重算的派生物。

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

export function basePath(dataDir, doc_id, doc_version) {
  return join(dataDir, 'base', doc_id, `v${doc_version}.md`);
}

export function writeBase(dataDir, doc_id, doc_version, text) {
  const p = basePath(dataDir, doc_id, doc_version);
  mkdirSync(join(dataDir, 'base', doc_id), { recursive: true });
  writeFileSync(p, text, 'utf8');
  return { path: p, hash: sha256(text) };
}

export function readBase(dataDir, doc_id, doc_version) {
  const p = basePath(dataDir, doc_id, doc_version);
  if (!existsSync(p)) return null;
  const text = readFileSync(p, 'utf8');
  return { path: p, text, hash: sha256(text) };
}

/** 管线报告（告警、丢弃节、差量统计）跟基底放一起，方便运维翻。 */
export function writeReport(dataDir, doc_id, doc_version, report) {
  const p = join(dataDir, 'base', doc_id, `v${doc_version}.report.json`);
  mkdirSync(join(dataDir, 'base', doc_id), { recursive: true });
  writeFileSync(p, JSON.stringify(report, null, 2), 'utf8');
  return p;
}

export function readReport(dataDir, doc_id, doc_version) {
  const p = join(dataDir, 'base', doc_id, `v${doc_version}.report.json`);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 基底校验（task 4.7）：块引用的基底哈希与当前基底不一致时，
 * 必须判成「不可用」，而不是「大概还能用」。
 *
 * @returns {{ok:boolean, reason?:string, text?:string}}
 */
export function verifyBasis(dataDir, block) {
  if (!block?.basis_hash) return { ok: false, reason: 'missing_basis_hash' };
  const base = readBase(dataDir, block.doc_id, block.doc_version);
  if (!base) return { ok: false, reason: 'basis_missing' };
  if (base.hash !== block.basis_hash) return { ok: false, reason: 'basis_changed' };
  if (block.span && (block.span.start < 0 || block.span.end > base.text.length)) {
    return { ok: false, reason: 'span_out_of_range' };
  }
  return { ok: true, text: block.span ? base.text.slice(block.span.start, block.span.end) : base.text };
}
