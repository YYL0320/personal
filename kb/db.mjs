// 数据库薄包装：全部 SQL 都在这个文件里，出了 kb/ 看不到 DatabaseSync。
//
// 换引擎（比如 better-sqlite3 / libsql）只改这一个文件，其余模块只认这里导出的函数。
// 约定：所有写入函数的参数顺序固定、命名固定，调用方不拼 SQL、不带 WHERE 片段。

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// ---------------------------------------------------------------- schema

const DDL = `
CREATE TABLE IF NOT EXISTS documents (
  doc_id          TEXT    NOT NULL,
  doc_version     INTEGER NOT NULL,
  sha256_original TEXT    NOT NULL,
  content_hash    TEXT    NOT NULL,
  title           TEXT    NOT NULL,
  kind            TEXT    NOT NULL CHECK (kind IN ('md','html')),
  source_path     TEXT    NOT NULL,
  tier            TEXT    NOT NULL CHECK (tier IN ('base','supplement')),
  origin          TEXT    NOT NULL CHECK (origin IN ('external','internal')),
  -- authority 的取值域归 M003 定义，故意不写 CHECK：跨模块加一档不该变成一次数据迁移
  authority       TEXT    NOT NULL,
  conditions      TEXT    NOT NULL,
  status          TEXT    NOT NULL CHECK (status IN
                    ('received','normalized','chunked','indexed','published','superseded','retired','failed')),
  failed_stage    TEXT,
  failed_reason   TEXT,
  retryable       INTEGER,
  created_at      INTEGER NOT NULL,
  registered_at   INTEGER NOT NULL,
  PRIMARY KEY (doc_id, doc_version),
  UNIQUE (sha256_original),
  UNIQUE (content_hash)
);

CREATE TABLE IF NOT EXISTS sections (
  section_id      TEXT    NOT NULL,
  doc_version     INTEGER NOT NULL,
  doc_id          TEXT    NOT NULL,
  title_path      TEXT    NOT NULL,
  declared_level  INTEGER NOT NULL,
  effective_level INTEGER NOT NULL,
  span_start      INTEGER NOT NULL,
  span_end        INTEGER NOT NULL,
  body_start      INTEGER NOT NULL,
  text_hash       TEXT    NOT NULL,
  seq             INTEGER NOT NULL,
  PRIMARY KEY (section_id, doc_version),
  FOREIGN KEY (doc_id, doc_version) REFERENCES documents (doc_id, doc_version)
);

CREATE TABLE IF NOT EXISTS chunks (
  chunk_id                TEXT    NOT NULL,
  doc_version             INTEGER NOT NULL,
  section_id              TEXT    NOT NULL,
  doc_id                  TEXT    NOT NULL,
  seq                     INTEGER NOT NULL,
  span_start              INTEGER NOT NULL,
  span_end                INTEGER NOT NULL,
  overlap_prefix_len      INTEGER NOT NULL,
  text                    TEXT    NOT NULL,
  text_hash               TEXT    NOT NULL,
  adjacent_prev           TEXT,
  adjacent_next           TEXT,
  dup_of                  TEXT,
  section_first_sentence  TEXT    NOT NULL,
  status                  TEXT    NOT NULL CHECK (status IN ('active','superseded','retired','quarantined')),
  PRIMARY KEY (chunk_id, doc_version),
  FOREIGN KEY (doc_id, doc_version) REFERENCES documents (doc_id, doc_version),
  FOREIGN KEY (section_id, doc_version) REFERENCES sections (section_id, doc_version)
);

CREATE TABLE IF NOT EXISTS vectors (
  chunk_id      TEXT    NOT NULL,
  model_version TEXT    NOT NULL,
  model         TEXT    NOT NULL,
  dim           INTEGER NOT NULL,
  vec           BLOB    NOT NULL,
  PRIMARY KEY (chunk_id, model_version)
);

CREATE TABLE IF NOT EXISTS probe_baseline (
  model          TEXT    PRIMARY KEY,
  dim            INTEGER NOT NULL,
  registered_at  INTEGER NOT NULL,
  probe_set_hash TEXT    NOT NULL,
  vecs           TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS status_log (
  log_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id      TEXT    NOT NULL,
  doc_version INTEGER NOT NULL,
  chunk_id    TEXT,
  from_status TEXT    NOT NULL,
  to_status   TEXT    NOT NULL,
  affected    INTEGER NOT NULL DEFAULT 1,
  reason      TEXT,
  actor       TEXT    NOT NULL,
  at          INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sections_doc ON sections (doc_id, doc_version, seq);
CREATE INDEX IF NOT EXISTS idx_chunks_doc   ON chunks (doc_id, doc_version, seq);
CREATE INDEX IF NOT EXISTS idx_chunks_sec   ON chunks (section_id, doc_version, seq);
CREATE INDEX IF NOT EXISTS idx_chunks_hash  ON chunks (text_hash);
CREATE INDEX IF NOT EXISTS idx_log_doc      ON status_log (doc_id, doc_version, log_id);

CREATE VIEW IF NOT EXISTS v_searchable AS
SELECT c.chunk_id, c.doc_id, c.doc_version, c.section_id, c.seq,
       c.span_start, c.span_end, c.overlap_prefix_len, c.text, c.text_hash,
       c.adjacent_prev, c.adjacent_next, c.dup_of, c.section_first_sentence,
       s.title_path, s.span_start AS section_start, s.span_end AS section_end,
       d.title AS doc_title, d.tier, d.origin, d.authority, d.conditions,
       d.content_hash AS basis_hash
FROM chunks c
JOIN documents d ON d.doc_id = c.doc_id AND d.doc_version = c.doc_version
JOIN sections  s ON s.section_id = c.section_id AND s.doc_version = c.doc_version
WHERE d.status = 'published' AND c.status = 'active';
`;

// ---------------------------------------------------------------- handle

/**
 * 打开（必要时建库）并返回句柄。所有函数都接受这个句柄。
 * @param {string} file - sqlite 文件路径，或 ':memory:'
 */
export function open(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA journal_mode = WAL');
  raw.exec('PRAGMA foreign_keys = ON');
  raw.exec(DDL);
  return { raw, file, stmt: new Map(), depth: 0 };
}

export function close(h) {
  h.stmt.clear();
  h.raw.close();
}

function prep(h, sql) {
  let s = h.stmt.get(sql);
  if (!s) {
    s = h.raw.prepare(sql);
    h.stmt.set(sql, s);
  }
  return s;
}

const one = (h, sql, ...args) => prep(h, sql).get(...args) ?? null;
const all = (h, sql, ...args) => prep(h, sql).all(...args);
const run = (h, sql, ...args) => prep(h, sql).run(...args);

/**
 * 事务：fn 抛错就整体回滚。同步执行，不接受 async fn——
 * 异步事务会让「每段一个事务」在 await 处断开，等于没有事务。
 *
 * 可嵌套：内层直接在外层事务里跑。publish 的「新版发布 + 旧版下线」
 * 必须是一个事务，而它内部要调 state.transition（它也开事务），
 * 没有这一条就只能把逻辑摊平到一层，摊平之后没人能保证还在一起。
 */
export function tx(h, fn) {
  if (h.depth) return fn();
  h.raw.exec('BEGIN IMMEDIATE');
  h.depth = 1;
  try {
    const r = fn();
    h.raw.exec('COMMIT');
    return r;
  } catch (e) {
    try {
      h.raw.exec('ROLLBACK');
    } catch {
      /* 已回滚 */
    }
    throw e;
  } finally {
    h.depth = 0;
  }
}

// ---------------------------------------------------------------- documents

const DOC_COLS = `doc_id, doc_version, sha256_original, content_hash, title, kind, source_path,
  tier, origin, authority, conditions, status, failed_stage, failed_reason, retryable,
  created_at, registered_at`;

export function insertDocument(h, d) {
  run(
    h,
    `INSERT INTO documents (${DOC_COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    d.doc_id,
    d.doc_version,
    d.sha256_original,
    d.content_hash,
    d.title,
    d.kind,
    d.source_path,
    d.tier,
    d.origin,
    d.authority,
    JSON.stringify(d.conditions ?? []),
    d.status,
    null,
    null,
    null,
    d.created_at,
    d.registered_at
  );
}

export function getDocument(h, doc_id, doc_version) {
  const r =
    doc_version == null
      ? one(h, `SELECT ${DOC_COLS} FROM documents WHERE doc_id = ? ORDER BY doc_version DESC LIMIT 1`, doc_id)
      : one(h, `SELECT ${DOC_COLS} FROM documents WHERE doc_id = ? AND doc_version = ?`, doc_id, doc_version);
  return r ? hydrateDocument(r) : null;
}

function hydrateDocument(r) {
  return { ...r, conditions: JSON.parse(r.conditions || '[]'), retryable: r.retryable == null ? null : !!r.retryable };
}

export function findDocumentBySha(h, sha) {
  const r = one(h, `SELECT ${DOC_COLS} FROM documents WHERE sha256_original = ?`, sha);
  return r ? hydrateDocument(r) : null;
}

export function findDocumentByContentHash(h, hash) {
  const r = one(h, `SELECT ${DOC_COLS} FROM documents WHERE content_hash = ?`, hash);
  return r ? hydrateDocument(r) : null;
}

export function listDocuments(h) {
  return all(h, `SELECT ${DOC_COLS} FROM documents ORDER BY created_at DESC, doc_id, doc_version`).map(hydrateDocument);
}

export function listDocumentVersions(h, doc_id) {
  return all(h, `SELECT ${DOC_COLS} FROM documents WHERE doc_id = ? ORDER BY doc_version`, doc_id).map(
    hydrateDocument
  );
}

export function maxDocVersion(h, doc_id) {
  const r = one(h, `SELECT MAX(doc_version) AS v FROM documents WHERE doc_id = ?`, doc_id);
  return r?.v ?? 0;
}

/** 当前处于 published 的那个版本（一篇文章最多一个）。 */
export function getPublishedVersion(h, doc_id) {
  const r = one(h, `SELECT ${DOC_COLS} FROM documents WHERE doc_id = ? AND status = 'published'`, doc_id);
  return r ? hydrateDocument(r) : null;
}

/** 状态字段的唯一 UPDATE 语句；只由 state.mjs 调用，别处不许用。 */
export function setDocumentStatus(h, { doc_id, doc_version, status, failed_stage, failed_reason, retryable }) {
  return run(
    h,
    `UPDATE documents SET status = ?, failed_stage = ?, failed_reason = ?, retryable = ?
     WHERE doc_id = ? AND doc_version = ?`,
    status,
    failed_stage ?? null,
    failed_reason ?? null,
    retryable == null ? null : retryable ? 1 : 0,
    doc_id,
    doc_version
  );
}

/** 一致性检查用：所有"在飞"的版本。 */
export function listInFlightVersions(h) {
  return all(
    h,
    `SELECT ${DOC_COLS} FROM documents WHERE status IN ('received','normalized','chunked','indexed')
     ORDER BY created_at`
  ).map(hydrateDocument);
}

// ---------------------------------------------------------------- sections

export function insertSection(h, s) {
  run(
    h,
    `INSERT INTO sections (section_id, doc_version, doc_id, title_path, declared_level, effective_level,
       span_start, span_end, body_start, text_hash, seq)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    s.section_id,
    s.doc_version,
    s.doc_id,
    JSON.stringify(s.title_path),
    s.declared_level,
    s.effective_level,
    s.span.start,
    s.span.end,
    s.body_start,
    s.text_hash,
    s.seq
  );
}

export function listSections(h, doc_id, doc_version) {
  return all(
    h,
    `SELECT * FROM sections WHERE doc_id = ? AND doc_version = ? ORDER BY seq`,
    doc_id,
    doc_version
  ).map(hydrateSection);
}

function hydrateSection(r) {
  return {
    section_id: r.section_id,
    doc_id: r.doc_id,
    doc_version: r.doc_version,
    title_path: JSON.parse(r.title_path),
    declared_level: r.declared_level,
    effective_level: r.effective_level,
    span: { start: r.span_start, end: r.span_end },
    body_start: r.body_start,
    text_hash: r.text_hash,
    seq: r.seq,
  };
}

export function countSections(h, doc_id, doc_version) {
  const r = one(h, `SELECT COUNT(*) AS n FROM sections WHERE doc_id = ? AND doc_version = ?`, doc_id, doc_version);
  return r.n;
}

// ---------------------------------------------------------------- chunks

export function insertChunk(h, c) {
  run(
    h,
    `INSERT INTO chunks (chunk_id, doc_version, section_id, doc_id, seq, span_start, span_end,
       overlap_prefix_len, text, text_hash, adjacent_prev, adjacent_next, dup_of,
       section_first_sentence, status)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    c.chunk_id,
    c.doc_version,
    c.section_id,
    c.doc_id,
    c.seq,
    c.span.start,
    c.span.end,
    c.overlap_prefix_len,
    c.text,
    c.text_hash,
    c.adjacent_prev ?? null,
    c.adjacent_next ?? null,
    c.dup_of ?? null,
    c.section_first_sentence,
    c.status ?? 'active'
  );
}

export function listChunks(h, doc_id, doc_version) {
  return all(h, `SELECT * FROM chunks WHERE doc_id = ? AND doc_version = ? ORDER BY seq`, doc_id, doc_version).map(
    hydrateChunk
  );
}

function hydrateChunk(r) {
  return {
    chunk_id: r.chunk_id,
    doc_id: r.doc_id,
    doc_version: r.doc_version,
    section_id: r.section_id,
    seq: r.seq,
    span: { start: r.span_start, end: r.span_end },
    overlap_prefix_len: r.overlap_prefix_len,
    text: r.text,
    text_hash: r.text_hash,
    adjacent_prev: r.adjacent_prev,
    adjacent_next: r.adjacent_next,
    dup_of: r.dup_of,
    section_first_sentence: r.section_first_sentence,
    status: r.status,
  };
}

export function countChunks(h, doc_id, doc_version) {
  const r = one(h, `SELECT COUNT(*) AS n FROM chunks WHERE doc_id = ? AND doc_version = ?`, doc_id, doc_version);
  return r.n;
}

export function setChunkStatus(h, { doc_id, doc_version, status }) {
  return run(h, `UPDATE chunks SET status = ? WHERE doc_id = ? AND doc_version = ?`, status, doc_id, doc_version);
}

/** 块级去重：找一篇别的文档里同样文本的块。返回最早的那一条。 */
export function findChunkByTextHash(h, text_hash, exclude_doc_id) {
  const r = one(
    h,
    `SELECT chunk_id FROM chunks
     WHERE text_hash = ? AND doc_id <> ? AND status IN ('active','superseded')
     ORDER BY doc_id, doc_version, seq LIMIT 1`,
    text_hash,
    exclude_doc_id
  );
  return r?.chunk_id ?? null;
}

// ---------------------------------------------------------------- vectors

const f32ToBuf = (f) => Buffer.from(f.buffer, f.byteOffset, f.byteLength);
// node:sqlite 读回来的是 Uint8Array 不是 Buffer，先包一层再按小端浮点读
const bufToF32 = (b) => {
  const buf = Buffer.isBuffer(b) ? b : Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  const out = new Float32Array(buf.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = buf.readFloatLE(i * 4);
  return out;
};

export function insertVector(h, { chunk_id, model, model_version, dim, vec }) {
  run(
    h,
    `INSERT OR REPLACE INTO vectors (chunk_id, model_version, model, dim, vec) VALUES (?,?,?,?,?)`,
    chunk_id,
    model_version,
    model,
    dim,
    f32ToBuf(vec)
  );
}

/**
 * 把某一代指纹下的向量整体改挂到新一代指纹。
 *
 * 只在一个前提下成立：**向量本身没变，变的只是指纹的算法**（例如指纹不再
 * 含登记时刻）。模型真换了必须重嵌，用这个函数会把两代向量混成一代。
 * 备份恢复/跨环境迁移时也用它——旧库的指纹若与当前算法算出来不同，
 * 先改挂，再谈比对。
 */
export function renameModelVersion(h, from, to) {
  if (!from || !to) throw new Error('renameModelVersion 需要 from 与 to');
  if (from === to) return 0;
  return run(h, `UPDATE vectors SET model_version = ? WHERE model_version = ?`, to, from).changes;
}

export function getVector(h, chunk_id, model_version) {
  const r = one(h, `SELECT model, model_version, dim, vec FROM vectors WHERE chunk_id = ? AND model_version = ?`,
    chunk_id, model_version);
  return r ? { model: r.model, model_version: r.model_version, dim: r.dim, vec: bufToF32(r.vec) } : null;
}

/** 不带版本取向量：交付契约要「向量 + 模型版本 + 维度」，调用方没指定就用最近写入的那套。 */
export function getLatestVector(h, chunk_id) {
  const r = one(
    h,
    `SELECT model, model_version, dim, vec FROM vectors WHERE chunk_id = ? ORDER BY rowid DESC LIMIT 1`,
    chunk_id
  );
  return r ? { model: r.model, model_version: r.model_version, dim: r.dim, vec: bufToF32(r.vec) } : null;
}

/** 已落库的向量数（只统计该版本自己的块）。 */
export function countVectorsForVersion(h, doc_id, doc_version, model_version) {
  const r = one(
    h,
    `SELECT COUNT(*) AS n FROM chunks c JOIN vectors v ON v.chunk_id = c.chunk_id AND v.model_version = ?
     WHERE c.doc_id = ? AND c.doc_version = ?`,
    model_version,
    doc_id,
    doc_version
  );
  return r.n;
}

export function listMissingVectorChunks(h, doc_id, doc_version, model_version) {
  return all(
    h,
    `SELECT c.chunk_id, c.text FROM chunks c
     WHERE c.doc_id = ? AND c.doc_version = ?
       AND NOT EXISTS (SELECT 1 FROM vectors v WHERE v.chunk_id = c.chunk_id AND v.model_version = ?)
     ORDER BY c.seq`,
    doc_id,
    doc_version,
    model_version
  );
}

// ---------------------------------------------------------------- probe

export function getProbeBaseline(h, model) {
  const r = one(h, `SELECT model, dim, registered_at, probe_set_hash, vecs FROM probe_baseline WHERE model = ?`, model);
  if (!r) return null;
  return {
    model: r.model,
    dim: r.dim,
    registered_at: r.registered_at,
    probe_set_hash: r.probe_set_hash,
    vecs: JSON.parse(r.vecs).map((a) => Float32Array.from(a)),
  };
}

export function putProbeBaseline(h, { model, dim, registered_at, probe_set_hash, vecs }) {
  run(
    h,
    `INSERT OR REPLACE INTO probe_baseline (model, dim, registered_at, probe_set_hash, vecs) VALUES (?,?,?,?,?)`,
    model,
    dim,
    registered_at,
    probe_set_hash,
    JSON.stringify(vecs.map((v) => Array.from(v)))
  );
}

export function deleteProbeBaseline(h, model) {
  return run(h, `DELETE FROM probe_baseline WHERE model = ?`, model);
}

// ---------------------------------------------------------------- status log

export function insertStatusLog(h, { doc_id, doc_version, chunk_id, from_status, to_status, affected = 1, reason, actor, at }) {
  return run(
    h,
    `INSERT INTO status_log (doc_id, doc_version, chunk_id, from_status, to_status, affected, reason, actor, at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    doc_id,
    doc_version,
    chunk_id ?? null,
    from_status,
    to_status,
    affected,
    reason ?? null,
    actor,
    at
  );
}

export function listStatusLog(h, doc_id, doc_version) {
  return all(
    h,
    `SELECT * FROM status_log WHERE doc_id = ? AND doc_version = ? ORDER BY log_id`,
    doc_id,
    doc_version
  );
}

// ---------------------------------------------------------------- searchable view

export function listSearchable(h, limit = 5000) {
  return all(h, `SELECT * FROM v_searchable ORDER BY doc_id, doc_version, seq LIMIT ?`, limit).map(hydrateSearchable);
}

export function getSearchableChunk(h, chunk_id) {
  const r = one(h, `SELECT * FROM v_searchable WHERE chunk_id = ? LIMIT 1`, chunk_id);
  return r ? hydrateSearchable(r) : null;
}

export function countSearchable(h) {
  const r = one(h, `SELECT COUNT(*) AS n FROM v_searchable`);
  return r.n;
}

/** 泄漏检查用：全表里满足视图条件之外的块有多少（应当与视图计数一致）。 */
export function countLeaks(h) {
  const r = one(
    h,
    `SELECT COUNT(*) AS n FROM chunks c JOIN documents d ON d.doc_id = c.doc_id AND d.doc_version = c.doc_version
     WHERE NOT (d.status = 'published' AND c.status = 'active')`
  );
  const t = one(h, `SELECT COUNT(*) AS n FROM chunks`);
  return { outside: r.n, total: t.n };
}

function hydrateSearchable(r) {
  return {
    chunk_id: r.chunk_id,
    doc_id: r.doc_id,
    doc_version: r.doc_version,
    section_id: r.section_id,
    seq: r.seq,
    span: { start: r.span_start, end: r.span_end },
    overlap_prefix_len: r.overlap_prefix_len,
    text: r.text,
    text_hash: r.text_hash,
    adjacent_prev: r.adjacent_prev,
    adjacent_next: r.adjacent_next,
    dup_of: r.dup_of,
    section_first_sentence: r.section_first_sentence,
    title_path: JSON.parse(r.title_path),
    section_span: { start: r.section_start, end: r.section_end },
    doc_title: r.doc_title,
    tier: r.tier,
    origin: r.origin,
    authority: r.authority,
    conditions: JSON.parse(r.conditions || '[]'),
    basis_hash: r.basis_hash,
  };
}
