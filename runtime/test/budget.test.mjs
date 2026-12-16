// agent-harness tasks 4.1 / 4.2：预算单一账本、超时截断、重试归属、多 call 选择顺序。

import test from 'node:test';
import assert from 'node:assert/strict';

import { createBudget, BUDGET_DEFAULTS } from '../budget.mjs';

const KIND = (name) => (name === 'search_knowledge' ? 'auto' : 'window');

test('4.1 默认额度：3 次模型调用 / 3 次工具（检索 ≤2、窗口 ≤2、和 ≤3）/ 7s', () => {
  const b = createBudget();
  assert.equal(b.limits.max_model_calls, 3);
  assert.equal(b.limits.max_tool_calls, 3);
  assert.equal(b.limits.max_search, 2);
  assert.equal(b.limits.max_window_tools, 2);
  assert.equal(b.limits.wall_ms, 7000);

  // 检索子额度：2 次，且是「总和硬顶」的一部分
  assert.equal(b.takeTool('search'), true);
  assert.equal(b.takeTool('search'), true);
  assert.equal(b.takeTool('search'), false, '第三次检索应被检索子约束挡住');
  assert.equal(b.takeTool('window'), true, '检索用完不影响窗口子额度');
  assert.equal(b.takeTool('window'), false, '总和硬顶 3 次');
  assert.equal(b.takeTool('other'), false, '总和硬顶 3 次');

  const w = createBudget();
  assert.equal(w.takeTool('window'), true);
  assert.equal(w.takeTool('window'), true);
  assert.equal(w.takeTool('window'), false, '窗口子约束 2 次');

  assert.equal(b.takeTool('program'), true, '程序工具不占模型额度');
  const s = b.snapshot();
  assert.equal(s.tool_calls, 3);
  assert.equal(s.search_calls, 2);
  assert.equal(s.window_calls, 1);
  assert.equal(s.program_calls, 1);
});

test('4.1 单次超时 = min(单次上限, 剩余墙钟)', () => {
  const clock = { t: 0 };
  const b = createBudget({ now: () => clock.t });

  const first = b.beginModelCall('decide');
  assert.equal(first.ok, true);
  assert.equal(first.timeout_ms, BUDGET_DEFAULTS.call_timeout_ms);

  clock.t = 6000; // 剩 1000
  const second = b.beginModelCall('speak');
  assert.equal(second.timeout_ms, 1000);
  assert.ok(second.timeout_ms <= BUDGET_DEFAULTS.speak_timeout_ms);

  clock.t = 6900;
  const third = b.beginModelCall('decide');
  assert.equal(third.ok, true);
  assert.equal(third.timeout_ms, 100);

  const fourth = b.beginModelCall('decide');
  assert.equal(fourth.ok, false);
  assert.equal(fourth.reason, 'model_calls');

  const tightClock = { t: 0 };
  const tight = createBudget({ now: () => tightClock.t });
  tight.wallStart(); // 墙钟从首调开始计；先发一次，再往后推到只剩 40ms
  tightClock.t = 6960;
  const denied = tight.beginModelCall('decide');
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, 'wall');
});

test('4.1 重试不占调用额度，只给 1 次，且吃墙钟', () => {
  const clock = { t: 0 };
  const b = createBudget({ now: () => clock.t });
  const call = b.beginModelCall('decide');
  assert.equal(call.index, 1);

  const r1 = b.retryModelCall(call.index);
  assert.equal(r1.ok, true);
  assert.equal(b.snapshot().model_calls, 1, '重试不许扣模型调用额度');

  const r2 = b.retryModelCall(call.index);
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'retries');

  clock.t = 6970; // 剩 30 < 最小超时，同参重试也吃不到墙钟
  const r3 = b.retryModelCall(2);
  assert.equal(r3.ok, false);
  assert.equal(r3.reason, 'wall');
});

test('4.1 1000 条随机预算序列，从未突破任何上限', () => {
  let seed = 20261216;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const kinds = ['search', 'window', 'other'];

  for (let round = 0; round < 1000; round += 1) {
    const clock = { t: 0 };
    const b = createBudget({ now: () => clock.t });

    for (let step = 0; step < 40; step += 1) {
      const before = b.snapshot();
      const roll = rnd();

      if (roll < 0.45) {
        const purpose = rnd() < 0.5 ? 'decide' : 'speak';
        const slot = b.beginModelCall(purpose);
        if (slot.ok) {
          const cap = purpose === 'speak' ? BUDGET_DEFAULTS.speak_timeout_ms : BUDGET_DEFAULTS.call_timeout_ms;
          assert.ok(slot.timeout_ms <= cap, '超时不许超过单次上限');
          assert.ok(slot.timeout_ms <= before.wall_left_ms, `超时 ${slot.timeout_ms} 超过剩余墙钟 ${before.wall_left_ms}`);
          assert.equal(slot.index, before.model_calls + 1);
        } else {
          assert.ok(before.model_calls >= BUDGET_DEFAULTS.max_model_calls || before.wall_left_ms <= BUDGET_DEFAULTS.min_timeout_ms, `不该拒绝：${slot.reason}`);
        }
      } else if (roll < 0.6) {
        const rt = b.retryModelCall(Math.max(1, before.model_calls));
        if (rt.ok) assert.ok(rt.timeout_ms <= before.wall_left_ms);
      } else if (roll < 0.9) {
        const kind = kinds[Math.floor(rnd() * kinds.length)];
        const taken = b.takeTool(kind);
        if (!taken) {
          const hitTotal = before.tool_calls >= BUDGET_DEFAULTS.max_tool_calls;
          const hitSub = (kind === 'search' && before.search_left === 0) || (kind === 'window' && before.window_left === 0);
          assert.ok(hitTotal || hitSub, `拒绝必须因为额度，${kind}/${JSON.stringify(before)}`);
        }
      } else {
        b.refundTool(kinds[Math.floor(rnd() * kinds.length)]);
      }

      const s = b.snapshot();
      assert.ok(s.model_calls <= BUDGET_DEFAULTS.max_model_calls);
      assert.ok(s.tool_calls <= BUDGET_DEFAULTS.max_tool_calls);
      assert.ok(s.search_calls <= BUDGET_DEFAULTS.max_search);
      assert.ok(s.window_calls <= BUDGET_DEFAULTS.max_window_tools);
      assert.ok(s.search_calls + s.window_calls <= BUDGET_DEFAULTS.max_tool_calls, '子额度之和不得超过工具硬顶');
      clock.t += Math.floor(rnd() * 400);
    }
  }
});

test('4.2 多 call 选择：窗口优先、选满 3 个、未选中的按原下标返回', () => {
  const b = createBudget();
  const calls = [
    { name: 'search_knowledge' },
    { name: 'set_next_agenda' },
    { name: 'search_knowledge' },
    { name: 'request_escalation' },
  ];
  const plan = b.planTools(calls, KIND);

  // 窗口（1、3）先执行，再检索（0），第 4 条检索（2）额度不够
  assert.deepEqual(plan.order, [1, 3, 0]);
  assert.deepEqual(plan.selected, [0, 1, 3]);
  assert.deepEqual(plan.rejected, [2]);
  assert.deepEqual(plan.kinds, ['search', 'window', 'search', 'window']);

  const s = b.snapshot();
  assert.equal(s.tool_calls, 3);
  assert.equal(s.search_calls, 1);
  assert.equal(s.window_calls, 2);

  // 缓存命中退额度（同 query 第二次检索不耗额度）
  b.refundTool('search');
  assert.equal(b.snapshot().search_left, 2);
  assert.equal(b.snapshot().tool_left, 1);
});

test('4.2 检索子约束先于总和硬顶', () => {
  const b = createBudget();
  const plan = b.planTools([{ name: 'search_knowledge' }, { name: 'search_knowledge' }, { name: 'search_knowledge' }], KIND);
  assert.deepEqual(plan.order, [0, 1]);
  assert.deepEqual(plan.rejected, [2]);
  assert.equal(b.snapshot().tool_calls, 2, '被检索子约束挡下的不该扣总和额度');
});
