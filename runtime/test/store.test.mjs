// patient-store tasks 2.1–3.4：唯一写者、回合事务、三层门控、双幂等、outbox、会话寿命。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as db from '../db.mjs';
import { createStore, CONFIDENCE_BY_SOURCE, OUTBOX_MAX_ATTEMPTS, SESSION_TTL_MS } from '../store.mjs';

const RUNTIME = dirname(dirname(fileURLToPath(import.meta.url)));
const T0 = 1_700_000_000_000;

function fresh({ fault = null, at = T0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'patient-store-'));
  const h = db.open(join(dir, 'patient.sqlite'), { snapshot_dir: join(dir, 'snap') });
  const clock = { t: at };
  const store = createStore(h, { now: () => clock.t, fault });
  return {
    h,
    store,
    advance: (ms) => {
      clock.t += ms;
    },
    setClock: (v) => {
      clock.t = v;
    },
    done: () => {
      db.close(h);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const count = (h, table, where = '1 = 1', ...args) =>
  db.one(h, `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, ...args).n;

test('2.1 患者表 SQL 只在 store.mjs；DatabaseSync 只在 db.mjs', () => {
  for (const f of readdirSync(RUNTIME)) {
    if (!f.endsWith('.mjs')) continue;
    const src = readFileSync(join(RUNTIME, f), 'utf8');
    if (f !== 'db.mjs') assert.ok(!/DatabaseSync/.test(src), `${f} 直接用了 DatabaseSync`);
    if (f === 'store.mjs' || f === 'db.mjs') continue;
    assert.ok(
      !/\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|SELECT\s+[\s\S]{0,80}?\sFROM)\b/i.test(src),
      `${f} 里有裸 SQL`
    );
  }
});

test('2.2 回合事务：同回合两次只有一行；写失败整条回滚并入 outbox', () => {
  const s = fresh();
  try {
    const { session } = s.store.openSession({ patient_id: 'p1' });
    const first = s.store.commitTurn({
      session_id: session.id,
      turn_no: 1,
      spoken_text: '早上吃药有点恶心',
      facts: [{ kind: 'symptom', text: '早上吃药恶心' }],
      readings: [{ systolic: 150, diastolic: 90 }],
    });
    assert.equal(first.ok, true);
    assert.equal(first.duplicate, false);
    assert.equal(count(s.h, 'turns', 'session_id = ?', session.id), 1);

    const again = s.store.commitTurn({ session_id: session.id, turn_no: 1, spoken_text: '重放' });
    assert.equal(again.duplicate, true);
    assert.equal(again.turn.spoken_text, '早上吃药有点恶心', '第二次不许覆盖已提交内容');
    assert.equal(count(s.h, 'turns', 'session_id = ?', session.id), 1);
  } finally {
    s.done();
  }

  // facts 写失败：turns 不落地
  const bad = fresh({ fault: (stage) => { if (stage === 'facts') throw new Error('db_error'); } });
  try {
    const { session } = bad.store.openSession({ patient_id: 'p1' });
    const r = bad.store.commitTurn({
      session_id: session.id,
      turn_no: 1,
      spoken_text: '你好',
      facts: [{ kind: 'symptom', text: '头晕' }],
    });
    assert.equal(r.pending, true);
    assert.equal(count(bad.h, 'turns'), 0);
    assert.equal(bad.store.listOutbox('pending').length, 1);
  } finally {
    bad.done();
  }

  // 更靠后的阶段失败：前面已写的 facts / readings 一并回滚
  const late = fresh({ fault: (stage) => { if (stage === 'profile') throw new Error('db_error'); } });
  try {
    const { session } = late.store.openSession({ patient_id: 'p1' });
    const r = late.store.commitTurn({
      session_id: session.id,
      turn_no: 1,
      facts: [{ kind: 'symptom', text: '头晕' }],
      readings: [{ systolic: 150, diastolic: 90 }],
      profile: [{ layer: 'L1', kind: 'symptom', key: 'symptom.dizzy', value: '偶发头晕', source_session_id: session.id }],
    });
    assert.equal(r.pending, true);
    assert.equal(count(late.h, 'turns'), 0);
    assert.equal(count(late.h, 'facts'), 0);
    assert.equal(count(late.h, 'readings'), 0);
    assert.equal(count(late.h, 'profile_items'), 0);
  } finally {
    late.done();
  }
});

test('2.3 三层门控：L0 无 value、L1 置信度由 store 赋值、L2 缺来源被拒', () => {
  const s = fresh();
  try {
    const { session } = s.store.openSession({ patient_id: 'p1' });

    const l0 = s.store.proposeProfileItem({
      patient_id: 'p1',
      layer: 'L0',
      kind: 'safety',
      key: 'allergy.penicillin',
      value: '青霉素过敏',
      source_type: 'patient_said',
    });
    assert.equal(l0.ok, true);
    assert.equal(l0.needs_confirm, true);
    const l0row = db.one(s.h, 'SELECT * FROM profile_items WHERE id = ?', l0.item_id);
    assert.equal(l0row.value, null, 'L0 未确认时不许落 value');
    assert.equal(l0row.status, 'pending_confirm');

    const confirmed = s.store.proposeProfileItem({
      patient_id: 'p1',
      layer: 'L0',
      kind: 'safety',
      key: 'allergy.penicillin',
      value: '青霉素过敏',
      confirmed: true,
    });
    assert.equal(confirmed.item_id, l0.item_id, '回读确认是同一条升级，不是新建');
    assert.equal(db.one(s.h, 'SELECT status FROM profile_items WHERE id = ?', l0.item_id).status, 'active');

    const l1 = s.store.proposeProfileItem({
      patient_id: 'p1',
      layer: 'L1',
      kind: 'medication',
      key: 'medication.amlodipine',
      value: '每天一片',
      source_type: 'patient_said',
      source_session_id: session.id,
    });
    assert.equal(l1.ok, true);
    assert.equal(l1.confidence, CONFIDENCE_BY_SOURCE.patient_said);
    assert.equal(
      db.one(s.h, 'SELECT confidence FROM profile_items WHERE id = ?', l1.item_id).confidence,
      CONFIDENCE_BY_SOURCE.patient_said,
      'L1 的 confidence 由 store 落库，模型传什么都不用'
    );

    const l2 = s.store.proposeProfileItem({
      patient_id: 'p1',
      layer: 'L2',
      kind: 'lifestyle',
      key: 'diet.salt',
      value: '口味偏咸',
    });
    assert.equal(l2.ok, false);
    assert.equal(l2.error.reason, 'l2_source_required');
    assert.equal(count(s.h, 'profile_items', "key = 'diet.salt'"), 0, 'L2 缺来源不许落无出处记录');
  } finally {
    s.done();
  }
});

test('2.4 双幂等：同回合不重复、同写参数返回同一 id', () => {
  const s = fresh();
  try {
    const { session } = s.store.openSession({ patient_id: 'p1' });
    const item = {
      patient_id: 'p1',
      layer: 'L1',
      kind: 'symptom',
      key: 'symptom.dizzy',
      value: '起床时头晕',
      source_session_id: session.id,
    };
    const a = s.store.proposeProfileItem(item);
    const b = s.store.proposeProfileItem(item);
    assert.equal(a.item_id, b.item_id);
    assert.equal(b.duplicate, true);
    assert.equal(count(s.h, 'profile_items', "key = 'symptom.dizzy'"), 1);

    const rd = { session_id: session.id, systolic: 152, diastolic: 94, pulse: 78 };
    const r1 = s.store.recordReading(rd);
    const r2 = s.store.recordReading(rd);
    assert.equal(r1.reading_id, r2.reading_id);
    assert.equal(r2.duplicate, true);
    assert.equal(count(s.h, 'readings'), 1);
  } finally {
    s.done();
  }
});

test('2.5 step_log 由审计行按 seq 派生，不单独写', () => {
  const s = fresh();
  try {
    const { session } = s.store.openSession({ patient_id: 'p1' });
    const { turn } = s.store.insertTurn({ session_id: session.id });
    for (let seq = 1; seq <= 4; seq += 1) {
      s.store.recordToolCall({ turn_id: turn.id, seq, tool: `tool_${seq}`, actor: 'model', ms: seq });
    }
    const r = s.store.commitTurn({ session_id: session.id, turn_no: turn.turn_no, spoken_text: '好' });
    assert.equal(r.duplicate, false);
    assert.equal(r.step_log.length, 4);
    assert.deepEqual(r.step_log.map((x) => x.seq), [1, 2, 3, 4]);

    const stored = s.store.getTurn(turn.id);
    assert.deepEqual(stored.step_log, r.step_log);
    assert.equal(count(s.h, 'turn_tool_calls', 'turn_id = ?', turn.id), 4);

    // 审计行重复登记不产生第二条，step_log 仍然与 seq 一一对应
    s.store.recordToolCall({ turn_id: turn.id, seq: 1, tool: 'tool_1', actor: 'model' });
    assert.equal(count(s.h, 'turn_tool_calls', 'turn_id = ?', turn.id), 4);
  } finally {
    s.done();
  }
});

test('2.6 最近 6 轮窗口：倒序取 6 条并按回合号升序返回', () => {
  const s = fresh();
  try {
    const { session } = s.store.openSession({ patient_id: 'p1' });
    for (let i = 1; i <= 10; i += 1) {
      s.store.commitTurn({ session_id: session.id, turn_no: i, spoken_text: `第 ${i} 轮` });
      s.store.recordToolCall({
        turn_id: s.store.getTurnByNo(session.id, i).id,
        seq: 1,
        tool: 'search_knowledge',
      });
    }
    const recent = s.store.recentTurns(session.id);
    assert.equal(recent.length, 6);
    assert.deepEqual(recent.map((t) => t.turn_no), [5, 6, 7, 8, 9, 10]);
    assert.equal(recent[5].tool_calls.length, 1);
    assert.equal(s.store.recentTurns(session.id, 2).length, 2);
  } finally {
    s.done();
  }
});

test('3.1 写类 DB 异常入 outbox，回合并未抛错', () => {
  const s = fresh({ fault: (stage) => { if (stage === 'profile') throw new Error('db_error'); } });
  try {
    const { session } = s.store.openSession({ patient_id: 'p1' });
    const r = s.store.proposeProfileItem({
      patient_id: 'p1',
      layer: 'L1',
      kind: 'symptom',
      key: 'symptom.dizzy',
      value: '头晕',
      source_session_id: session.id,
    });
    assert.equal(r.ok, true);
    assert.equal(r.pending, true);
    assert.ok(r.outbox_id);
    const rows = s.store.listOutbox('pending');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, 'profile_item');
  } finally {
    s.done();
  }
});

test('3.2 启动重放：成功标 landed，连续失败第 4 次标 failed', () => {
  const s = fresh({ fault: (stage) => { if (stage === 'profile') throw new Error('db_error'); } });
  try {
    const { session } = s.store.openSession({ patient_id: 'p1' });
    s.store.proposeProfileItem({
      patient_id: 'p1',
      layer: 'L1',
      kind: 'symptom',
      key: 'symptom.dizzy',
      value: '头晕',
      source_session_id: session.id,
    });
    const id = s.store.listOutbox('pending')[0].id;

    for (let i = 1; i <= OUTBOX_MAX_ATTEMPTS; i += 1) {
      const out = s.store.replayOutbox({ profile_item: () => { throw new Error('still down'); } });
      assert.equal(out.retried, 1, `第 ${i} 次失败后仍可重试`);
      assert.equal(db.one(s.h, 'SELECT status FROM outbox WHERE id = ?', id).status, 'pending');
    }
    const last = s.store.replayOutbox({ profile_item: () => { throw new Error('still down'); } });
    assert.equal(last.failed, 1);
    assert.equal(db.one(s.h, 'SELECT status FROM outbox WHERE id = ?', id).status, 'failed');
    assert.equal(db.one(s.h, 'SELECT attempts FROM outbox WHERE id = ?', id).attempts, 4);

    // 成功路径：另起一条，handler 能写就标 landed
    const s2 = fresh({ fault: (stage) => { if (stage === 'profile') throw new Error('db_error'); } });
    try {
      const sess2 = s2.store.openSession({ patient_id: 'p1' }).session;
      s2.store.proposeProfileItem({
        patient_id: 'p1',
        layer: 'L1',
        kind: 'symptom',
        key: 'symptom.dizzy',
        value: '头晕',
        source_session_id: sess2.id,
      });
      const out = s2.store.replayOutbox({ profile_item: () => {} });
      assert.equal(out.landed, 1);
      assert.equal(s2.store.listOutbox('pending').length, 0);
      assert.equal(s2.store.listOutbox('landed').length, 1);
    } finally {
      s2.done();
    }
  } finally {
    s.done();
  }
});

test('3.3 最终失败条目进 unlanded_writes（只给 kind 与计数）', () => {
  const s = fresh({ fault: (stage) => { if (stage === 'profile') throw new Error('db_error'); } });
  try {
    const { session } = s.store.openSession({ patient_id: 'p1' });
    s.store.proposeProfileItem({
      patient_id: 'p1',
      layer: 'L1',
      kind: 'symptom',
      key: 'symptom.dizzy',
      value: '头晕',
      source_session_id: session.id,
    });
    for (let i = 0; i <= OUTBOX_MAX_ATTEMPTS; i += 1) {
      s.store.replayOutbox({ profile_item: () => { throw new Error('still down'); } });
    }
    const unlanded = s.store.listUnlandedWrites();
    assert.deepEqual(unlanded, [{ kind: 'profile_item', count: 1 }]);
    assert.deepEqual(Object.keys(unlanded[0]).sort(), ['count', 'kind'], '不许把内容也带出去');
  } finally {
    s.done();
  }
});

test('3.4 会话寿命 30 分钟：29 分钟复用、31 分钟关闭为 abandoned', () => {
  const s = fresh();
  try {
    const first = s.store.openSession({ patient_id: 'p1', intent: 'followup' });
    assert.equal(first.resumed, false);
    assert.equal(first.session.expires_at - first.session.started_at, SESSION_TTL_MS);

    s.advance(29 * 60 * 1000);
    const resumed = s.store.openSession({ patient_id: 'p1' });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.session.id, first.session.id, '29 分钟重连必须复用同一会话');

    s.setClock(first.session.started_at + 31 * 60 * 1000);
    const next = s.store.openSession({ patient_id: 'p1' });
    assert.equal(next.resumed, false);
    assert.notEqual(next.session.id, first.session.id);

    const old = s.store.getSession(first.session.id);
    assert.equal(old.status, 'closed');
    assert.equal(old.ended_reason, 'abandoned');
    assert.equal(old.expires_at, first.session.expires_at, '过期不续期');
  } finally {
    s.done();
  }
});
