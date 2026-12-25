// 知识库只读门面（`M012` §13.4）。
//
// 三条边界：
//   1. 只读：复用 `kb/db.mjs` 的读函数与 `ingest.*` 的查询，不新增写 SQL；
//   2. 不把裸库句柄交给 `app/admin`：`createKb()` 里装配，外面只拿到方法；
//   3. 历史 `evidence_ledger` 没有 `chunk_id`（P3 才加列），引用回指一律 `not_resolvable`，
//      不拿 `result_id` 硬解——跨查询的 `result_id` 不唯一。

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as db from './db.mjs';
import * as ingest from './ingest.mjs';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * @param {{h:object, ctx:object, retrieval:Function}} opts
 *   `retrieval` 是 `createKb()` 的惰性检索入口；知识库没起时调用方不会建门面。
 */
export function createKbAdmin({ h, ctx, retrieval }) {
  const modelVersion = () => {
    try {
      return ingest.modelVersionOf(h, ctx.config.model);
    } catch {
      return null;
    }
  };

  function listDocs() {
    return ingest.listDocs(h).map((d) => ({
      ...d,
      resumable: ingest.isResumable(h, ctx, db.getDocument(h, d.doc_id, d.doc_version)),
    }));
  }

  function docDetail(doc_id, doc_version = null) {
    return ingest.docDetail(ctx, doc_id, doc_version == null ? null : Number(doc_version));
  }

  function listDocVersions(doc_id) {
    return db.listDocumentVersions(h, doc_id);
  }

  function listStatusLog(doc_id, doc_version, { limit = 100 } = {}) {
    return db.listStatusLog(h, doc_id, doc_version).slice(-limit).reverse();
  }

  /** 块分页只给元数据 + 字数，不把正文塞进列表（`M012` §8.2）。 */
  function listChunksPaged(doc_id, doc_version, { limit = 25, offset = 0, withText = false } = {}) {
    const all = db.listChunks(h, doc_id, doc_version);
    return {
      total: all.length,
      rows: all.slice(offset, offset + limit).map((c) => ({
        chunk_id: c.chunk_id,
        seq: c.seq,
        section_id: c.section_id,
        status: c.status,
        chars: typeof c.text === 'string' ? c.text.length : 0,
        text_hash: c.text_hash,
        ...(withText ? { text: c.text } : {}),
      })),
    };
  }

  /** 当前索引代：池快照 / 向量代 / 词典版本 / 配置校准状态 / 池大小与可用块。 */
  function currentIndexGeneration() {
    const r = retrieval();
    const cfg = r.config;
    const embed = readEmbedConfig();
    return {
      index_snapshot: r.pool?.snapshot ?? null,
      model: ctx.config.model,
      model_version: modelVersion(),
      lexicon_version: r.lexicon?.version ?? null,
      pool_size: r.pool?.size ?? 0,
      usable: r.pool?.usableCount ?? 0,
      retrieval_config: cfg
        ? { path: cfg.path, calibrated: cfg.fullyCalibrated(), uncalibrated: cfg.uncalibrated() }
        : null,
      embed,
      schema_version: null,
    };
  }

  function readEmbedConfig() {
    try {
      const p = join(here, 'embed', 'config.json');
      if (!existsSync(p)) return null;
      const j = JSON.parse(readFileSync(p, 'utf8'));
      return { provider: j.provider ?? null, model: j.model ?? null, dim: j.dim ?? null, batch: j.batch ?? null, measured: j.measured ?? null };
    } catch {
      return null;
    }
  }

  /** 摄入作业：没有 jobs 表，作业就是 `documents.status` + `status_log` 的投影（§8.5）。 */
  function listIngestJobs() {    return listDocs().map((d) => {
      const log = db.listStatusLog(h, d.doc_id, d.doc_version);
      const last = log[log.length - 1] ?? null;
      return {
        job_id: `${d.doc_id}@${d.doc_version}`,
        doc_id: d.doc_id,
        doc_version: d.doc_version,
        title: d.title,
        status: d.status,
        failed_stage: d.failed_stage,
        failed_reason: d.failed_reason,
        resumable: d.resumable,
        last_change: last,
        started_at: log[0]?.at ?? null,
        updated_at: last?.at ?? null,
      };
    });
  }

  /** 引用回指：P1 没有 `chunk_id` 列，一律 `not_resolvable`，不伪造解析结果（A23）。 */
  function resolveCitation(record) {
    return {
      ledger_id: record?.id ?? null,
      result_id: record?.result_id ?? null,
      chunk_id: null,
      resolve: 'not_resolvable',
      check: 'unknown',
      reason: 'evidence_ledger 尚无 chunk_id 列（chunk 回指属 admin-console-p3）',
    };
  }

  /** 状态日志（审计页 kb 源）：全库按时间倒序，文档数不多，逐篇取再合并。 */
  function listAudit({ limit = 25, offset = 0 } = {}) {
    const rows = [];
    for (const d of db.listDocuments(h)) {
      for (const log of db.listStatusLog(h, d.doc_id, d.doc_version)) {
        rows.push({ ...log, doc_id: d.doc_id, doc_version: d.doc_version, title: d.title });
      }
    }
    rows.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
    return { rows: rows.slice(offset, offset + limit), total: rows.length };
  }

  return {
    listDocs,
    docDetail,
    listDocVersions,
    listStatusLog,
    listChunksPaged,
    currentIndexGeneration,
    listIngestJobs,
    listAudit,
    resolveCitation,
    modelVersion,
  };
}
