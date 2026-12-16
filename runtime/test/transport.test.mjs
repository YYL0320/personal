// agent-harness tasks 1.2：transport 四条路径（200 / 5xx / 空响应 / 超时）。

import test from 'node:test';
import assert from 'node:assert/strict';

import { createTransport, ModelCallError, normalizeToolCalls } from '../transport.mjs';

const make = (res) =>
  createTransport({
    apiKey: 'test-key',
    baseUrl: 'https://example.invalid/v1',
    fetchImpl: async () => res,
    now: () => 0,
    timeoutMs: 50,
  });

const jsonRes = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

test('1.2 200：tool_calls 被归一，usage / finish_reason 原样带出', async () => {
  const t = make(
    jsonRes(200, {
      model: 'mimo-v2.6-pro-ultraspeed',
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'search_knowledge', arguments: '{"query":"x"}' } }],
          },
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, prompt_tokens_details: { cached_tokens: 8 } },
    })
  );
  const r = await t.chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.finish_reason, 'tool_calls');
  assert.equal(r.message.tool_calls.length, 1);
  assert.equal(r.message.tool_calls[0].name, 'search_knowledge');
  assert.equal(r.message.tool_calls[0].arguments, '{"query":"x"}');
  assert.equal(r.usage.prompt_tokens_details.cached_tokens, 8);
});

test('1.2 5xx：retryable=true；400：retryable=false', async () => {
  await assert.rejects(() => make(jsonRes(503, { error: { message: 'busy' } })).chat({ messages: [] }), (e) => {
    assert.ok(e instanceof ModelCallError);
    assert.equal(e.retryable, true);
    assert.equal(e.status, 503);
    assert.match(e.message, /busy/);
    return true;
  });
  await assert.rejects(() => make(jsonRes(400, { error: { message: 'bad schema' } })).chat({ messages: [] }), (e) => {
    assert.equal(e.retryable, false);
    assert.equal(e.code, 'http_error');
    return true;
  });
});

test('1.2 空响应：没有 choices[0].message → empty_response 且可重试', async () => {
  await assert.rejects(() => make(jsonRes(200, {})).chat({ messages: [] }), (e) => {
    assert.equal(e.code, 'empty_response');
    assert.equal(e.retryable, true);
    return true;
  });
  await assert.rejects(() => make(jsonRes(200, 'not json')).chat({ messages: [] }), (e) => {
    assert.equal(e.code, 'empty_response');
    return true;
  });
});

test('1.2 超时：AbortController 打断 → code=timeout', async () => {
  const t = createTransport({
    apiKey: 'k',
    baseUrl: 'https://example.invalid/v1',
    timeoutMs: 20,
    now: () => 0,
    fetchImpl: (_url, init) =>
      new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }),
  });
  await assert.rejects(() => t.chat({ messages: [] }), (e) => {
    assert.equal(e.code, 'timeout');
    assert.equal(e.retryable, true);
    return true;
  });
});

test('1.2 请求体固定：thinking 显式关闭、不传 parallel_tool_calls', async () => {
  let seen = null;
  const t = createTransport({
    apiKey: 'k',
    baseUrl: 'https://example.invalid/v1',
    fetchImpl: async (_url, init) => {
      seen = JSON.parse(init.body);
      return jsonRes(200, { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '好' } }] });
    },
    now: () => 0,
  });
  await t.chat({ messages: [{ role: 'user', content: 'hi' }], maxCompletionTokens: 64 });
  assert.deepEqual(seen.thinking, { type: 'disabled' });
  assert.equal(seen.stream, false);
  assert.equal(seen.max_completion_tokens, 64);
  assert.equal('parallel_tool_calls' in seen, false);
  assert.equal(normalizeToolCalls(undefined).length, 0);
});
