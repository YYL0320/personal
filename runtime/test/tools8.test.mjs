// agent-harness tasks 2.2–2.5：注册表 / 统一信封（40 条故障注入）/ 窗口双保险 / 审计。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as db from '../db.mjs';
import { createStore } from '../store.mjs';
import { createToolRunner } from '../tools.mjs';

const T0 = 1_700_000_000_000;
const ENVELOPE = ['ok', 'code', 'message', 'retryable', 'hint', 'partial'];

const EIGHT = [
  'search_knowledge',
  'record_reading',
  'write_fact',
  'set_next_agenda',
  'request_escalation',
  'flow_advance',
  'flow_close_session',
  'flow_commit_turn',
];

const ARGS = {
  search_knowledge: { query: '血压多少算高' },
  record_reading: { systolic: 150, diastolic: 90 },
  write_fact: { kind: 'symptom', text: '早上头晕' },
  set_next_agenda: { topic: '睡眠', followup_question: '这周几点睡' },
  request_escalation: { level: 'doctor', reason: '患者说胸口闷' },
  flow_advance: { to_step: 'S3' },
  flow_close_session: { reason: 'user_closed' },
  flow_commit_turn: { session_id: 's', turn_no: 2, spoken_text: '好' },
};

async function fixture({ retrieve = null, reading_candidate = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'toolrunner-'));
  const h = db.open(join(dir, 'patient.sqlite'), { snapshot_dir: join(dir, 'snap') });
  const clock = { t: T0 };
  const store = createStore(h, { now: () => clock.t });
  const { session } = store.openSession({ patient_id: 'p1' });
  const { turn } = store.insertTurn({ session_id: session.id, turn_no: 1 });
  const runner = createToolRunner({
    store,
    session_id: session.id,
    patient_id: 'p1',
    retrieve,
    reading_candidate,
    now: () => clock.t,
    timeouts: { default: 5, search_knowledge: 5 },
  });
  return {
    h,
    store,
    session,
    turn,
    runner,
    done: () => {
      db.close(h);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const assertEnvelope = (env) => {
  for (const f of ENVELOPE) assert.ok(f in env, `信封缺字段 ${f}`);
};

test('2.2 注册表：正好 8 个、模型只看得到甲/乙类，未注册名 forbidden', async () => {
  const f = await fixture();
  try {
    assert.deepEqual([...f.runner.names].sort(), [...EIGHT].sort());
    assert.deepEqual(
      f.runner.visibleTools('W_BASE').map((t) => t.function.name).sort(),
      ['request_escalation', 'search_knowledge']
    );
    for (const w of ['W_READING', 'W_FACT', 'W_CLOSING']) {
      const names = f.runner.visibleTools(w).map((t) => t.function.name);
      assert.equal(names.some((n) => n.startsWith('flow_')), false, `${w} 不该出现程序工具`);
    }
    assert.equal(f.runner.visibleTools('W_CLOSING').some((t) => t.function.name === 'set_next_agenda'), true);
    assert.equal(f.runner.visibleTools('W_READING').some((t) => t.function.name === 'record_reading'), true);
    assert.equal(f.runner.visibleTools('W_FACT').some((t) => t.function.name === 'write_fact'), true);

    const bad = await f.runner.call({ name: 'run_sql', args: {}, allowed: ['run_sql'] });
    assertEnvelope(bad);
    assert.equal(bad.code, 'forbidden');
  } finally {
    f.done();
  }
});

test('2.3 五类故障 × 8 工具 = 40 条注入，全部出信封、零抛异常', async () => {
  const f = await fixture({ retrieve: async () => ({ verdict: 'clue', health: 'ok', results: [], partial: false }) });
  const expected = {
    invalid_args: 'invalid_args',
    unavailable: 'unavailable',
    internal: 'internal',
    db_error: 'db_error',
    timeout: 'timeout',
  };
  try {
    f.runner.windows.open('W_READING').open('W_FACT').open('W_CLOSING');
    const rows = [];
    for (const name of EIGHT) {
      for (const [inject, code] of Object.entries(expected)) {
        const env = await f.runner.call({
          name,
          args: ARGS[name],
          allowed: EIGHT,
          inject,
          window: name.startsWith('flow_') ? null : undefined,
          turn_id: f.turn.id,
        });
        assertEnvelope(env);
        assert.equal(env.ok, false, `${name}/${inject} 应该是失败信封`);
        assert.equal(env.code, code, `${name}/${inject} code 不对：${env.code}`);
        rows.push(`${name}:${inject}`);
      }
    }
    assert.equal(rows.length, 40);
  } finally {
    f.done();
  }
});

test('2.4 窗口双保险：请求时不在 tools[] → forbidden；执行前窗口断电 → not_ready', async () => {
  const f = await fixture();
  try {
    // 1) 请求时不可见
    const hidden = await f.runner.call({ name: 'write_fact', args: ARGS.write_fact, allowed: ['search_knowledge'] });
    assert.equal(hidden.code, 'forbidden');

    // 2) 请求时可见，执行前窗口关了
    f.runner.windows.open('W_FACT');
    const closed = await f.runner.call({
      name: 'write_fact',
      args: ARGS.write_fact,
      allowed: ['write_fact'],
      window: 'W_FACT',
      before_exec: () => f.runner.windows.close('W_FACT'),
    });
    assert.equal(closed.code, 'not_ready');
    assert.match(closed.message, /执行前/);

    // 3) 窗口没开过
    f.runner.windows.closeAll();
    const notOpen = await f.runner.call({ name: 'set_next_agenda', args: ARGS.set_next_agenda, allowed: ['set_next_agenda'], window: 'W_CLOSING' });
    assert.equal(notOpen.code, 'not_ready');

    // 4) W_BASE 永远开
    const base = await f.runner.call({ name: 'request_escalation', args: ARGS.request_escalation, allowed: ['request_escalation'] });
    assert.equal(base.ok, true);
  } finally {
    f.done();
  }
});

test('2.5 审计：一次调用一行，含 turn/seq/tool/args_hash/code/ms/window/partial 与 finish_reason、usage', async () => {
  const f = await fixture();
  try {
    f.runner.windows.open('W_FACT');
    const env = await f.runner.call({
      name: 'write_fact',
      args: ARGS.write_fact,
      allowed: ['write_fact'],
      window: 'W_FACT',
      turn_id: f.turn.id,
      seq: 1,
      finish_reason: 'tool_calls',
      usage: { prompt_tokens: 120, completion_tokens: 8 },
    });
    assert.equal(env.ok, true);
    const row = db.one(f.h, 'SELECT * FROM turn_tool_calls WHERE turn_id = ? AND seq = ?', f.turn.id, 1);
    assert.equal(row.tool, 'write_fact');
    assert.equal(row.actor, 'model');
    assert.equal(row.code, 'ok');
    assert.equal(row.window, 'W_FACT');
    assert.equal(row.args_hash.length, 16);
    assert.equal(row.finish_reason, 'tool_calls');
    assert.equal(JSON.parse(row.usage_json).prompt_tokens, 120);
    assert.ok(row.ms >= 0);
  } finally {
    f.done();
  }
});

test('2.4 search_knowledge：成功检索写证据台账（只 id/判决/快照），缓存不重复写', async () => {
  const f = await fixture({
    retrieve: async () => ({
      verdict: 'clue',
      health: 'ok',
      index_snapshot: 'snap-1;cond:高血压',
      results: [1, 2].map((i) => ({ result_id: `r${i}`, title_path: ['a'], tier: 'base', authority: 'internal', text: `t${i}` })),
    }),
  });
  try {
    const env = await f.runner.call({ name: 'search_knowledge', args: { query: '血压高' }, turn_id: f.turn.id });
    assert.equal(env.ok, true);
    const rows = f.store.listEvidence(f.session.id, { before_turn_no: 2 });
    assert.deepEqual(rows.map((r) => r.result_id).sort(), ['r1', 'r2']);
    assert.equal(rows[0].verdict, 'clue');
    assert.equal(rows[0].index_snapshot, 'snap-1;cond:高血压');
    assert.equal(rows[0].turn_no, 1);
    assert.equal('text' in rows[0], false, '台账不许存正文');

    await f.runner.call({ name: 'search_knowledge', args: { query: '血压高' }, turn_id: f.turn.id });
    assert.equal(f.store.listEvidence(f.session.id, { before_turn_no: 2 }).length, 2, '缓存命中又写了一遍台账');
  } finally {
    f.done();
  }
});

test('2.4 search_knowledge：partial 透传、寒暄走 skipped、两路 down 走 unavailable', async () => {
  const f = await fixture({
    retrieve: async (q) => {
      if (q.includes('你好')) return { skipped: 'chitchat', verdict: 'none', health: 'ok', results: [] };
      if (q.includes('挂了')) return { health: 'down', verdict: 'none', results: [] };
      return {
        verdict: 'clue',
        health: 'ok',
        partial: true,
        index_snapshot: 'snap-1;cond:高血压',
        results: [1, 2, 3, 4].map((i) => ({ result_id: `r${i}`, title_path: ['a'], tier: 'base', authority: 'internal', text: `t${i}`, rank: i })),
      };
    },
  });
  try {
    const p = await f.runner.call({ name: 'search_knowledge', args: { query: '血压高' }, allowed: ['search_knowledge'] });
    assert.equal(p.ok, true);
    assert.equal(p.partial, true);
    assert.equal(p.data.results.length, 3);
    assert.equal('rank' in p.data.results[0], false, '不许把分数漏出去');

    const c = await f.runner.call({ name: 'search_knowledge', args: { query: '你好呀' }, allowed: ['search_knowledge'] });
    assert.equal(c.ok, true);
    assert.equal(c.skipped, 'chitchat');

    const d = await f.runner.call({ name: 'search_knowledge', args: { query: '检索挂了' }, allowed: ['search_knowledge'] });
    assert.equal(d.code, 'unavailable');
    assert.equal(d.hint, 'say_unavailable');
  } finally {
    f.done();
  }
});
