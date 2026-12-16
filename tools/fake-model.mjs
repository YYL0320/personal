// 假模型：直接构造 `tool_calls`，不花真实模型的额度也不受网络影响。
//
// 五种形状（tasks 2.8）：1 call / 2 call / 4 call / 非法 JSON / 未注册名。
// 被 `tools/acceptance.mjs step1` 复用（T2 协议一致性），也可以单独跑：
//   node tools/fake-model.mjs

import { mkdtempSync, rmSync } from 'node:fs';import { tmpdir } from 'node:os';
import { join } from 'node:path';

const call = (id, name, args) => ({
  id,
  type: 'function',
  function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
});

export const SCENARIOS = {
  single: {
    finish_reason: 'tool_calls',
    tool_calls: [call('call_1', 'search_knowledge', { query: '血压 158/92 算高吗' })],
  },
  double: {
    finish_reason: 'tool_calls',
    tool_calls: [
      call('call_1', 'search_knowledge', { query: '早上头晕要注意什么' }),
      call('call_2', 'write_fact', { kind: 'symptom', text: '早上起床头晕' }),
    ],
  },
  quad: {
    finish_reason: 'tool_calls',
    tool_calls: [
      call('call_1', 'search_knowledge', { query: '血压高怎么办' }),
      call('call_2', 'write_fact', { kind: 'symptom', text: '后脑发沉' }),
      call('call_3', 'record_reading', { systolic: 158, diastolic: 92, pulse: 76 }),
      call('call_4', 'set_next_agenda', { topic: '睡眠', followup_question: '这周几点睡' }),
    ],
  },
  bad_json: {
    finish_reason: 'tool_calls',
    tool_calls: [call('call_1', 'write_fact', '{"kind":"symptom","text":')],
  },
  unknown: {
    finish_reason: 'tool_calls',
    tool_calls: [call('call_1', 'run_sql', { sql: 'select 1' })],
  },
};

/** 一个符合 transport 形状的假实现：`chat()` 返回预设的 tool_calls。 */
export function createFakeTransport(scenario = 'single', { content = '' } = {}) {
  const s = SCENARIOS[scenario] ?? SCENARIOS.single;
  let calls = 0;
  return {
    model: 'fake',
    get calls() {
      return calls;
    },
    async chat() {
      calls += 1;
      return {
        model: 'fake',
        message: { role: 'assistant', content, tool_calls: s.tool_calls, reasoning_content: null },
        finish_reason: s.finish_reason,
        usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 },
        ms: 1,
      };
    },
  };
}

/** 把一次响应里的 call 全部走一遍 ToolRunner（args_json 进来，信封出去）。 */
export async function dispatch(runner, scenario, { turn_id = 'fake-turn', allowed } = {}) {
  const s = SCENARIOS[scenario] ?? SCENARIOS.single;
  const out = [];
  for (const c of s.tool_calls) {
    const env = await runner.call({
      name: c.function.name,
      args_json: c.function.arguments,
      allowed: allowed ?? runner.names,
      turn_id,
      seq: out.length + 1,
    });
    out.push({ id: c.id, name: c.function.name, env });
  }
  return out;
}

// ---------------------------------------------------------------- 单独跑

const isMain = process.argv[1] && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href;

if (isMain) {
  const { open } = await import('../runtime/db.mjs');
  const { createStore } = await import('../runtime/store.mjs');
  const { createToolRunner } = await import('../runtime/tools.mjs');

  const dir = mkdtempSync(join(tmpdir(), 'fake-model-'));
  const h = open(join(dir, 'patient.sqlite'), { snapshot_dir: join(dir, 'snap') });
  const store = createStore(h);
  const { session } = store.openSession({ patient_id: 'p_fake' });
  const { turn } = store.insertTurn({ session_id: session.id, turn_no: 1 });

  const runner = createToolRunner({
    store,
    session_id: session.id,
    patient_id: 'p_fake',
    turn_id: turn.turn_id,
    retrieve: async () => ({
      verdict: 'clue',
      health: 'ok',
      partial: false,
      index_snapshot: 'snap-fake;cond:高血压',
      results: [{ result_id: 'r1', title_path: ['高血压'], tier: 'base', authority: 'internal', text: '限盐', rank: 1 }],
    }),
  });
  runner.windows.open('W_READING').open('W_FACT').open('W_CLOSING');

  for (const name of Object.keys(SCENARIOS)) {
    const rows = await dispatch(runner, name, { turn_id: turn.turn_id, allowed: runner.names });
    console.log(`\n[${name}] ${rows.length} 个 call`);
    for (const r of rows) {
      console.log(`  ${r.id}  ${r.name}  →  ok=${r.env.ok} code=${r.env.code ?? '-'} hint=${r.env.hint}`);
    }
  }
  (await import('../runtime/db.mjs')).close(h);
  rmSync(dir, { recursive: true, force: true });
}
