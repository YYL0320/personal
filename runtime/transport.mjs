// OpenAI 兼容传输层：只负责「发请求、收响应、归一错误」。
//
// 零依赖（`ADR 0004`）：Node 内置 fetch，不引 `openai` SDK/框架。
// 分层（`M007` §5.2）：transport 只管协议，预算 / 校验 / 执行 / 出口都在 loop。
//
// 2026-12-16 T1 实测（`docs/handoffs/2026-12-16-T1-能力矩阵.md`）：
//   - `thinking` 默认 enabled，必须每次显式关；
//   - `finish_reason=length` 会出现在截断时；
//   - 服务端**不校验**回填完整性，一个 id 一条 tool 消息只能靠调用方自校验。

export const DEFAULT_MODEL = 'mimo-v2.6-pro-ultraspeed';
export const DEFAULT_BASE_URL = 'https://api.xiaomimimo.com/v1';

/** 模型调用失败。`retryable` 决定同参重试一次还是直接走兜底（`M007` §5.1）。 */
export class ModelCallError extends Error {
  constructor(message, { code = 'llm_failed', retryable = false, status = 0, ms = 0 } = {}) {
    super(message);
    this.name = 'ModelCallError';
    this.code = code;
    this.retryable = retryable;
    this.status = status;
    this.ms = ms;
  }
}

/**
 * @param {{baseUrl?:string, apiKey:string, model?:string, timeoutMs?:number,
 *          fetchImpl?:Function, now?:()=>number}} opts
 */
export function createTransport(opts = {}) {
  const baseUrl = (opts.baseUrl ?? process.env.MIMO_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/$/, '');
  const apiKey = opts.apiKey ?? process.env.MIMO_API_KEY;
  const model = opts.model ?? process.env.MIMO_LLM ?? DEFAULT_MODEL;
  const timeoutMs = opts.timeoutMs ?? 4000;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? (() => Date.now());

  if (!apiKey) throw new Error('transport 需要 MIMO_API_KEY');

  /**
   * 一次非流式调用（v1 收全响应再往下走）。
   * @returns {Promise<{message:{role:string,content:string,tool_calls:Array},finish_reason:string|null,usage:object|null,model:string,ms:number}>}
   */
  async function chat({
    messages,
    tools = null,
    maxCompletionTokens = null,
    temperature = null,
    topP = null,
    thinking = 'disabled',
    signal = null,
    timeout = timeoutMs,
  }) {
    const body = { model, messages, stream: false };
    if (tools?.length) body.tools = tools;
    if (maxCompletionTokens != null) body.max_completion_tokens = maxCompletionTokens;
    if (temperature != null) body.temperature = temperature;
    if (topP != null) body.top_p = topP;
    // 显式关思考：不传时服务端默认 enabled（T1 第 3 项实测）
    if (thinking) body.thinking = { type: thinking };

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error('timeout')), timeout);
    const merged = signal ? AbortSignal.any([signal, ac.signal]) : ac.signal;
    const t0 = now();

    let res;
    try {
      res = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'api-key': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: merged,
      });
    } catch (e) {
      const timedOut = ac.signal.aborted;
      throw new ModelCallError(timedOut ? `模型调用超时（${timeout}ms）` : `模型调用失败：${e?.message ?? e}`, {
        code: timedOut ? 'timeout' : 'llm_failed',
        retryable: true,
        ms: now() - t0,
      });
    } finally {
      clearTimeout(timer);
    }

    const text = await res.text().catch(() => '');
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    const ms = now() - t0;

    if (!res.ok) {
      const detail = json?.error?.message ?? text.slice(0, 200) ?? '';
      throw new ModelCallError(`HTTP ${res.status}：${detail}`, {
        code: res.status === 429 ? 'rate_limited' : 'http_error',
        // 4xx 里除了 429 都是参数问题，重试没有意义
        retryable: res.status === 429 || res.status >= 500,
        status: res.status,
        ms,
      });
    }

    const choice = json?.choices?.[0];
    if (!choice || !choice.message) {
      throw new ModelCallError('模型返回空响应（没有 choices[0].message）', {
        code: 'empty_response',
        retryable: true,
        status: res.status,
        ms,
      });
    }

    const m = choice.message;
    return {
      model: json.model ?? model,
      message: {
        role: 'assistant',
        content: typeof m.content === 'string' ? m.content : '',
        tool_calls: normalizeToolCalls(m.tool_calls),
        // thinking 关掉时不会有 reasoning_content；留着只为万一被误开时能看见
        reasoning_content: m.reasoning_content ?? null,
        // 状态提议（`M011` §6.9.2）：供应商支持结构化输出时透传，字段校验由 runtime/affect.mjs 做
        ...(m.affect_delta && typeof m.affect_delta === 'object' ? { affect_delta: m.affect_delta } : {}),
      },
      finish_reason: choice.finish_reason ?? null,
      usage: json.usage ?? null,
      ms,
    };
  }

  return { chat, model, baseUrl, timeoutMs };
}

/** `tool_calls[].function.arguments` 是模型生成的字符串，可能不是合法 JSON——留给上层判 `invalid_args`。 */
export function normalizeToolCalls(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((c, i) => ({
    id: c?.id ?? `call_${i}`,
    name: c?.function?.name ?? '',
    arguments: c?.function?.arguments ?? '',
    type: c?.type ?? 'function',
  }));
}

/**
 * 构造回填用的消息（T2）：assistant 原样回显 + 一 call 一条 tool、顺序与 `tool_calls` 一致。
 *
 * 为什么在这里自己校验：2026-12-16 实测 MiMo **不校验**回填完整性（双 call 只回一条仍 200），
 * 错了不报错，只会让下一轮基于残缺上下文。所以这条约束只能客户端兜。
 *
 * @param {{content?:string, tool_calls:Array}} assistantMessage 模型原始消息
 * @param {Array<{id:string, content:string}>} results 与 tool_calls 等长的结果（按原序或按 id 都能对）
 * @returns {Array<object>} [assistantEcho, ...toolMessages]
 */
export function buildToolResultMessages(assistantMessage, results = []) {
  const calls = normalizeToolCalls(assistantMessage?.tool_calls);
  const byId = new Map(results.map((r) => [r.id, r]));
  const missing = calls.filter((c) => !byId.has(c.id)).map((c) => c.id);
  if (missing.length) {
    throw new Error(`回填缺结果：${missing.join(',')}（有 call 就必须有一条 tool 消息）`);
  }
  if (results.length !== calls.length) {
    throw new Error(`回填结果数 ${results.length} ≠ tool_calls 数 ${calls.length}`);
  }
  return [
    {
      role: 'assistant',
      content: assistantMessage?.content ?? '',
      tool_calls: assistantMessage.tool_calls,
    },
    ...calls.map((c) => ({
      role: 'tool',
      tool_call_id: c.id,
      content: byId.get(c.id).content,
    })),
  ];
}
