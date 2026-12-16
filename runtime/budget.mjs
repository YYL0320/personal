// 预算单一账本（`M007` §5.1 / tasks 4.1、4.2）。
//
// 一回合只有这一个对象记账：模型调用 3 次、模型发起的工具 3 次、S4 墙钟 7.0s；
// 工具子约束检索 ≤2、窗口 ≤2，两者之和仍受 3 次硬顶。循环器里不许再有第二个计数变量。
//
// 两条不变量（`runtime/test/budget.test.mjs` 用 1000 条随机序列守）：
//   1. 任何计数不超过上限，`search + window` 永远不超过工具硬顶；
//   2. 每次放行模型调用给的超时 = min(单次上限, 当时剩余墙钟)，永不超过剩余墙钟。
//
// 计时器可注入（`M007` §5.2 末段）：墙钟读数全部来自 `now()`，验收把 7s 压到 1/600
// 跑同一组序列；真实时钟只在 `tools/acceptance.mjs step3` 跑一次上限用例。

export const BUDGET_DEFAULTS = Object.freeze({
  max_model_calls: 3,
  max_tool_calls: 3,
  max_search: 2,
  max_window_tools: 2,
  max_retries_per_call: 1,
  wall_ms: 7000,
  call_timeout_ms: 4000,
  speak_timeout_ms: 4500,
  min_timeout_ms: 50,
});

/**
 * @param {{now?:()=>number, limits?:object, timeouts?:object}} [opts]
 *   `limits` 覆盖次数与墙钟；`timeouts` 覆盖 `call_timeout_ms` / `speak_timeout_ms` / `min_timeout_ms`。
 */
export function createBudget(opts = {}) {
  const now = opts.now ?? (() => Date.now());
  const cfg = { ...BUDGET_DEFAULTS, ...(opts.limits ?? {}), ...(opts.timeouts ?? {}) };

  let wallStartedAt = null;
  let model_calls = 0;
  let tool_calls = 0;
  let search_calls = 0;
  let window_calls = 0;
  let program_calls = 0;
  const retries = new Map();

  const wallStart = () => {
    if (wallStartedAt == null) wallStartedAt = now();
    return wallStartedAt;
  };
  const elapsedMs = () => (wallStartedAt == null ? 0 : Math.max(0, now() - wallStartedAt));
  const remainingWallMs = () => Math.max(0, cfg.wall_ms - elapsedMs());

  /**
   * 放行一次模型调用。返回的 `timeout_ms` 就是这次请求该用的超时——
   * 调用方不许再自己算，否则墙钟会被绕过（§5.1「min(单次上限, 剩余墙钟)」）。
   */
  function beginModelCall(purpose = 'decide') {
    wallStart();
    const left = remainingWallMs();
    if (model_calls >= cfg.max_model_calls) {
      return { ok: false, reason: 'model_calls', index: null, timeout_ms: 0, wall_left_ms: left };
    }
    if (left <= cfg.min_timeout_ms) {
      return { ok: false, reason: 'wall', index: null, timeout_ms: 0, wall_left_ms: left };
    }
    model_calls += 1;
    const cap = purpose === 'speak' ? cfg.speak_timeout_ms : cfg.call_timeout_ms;
    return { ok: true, index: model_calls, timeout_ms: Math.max(cfg.min_timeout_ms, Math.min(cap, left)), wall_left_ms: left };
  }

  /** 同参重试：不占模型调用额度，占重试额度与墙钟（D13）。 */
  function retryModelCall(index) {
    wallStart();
    const used = retries.get(index) ?? 0;
    if (used >= cfg.max_retries_per_call) return { ok: false, reason: 'retries', timeout_ms: 0 };
    const left = remainingWallMs();
    if (left <= cfg.min_timeout_ms) return { ok: false, reason: 'wall', timeout_ms: 0, wall_left_ms: left };
    retries.set(index, used + 1);
    return { ok: true, timeout_ms: Math.max(cfg.min_timeout_ms, Math.min(cfg.call_timeout_ms, left)), wall_left_ms: left };
  }

  function canTakeTool(kind = 'other') {
    if (kind === 'program') return true; // 程序工具不占模型额度（按步序固定）
    if (tool_calls >= cfg.max_tool_calls) return false;
    if (kind === 'search') return search_calls < cfg.max_search;
    if (kind === 'window') return window_calls < cfg.max_window_tools;
    return true;
  }

  function takeTool(kind = 'other') {
    if (!canTakeTool(kind)) return false;
    if (kind === 'program') {
      program_calls += 1;
      return true;
    }
    tool_calls += 1;
    if (kind === 'search') search_calls += 1;
    if (kind === 'window') window_calls += 1;
    return true;
  }

  /** 同 query 第二次走缓存：不耗额度（`M007` §3.3）。只有检索/窗口有"执行了但没花额度"的情况。 */
  function refundTool(kind = 'other') {
    // 子额度为 0 时不许退：否则退出来的总和额度会凭空多一次（预算被绕过的经典写法）
    if (kind === 'search') {
      if (search_calls <= 0) return;
      search_calls -= 1;
    } else if (kind === 'window') {
      if (window_calls <= 0) return;
      window_calls -= 1;
    } else {
      return; // 程序工具与未注册名没有缓存这一说
    }
    tool_calls = Math.max(0, tool_calls - 1);
  }

  /**
   * 多 call 响应的截断与重排（§5.1 末段 / tasks 4.2）。
   *
   * 执行序按类优先级：窗口 > 检索 > 其它（未注册名垫底，仍占额度）；
   * 选满剩余工具额度为止。返回的 `order` 是执行序，`selected` 是按原下标排序的集合，
   * `rejected` 也是原下标——回填必须按 `tool_calls` 原序，重排只发生在执行侧。
   */
  function planTools(calls = [], classify = () => 'other') {
    const entries = calls.map((c, i) => {
      const raw = classify(c?.name ?? c?.function?.name ?? '');
      // 注册表里甲类叫 `auto`，预算里叫检索；两种写法都认，别让调用方去背名字
      const kind = raw === 'window' ? 'window' : raw === 'search' || raw === 'auto' ? 'search' : 'other';
      return { i, kind };
    });
    const order = [];
    const rejected = [];
    for (const kind of ['window', 'search', 'other']) {
      for (const e of entries.filter((x) => x.kind === kind)) {
        if (takeTool(kind)) order.push(e.i);
        else rejected.push(e.i);
      }
    }
    return {
      selected: [...order].sort((a, b) => a - b),
      order,
      rejected: rejected.sort((a, b) => a - b),
      kinds: entries.map((e) => e.kind),
    };
  }

  /** `P11.budget` 的形状（键名与 `prompt.mjs` 的 v2p11 对齐）。 */
  function snapshot() {
    return {
      model_left: Math.max(0, cfg.max_model_calls - model_calls),
      tool_left: Math.max(0, cfg.max_tool_calls - tool_calls),
      search_left: Math.max(0, cfg.max_search - search_calls),
      window_left: Math.max(0, cfg.max_window_tools - window_calls),
      wall_left_ms: remainingWallMs(),
      model_calls,
      tool_calls,
      search_calls,
      window_calls,
      program_calls,
    };
  }

  return {
    limits: cfg,
    beginModelCall,
    retryModelCall,
    canTakeTool,
    takeTool,
    refundTool,
    planTools,
    snapshot,
    wallStart,
    elapsedMs,
    remainingWallMs,
  };
}
