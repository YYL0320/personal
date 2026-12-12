// 接口验收：tasks 8.4–8.11 / 8.14 / 8.16

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';

import { createKbApi } from '../http.mjs';
import * as db from '../db.mjs';
import * as query from '../query.mjs';
import { startIngest } from '../ingest.mjs';
import { createMockClient, EmbedError } from '../embed/client.mjs';
import { PROBE_TEXTS } from '../embed/probes.mjs';
import { makeCtx, putFixture, putText, baseBody } from './helpers.mjs';

let ctx;
let server;
let base;

before(async () => {
  ctx = makeCtx();
  const api = createKbApi(ctx);
  server = createServer(async (req, res) => {
    const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const handled = await api(req, res, p);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((r) => server.close(r)));

const post = (p, body) =>
  fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const get = (p) => fetch(base + p);

async function waitPublished(doc_id, version, tries = 50) {
  for (let i = 0; i < tries; i++) {
    const j = await (await get(`/api/kb/docs/${doc_id}`)).json();
    if (j.status === 'published' || j.status === 'failed') return j;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('等不到终态');
}

test('8.6 触发即返回 202，进度靠状态查询', async () => {
  const path = putFixture(ctx, 'guide.html');
  const r = await post('/api/kb/ingest', baseBody(path));
  assert.equal(r.status, 202);
  const body = await r.json();
  assert.ok(body.doc_id);
  assert.equal(body.status, 'normalized', '请求返回时流水线不该已经跑完');

  const done = await waitPublished(body.doc_id, 1);
  assert.equal(done.status, 'published');
  assert.ok(done.counts.chunks > 0);
  assert.equal(done.resumable, false);
});

test('8.5 清单与详情区分 published / failed', async () => {
  const list = await (await get('/api/kb/docs')).json();
  assert.ok(list.docs.length >= 1);
  const first = list.docs.find((d) => d.status === 'published');
  assert.ok(first.chunks > 0);
  assert.ok(first.title);

  // 造一篇失败的
  const bad = putText(ctx, 'bad.md', Buffer.from([0xff, 0xfe, 0x00]));
  const r = await post('/api/kb/ingest', baseBody(bad));
  assert.equal(r.status, 400);
  const err = await r.json();
  assert.equal(err.code, 'bad_encoding');
  assert.equal(err.retryable, false);
  assert.equal(err.failed_stage, 'normalize');
  assert.equal(err.reason, err.error);
});

test('8.9 路径白名单：越界拒、穿越拒、UNC 拒、大小写归一后放行', async () => {
  const inside = putFixture(ctx, 'notes.md');

  const outside = join(ctx.root, 'outside.md');
  const fs = await import('node:fs');
  fs.writeFileSync(outside, '# 外面\n\n这一段在临时根目录下，不在 sources 里，应当被拒。这一段要写够长度，否则没有意义。\n');

  let r = await post('/api/kb/ingest', baseBody(outside));
  assert.equal(r.status, 403);
  assert.equal((await r.json()).code, 'path_not_allowed');

  r = await post('/api/kb/ingest', baseBody('sources/../../outside.md'));
  assert.equal(r.status, 400, '相对路径直接拒');

  r = await post('/api/kb/ingest', baseBody('\\\\server\\share\\x.md'));
  assert.equal(r.status, 403);
  assert.equal((await r.json()).code, 'unc_rejected');

  const lower = inside.toLowerCase();
  const upper = inside.toUpperCase();
  r = await post('/api/kb/dedupe-check', { path: lower });
  assert.equal(r.status, 200, '小写路径应当被认作白名单内');
  r = await post('/api/kb/dedupe-check', { path: upper });
  assert.equal(r.status, 200, '大写路径应当被认作白名单内');
});

test('8.10 dedupe-check 只预检不入库', async () => {
  const before = db.listDocuments(ctx.h).length;
  const path = putFixture(ctx, 'toc.md');
  const r = await post('/api/kb/dedupe-check', { path });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.decision, 'new');
  assert.equal(db.listDocuments(ctx.h).length, before, '预检不许写库');
});

test('8.10 dedupe-check 对已入库文件返回已有 doc_id', async () => {
  const path = putFixture(ctx, 'table.md');
  const r = await post('/api/kb/ingest', baseBody(path));
  const { doc_id } = await r.json();
  await waitPublished(doc_id, 1);

  const j = await (await post('/api/kb/dedupe-check', { path })).json();
  assert.equal(j.decision, 'duplicate_file');
  assert.equal(j.doc_id, doc_id);
});

test('8.4 人工动作：不给原因 400 且状态不变；给了原因留痕', async () => {
  const path = putFixture(ctx, 'skip-level.md');
  const { doc_id } = await (await post('/api/kb/ingest', baseBody(path))).json();
  await waitPublished(doc_id, 1);

  let r = await post(`/api/kb/docs/${doc_id}/status`, { action: 'retire' });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).code, 'reason_required');
  assert.equal(db.getDocument(ctx.h, doc_id, 1).status, 'published');

  r = await post(`/api/kb/docs/${doc_id}/status`, { action: 'retire', reason: '材料已过期', actor: '张医生' });
  assert.equal(r.status, 200);
  assert.equal(db.getDocument(ctx.h, doc_id, 1).status, 'retired');
  const log = db.listStatusLog(ctx.h, doc_id, 1).at(-1);
  assert.equal(log.to_status, 'retired');
  assert.equal(log.reason, '材料已过期');
  assert.equal(log.actor, '张医生');
  assert.equal(query.listBlocks(ctx.h).filter((b) => b.doc_id === doc_id).length, 0, '撤回后立刻不可检索');
});

test('8.14 source_kind=model 走 HTTP 也是 400，且不落文档行', async () => {
  const before = db.listDocuments(ctx.h).length;
  const path = putText(ctx, 'gen.md', '# 生成\n\n这一段是模型写的，不该进库。这一段要写够长度，否则归一后会被当成空文档。\n');
  const r = await post('/api/kb/ingest', baseBody(path, { source_kind: 'model' }));
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.equal(j.code, 'model_generated_rejected');
  assert.equal(j.failed_stage, 'validate');
  assert.equal(db.listDocuments(ctx.h).length, before);
});

test('8.7 从失败段续跑：HTTP 触发后不需要第二次归一', async () => {
  const good = createMockClient({ model: ctx.config.model, dim: ctx.config.dim });
  const picky = {
    kind: 'mock',
    requests: [],
    async embed(p) {
      if (p.texts.every((t) => PROBE_TEXTS.includes(t))) return good.embed(p);
      throw new EmbedError('模拟向量段失败', { code: 'embed_http_error', retryable: false });
    },
  };
  const ctx2 = makeCtx({ client: picky });
  const api = createKbApi(ctx2);
  const s2 = createServer(async (req, res) => {
    const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (!(await api(req, res, p))) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((r) => s2.listen(0, '127.0.0.1', r));
  const b2 = `http://127.0.0.1:${s2.address().port}`;

  try {
    const path = putFixture(ctx2, 'notes.md');
    const r = await fetch(b2 + '/api/kb/ingest', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(baseBody(path)),
    });
    const { doc_id } = await r.json();
    await new Promise((res) => setTimeout(res, 60));

    let detail = await (await fetch(`${b2}/api/kb/docs/${doc_id}`)).json();
    assert.equal(detail.status, 'failed');
    assert.equal(detail.failed_stage, 'embed');
    assert.equal(detail.resumable, true);

    ctx2.client = good;
    const rr = await fetch(`${b2}/api/kb/docs/${doc_id}/resume`, { method: 'POST' });
    assert.equal(rr.status, 202);

    for (let i = 0; i < 60; i++) {
      detail = await (await fetch(`${b2}/api/kb/docs/${doc_id}`)).json();
      if (detail.status === 'published') break;
      await new Promise((res) => setTimeout(res, 20));
    }
    assert.equal(detail.status, 'published');
    const log = db.listStatusLog(ctx2.h, doc_id, 1);
    assert.equal(log.filter((l) => l.to_status === 'normalized').length, 2);
  } finally {
    await new Promise((r) => s2.close(r));
  }
});

test('8.11 接口错误一律带 failed_stage / reason / retryable', async () => {
  const r = await post('/api/kb/ingest', baseBody('/definitely/not/here.md'));
  assert.equal(r.status, 404);
  const j = await r.json();
  for (const k of ['failed_stage', 'reason', 'retryable']) assert.ok(k in j, `缺 ${k}`);
  assert.equal(j.retryable, false);
  assert.equal(j.failed_stage, 'validate');

  const r2 = await post('/api/kb/ingest', baseBody(putFixture(ctx, 'messy.md'), { authority: 'nope' }));
  const j2 = await r2.json();
  assert.equal(j2.failed_stage, 'validate');
  assert.equal(j2.retryable, false);

  // 404 这类「不像失败」的出口也得齐三项，否则调用方要写两条解析分支
  const r3 = await get('/api/kb/docs/does-not-exist');
  assert.equal(r3.status, 404);
  const j3 = await r3.json();
  for (const k of ['failed_stage', 'reason', 'retryable']) assert.ok(k in j3, `404 缺 ${k}`);
  assert.equal(j3.failed_stage, 'request');

  const r4 = await get('/api/kb/nope');
  assert.equal(r4.status, 404);
  const j4 = await r4.json();
  for (const k of ['failed_stage', 'reason', 'retryable']) assert.ok(k in j4, `未知路由缺 ${k}`);
});
