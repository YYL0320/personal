// 患者库的地基：打开、迁移、快照、事务、语句缓存。
//
// 分工（`patient-store` 规格）：
//   - 本文件只管「库怎么开、怎么升级、怎么备份」，不认识任何患者语义；
//   - 患者表的 SQL 全部在 `runtime/store.mjs`，它是唯一写者；
//   - 出了 `runtime/` 看不到 `DatabaseSync`，业务与工具层不持有句柄。
//
// 库文件独立于知识库（`ADR 0005`）：`data/patient.sqlite`，`data/kb.sqlite` 只读。

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export const DEFAULT_DB_PATH = join(ROOT, 'data', 'patient.sqlite');
export const DEFAULT_SNAPSHOT_DIR = join(ROOT, 'data', 'snapshots');

// ---------------------------------------------------------------- 迁移

// 迁移只前进（`M005` S11）：一条一个事务，失败即回滚本条，`schema_version` 不前进。
// SQL 作常量内联，不引迁移框架；一条改完就再不改它，改结构只能追加下一条。
const SCHEMA_V1 = `
CREATE TABLE patient (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  birth_year        INTEGER,
  emergency_contact TEXT,
  created_at        INTEGER NOT NULL
);

CREATE TABLE conditions (
  patient_id        TEXT NOT NULL REFERENCES patient (id),
  condition_code    TEXT NOT NULL,
  display           TEXT NOT NULL,
  is_primary        INTEGER NOT NULL DEFAULT 0,
  since             TEXT,
  cadence           TEXT,
  intake_extra_json TEXT,
  PRIMARY KEY (patient_id, condition_code)
);

-- 画像：三层门控落在 layer/status/needs_confirm 上（M005 S7、M009 §5.2）。
-- L0 未确认时 status=pending_confirm 且 value 为空；L1 的 confidence 由 store 赋值。
CREATE TABLE profile_items (
  id                TEXT PRIMARY KEY,
  patient_id        TEXT NOT NULL REFERENCES patient (id),
  layer             TEXT NOT NULL CHECK (layer IN ('L0','L1','L2')),
  kind              TEXT NOT NULL,
  key               TEXT NOT NULL,
  value             TEXT,
  confidence        REAL,
  needs_confirm     INTEGER NOT NULL DEFAULT 0,
  status            TEXT NOT NULL CHECK (status IN
                      ('active','pending_confirm','superseded','disputed','deleted')),
  source_type       TEXT NOT NULL CHECK (source_type IN
                      ('patient_said','inferred','document','system')),
  source_session_id TEXT,
  valid_from        INTEGER,
  valid_to          INTEGER,
  supersedes_id     TEXT,
  sensitivity       TEXT,
  importance        REAL,
  last_used_at      INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

-- 事实：带时间的事件，不覆盖（M009 §5.3）。
CREATE TABLE facts (
  id                TEXT PRIMARY KEY,
  patient_id        TEXT NOT NULL REFERENCES patient (id),
  condition_code    TEXT,
  kind              TEXT NOT NULL,
  key               TEXT,
  text              TEXT NOT NULL,
  valid_from        INTEGER NOT NULL,
  valid_to          INTEGER,
  supersedes_id     TEXT,
  sensitivity       TEXT,
  source_session_id TEXT NOT NULL,
  created_at        INTEGER NOT NULL
);

-- 会话 = 30 分钟对话单元，到点不续期（M005 §4.1 / D2）。
CREATE TABLE sessions (
  id               TEXT PRIMARY KEY,
  patient_id       TEXT NOT NULL REFERENCES patient (id),
  started_at       INTEGER NOT NULL,
  ended_at         INTEGER,
  expires_at       INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  intent           TEXT,
  trigger_reason   TEXT,
  opener_text      TEXT,
  script_id        TEXT,
  status           TEXT NOT NULL CHECK (status IN ('opening','active','closing','closed','aborted')),
  transcript_json  TEXT,
  extracted_facts  TEXT,
  next_agenda      TEXT,
  ended_reason     TEXT,
  turn_count       INTEGER NOT NULL DEFAULT 0,
  summary_text     TEXT,
  summary_turn_no  INTEGER,
  query_privacy    TEXT NOT NULL DEFAULT 'derived' CHECK (query_privacy IN ('off','derived','raw'))
);

-- 回合：先插再开播（M005 D8），spoken_text 只记已播前缀。
CREATE TABLE turns (
  id             TEXT PRIMARY KEY,
  session_id     TEXT NOT NULL REFERENCES sessions (id),
  turn_no        INTEGER NOT NULL,
  spoken_text    TEXT NOT NULL DEFAULT '',
  interrupted    INTEGER NOT NULL DEFAULT 0,
  latency_ms     INTEGER,
  retrieval_json TEXT,
  verdict        TEXT,
  health         TEXT,
  prompt_version TEXT,
  pack_hash      TEXT,
  error_code     TEXT,
  step_log       TEXT,
  trace_id       TEXT,
  usage_json     TEXT,
  created_at     INTEGER NOT NULL,
  committed_at   INTEGER
);

CREATE TABLE readings (
  id                TEXT PRIMARY KEY,
  patient_id        TEXT NOT NULL REFERENCES patient (id),
  condition_code    TEXT,
  systolic          INTEGER NOT NULL,
  diastolic         INTEGER NOT NULL,
  pulse             INTEGER,
  measured_at       INTEGER NOT NULL,
  source_session_id TEXT NOT NULL,
  confirmed         INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL
);

-- 写失败重放：一张表够用（M005 D9）。
CREATE TABLE outbox (
  id           TEXT PRIMARY KEY,
  session_id   TEXT,
  turn_no      INTEGER,
  kind         TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  attempts     INTEGER NOT NULL DEFAULT 0,
  status       TEXT NOT NULL CHECK (status IN ('pending','landed','failed')),
  last_error   TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

-- 一次工具往返一行；回放按 seq 重放（M007 §6.4）。
CREATE TABLE turn_tool_calls (
  turn_id       TEXT NOT NULL REFERENCES turns (id),
  seq           INTEGER NOT NULL,
  actor         TEXT NOT NULL CHECK (actor IN ('model','program')),
  tool          TEXT NOT NULL,
  args_hash     TEXT,
  code          TEXT NOT NULL,
  ms            INTEGER,
  window        TEXT,
  partial       INTEGER,
  cached        INTEGER,
  finish_reason TEXT,
  usage_json    TEXT,
  at            INTEGER NOT NULL
);

-- 三张记忆表只建最小列（M009 §7.1）；C3 只许加列，不许重建或改列语义。
CREATE TABLE session_memory (
  session_id              TEXT PRIMARY KEY REFERENCES sessions (id),
  rolling_summary         TEXT,
  summary_turn_no         INTEGER,
  open_loops_json         TEXT,
  decisions_json          TEXT,
  tool_ledger_json        TEXT,
  next_agenda             TEXT,
  memory_snapshot_version INTEGER
);

CREATE TABLE evidence_ledger (
  id             TEXT PRIMARY KEY,
  session_id     TEXT NOT NULL REFERENCES sessions (id),
  turn_id        TEXT NOT NULL,
  result_id      TEXT NOT NULL,
  verdict        TEXT,
  index_snapshot TEXT,
  at             INTEGER NOT NULL
);

CREATE TABLE context_manifest (
  id           TEXT PRIMARY KEY,
  turn_id      TEXT NOT NULL REFERENCES turns (id),
  context_hash TEXT NOT NULL,
  dropped_json TEXT,
  at           INTEGER NOT NULL
);

CREATE UNIQUE INDEX idx_turns_session_turn ON turns (session_id, turn_no);
CREATE INDEX idx_sessions_patient      ON sessions (patient_id, started_at DESC);
CREATE INDEX idx_outbox_created        ON outbox (created_at);
CREATE INDEX idx_outbox_status         ON outbox (status, created_at);
CREATE INDEX idx_readings_patient_time ON readings (patient_id, measured_at);
CREATE INDEX idx_facts_patient_kind    ON facts (patient_id, kind, valid_from DESC);
CREATE UNIQUE INDEX idx_turn_tool_calls_turn_seq ON turn_tool_calls (turn_id, seq);
CREATE UNIQUE INDEX idx_profile_idem   ON profile_items (source_session_id, kind, key);
-- 每 (患者, 层, key) 只允许一条活着；旧值标 superseded 后仍留在表里（M009 §5.3）
CREATE UNIQUE INDEX idx_profile_active ON profile_items (patient_id, layer, key)
                                       WHERE status IN ('active','pending_confirm');
CREATE UNIQUE INDEX idx_facts_idem     ON facts (source_session_id, kind, key);
CREATE UNIQUE INDEX idx_readings_idem  ON readings (source_session_id, measured_at, systolic, diastolic,
                                                   COALESCE(pulse, -1));
CREATE INDEX idx_evidence_session      ON evidence_ledger (session_id, at);
CREATE INDEX idx_context_manifest_turn ON context_manifest (turn_id, at);
`;

// ---------------------------------------------------------------- 迁移 v2
//
// C3 的长期记忆四表（`M009` §7.1 / `context-memory`）。三条边界：
//   1. 只新增表与索引；`session_memory` / `evidence_ledger` / `context_manifest` 一列不动；
//   2. `profile_items` 仍是画像的唯一落点，`memory_items` 放画像之外的交互偏好 / 关系 / 未闭环；
//   3. 取代链与软删除只靠 `status` / `valid_to` / `supersedes_id`，不物理删行。
const SCHEMA_V2 = `
CREATE TABLE memory_items (
  id                TEXT PRIMARY KEY,
  patient_id        TEXT NOT NULL REFERENCES patient (id),
  kind              TEXT NOT NULL CHECK (kind IN
                      ('safety','condition','lifestyle','interaction','relationship','open_loop')),
  layer             TEXT,
  key               TEXT NOT NULL,
  value_text        TEXT,
  value_json        TEXT,
  confidence        REAL,
  importance        REAL,
  sensitivity       TEXT,
  source_type       TEXT NOT NULL CHECK (source_type IN
                      ('patient_said','inferred','document','system')),
  source_session_id TEXT,
  source_turn_id    TEXT,
  valid_from        INTEGER NOT NULL,
  valid_to          INTEGER,
  supersedes_id     TEXT,
  status            TEXT NOT NULL CHECK (status IN
                      ('active','superseded','disputed','pending_confirm','deleted')),
  needs_confirm     INTEGER NOT NULL DEFAULT 0,
  last_used_at      INTEGER,
  use_count         INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

-- 情节记忆：一次会话 / 一件重要事的时间线摘要，不存全文（M009 §4.7）。
CREATE TABLE memory_events (
  id              TEXT PRIMARY KEY,
  patient_id      TEXT NOT NULL REFERENCES patient (id),
  session_id      TEXT,
  event_type      TEXT NOT NULL CHECK (event_type IN
                    ('symptom','medication','reading','escalation','life_event','decision','preference')),
  title           TEXT NOT NULL,
  summary         TEXT,
  details_json    TEXT,
  occurred_at     INTEGER NOT NULL,
  source_turn_ids TEXT,
  importance      REAL,
  sensitivity     TEXT,
  decay_at        INTEGER,
  created_at      INTEGER NOT NULL
);

CREATE TABLE memory_links (
  from_id    TEXT NOT NULL,
  to_id      TEXT NOT NULL,
  relation   TEXT NOT NULL CHECK (relation IN
               ('supports','contradicts','supersedes','about','derived_from')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (from_id, to_id, relation)
);

-- 审计只记「谁动了哪些 id、为什么」，不记被删内容（M009 §5.6）。
CREATE TABLE memory_audit (
  id              TEXT PRIMARY KEY,
  patient_id      TEXT NOT NULL,
  actor           TEXT NOT NULL,
  action          TEXT NOT NULL CHECK (action IN ('read','write','update','delete')),
  memory_ids_json TEXT,
  reason          TEXT,
  context_hash    TEXT,
  at              INTEGER NOT NULL
);

-- 同 (患者, kind, key) 只允许一条活着；旧值 superseded 后仍留在表里（M009 §5.3）
CREATE UNIQUE INDEX idx_memory_active ON memory_items (patient_id, kind, key)
                                     WHERE status IN ('active','pending_confirm');
CREATE INDEX idx_memory_patient_kind ON memory_items (patient_id, status, kind);
CREATE INDEX idx_memory_valid        ON memory_items (patient_id, valid_to);
CREATE INDEX idx_memory_key          ON memory_items (patient_id, key);
-- 巩固可能被重复调用（关闭 + 定时清扫），靠这条幂等
CREATE UNIQUE INDEX idx_memory_events_idem ON memory_events (patient_id, session_id, event_type, title);
CREATE INDEX idx_memory_events_patient_time ON memory_events (patient_id, occurred_at DESC);
CREATE INDEX idx_memory_audit_patient ON memory_audit (patient_id, at);
`;

// ---------------------------------------------------------------- 迁移 v3
//
// 衰减（`M009` §5.6 / `memory-decay-merge`）：只给 `memory_items` 加一列，不动既有行。
// `decay_at` 非空表示「已归档 / 到期不再召回」；软删除仍走 `status`，两者不混用。
const SCHEMA_V3 = `
ALTER TABLE memory_items ADD COLUMN decay_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_memory_decay ON memory_items (patient_id, decay_at);
`;

// ---------------------------------------------------------------- 迁移 v4
//
// 人情味与温度（`M009` §5.6 / §5.8 / §5.9 / `memory-warmth`）。
// SQLite 不能改 CHECK，所以要放宽 `memory_items.kind` 只能重建表：
//   1. 新表的列与 v2 完全一致，只放宽 kind 枚举并加 `half_life_days`；
//   2. 旧行原样拷贝（`half_life_days` 先留空，按 kind 默认）；
//   3. 索引按原名重建；`memory_links` 只存 id，不受影响。
// `session_memory.warmth_tier` 按会话记住上一档，供温度滞回。
const SCHEMA_V4 = `
CREATE TABLE memory_items_v4 (
  id                TEXT PRIMARY KEY,
  patient_id        TEXT NOT NULL REFERENCES patient (id),
  kind              TEXT NOT NULL CHECK (kind IN
                      ('safety','condition','lifestyle','interaction','relationship','open_loop',
                       'quote','feeling','emotion')),
  layer             TEXT,
  key               TEXT NOT NULL,
  value_text        TEXT,
  value_json        TEXT,
  confidence        REAL,
  importance        REAL,
  sensitivity       TEXT,
  source_type       TEXT NOT NULL CHECK (source_type IN
                      ('patient_said','inferred','document','system')),
  source_session_id TEXT,
  source_turn_id    TEXT,
  valid_from        INTEGER NOT NULL,
  valid_to          INTEGER,
  supersedes_id     TEXT,
  status            TEXT NOT NULL CHECK (status IN
                      ('active','superseded','disputed','pending_confirm','deleted')),
  needs_confirm     INTEGER NOT NULL DEFAULT 0,
  last_used_at      INTEGER,
  use_count         INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  decay_at          INTEGER,
  half_life_days    REAL
);

INSERT INTO memory_items_v4 (
  id, patient_id, kind, layer, key, value_text, value_json, confidence, importance, sensitivity,
  source_type, source_session_id, source_turn_id, valid_from, valid_to, supersedes_id, status,
  needs_confirm, last_used_at, use_count, created_at, updated_at, decay_at, half_life_days)
SELECT
  id, patient_id, kind, layer, key, value_text, value_json, confidence, importance, sensitivity,
  source_type, source_session_id, source_turn_id, valid_from, valid_to, supersedes_id, status,
  needs_confirm, last_used_at, use_count, created_at, updated_at, decay_at, NULL
FROM memory_items;

DROP TABLE memory_items;
ALTER TABLE memory_items_v4 RENAME TO memory_items;

CREATE UNIQUE INDEX idx_memory_active ON memory_items (patient_id, kind, key)
                                     WHERE status IN ('active','pending_confirm');
CREATE INDEX idx_memory_patient_kind ON memory_items (patient_id, status, kind);
CREATE INDEX idx_memory_valid        ON memory_items (patient_id, valid_to);
CREATE INDEX idx_memory_key          ON memory_items (patient_id, key);
CREATE INDEX idx_memory_decay        ON memory_items (patient_id, decay_at);
CREATE INDEX idx_memory_half_life    ON memory_items (patient_id, half_life_days);

ALTER TABLE session_memory ADD COLUMN warmth_tier INTEGER;
`;

// ---------------------------------------------------------------- 迁移 v5
//
// 她的状态（`M011` §6.9 / `affect-state`）：每患者一行，两维连续量。
// 回落不写库（读时算），只有真正调整才推进 `updated_at`。
const SCHEMA_V5 = `
CREATE TABLE affect_state (
  patient_id   TEXT PRIMARY KEY REFERENCES patient (id),
  comfort      REAL NOT NULL,
  energy       REAL NOT NULL,
  updated_at   INTEGER NOT NULL,
  last_turn_id TEXT,
  last_reason  TEXT
);
`;

export const MIGRATIONS = [
  { version: 1, name: 'patient-store-v1', sql: SCHEMA_V1 },
  { version: 2, name: 'context-memory-v1', sql: SCHEMA_V2 },
  { version: 3, name: 'memory-decay-v1', sql: SCHEMA_V3 },
  { version: 4, name: 'memory-warmth-v1', sql: SCHEMA_V4 },
  { version: 5, name: 'affect-state-v1', sql: SCHEMA_V5 },
];

/** 代码里登记的最新迁移号（健康页比对 `schema_version` 用，只读）。 */
export const latestVersion = () => Math.max(...MIGRATIONS.map((m) => m.version));

const META_DDL = `
CREATE TABLE IF NOT EXISTS schema_version (
  version    INTEGER PRIMARY KEY,
  name       TEXT    NOT NULL,
  applied_at INTEGER NOT NULL
);
`;

// ---------------------------------------------------------------- 句柄

/**
 * 打开（必要时建文件）并迁移到最新版本。
 * @param {string} [file] - sqlite 路径，缺省取 PATIENT_DB_PATH 或 data/patient.sqlite
 * @param {{snapshot_dir?: string, migrations?: Array, snapshot?: boolean}} [opts]
 */
export function open(file = process.env.PATIENT_DB_PATH || DEFAULT_DB_PATH, opts = {}) {
  mkdirSync(dirname(file), { recursive: true });
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA journal_mode = WAL');
  raw.exec('PRAGMA foreign_keys = ON');
  raw.exec('PRAGMA busy_timeout = 3000');
  const h = {
    raw,
    file,
    stmt: new Map(),
    depth: 0,
    snapshot_dir: opts.snapshot_dir ?? DEFAULT_SNAPSHOT_DIR,
  };
  try {
    migrate(h, opts);
  } catch (e) {
    // 迁移失败（含快照失败）不能把半开的连接留在进程里：先关，再抛
    raw.close();
    throw e;
  }
  return h;
}

export function close(h) {
  h.stmt.clear();
  h.raw.close();
}

/** 语句缓存：同一 SQL 只 prepare 一次。 */
export function prep(h, sql) {
  let s = h.stmt.get(sql);
  if (!s) {
    s = h.raw.prepare(sql);
    h.stmt.set(sql, s);
  }
  return s;
}

export const one = (h, sql, ...args) => prep(h, sql).get(...args) ?? null;
export const all = (h, sql, ...args) => prep(h, sql).all(...args);
export const run = (h, sql, ...args) => prep(h, sql).run(...args);

/**
 * 事务：fn 抛错整体回滚。只接受同步 fn——异步事务会在 await 处断开，等于没有事务。
 * 可嵌套：内层直接复用外层事务（回合提交里要调门控写入，不能再开一层）。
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

// ---------------------------------------------------------------- 版本与迁移

function ensureMeta(h) {
  h.raw.exec(META_DDL);
}

export function schemaVersion(h) {
  ensureMeta(h);
  const r = one(h, 'SELECT MAX(version) AS v FROM schema_version');
  return r?.v ?? 0;
}

export function listApplied(h) {
  ensureMeta(h);
  return all(h, 'SELECT version, name, applied_at FROM schema_version ORDER BY version');
}

/**
 * 迁移到目标版本。
 *
 * 顺序固定：先 WAL checkpoint + `VACUUM INTO` 快照，再逐条前进。
 * 快照失败直接抛，迁移不开始——宁可这次不升级，也不能既有数据又没有退路。
 *
 * @returns {{from:number, to:number, applied:number[], snapshot:string|null}}
 */
export function migrate(h, opts = {}) {
  const migrations = opts.migrations ?? MIGRATIONS;
  const from = schemaVersion(h);
  const pending = migrations.filter((m) => m.version > from).sort((a, b) => a.version - b.version);
  if (!pending.length) return { from, to: from, applied: [], snapshot: null };

  const snapshot = opts.snapshot === false ? null : snapshotTo(h, { dir: opts.snapshot_dir ?? h.snapshot_dir, version: from });

  for (const m of pending) {
    // 一条迁移一个事务：内联 SQL 里有多条 DDL，中途报错必须整条回滚
    tx(h, () => {
      h.raw.exec(m.sql);
      run(h, 'INSERT INTO schema_version (version, name, applied_at) VALUES (?,?,?)', m.version, m.name, Date.now());
    });
  }

  return { from, to: schemaVersion(h), applied: pending.map((m) => m.version), snapshot };
}

/** 迁移前拷贝：WAL 落盘后 `VACUUM INTO` 一个独立文件（`M005` S11 / S12）。 */
export function snapshotTo(h, { dir = h.snapshot_dir, version = schemaVersion(h), at = Date.now() } = {}) {
  mkdirSync(dir, { recursive: true });
  h.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const target = join(dir, `patient-${version}-${at}.sqlite`);
  h.raw.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  return target;
}

/** 表清单与列数：验收与单测共用，不写患者数据。 */
export function describe(h) {
  const tables = all(h, "SELECT name, type FROM sqlite_master WHERE type IN ('table','view','index') ORDER BY name");
  const columns = {};
  for (const t of tables.filter((x) => x.type === 'table')) {
    columns[t.name] = all(h, `PRAGMA table_info(${t.name})`).map((c) => c.name);
  }
  return { tables, columns };
}

export function foreignKeyViolations(h) {
  return all(h, 'PRAGMA foreign_key_check');
}
