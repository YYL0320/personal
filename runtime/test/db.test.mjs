// patient-store tasks 1.1–1.5 + context-memory 迁移 v2：打开、迁移、快照、表结构、索引计划。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import * as db from '../db.mjs';

const LATEST = db.MIGRATIONS.at(-1).version;

const T13 = [
  'patient',
  'conditions',
  'profile_items',
  'facts',
  'sessions',
  'turns',
  'readings',
  'outbox',
  'turn_tool_calls',
  'schema_version',
  'session_memory',
  'evidence_ledger',
  'context_manifest',
];

// C3 的长期记忆四表（M009 §7.1）：迁移 v2 新建，与首迁的 13 张并存
const MEMORY4 = ['memory_items', 'memory_events', 'memory_links', 'memory_audit'];
const AFFECT1 = ['affect_state'];

function tmpDir() {
  return mkdtempSync(join(tmpdir(), 'patient-db-'));
}

function withDb(fn, dir = tmpDir()) {
  const h = db.open(join(dir, 'patient.sqlite'), { snapshot_dir: join(dir, 'snap') });
  try {
    return fn(h, dir);
  } finally {
    db.close(h);
    rmSync(dir, { recursive: true, force: true });
  }
}

test('1.1 打开即建库，journal_mode 为 wal', () => {
  const dir = tmpDir();
  const file = join(dir, 'patient.sqlite');
  const h = db.open(file, { snapshot_dir: join(dir, 'snap') });
  try {
    assert.ok(existsSync(file), '库文件应被创建');
    assert.equal(db.one(h, 'PRAGMA journal_mode').journal_mode, 'wal');
    assert.equal(db.schemaVersion(h), LATEST);
  } finally {
    db.close(h);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('1.2 迁移只前进：重复跑不动，坏迁移整条回滚且不动 schema_version', () => {
  withDb((h) => {
    const again = db.migrate(h, { snapshot: false });
    assert.deepEqual(again, { from: LATEST, to: LATEST, applied: [], snapshot: null });
    assert.equal(db.schemaVersion(h), LATEST);
    assert.equal(db.listApplied(h).length, db.MIGRATIONS.length);

    const broken = [
      ...db.MIGRATIONS,
      {
        version: LATEST + 1,
        name: 'broken',
        sql: 'CREATE TABLE should_not_exist (id TEXT);\nCREATE TABLE broken (',
      },
    ];
    assert.throws(() => db.migrate(h, { migrations: broken, snapshot: false }));
    assert.equal(db.schemaVersion(h), LATEST);
    assert.equal(db.one(h, "SELECT name FROM sqlite_master WHERE name = 'should_not_exist'"), null);
  });
});

test('1.3 迁移前留快照，快照能被打开；快照失败迁移不开始', () => {
  const dir = tmpDir();
  const snapDir = join(dir, 'snap');
  const h = db.open(join(dir, 'patient.sqlite'), { snapshot_dir: snapDir });
  db.close(h);

  const snaps = readdirSync(snapDir).filter((f) => f.startsWith('patient-0-'));
  assert.equal(snaps.length, 1, '首迁前应有一份 patient-0-<ts> 快照');

  const copy = new DatabaseSync(join(snapDir, snaps[0]));
  try {
    assert.ok(copy.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n >= 0);
  } finally {
    copy.close();
  }

  // 快照目录被一个普通文件占住 → 迁移必须抛错，库停在 version 0
  const blockedDir = join(dir, 'blocked');
  writeFileSync(blockedDir, 'not a dir');
  const target = join(dir, 'blocked.sqlite');
  assert.throws(() => db.open(target, { snapshot_dir: blockedDir }));

  const raw = new DatabaseSync(target);
  try {
    const version = raw
      .prepare('SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?')
      .get('schema_version').n;
    const rows = version ? raw.prepare('SELECT COUNT(*) AS n FROM schema_version').get().n : 0;
    assert.equal(rows, 0, '快照失败时 schema_version 不许前进');
    assert.equal(
      raw.prepare('SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?').get('turns').n,
      0,
      '快照失败时不该建表'
    );
  } finally {
    raw.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('1.4 表结构：首迁 13 张 + 迁移 v2 四张记忆表，session_memory 恰 9 列，外键无悬空', () => {
  withDb((h) => {
    const { tables, columns } = db.describe(h);
    const names = tables.filter((t) => t.type === 'table').map((t) => t.name).sort();
    assert.deepEqual(names, [...T13, ...MEMORY4, ...AFFECT1].sort());
    // v4（memory-warmth）只加列：warmth_tier 是第 9 列，原有 8 列不改语义
    assert.equal(columns.session_memory.length, 9, '三张最小表只许加列，不许改列');
    assert.ok(columns.session_memory.includes('tool_ledger_json'));
    assert.ok(columns.session_memory.includes('warmth_tier'));
    assert.ok(columns.evidence_ledger.includes('result_id'));
    assert.equal(tables.find((t) => t.name === 'evidence_ledger').type, 'table');

    for (const t of MEMORY4) assert.equal(tables.find((x) => x.name === t)?.type, 'table', `${t} 应由迁移 v2 建好`);
    // v5（affect-state）：每患者一行两维状态
    assert.equal(tables.find((x) => x.name === 'affect_state')?.type, 'table', 'affect_state 应由迁移 v5 建好');
    for (const col of ['patient_id', 'comfort', 'energy', 'updated_at', 'last_turn_id', 'last_reason']) {
      assert.ok(columns.affect_state.includes(col), `affect_state 缺列 ${col}`);
    }
    for (const col of ['kind', 'key', 'value_text', 'supersedes_id', 'valid_to', 'sensitivity', 'status', 'decay_at', 'half_life_days']) {
      assert.ok(columns.memory_items.includes(col), `memory_items 缺列 ${col}`);
    }
    assert.ok(columns.memory_events.includes('occurred_at'));
    assert.ok(columns.memory_audit.includes('action'));
    assert.deepEqual(db.foreignKeyViolations(h), []);
  });
});

test('1.5 四条热查询走索引，不出现全表扫', () => {
  withDb((h) => {
    const plan = (sql) => db.all(h, `EXPLAIN QUERY PLAN ${sql}`).map((r) => r.detail).join(' | ');

    const recent = plan('SELECT * FROM turns WHERE session_id = ? ORDER BY turn_no DESC LIMIT ?');
    assert.match(recent, /idx_turns_session_turn/);

    const outbox = plan("SELECT * FROM outbox WHERE status = 'pending' ORDER BY created_at, id");
    assert.match(outbox, /idx_outbox_/);

    const readings = plan('SELECT * FROM readings WHERE patient_id = ? ORDER BY measured_at DESC');
    assert.match(readings, /idx_readings_patient_time/);

    const audit = plan('SELECT * FROM turn_tool_calls WHERE turn_id = ? ORDER BY seq');
    assert.match(audit, /idx_turn_tool_calls_turn_seq/);

    // 召回两条热查询（M009 §7.2）：患者 + 状态、情节按发生时间
    const memory = plan("SELECT * FROM memory_items WHERE patient_id = ? AND status IN ('active','pending_confirm')");
    assert.match(memory, /idx_memory_/);
    const events = plan('SELECT * FROM memory_events WHERE patient_id = ? ORDER BY occurred_at DESC LIMIT ?');
    assert.match(events, /idx_memory_events_patient_time/);

    for (const p of [recent, outbox, readings, audit, memory, events]) {
      assert.doesNotMatch(p, /SCAN (turns|outbox|readings|turn_tool_calls|memory_items|memory_events)\b/);
    }
  });
});
