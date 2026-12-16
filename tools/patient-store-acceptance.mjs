// patient-store 验收（tasks 4.1 / 4.2）：八项断言，逐条标状态。
//
// 用法：node tools/patient-store-acceptance.mjs [--verbose]
//
// 全在系统临时目录里跑，不碰 data/patient.sqlite：
//   1. 迁移幂等          5. outbox 重放（成功 landed / 4 次失败 failed）
//   2. 快照可打开        6. 会话寿命（29 分钟复用 / 31 分钟 abandoned）
//   3. 门控三条          7. 索引计划（四条热查询不走全表扫）
//   4. 幂等两条          8. 每回合写 p50 / p99（14 次写 × 200 回合）
//
// 第 8 项 p99 > 10ms 时显式提示「启用第二形状」（worker_threads 持 DB），不静默放过。

import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import * as db from '../runtime/db.mjs';
import { createStore, CONFIDENCE_BY_SOURCE, OUTBOX_MAX_ATTEMPTS, SESSION_TTL_MS } from '../runtime/store.mjs';

const P99_BUDGET_MS = 10;
const ROUNDS = 200;
const T0 = 1_700_000_000_000;

const DIR = mkdtempSync(join(tmpdir(), 'patient-accept-'));
const DB_FILE = join(DIR, 'patient.sqlite');
const SNAP_DIR = join(DIR, 'snap');

const clock = { t: T0 };
const now = () => clock.t;

const report = [];
function item(id, name, fn) {
  try {
    report.push({ id, name, status: 'pass', detail: fn() ?? '' });
  } catch (e) {
    report.push({ id, name, status: 'fail', detail: e?.message ?? String(e) });
  }
}

const ok = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const eq = (a, b, msg) => {
  if (a !== b) throw new Error(`${msg}（实际 ${JSON.stringify(a)}，期望 ${JSON.stringify(b)}）`);
};
const count = (h, table, where = '1 = 1', ...args) =>
  db.one(h, `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, ...args).n;

function withStore(fault = null) {
  const h = db.open(DB_FILE, { snapshot_dir: SNAP_DIR });
  return { h, store: createStore(h, { now, fault }) };
}

// ---------------------------------------------------------------- 1. 迁移幂等

item(1, '迁移幂等', () => {
  const h = db.open(DB_FILE, { snapshot_dir: SNAP_DIR });
  try {
    eq(db.schemaVersion(h), 1, '首迁后应为 1');
    const again = db.migrate(h, { snapshot: false });
    eq(again.applied.length, 0, '第二次 migrate 不该再前进');
    eq(db.schemaVersion(h), 1, 'schema_version 应停在 1');
    eq(db.listApplied(h).length, 1, 'schema_version 只应有 1 行');
    const { tables } = db.describe(h);
    eq(tables.filter((t) => t.type === 'table').length, 13, '首迁应恰好 13 张表');
    return '2 次 migrate / schema_version=1 / 13 表';
  } finally {
    db.close(h);
  }
});

// ---------------------------------------------------------------- 2. 快照可打开

item(2, '迁移前快照可打开', () => {
  const snaps = readdirSync(SNAP_DIR).filter((f) => f.startsWith('patient-0-'));
  ok(snaps.length >= 1, '首迁前应留下 patient-0-<ts> 快照');
  const copy = new DatabaseSync(join(SNAP_DIR, snaps[0]));
  try {
    const n = copy.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n;
    ok(n >= 0, '快照应能被 SQLite 打开');
  } finally {
    copy.close();
  }
  return `快照 ${snaps[0]} 可打开`;
});

// ---------------------------------------------------------------- 3. 门控三条

item(3, '门控三条（L0 无 value / L1 置信度 store 赋值 / L2 缺来源被拒）', () => {
  const { h, store } = withStore();
  try {
    const { session } = store.openSession({ patient_id: 'acc' });

    const l0 = store.proposeProfileItem({
      patient_id: 'acc',
      layer: 'L0',
      kind: 'safety',
      key: 'allergy.penicillin',
      value: '青霉素过敏',
    });
    const l0row = db.one(h, 'SELECT * FROM profile_items WHERE id = ?', l0.item_id);
    eq(l0row.status, 'pending_confirm', 'L0 未确认应为 pending_confirm');
    eq(l0row.value, null, 'L0 未确认不许落 value');

    const l1 = store.proposeProfileItem({
      patient_id: 'acc',
      layer: 'L1',
      kind: 'medication',
      key: 'medication.amlodipine',
      value: '每天一片',
      source_type: 'patient_said',
      source_session_id: session.id,
    });
    eq(l1.confidence, CONFIDENCE_BY_SOURCE.patient_said, 'L1 信封应回带 store 赋的 confidence');
    eq(
      db.one(h, 'SELECT confidence FROM profile_items WHERE id = ?', l1.item_id).confidence,
      CONFIDENCE_BY_SOURCE.patient_said,
      'L1 库里的 confidence 应非空'
    );

    const l2 = store.proposeProfileItem({ patient_id: 'acc', layer: 'L2', kind: 'lifestyle', key: 'diet.salt', value: '偏咸' });
    eq(l2.ok, false, 'L2 缺来源应被拒');
    eq(l2.error.reason, 'l2_source_required', '拒因应可判别');
    eq(count(h, 'profile_items', "key = 'diet.salt'"), 0, '被拒的 L2 不许落库');
    return '3 条门控各命中一次';
  } finally {
    db.close(h);
  }
});

// ---------------------------------------------------------------- 4. 幂等两条

item(4, '幂等两条（同回合一行 / 同参数同一 id）', () => {
  const { h, store } = withStore();
  try {
    const { session } = store.openSession({ patient_id: 'acc' });
    const a = store.commitTurn({ session_id: session.id, turn_no: 1, spoken_text: '你好' });
    const b = store.commitTurn({ session_id: session.id, turn_no: 1, spoken_text: '你好呀' });
    eq(a.duplicate, false, '首次提交不该是 duplicate');
    eq(b.duplicate, true, '二次提交应判 duplicate');
    eq(count(h, 'turns', 'session_id = ? AND turn_no = 1', session.id), 1, '同回合只许一行');

    const item = {
      patient_id: 'acc',
      layer: 'L1',
      kind: 'symptom',
      key: 'symptom.dizzy',
      value: '起床头晕',
      source_session_id: session.id,
    };
    const p1 = store.proposeProfileItem(item);
    const p2 = store.proposeProfileItem(item);
    eq(p1.item_id, p2.item_id, '同 (source_session_id, kind, key) 应返回同一 id');
    eq(count(h, 'profile_items', "key = 'symptom.dizzy'"), 1, '同参数写两次只许一行');
    return '回合 1 行 / 画像 1 行';
  } finally {
    db.close(h);
  }
});

// ---------------------------------------------------------------- 5. outbox 重放

item(5, 'outbox 重放（成功 landed / 4 次失败 failed）', () => {
  let fail = true;
  const { h, store } = withStore((stage) => {
    if (fail && stage === 'profile') throw new Error('db_error');
  });
  try {
    const { session } = store.openSession({ patient_id: 'acc' });
    const write = () =>
      store.proposeProfileItem({
        patient_id: 'acc',
        layer: 'L1',
        kind: 'symptom',
        key: `symptom.x${Math.random()}`,
        value: '头晕',
        source_session_id: session.id,
      });

    const queued = write();
    ok(queued.pending && queued.outbox_id, '写失败应入 outbox 并返回 outbox_id');
    const id = queued.outbox_id;
    ok(count(h, 'outbox'), 'outbox 应多一行');

    for (let i = 0; i < OUTBOX_MAX_ATTEMPTS; i += 1) {
      store.replayOutbox({ profile_item: () => { throw new Error('still down'); } });
      eq(db.one(h, 'SELECT status FROM outbox WHERE id = ?', id).status, 'pending', `第 ${i + 1} 次失败后仍应 pending`);
    }
    store.replayOutbox({ profile_item: () => { throw new Error('still down'); } });
    eq(db.one(h, 'SELECT status FROM outbox WHERE id = ?', id).status, 'failed', '第 4 次失败后应标 failed');
    eq(store.listUnlandedWrites()[0]?.count, 1, 'failed 条目应进 unlanded_writes');

    fail = false;
    const queued2 = (() => {
      fail = true;
      const r = write();
      fail = false;
      return r;
    })();
    const out = store.replayOutbox({ profile_item: (payload) => store.proposeProfileItem(payload) });
    ok(out.landed >= 1, '重放成功应标 landed');
    eq(db.one(h, 'SELECT status FROM outbox WHERE id = ?', queued2.outbox_id).status, 'landed', '成功条目应 landed');
    return `failed 1 / landed 1（attempts 上限 ${OUTBOX_MAX_ATTEMPTS}）`;
  } finally {
    db.close(h);
  }
});

// ---------------------------------------------------------------- 6. 会话寿命

item(6, '会话寿命 30 分钟（29 分钟复用 / 31 分钟 abandoned）', () => {
  const { h, store } = withStore();
  try {
    clock.t = T0;
    const first = store.openSession({ patient_id: 'life' });
    eq(first.session.expires_at - first.session.started_at, SESSION_TTL_MS, 'expires_at 应为 started_at + 30min');

    clock.t = T0 + 29 * 60 * 1000;
    const again = store.openSession({ patient_id: 'life' });
    eq(again.resumed, true, '29 分钟重连应复用');
    eq(again.session.id, first.session.id, '复用应是同一 session');

    clock.t = T0 + 31 * 60 * 1000;
    const next = store.openSession({ patient_id: 'life' });
    eq(next.resumed, false, '31 分钟应开新单元');
    const old = store.getSession(first.session.id);
    eq(old.status, 'closed', '超时应关闭');
    eq(old.ended_reason, 'abandoned', 'close_reason 应为 abandoned');
    eq(old.expires_at, first.session.expires_at, '不许续期');
    clock.t = T0;
    return '29min 复用 / 31min closed(abandoned)';
  } finally {
    db.close(h);
  }
});

// ---------------------------------------------------------------- 7. 索引计划

item(7, '索引计划（四条热查询命索引）', () => {
  const { h } = withStore();
  try {
    const plan = (sql) => db.all(h, `EXPLAIN QUERY PLAN ${sql}`).map((r) => r.detail).join(' | ');
    const checks = [
      ['取最近 6 轮', 'SELECT * FROM turns WHERE session_id = ? ORDER BY turn_no DESC LIMIT ?', /idx_turns_session_turn/],
      ['扫 outbox', "SELECT * FROM outbox WHERE status = 'pending' ORDER BY created_at, id", /idx_outbox_/],
      ['按患者取读数', 'SELECT * FROM readings WHERE patient_id = ? ORDER BY measured_at DESC', /idx_readings_patient_time/],
      ['按回合取审计', 'SELECT * FROM turn_tool_calls WHERE turn_id = ? ORDER BY seq', /idx_turn_tool_calls_turn_seq/],
    ];
    for (const [label, sql, re] of checks) {
      const p = plan(sql);
      ok(re.test(p), `${label} 没走索引：${p}`);
      ok(!/SCAN (turns|outbox|readings|turn_tool_calls)\b/.test(p), `${label} 出现全表扫：${p}`);
    }
    return '4 / 4 命中';
  } finally {
    db.close(h);
  }
});

// ---------------------------------------------------------------- 8. 每回合写耗时

item(8, '每回合写 p99（14 次写 × 200 回合）', () => {
  const { h, store } = withStore();
  try {
    clock.t = T0;
    const { session } = store.openSession({ patient_id: 'perf' });
    const samples = [];

    for (let i = 1; i <= ROUNDS; i += 1) {
      const start = process.hrtime.bigint();
      // 14 次写：turn 插 + turn 更新 + facts + readings + profile + sessions + 7 条审计
      const { turn } = store.insertTurn({ session_id: session.id, turn_no: i });
      store.commitTurn({
        session_id: session.id,
        turn_no: i,
        turn_id: turn.id,
        spoken_text: '这一轮的一句话',
        facts: [{ kind: 'symptom', text: `第 ${i} 轮说的症状` }],
        readings: [{ systolic: 148, diastolic: 92, pulse: 76 }],
        profile: [
          {
            layer: 'L1',
            kind: 'symptom',
            key: `symptom.r${i}`,
            value: `第 ${i} 轮`,
            source_session_id: session.id,
          },
        ],
        tool_calls: Array.from({ length: 7 }, (_, k) => ({
          seq: k + 1,
          actor: k < 2 ? 'model' : 'program',
          tool: k < 2 ? 'search_knowledge' : `flow_${k}`,
          code: 'ok',
          ms: 3,
        })),
      });
      samples.push(Number(process.hrtime.bigint() - start) / 1e6);
      clock.t += 1000;
    }

    const sorted = [...samples].sort((a, b) => a - b);
    const at = (p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
    const p50 = at(50);
    const p99 = at(99);
    const detail = `p50 ${p50.toFixed(2)}ms / p99 ${p99.toFixed(2)}ms（${ROUNDS} 回合，含 14 次写）`;
    ok(
      p99 <= P99_BUDGET_MS,
      `${detail} 超过 ${P99_BUDGET_MS}ms 预算 → 启用第二形状（worker_threads 持 DB），不要静默通过`
    );
    return detail;
  } finally {
    db.close(h);
  }
});

// ---------------------------------------------------------------- 汇总

rmSync(DIR, { recursive: true, force: true });

console.log('\n===== patient-store 验收结果 =====');
for (const r of report) {
  console.log(`  #${r.id}  [${r.status}]  ${r.name} —— ${r.detail}`);
}
const pass = report.filter((r) => r.status === 'pass').length;
const fail = report.filter((r) => r.status === 'fail').length;
console.log(`\n  汇总：${pass} pass / ${fail} fail（共 ${report.length} 条）\n`);
if (fail > 0) process.exitCode = 1;
