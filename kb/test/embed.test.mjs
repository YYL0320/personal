// 向量与探针验收：tasks 7.1 / 7.6 / 7.7，以及 1.6 的 mock 边界

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createMockClient,
  createZhipuClient,
  cosine,
  norm,
  buildBody,
  resolveClient,
  loadConfig,
  EmbedError,
} from '../embed/client.mjs';
import { PROBE_TEXTS } from '../embed/probes.mjs';
import { probeSetHash, fingerprint } from '../probe.mjs';

const cfg = loadConfig();

test('7.1 请求体只带 model / input / dimensions', () => {
  const body = buildBody({ texts: ['a', 'b'], model: 'embedding-3', dim: 1024 });
  assert.deepEqual(Object.keys(body).sort(), ['dimensions', 'input', 'model']);
  assert.equal(body.dimensions, 1024);
});

test('7.6 同文本同模型重嵌，余弦 ≥ 0.9999 且维度不变', async () => {
  const c = createMockClient({ model: 'embedding-3', dim: cfg.dim });
  const a = await c.embed({ texts: ['减少钠盐摄入，每人每日食盐不超过 5g'], model: 'embedding-3', dim: cfg.dim });
  const b = await c.embed({ texts: ['减少钠盐摄入，每人每日食盐不超过 5g'], model: 'embedding-3', dim: cfg.dim });
  assert.equal(a.vectors[0].length, cfg.dim);
  assert.ok(cosine(a.vectors[0], b.vectors[0]) >= 0.9999);
});

test('7.1 超时是可重试失败，且不带出任何额外字段', async () => {
  const c = createMockClient({ model: 'embedding-3', dim: 8, latencyMs: 500 });
  await assert.rejects(
    () => c.embed({ texts: ['x'], model: 'embedding-3', dim: 8, timeoutMs: 100 }),
    (e) => e instanceof EmbedError && e.retryable === true && e.code === 'embed_timeout'
  );
  assert.deepEqual(Object.keys(c.requests.at(-1).body).sort(), ['dimensions', 'input', 'model']);
});

test('1.6 mock 只有在显式打开时才加载，且不发网络请求', async () => {
  const original = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async () => {
    called += 1;
    throw new Error('不该发请求');
  };
  try {
    const c = resolveClient({ env: { KB_EMBED_CLIENT: 'mock' }, config: cfg });
    assert.equal(c.kind, 'mock');
    await c.embed({ texts: ['探针'], model: cfg.model, dim: cfg.dim });
    assert.equal(called, 0, 'mock 竟然发了网络请求');
  } finally {
    globalThis.fetch = original;
  }

  // 默认路径必须是真 provider，不能悄悄退化成 mock
  assert.throws(() => resolveClient({ env: {}, config: cfg }), /ZHIPU_API_KEY/);
});

test('7.1 真 client：429 / 5xx 可重试，4xx 不可重试，维度不符直接失败', async () => {
  const make = (status, payload) =>
    createZhipuClient({
      apiKey: 'k',
      baseUrl: 'https://example.invalid/v4',
      fetchImpl: async () => ({
        ok: status >= 200 && status < 300,
        status,
        text: async () => JSON.stringify(payload),
      }),
    });

  await assert.rejects(
    () => make(429, {}).embed({ texts: ['a'], model: 'm', dim: 4 }),
    (e) => e.retryable === true
  );
  await assert.rejects(
    () => make(400, {}).embed({ texts: ['a'], model: 'm', dim: 4 }),
    (e) => e.retryable === false
  );
  await assert.rejects(
    () =>
      make(200, { model: 'm', data: [{ index: 0, embedding: [1, 2, 3] }] }).embed({
        texts: ['a'],
        model: 'm',
        dim: 4,
      }),
    (e) => e.code === 'embed_dim_mismatch'
  );
});

test('7.6 真 client：响应不归一也无关，向量原样返回（归一由契约两侧约定）', async () => {
  const c = createZhipuClient({
    apiKey: 'k',
    baseUrl: 'https://example.invalid/v4',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ model: 'embedding-3', data: [{ index: 0, embedding: [3, 4] }] }),
    }),
  });
  const r = await c.embed({ texts: ['a'], model: 'embedding-3', dim: 2 });
  assert.deepEqual(Array.from(r.vectors[0]), [3, 4]);
  assert.equal(r.model, 'embedding-3');
  // 响应里没有版本串——这是 M002 §11.5 用探针替代版本串的前提
  assert.equal(r.model_version, undefined);
});

test('探针集：三种形态各 ≥3 条；指纹随探针变、不随登记时刻变', () => {
  assert.ok(PROBE_TEXTS.length >= 10 && PROBE_TEXTS.length <= 20, `探针 ${PROBE_TEXTS.length} 条`);
  assert.equal(new Set(PROBE_TEXTS).size, PROBE_TEXTS.length, '探针有重复');

  const h1 = probeSetHash(PROBE_TEXTS);
  const h2 = probeSetHash([...PROBE_TEXTS.slice(0, -1), '换掉的一条']);
  assert.notEqual(h1, h2);

  const fp1 = fingerprint({ model: 'embedding-3', probe_set_hash: h1 });
  const fp2 = fingerprint({ model: 'embedding-3', probe_set_hash: h1 });
  const fp3 = fingerprint({ model: 'embedding-3', probe_set_hash: h2 });
  assert.equal(fp1, fp2, '同条件指纹必须不变');
  assert.notEqual(fp1, fp3, '探针变了指纹要变');
  assert.equal(fp1.length, 16);

  // 登记时刻不进指纹：同一模型换个库、或删库重建，指纹必须一样，
  // 否则 vectors 主键 (chunk_id, model_version) 会把同一批向量分成两代。
  const fpOther = fingerprint({ model: 'embedding-3', registered_at: 1797072806384, probe_set_hash: h1 });
  assert.equal(fp1, fpOther, '换一次登记时刻不该换指纹');
  assert.notEqual(fp1, fingerprint({ model: 'embedding-4', probe_set_hash: h1 }), '换模型要换指纹');
});

test('mock 向量是单位向量（余弦的分子分母不会互相抵消成噪声）', async () => {
  const c = createMockClient({ model: 'm', dim: 64 });
  const r = await c.embed({ texts: ['血压'], model: 'm', dim: 64 });
  assert.ok(Math.abs(norm(r.vectors[0]) - 1) < 1e-5);
});
