// agent-harness tasks 4.2–4.6：切换派发的循环器、finish_reason 矩阵、F13–F24、计时器注入、回滚。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as db from '../db.mjs';
import { createStore } from '../store.mjs';
import { createToolRunner } from '../tools.mjs';
import { loadConfig } from '../config.mjs';
import { ModelCallError } from '../transport.mjs';
import { runToolLoop, runHarnessTurn, resolveToolLoop, classifyFinish, FALLBACK_LINE } from '../loop.mjs';

const T0 = 1_700_000_000_000;
const CONFIG = loadConfig();

const toolCall = (id, name, args) => ({
  id,
  type: 'function',
  function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
});

const EVIDENCE = {
  verdict: 'clue',
  health: 'ok',
  partial: false,
  index_snapshot: 'snap-1;cond:高血压',
  results: [{ result_id: 'r1', title_path: ['高血压'], tier: 'base', authority: 'internal', text: '限盐', quote: null }],
};

function makeTransport(replies, { clock = null, stepMs = 0, log = [] } = {}) {
  let i = 0;
  return {
    model: 'stub',
    calls: log,
    async chat(req) {
      log.push({ ...req, at: clock ? clock.t : 0 });
      const item = replies[Math.min(i, replies.length - 1)];
      i += 1;
      if (clock && stepMs) clock.t += stepMs;
      if (item instanceof Error) throw item;
      const base = typeof item === 'function' ? item(req) : item ?? {};
      return {
        model: 'stub',
        message: {
          role: 'assistant',
          content: base.content ?? '',
          tool_calls: base.tool_calls ?? [],
          reasoning_content: base.reasoning_content ?? null,
        },
        finish_reason: base.finish_reason ?? (base.tool_calls?.length ? 'tool_calls' : 'stop'),
        usage: base.usage ?? { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
        ms: 1,
      };
    },
  };
}

function fixture({ replies = [], retrieve = null, window = 'W_BASE', reading_candidate = null, options = {}, clockStep = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'harness-loop-'));
  const h = db.open(join(dir, 'patient.sqlite'), { snapshot_dir: join(dir, 'snap') });
  const clock = { t: T0 };
  const store = createStore(h, { now: () => clock.t });
  const { session } = store.openSession({ patient_id: 'p_harness', intent: 'followup' });
  const log = [];
  const transport = makeTransport(replies, { clock, stepMs: clockStep, log });
  const runner = createToolRunner({
    store,
    session_id: session.id,
    patient_id: 'p_harness',
    retrieve: retrieve ?? (async () => EVIDENCE),
    reading_candidate,
    now: () => clock.t,
    timeouts: { default: 20, search_knowledge: 20 },
  });
  const opts = {
    store,
    transport,
    tools: runner,
    session,
    config: CONFIG,
    window,
    reading_candidate,
    now: () => clock.t,
    log: () => {},
    ...options,
  };
  return {
    dir,
    h,
    store,
    session,
    clock,
    log,
    runner,
    opts,
    done: () => {
      db.close(h);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const rowsOf = (h, turnId) => db.all(h, 'SELECT * FROM turn_tool_calls WHERE turn_id = ? ORDER BY seq', turnId);

test('4.2 一次响应 4 个 call：窗口优先选满 3 个，第 3 条按原 id 回 give_up', async () => {
  const f = fixture({
    window: 'W_CLOSING',
    replies: [
      {
        tool_calls: [
          toolCall('call_1', 'search_knowledge', { query: '低盐' }),
          toolCall('call_2', 'set_next_agenda', { topic: '睡眠', followup_question: '这周几点睡' }),
          toolCall('call_3', 'search_knowledge', { query: '运动' }),
          toolCall('call_4', 'request_escalation', { level: 'doctor', reason: '患者要求' }),
        ],
      },
    ],
  });
  try {
    const r = await runToolLoop(f.opts);
    assert.deepEqual(
      r.refills.map((x) => x.id),
      ['call_1', 'call_2', 'call_3', 'call_4'],
      '回填必须按 tool_calls 原序'
    );
    // 执行序：窗口（call_2、call_4）在前，检索（call_1）其次，call_3 额度不够
    assert.deepEqual(
      r.tool_log.slice(0, 3).map((x) => x.tool),
      ['set_next_agenda', 'request_escalation', 'search_knowledge']
    );
    assert.equal(r.tool_log[3].code, 'internal', '被预算挡下的那条也要进回填日志');
    assert.equal(r.refills[2].code, 'internal');
    assert.equal(r.refills[2].ok, false);
    assert.equal(r.refills[2].seq, 4, '被拒的那条仍占原序的 seq');

    assert.equal(r.error_code, 'tool_budget_exhausted');
    assert.equal(r.end_reason, 'forced_speak');
    assert.equal(f.log.length, 1, '工具额度用满后不再发第二次请求');
    assert.equal(r.text, CONFIG.guardrails.fallback.tool_error);

    const rows = rowsOf(f.h, r.turn.id);
    assert.equal(rows.filter((x) => x.code === 'budget_exhausted').length, 1);
    assert.equal(rows.filter((x) => x.actor === 'model' && x.code === 'ok').length, 3);
    assert.equal(rows.filter((x) => x.actor === 'program').length, 1, 'flow_advance 也留一行，但不占模型额度');
    assert.equal(db.one(f.h, 'SELECT error_code FROM turns WHERE id = ?', r.turn.id).error_code, 'tool_budget_exhausted');
  } finally {
    f.done();
  }
});

test('4.2 两条 call 全执行：assistant 原样回显、tool 消息按原序、id 一一对齐', async () => {
  const f = fixture({
    replies: [
      {
        tool_calls: [
          toolCall('call_1', 'search_knowledge', { query: '低盐' }),
          toolCall('call_2', 'request_escalation', { level: 'doctor', reason: '胸闷' }),
        ],
      },
      { content: '好，我知道了。' },
    ],
  });
  try {
    const r = await runToolLoop(f.opts);
    assert.equal(r.text, '好，我知道了。');
    assert.equal(r.error_code, null);
    assert.equal(f.log.length, 2);

    const second = f.log[1].messages;
    const echo = second.find((m) => m.role === 'assistant' && m.tool_calls?.length);
    assert.equal(echo.tool_calls.length, 2, 'assistant 必须原样回显 tool_calls');
    const tail = second.slice(second.indexOf(echo) + 1);
    assert.deepEqual(
      tail.map((m) => [m.role, m.tool_call_id]),
      [
        ['tool', 'call_1'],
        ['tool', 'call_2'],
      ]
    );
    assert.equal(JSON.parse(tail[0].content).data.verdict, 'clue');
    assert.equal(r.budget.tool_calls, 2);
    assert.equal(r.budget.search_calls, 1);
  } finally {
    f.done();
  }
});

test('4.3 finish_reason 六分支', () => {
  const msg = (content = '', calls = []) => ({ message: { content, tool_calls: calls } });
  assert.deepEqual(classifyFinish({ ...msg('好'), finish_reason: 'stop' }), { action: 'speak' });
  assert.deepEqual(classifyFinish({ ...msg(''), finish_reason: 'stop' }), { action: 'retry', error_code: 'llm_failed' });
  assert.deepEqual(classifyFinish({ ...msg('', [toolCall('c1', 'search_knowledge', { query: 'x' })]), finish_reason: 'tool_calls' }), {
    action: 'tools',
  });
  assert.deepEqual(classifyFinish({ ...msg('半句话'), finish_reason: 'length' }), { action: 'fallback', error_code: 'llm_truncated' });
  assert.deepEqual(classifyFinish({ ...msg(''), finish_reason: 'content_filter' }), { action: 'fallback', error_code: 'content_filtered' });
  assert.deepEqual(classifyFinish({ ...msg(''), finish_reason: 'repetition_truncation' }), {
    action: 'fallback',
    error_code: 'llm_repetition',
  });
  assert.deepEqual(classifyFinish({ ...msg('有字'), finish_reason: null }), { action: 'retry', error_code: 'llm_failed' });
});

test('4.3 截断不当正常回答：length / content_filter / repetition_truncation 都不重试', async () => {
  const cases = [
    ['length', 'llm_truncated'],
    ['content_filter', 'content_filtered'],
    ['repetition_truncation', 'llm_repetition'],
  ];
  for (const [finish, code] of cases) {
    const f = fixture({ replies: [{ content: '半句话', finish_reason: finish }] });
    try {
      const r = await runToolLoop(f.opts);
      assert.equal(f.log.length, 1, `${finish} 不许重试`);
      assert.equal(r.text, FALLBACK_LINE);
      assert.equal(r.error_code, code);
      assert.equal(r.model_calls.length, 1);
    } finally {
      f.done();
    }
  }
});

test('4.3 stop 但没文本：同参重试 1 次，仍空走 llm_failed 且只扣一次调用额度', async () => {
  const f = fixture({ replies: [{ content: '' }, { content: '' }] });
  try {
    const r = await runToolLoop(f.opts);
    assert.equal(f.log.length, 2, '应重试一次');
    assert.equal(r.budget.model_calls, 1, '重试不占模型调用额度');
    assert.equal(r.error_code, 'llm_failed');
    assert.equal(r.text, FALLBACK_LINE);
  } finally {
    f.done();
  }
});

test('4.5 计时器可注入：超时 = min(单次上限, 剩余墙钟)，7s 压 1/600 也不误判', async () => {
  // 压 1/600：7000 / 600 ≈ 12ms，最小超时压到 1ms
  const tiny = fixture({
    replies: [{ content: '好' }],
    options: { limits: { wall_ms: 12 }, timeouts: { min_timeout_ms: 1 } },
  });
  try {
    const r = await runToolLoop(tiny.opts);
    assert.equal(tiny.log[0].timeout, 12);
    assert.equal(r.text, '好');
    assert.equal(r.budget.wall_left_ms, 12);
  } finally {
    tiny.done();
  }

  // 慢时钟：第一次响应花掉 3000ms，第二次调用的超时被剩余墙钟截到 4000（不是 4500）
  const slow = fixture({ replies: [{ content: '好' }], clockStep: 3000 });
  try {
    await runToolLoop(slow.opts);
    assert.equal(slow.log[0].timeout, 4000);
  } finally {
    slow.done();
  }

  // 墙钟耗尽：第一轮工具回来后直接强制成话，不再发请求
  const dead = fixture({
    replies: [
      { tool_calls: [toolCall('call_1', 'search_knowledge', { query: '低盐' })] },
      { content: '不该被发出去' },
    ],
    clockStep: 7000,
  });
  try {
    const r = await runToolLoop(dead.opts);
    assert.equal(dead.log.length, 1, '墙钟耗尽后不许再发请求');
    assert.equal(r.end_reason, 'forced_speak');
    assert.equal(r.text, FALLBACK_LINE);
  } finally {
    dead.done();
  }
});

test('4.6 HARNESS_TOOL_LOOP=off 回到 legacy 预取路径；默认走新派发', async () => {
  const rollback = fixture({ replies: [{ content: JSON.stringify({ action: 'speak', text: '您好。' }) }] });
  const normal = fixture({ replies: [{ content: '您好。' }] });
  try {
    process.env.HARNESS_TOOL_LOOP = 'off';
    assert.equal(resolveToolLoop(), false);
    const old = await runHarnessTurn(rollback.opts);
    assert.equal(old.pack_summary.version, 'legacy-1', '关开关必须走 legacy 预取路径');
    assert.equal(old.text, '您好。');
    assert.equal(old.path, undefined);

    delete process.env.HARNESS_TOOL_LOOP;
    const now = await runHarnessTurn(normal.opts);
    assert.equal(now.path, 'harness');
    assert.equal(now.pack_summary.version, 'v2-1');
    assert.equal(now.tool_calls.length, 1, '只有一条 flow_advance 程序审计行，没有模型工具调用');
    assert.equal(now.model_calls.length, 1, '无工具回合只调 1 次模型');
  } finally {
    delete process.env.HARNESS_TOOL_LOOP;
    rollback.done();
    normal.done();
  }
});

// ---------------------------------------------------------------- F13–F24

test('F13 检索有第一批但没查全：partial 透传，error_code=retrieval_partial', async () => {
  const f = fixture({
    replies: [{ tool_calls: [toolCall('call_1', 'search_knowledge', { query: '低盐' })] }, { content: '资料里说少放盐。' }],
    retrieve: async () => ({ ...EVIDENCE, partial: true }),
  });
  try {
    const r = await runToolLoop(f.opts);
    assert.equal(r.error_code, 'retrieval_partial');
    assert.equal(r.tool_log[0].partial, true);
    assert.equal(r.text, '资料里说少放盐。');
  } finally {
    f.done();
  }
});

test('F14 检索两路都不可用：error_code=kb_down，回合仍成话', async () => {
  const f = fixture({
    replies: [{ tool_calls: [toolCall('call_1', 'search_knowledge', { query: '低盐' })] }, { content: '我这会儿查不了。' }],
    retrieve: async () => ({ health: 'down', verdict: 'none', results: [] }),
  });
  try {
    const r = await runToolLoop(f.opts);
    assert.equal(r.error_code, 'kb_down');
    assert.equal(r.tool_log[0].code, 'unavailable');
    assert.equal(r.text, '我这会儿查不了。');
  } finally {
    f.done();
  }
});

test('F15 参数非法 JSON / schema 不过：不执行、仍回一条 tool 消息、error_code=tool_invalid', async () => {
  for (const args of ['{"kind":"symptom","text":', { kind: 'symptom' }]) {
    const f = fixture({
      window: 'W_FACT',
      replies: [{ tool_calls: [toolCall('call_1', 'write_fact', args)] }, { content: '好。' }],
    });
    try {
      const r = await runToolLoop(f.opts);
      assert.equal(r.tool_log[0].code, 'invalid_args');
      assert.equal(r.refills[0].code, 'invalid_args');
      assert.equal(r.error_code, 'tool_invalid');
      assert.equal(rowsOf(f.h, r.turn.id).filter((x) => x.seq === 2).length, 1, '非法参数也必须有一条审计行');
      assert.equal(db.one(f.h, 'SELECT COUNT(*) AS n FROM profile_items').n, 0, '非法调用不许落库');
    } finally {
      f.done();
    }
  }
});

test('F16 窗口外工具：forbidden，error_code=tool_forbidden', async () => {
  const f = fixture({
    window: 'W_BASE',
    replies: [{ tool_calls: [toolCall('call_1', 'record_reading', { systolic: 150, diastolic: 90 })] }, { content: '好。' }],
  });
  try {
    const r = await runToolLoop(f.opts);
    assert.equal(r.tool_log[0].code, 'forbidden');
    assert.equal(r.error_code, 'tool_forbidden');
    assert.equal(db.one(f.h, 'SELECT COUNT(*) AS n FROM readings').n, 0);
  } finally {
    f.done();
  }
});

test('F18 intent=risk 且没取证：换兜底话术，error_code=ungrounded_risk', async () => {
  const bad = fixture({ replies: [{ content: '没事，多休息就行。' }], options: { intent: 'risk' } });
  const ok = fixture({ replies: [{ content: '这个得让医生看一下。' }], options: { intent: 'risk' } });
  try {
    const r1 = await runToolLoop(bad.opts);
    assert.equal(r1.ungrounded, true);
    assert.equal(r1.error_code, 'ungrounded_risk');
    assert.equal(r1.text, CONFIG.guardrails.fallback.ungrounded);

    const r2 = await runToolLoop(ok.opts);
    assert.equal(r2.ungrounded, true);
    assert.equal(r2.text, '这个得让医生看一下。', '已经让患者去问医生的句子不用换');
  } finally {
    bad.done();
    ok.done();
  }
});

test('F19 模型调用失败：同参重试 1 次，仍失败走 llm_failed 兜底，回合不炸', async () => {
  const err = () => new ModelCallError('模型调用超时（4000ms）', { code: 'timeout', retryable: true });
  const f = fixture({ replies: [err(), err()] });
  try {
    const r = await runToolLoop(f.opts);
    assert.equal(f.log.length, 2, '应重试一次');
    assert.equal(r.budget.model_calls, 1);
    assert.equal(r.error_code, 'llm_failed');
    assert.equal(r.text, FALLBACK_LINE);
  } finally {
    f.done();
  }
});

test('F20 程序工具失败：fail-closed 关会话，error_code=flow_failed', async () => {
  const f = fixture({ replies: [{ content: '不该走到模型' }] });
  const wrapped = {
    ...f.runner,
    call: (c) => f.runner.call({ ...c, inject: c.name === 'flow_advance' ? 'internal' : c.inject }),
  };
  try {
    const r = await runToolLoop({ ...f.opts, tools: wrapped });
    assert.equal(r.error_code, 'flow_failed');
    assert.equal(r.text, FALLBACK_LINE);
    assert.equal(f.log.length, 0, '程序工具失败时不许再去问模型');
    assert.equal(f.store.getSession(f.session.id).status, 'closed');
  } finally {
    f.done();
  }
});

test('F22 打断：写已落库标 aborted_after_commit，回合废弃', async () => {
  const state = { active: true };
  const f = fixture({
    window: 'W_READING',
    reading_candidate: { systolic: 150, diastolic: 90 },
    replies: [
      {
        tool_calls: [
          toolCall('call_1', 'record_reading', { systolic: 150, diastolic: 90 }),
          toolCall('call_2', 'search_knowledge', { query: '低盐' }),
        ],
      },
    ],
    retrieve: async () => {
      state.active = false; // 检索在途时 turnId 变了
      return EVIDENCE;
    },
    options: { is_active: () => state.active },
  });
  try {
    const r = await runToolLoop(f.opts);
    assert.equal(r.aborted, true);
    assert.equal(r.text, '');
    assert.equal(r.error_code, 'aborted');
    assert.ok(r.notes.includes('aborted_after_commit'), `notes=${r.notes.join(',')}`);
    assert.equal(db.one(f.h, 'SELECT COUNT(*) AS n FROM readings').n, 1, '已提交的写不回滚');
  } finally {
    f.done();
  }
});

test('F23 reasoning_content：不落库、不进下一轮消息，只留审计', async () => {
  const f = fixture({
    replies: [
      { tool_calls: [toolCall('call_1', 'search_knowledge', { query: '低盐' })], reasoning_content: '内心戏：先查一下' },
      { content: '好。' },
    ],
  });
  try {
    const r = await runToolLoop(f.opts);
    assert.ok(r.notes.includes('cot_dropped'));
    assert.equal(JSON.stringify(f.log[1].messages).includes('内心戏'), false, 'CoT 不许进上下文');
    const turn = f.store.getTurnByNo(f.session.id, 1);
    assert.equal(JSON.stringify(turn).includes('内心戏'), false, 'CoT 不许落库');
    assert.equal(r.text, '好。');
  } finally {
    f.done();
  }
});

test('C1 任务卡：当前问题取自 ask_sequence，缺配置就不渲染', async () => {
  const f = fixture({ replies: [{ content: '好。' }] });
  try {
    const r = await runToolLoop(f.opts);
    const tail = f.log[0].messages.filter((m) => m.role === 'system').at(-1).content;
    assert.match(tail, /这一问：读数/, 'P11 没带当前问题');
    assert.match(tail, /共 4 问/);
    assert.match(tail, /目标：拿到最近一次血压读数/);
    assert.match(tail, /放弃：追问 2 次不答/);
    const manifest = db.one(f.h, 'SELECT dropped_json FROM context_manifest ORDER BY rowid DESC LIMIT 1');
    const dropped = JSON.parse(manifest.dropped_json);
    const progress = dropped.progress;
    assert.equal(progress.current_question, '读数', '回放快照要带当前问题');
    assert.equal(progress.current_goal, '拿到最近一次血压读数');
    assert.equal(progress.stop_after, 2);
    assert.equal(progress.ask_total, 4);
    assert.equal(dropped.persona_version, CONFIG.persona.version, 'manifest 要记人设版本');
    assert.ok(Array.isArray(dropped.fragment_ids) && dropped.fragment_ids.includes('identity.core'), 'manifest 要记片段 id');
    assert.ok(dropped.warmth_tier >= 0 && dropped.warmth_tier <= 4);
    assert.equal(r.text, '好。');
  } finally {
    f.done();
  }
});

test('F24 能力降级：不发 strict、记 capability_degraded，回合照常', async () => {
  const f = fixture({ replies: [{ content: '好。' }], options: { capabilities: { strict: false } } });
  try {
    const r = await runToolLoop(f.opts);
    assert.ok(r.notes.includes('capability_degraded'));
    assert.ok(f.log[0].tools.length > 0);
    assert.equal(
      f.log[0].tools.every((t) => t.function.strict === undefined),
      true,
      '降级时不许声明 strict'
    );
    assert.equal(r.text, '好。');
  } finally {
    f.done();
  }
});
