// agent-harness tasks 1.3：legacy 6 工具各一条单测（薄包装、不写 SQL、不抛异常）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as db from '../db.mjs';
import { createStore } from '../store.mjs';
import { createLegacyTools, LEGACY_TOOL_NAMES } from '../tools.legacy.mjs';

const T0 = 1_700_000_000_000;

async function fixture(retrieve = null) {
  const dir = mkdtempSync(join(tmpdir(), 'patient-tools-'));
  const h = db.open(join(dir, 'patient.sqlite'), { snapshot_dir: join(dir, 'snap') });
  const clock = { t: T0 };
  const store = createStore(h, { now: () => clock.t });
  const { session } = store.openSession({ patient_id: 'p1' });
  const tools = createLegacyTools({
    store,
    retrieve,
    session_id: session.id,
    patient_id: 'p1',
    condition_code: 'hypertension',
  });
  return {
    h,
    store,
    session,
    tools,
    done: () => {
      db.close(h);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const count = (h, t, w = '1 = 1', ...a) => db.one(h, `SELECT COUNT(*) AS n FROM ${t} WHERE ${w}`, ...a).n;

test('1.3 六个工具名与 M005 §4.7 一致，未注册名回 forbidden', async () => {
  const f = await fixture();
  try {
    assert.deepEqual([...LEGACY_TOOL_NAMES], [
      'retrieve_knowledge',
      'read_profile',
      'save_reading',
      'write_fact',
      'set_next_agenda',
      'escalate',
    ]);
    const r = await f.tools.run('run_sql', {});
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'forbidden');
  } finally {
    f.done();
  }
});

test('1.3 retrieve_knowledge：把检索结果截到 3 条且不带分数', async () => {
  const f = await fixture(async (q) => ({
    verdict: 'clue',
    health: 'ok',
    index_snapshot: 'snap-7',
    results: [1, 2, 3, 4].map((i) => ({ result_id: `r${i}`, title_path: ['a'], tier: 'base', authority: 'internal', text: `t${i}`, rank: i })),
    query: q,
  }));
  try {
    const r = await f.tools.run('retrieve_knowledge', { query: '血压' });
    assert.equal(r.ok, true);
    assert.equal(r.data.results.length, 3);
    assert.equal('rank' in r.data.results[0], false, '不许带分数');
    assert.equal(r.data.verdict, 'clue');
  } finally {
    f.done();
  }
});

test('1.3 read_profile：按层过滤，带 needs_confirm 标记', async () => {
  const f = await fixture();
  try {
    f.store.proposeProfileItem({ patient_id: 'p1', layer: 'L0', kind: 'safety', key: 'allergy.penicillin', value: '青霉素过敏' });
    f.store.proposeProfileItem({
      patient_id: 'p1',
      layer: 'L1',
      kind: 'medication',
      key: 'medication.amlodipine',
      value: '每天一片',
      source_session_id: f.session.id,
    });
    const all = await f.tools.run('read_profile', {});
    assert.equal(all.data.items.length, 2);
    assert.equal(all.data.items[0].needs_confirm, true, 'L0 未确认要带标记');
    const l1 = await f.tools.run('read_profile', { layer: 'L1' });
    assert.equal(l1.data.items.length, 1);
    const bad = await f.tools.run('read_profile', { layer: 'L9' });
    assert.equal(bad.error.code, 'invalid_args');
  } finally {
    f.done();
  }
});

test('1.3 save_reading：校验通过落库，重复写同一组数字只落一行', async () => {
  const f = await fixture();
  try {
    const r1 = await f.tools.run('save_reading', { systolic: 158, diastolic: 92, pulse: 78 });
    assert.equal(r1.ok, true);
    assert.equal(r1.data.needs_confirm, false);
    const r2 = await f.tools.run('save_reading', { systolic: 158, diastolic: 92, pulse: 78 });
    assert.equal(r2.data.duplicate, true);
    assert.equal(count(f.h, 'readings'), 1);

    const bad = await f.tools.run('save_reading', { systolic: 90, diastolic: 95 });
    assert.equal(bad.error.code, 'invalid_args');
  } finally {
    f.done();
  }
});

test('1.3 write_fact：按 kind 落到 L1/L2，同句重复写返回同一 id', async () => {
  const f = await fixture();
  try {
    const a = await f.tools.run('write_fact', { kind: 'symptom', text: '早上吃药恶心' });
    assert.equal(a.ok, true);
    assert.equal(a.data.layer, 'L1');
    assert.equal(typeof a.data.confidence, 'number', 'confidence 由 store 赋值');
    const b = await f.tools.run('write_fact', { kind: 'symptom', text: '早上吃药恶心' });
    assert.equal(b.data.item_id, a.data.item_id);
    assert.equal(b.data.duplicate, true);

    const c = await f.tools.run('write_fact', { kind: 'lifestyle', text: '爱吃咸菜' });
    assert.equal(c.data.layer, 'L2');
    assert.equal(count(f.h, 'profile_items'), 2);

    const bad = await f.tools.run('write_fact', { kind: 'diagnosis', text: '你有糖尿病' });
    assert.equal(bad.error.code, 'invalid_args');
  } finally {
    f.done();
  }
});

test('1.3 set_next_agenda：写进 session_memory，带剂量的议程被拒', async () => {
  const f = await fixture();
  try {
    const r = await f.tools.run('set_next_agenda', { topic: '睡眠', followup_question: '这周几点睡？' });
    assert.equal(r.ok, true);
    assert.match(r.data.next_agenda, /睡眠/);
    assert.equal(f.store.getSessionMemory(f.session.id).next_agenda.includes('睡眠'), true);

    const bad = await f.tools.run('set_next_agenda', { topic: '用药', followup_question: '要不要吃 5mg？' });
    assert.equal(bad.error.code, 'invalid_args');
  } finally {
    f.done();
  }
});

test('1.3 escalate：固定模板标记 + 记进 decisions，同级重复不炸', async () => {
  const f = await fixture();
  try {
    const r = await f.tools.run('escalate', { level: 'doctor' });
    assert.equal(r.ok, true);
    assert.equal(r.data.speech_mode, 'fixed_template');
    await f.tools.run('escalate', { level: 'doctor' });
    assert.equal(f.store.getSessionMemory(f.session.id).decisions.length, 2);
    const bad = await f.tools.run('escalate', { level: 'none' });
    assert.equal(bad.error.code, 'invalid_args');
  } finally {
    f.done();
  }
});
