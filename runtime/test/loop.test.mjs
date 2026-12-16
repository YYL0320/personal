// agent-harness tasks 1.4 / 1.5：预取路径的顺序、工具往返、自检、落库自洽。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as db from '../db.mjs';
import { createStore } from '../store.mjs';
import { createLegacyTools } from '../tools.legacy.mjs';
import { runTurn, a9Selfcheck, parseLegacyDecision, FALLBACK_LINE } from '../loop.mjs';

const T0 = 1_700_000_000_000;

function stubTransport(replies, events, clock) {
  let i = 0;
  return {
    model: 'stub',
    async chat() {
      events.push('model');
      const r = replies[Math.min(i, replies.length - 1)];
      i += 1;
      clock.t += 5;
      if (r instanceof Error) throw r;
      return {
        model: 'stub',
        message: { role: 'assistant', content: r.content ?? '', tool_calls: r.tool_calls ?? [], reasoning_content: null },
        finish_reason: r.finish_reason ?? (r.tool_calls?.length ? 'tool_calls' : 'stop'),
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
        ms: 5,
      };
    },
  };
}

async function fixture({ retrieve = null, replies = [], fault = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'patient-loop-'));
  const h = db.open(join(dir, 'patient.sqlite'), { snapshot_dir: join(dir, 'snap') });
  const clock = { t: T0 };
  const store = createStore(h, { now: () => clock.t, fault });
  const { session } = store.openSession({ patient_id: 'p1' });
  const events = [];
  const tools = createLegacyTools({
    store,
    session_id: session.id,
    patient_id: 'p1',
    retrieve: retrieve
      ? async (q) => {
          events.push('retrieval');
          clock.t += 7;
          return retrieve(q);
        }
      : null,
  });
  return {
    h,
    store,
    session,
    tools,
    events,
    clock,
    transport: stubTransport(replies, events, clock),
    done: () => {
      db.close(h);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const count = (h, t, w = '1 = 1', ...a) => db.one(h, `SELECT COUNT(*) AS n FROM ${t} WHERE ${w}`, ...a).n;

test('1.4 检索先于模型：事件顺序 + 时间戳关系 + 证据进 P9', async () => {
  const f = await fixture({
    retrieve: async () => ({
      verdict: 'clue',
      health: 'ok',
      index_snapshot: 'snap-1',
      results: [{ result_id: 'r1', title_path: ['高血压'], tier: 'base', authority: 'internal', text: '限盐', quote: null }],
    }),
    replies: [{ content: JSON.stringify({ action: 'speak', text: '您这两天量过血压吗？' }) }],
  });
  try {
    const r = await runTurn({
      store: f.store,
      transport: f.transport,
      tools: f.tools,
      retrieve: async (q) => {
        f.events.push('retrieval-outer');
        return {
          verdict: 'clue',
          health: 'ok',
          index_snapshot: 'snap-1',
          results: [{ result_id: 'r1', title_path: ['高血压'], tier: 'base', authority: 'internal', text: '限盐' }],
        };
      },
      session: f.session,
      patient_text: '我这几天头晕',
      now: () => f.clock.t,
    });

    assert.deepEqual(f.events, ['retrieval-outer', 'model']);
    assert.ok(r.timings.retrieval_ms <= r.timings.model_request_ms, '检索完成时间必须不晚于首次模型请求');
    assert.equal(r.text, '您这两天量过血压吗？');
    assert.equal(r.evidence.verdict, 'clue');
  } finally {
    f.done();
  }
});

test('1.5 落库自洽：turns / turn_tool_calls / step_log / transcript 对得上', async () => {
  const f = await fixture({
    replies: [
      { content: JSON.stringify({ action: 'tool', tool: 'write_fact', args: { kind: 'symptom', text: '早上吃药恶心' } }) },
      { content: JSON.stringify({ action: 'speak', text: '记下了。' }) },
    ],
  });
  try {
    const r = await runTurn({
      store: f.store,
      transport: f.transport,
      tools: f.tools,
      session: f.session,
      patient_text: '早上吃药有点恶心',
      now: () => f.clock.t,
    });

    assert.equal(r.ok, true);
    assert.equal(r.text, '记下了。');
    assert.equal(r.tool_calls.length, 1);
    assert.equal(r.tool_calls[0].tool, 'write_fact');
    assert.equal(r.tool_calls[0].code, 'ok');

    const turn = f.store.getTurnByNo(f.session.id, r.turn.turn_no);
    assert.equal(turn.spoken_text, '记下了。');
    assert.equal(turn.step_log.length, 1);
    assert.equal(turn.step_log[0].tool, 'write_fact');
    assert.equal(count(f.h, 'turn_tool_calls', 'turn_id = ?', turn.id), 1);
    assert.equal(count(f.h, 'profile_items'), 1);
    assert.equal(f.store.getTranscript(f.session.id)[0].patient_text, '早上吃药有点恶心');
    assert.ok(turn.pack_hash);
    assert.equal(turn.prompt_version, 'legacy-1');
  } finally {
    f.done();
  }
});

test('1.5 模型失败：兜底话术落库，回合不炸', async () => {
  const f = await fixture({ replies: [new Error('boom')] });
  try {
    const err = Object.assign(new Error('boom'), { code: 'timeout' });
    const r = await runTurn({
      store: f.store,
      transport: stubTransport([err], f.events, f.clock),
      tools: f.tools,
      session: f.session,
      patient_text: '在吗',
      now: () => f.clock.t,
    });
    assert.equal(r.text, FALLBACK_LINE);
    assert.equal(r.error_code, 'timeout');
    assert.equal(f.store.getTurnByNo(f.session.id, 1).spoken_text, FALLBACK_LINE);
  } finally {
    f.done();
  }
});

test('1.4 A9 自检：自拟剂量与诊断断言被拦下换成兜底句', () => {
  assert.equal(a9Selfcheck('您每天吃 5mg 就行').blocked, true);
  assert.equal(a9Selfcheck('您每天吃 5mg 就行').text, FALLBACK_LINE);
  assert.equal(a9Selfcheck('您这是确诊为高血压').blocked, true);
  assert.equal(a9Selfcheck('您这两天量过血压吗？').blocked, false);
});

test('1.4 M1 协议容错：坏 JSON 与裸文本都当说话内容', () => {
  assert.deepEqual(parseLegacyDecision('{"action":"speak","text":"您好"}'), { action: 'speak', text: '您好' });
  assert.equal(parseLegacyDecision('{"action":"tool","tool":"read_profile","args":{}}').action, 'tool');
  assert.equal(parseLegacyDecision('直接说句话').action, 'speak');
  assert.equal(parseLegacyDecision('{"action": ').text, '{"action":');
});
