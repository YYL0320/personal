// 语义路单测（tasks 5.1–5.4）
//
// 用 mock provider，不联网。mock 的向量由 sha256(model+salt+text) 派生：
// **同一文本 → 同一向量**，所以"让某块与查询文本相同"就能造出余弦 1.0 的命中，
// 不必依赖真实 embedding 的语义相似度（那东西不可断言）。

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createMockClient } from '../../kb/embed/client.mjs';
import { loadConfig } from '../config.mjs';
import { verdictCap } from '../health.mjs';
import { buildPool } from '../pool.mjs';
import { normalizeQuery } from '../query.mjs';
import * as semantic from '../semantic.mjs';

const MODEL = 'embedding-3';
const DIM = 1024;
const VERSION = 'f0b9285ef50f83b1';
const LEXICON_VERSION = 'lx-test';

const client = createMockClient({ model: MODEL, dim: DIM });

async function vecOf(text) {
  const out = await client.embed({ texts: [text], model: MODEL, dim: DIM });
  return out.vectors[0];
}

/** 造一块。`vec` 不给就不带向量（用来测 no_vector）。 */
function mkBlock(chunk_id, text, { vec, model_version = VERSION, dim = DIM, condition = ['高血压'] } = {}) {
  return {
    chunk_id,
    section_id: `s-${chunk_id}`,
    doc_id: `d-${chunk_id}`,
    doc_version: 1,
    text,
    conditions: condition,
    tier: 'supplement',
    authority: 'consensus',
    span: { start: 0, end: text.length },
    basis_hash: `h-${chunk_id}`,
    usable: true,
    title_path: '[]',
    vec: vec ?? null,
    vector: vec ? { model: MODEL, model_version, dim } : null,
  };
}

async function mkPool(blocks) {
  return buildPool({ blocks, condition: ['高血压'], lexiconVersion: LEXICON_VERSION });
}

const q = (over = {}) =>
  normalizeQuery({
    raw: '我这两天头晕，血压高',
    terms: [
      { term: '头晕', source: 'raw' },
      { term: '血压', source: 'raw' },
    ],
    condition: ['高血压'],
    intent: 'symptom',
    ...over,
  });

// ── 5.1 向量化与缓存 ──────────────────────────────────────────────────────────

test('5.1 同一改写查询两次只发一次请求，第二次吃缓存', async () => {
  semantic.clearEmbedCache();
  const c = createMockClient({ model: MODEL, dim: DIM });
  const opts = { client: c, model: MODEL, dim: DIM, modelVersion: VERSION };

  const a = await semantic.embedQuery('头晕', opts);
  const b = await semantic.embedQuery('头晕', opts);

  assert.equal(c.requests.length, 1, '第二次必须命中缓存，不许再发');
  assert.equal(a.cached, false);
  assert.equal(b.cached, true);
  assert.deepEqual([...a.vec], [...b.vec], '缓存返回的必须是同一个向量');
});

test('5.1 缓存 key 含 model_version：换版本必须重新向量化', async () => {
  semantic.clearEmbedCache();
  const c = createMockClient({ model: MODEL, dim: DIM });
  await semantic.embedQuery('头晕', { client: c, model: MODEL, dim: DIM, modelVersion: 'v1' });
  await semantic.embedQuery('头晕', { client: c, model: MODEL, dim: DIM, modelVersion: 'v2' });

  assert.equal(c.requests.length, 2, '换 model_version 后缓存不许命中——同一文本在不同版本里是不同向量');
});

test('5.1 空文本不向量化，报 empty_text 而不是发一个空串出去', async () => {
  const c = createMockClient({ model: MODEL, dim: DIM });
  await assert.rejects(
    () => semantic.embedQuery('   ', { client: c, model: MODEL, dim: DIM, modelVersion: VERSION }),
    (err) => err.code === 'empty_text',
  );
  assert.equal(c.requests.length, 0);
});

// ── 5.2 池内余弦 ─────────────────────────────────────────────────────────────

test('5.2 手工向量：余弦排序、floor 过滤、返回项只有 chunk_id 与 rank', async () => {
  const v = (x, y) => Float32Array.from([x, y, 0, 0]);
  const blocks = [
    mkBlock('c-high', '甲', { vec: v(1, 0), dim: 4 }),
    mkBlock('c-mid', '乙', { vec: v(0.8, 0.2), dim: 4 }),
    mkBlock('c-low', '丙', { vec: v(0.1, 1), dim: 4 }),
  ];
  const pool = await mkPool(blocks);

  const r = semantic.cosineTopK(pool, v(1, 0), { modelVersion: VERSION, dim: 4, floor: 0.5, topK: 50 });

  assert.deepEqual(r.hits.map((h) => h.chunk_id), ['c-high', 'c-mid']);
  assert.deepEqual(r.hits.map((h) => h.rank), [1, 2]);
  assert.equal(r.aboveFloor, 2);
  assert.equal(r.belowFloor, 1, 'c-low 低于 floor，只能进 weak');
  assert.deepEqual(r.weak, ['c-low']);

  for (const h of r.hits) {
    assert.deepEqual(Object.keys(h).sort(), ['chunk_id', 'rank'], '返回项不许带分数（design D5）');
  }
});

test('5.2 只对同一 model_version 的向量算余弦：混进来的那条被跳过并记原因', async () => {
  const v = Float32Array.from([1, 0, 0, 0]);
  const blocks = [
    mkBlock('c-ok', '甲', { vec: v, dim: 4 }),
    mkBlock('c-old', '乙', { vec: v, model_version: 'old-version', dim: 4 }),
  ];
  const pool = await mkPool(blocks);

  const r = semantic.cosineTopK(pool, v, { modelVersion: VERSION, dim: 4, floor: 0.5 });
  assert.deepEqual(r.hits.map((h) => h.chunk_id), ['c-ok']);
  assert.equal(r.skipped.version_mismatch, 1, '版本不符的那条必须计入，不能静默漏');
});

test('5.2 维度不符与无向量的块分别计入 skipped', async () => {
  const tiny = Float32Array.from([1, 0]);
  const blocks = [
    mkBlock('c-ok', '甲', { vec: Float32Array.from([1, 0, 0, 0]), dim: 4 }),
    mkBlock('c-dim', '乙', { vec: tiny, dim: 2 }),
    mkBlock('c-novec', '丙'),
  ];
  const pool = await mkPool(blocks);

  const r = semantic.cosineTopK(pool, Float32Array.from([1, 0, 0, 0]), { modelVersion: VERSION, dim: 4, floor: 0.5 });
  assert.deepEqual(r.hits.map((h) => h.chunk_id), ['c-ok']);
  assert.equal(r.skipped.dim_mismatch, 1);
  assert.equal(r.skipped.no_vector, 1);
});

test('5.2 同分按 chunk_id 排：换遍历顺序结果不变', async () => {
  const v = Float32Array.from([1, 0, 0, 0]);
  const a = [mkBlock('c-b', '甲', { vec: v, dim: 4 }), mkBlock('c-a', '乙', { vec: v, dim: 4 })];
  const b = [a[1], a[0]];

  const top = async (blocks) =>
    semantic.cosineTopK(await mkPool(blocks), v, { modelVersion: VERSION, dim: 4, floor: 0.5 }).hits.map((h) => h.chunk_id);

  assert.deepEqual(await top(a), await top(b), '同分不按输入顺序飘');
  assert.deepEqual(await top(a), ['c-a', 'c-b']);
});

test('5.2 池外块混进候选时直接抛错（3.7 的语义半边）', async () => {
  const v = Float32Array.from([1, 0, 0, 0]);
  const pool = await mkPool([mkBlock('c-only', '甲', { vec: v, dim: 4 })]);

  const outsider = mkBlock('c-outside', '乙', { vec: v, dim: 4 });
  const tampered = { ...pool, blocks: [...pool.blocks, outsider] };
  assert.throws(
    () => semantic.cosineTopK(tampered, v, { modelVersion: VERSION, dim: 4, floor: 0.5 }),
    /池外块/,
  );
});

test('3.7 单块池：语义候选不超过 1 条，且全部在池内', async () => {
  const v = Float32Array.from([1, 0, 0, 0]);
  const pool = await mkPool([mkBlock('c-only', '甲', { vec: v, dim: 4 })]);

  const r = semantic.cosineTopK(pool, v, { modelVersion: VERSION, dim: 4, floor: 0.5 });
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0].chunk_id, 'c-only');
  assert.ok(r.hits.every((h) => pool.byId(h.chunk_id)), '候选必须全部来自池');
});

test('5.2 model_version 混用时取块数最多的那套，并记 model_version_mixed', async () => {
  const v = Float32Array.from([1, 0, 0, 0]);
  const pool = await mkPool([
    mkBlock('c1', '甲', { vec: v }),
    mkBlock('c2', '乙', { vec: v }),
    mkBlock('c3', '丙', { vec: v, model_version: 'old' }),
  ]);

  const r = semantic.resolveModelVersion(pool);
  assert.equal(r.model_version, VERSION);
  assert.equal(r.code, 'model_version_mixed');
  assert.match(r.detail, /old:1/);
});

// ── 5.3 隐私三档 ─────────────────────────────────────────────────────────────

test('5.3 privacy=off：一次请求都不发，且不是 unavailable（它是降级）', async () => {
  const c = createMockClient({ model: MODEL, dim: DIM });
  const pool = await mkPool([mkBlock('c1', '血压 头晕', { vec: await vecOf('血压 头晕') })]);

  const r = await semantic.semanticSearch(q(), pool, { client: c, model: MODEL, dim: DIM, privacy: 'off' });

  assert.equal(c.requests.length, 0, 'off 档零调用');
  assert.equal(r.status, 'degraded');
  assert.deepEqual(r.hits, []);
  assert.ok(r.codes.some((x) => x.code === 'privacy_off'));
});

test('5.3 privacy=raw：发的是原话', async () => {
  const c = createMockClient({ model: MODEL, dim: DIM });
  const pool = await mkPool([mkBlock('c1', 'x', { vec: await vecOf('我这两天头晕，血压高') })]);

  await semantic.semanticSearch(q(), pool, { client: c, model: MODEL, dim: DIM, privacy: 'raw' });
  assert.equal(c.requests.length, 1);
  assert.equal(c.requests[0].body.input[0], '我这两天头晕，血压高');
});

test('5.3 privacy=derived：只发规范词，人称与句子结构都不出去', async () => {
  const c = createMockClient({ model: MODEL, dim: DIM });
  const query = q({
    raw: '我这两天头晕得厉害，血压也高',
    terms: [
      { term: '头晕', source: 'raw' },
      { term: '血压', source: 'raw' },
      { term: '咸菜', source: 'synonym' },
    ],
  });
  const pool = await mkPool([mkBlock('c1', 'x', { vec: await vecOf('头晕 血压') })]);

  await semantic.semanticSearch(query, pool, { client: c, model: MODEL, dim: DIM, privacy: 'derived' });
  const sent = c.requests[0].body.input[0];
  assert.equal(sent, '头晕 血压', 'derived 是规范词 join；synonym 的原始写法不进这一档');
  assert.ok(!sent.includes('我'), '人称不许出去');
  assert.ok(!sent.includes('厉害'));
});

test('5.3 derived 构造不出词时零调用：不许偷偷回退成原话', async () => {
  const c = createMockClient({ model: MODEL, dim: DIM });
  const query = normalizeQuery({ raw: '', terms: [], condition: ['高血压'], intent: 'symptom' });
  const pool = await mkPool([mkBlock('c1', 'x', { vec: await vecOf('x') })]);

  const r = await semantic.semanticSearch(query, pool, { client: c, model: MODEL, dim: DIM, privacy: 'derived' });
  assert.equal(c.requests.length, 0, '宁可不发，也不把原话发出去');
  assert.equal(r.status, 'degraded');
  assert.ok(r.codes.some((x) => x.code === 'derived_empty' || x.code === 'terms_empty' || x.code === 'raw_missing'));
});

test('5.3 返回体里不含发出的文本，只有 {kind, chars}', async () => {
  const c = createMockClient({ model: MODEL, dim: DIM });
  const pool = await mkPool([mkBlock('c1', 'x', { vec: await vecOf('头晕 血压') })]);

  const r = await semantic.semanticSearch(q(), pool, { client: c, model: MODEL, dim: DIM, privacy: 'derived' });
  assert.deepEqual(Object.keys(r.request).sort(), ['chars', 'kind']);
  assert.ok(!JSON.stringify(r).includes('我这两天'), '患者原话不许进返回体');
});

// ── 5.4 floor 与未校准传导 ───────────────────────────────────────────────────

test('5.4 floor 未校准：逐查询带 floor_uncalibrated，不许静默当成已校准', async () => {
  const c = createMockClient({ model: MODEL, dim: DIM });
  const pool = await mkPool([mkBlock('c1', 'x', { vec: await vecOf('头晕 血压') })]);

  const r = await semantic.semanticSearch(q(), pool, { client: c, model: MODEL, dim: DIM });
  assert.equal(r.floor.calibrated, false);
  assert.ok(r.codes.some((x) => x.code === 'floor_uncalibrated'));
});

test('5.4 verdict_cap：两路都 down 是 none，任一路降级是 limited，全绿才 full', async () => {
  const real = loadConfig();
  assert.equal(
    verdictCap({ lexical: { status: 'unavailable' }, semantic: { status: 'unavailable' }, config: real }),
    'none',
  );
  assert.equal(verdictCap({ lexical: { status: 'ok' }, semantic: { status: 'ok' }, config: real }), 'limited', 'floor 未校准，只能到 limited');
  assert.equal(verdictCap({ lexical: { status: 'degraded' }, semantic: { status: 'ok' }, config: real }), 'limited');

  const dir = mkdtempSync(join(tmpdir(), 'retrieval-cfg-'));
  const file = join(dir, 'all-calibrated.json');
  const items = {};
  for (const item of real.all()) items[item.key] = { ...item, calibrated: true };
  writeFileSync(file, JSON.stringify({ items }), 'utf8');

  assert.equal(verdictCap({ lexical: { status: 'ok' }, semantic: { status: 'ok' }, config: loadConfig({ file }) }), 'full');
  assert.equal(verdictCap({ lexical: { status: 'ok' }, semantic: { status: 'ok' }, lexiconOk: false, config: loadConfig({ file }) }), 'limited', '词典异常也算降级');
});

test('5.4 环境变量能改值但改不动 calibrated', () => {
  const cfg = loadConfig({ env: { RETRIEVAL_FLOOR: '0.9' } });
  assert.equal(cfg.get('floor'), 0.9);
  assert.equal(cfg.entry('floor').calibrated, false, '覆盖一个值不等于把它校准了');
  assert.equal(cfg.entry('floor').source, 'env');
});

// ── 端到端：mock 池上跑一次真查询 ─────────────────────────────────────────────

test('5.x 端到端（mock）：同文本块命中、状态 ok、命中项只有 rank', async () => {
  semantic.clearEmbedCache();
  const c = createMockClient({ model: MODEL, dim: DIM });
  const text = '头晕 血压'; // 与 derived 文本完全一致 → mock 向量相同 → 余弦 1
  const pool = await mkPool([
    mkBlock('c-hit', text, { vec: await vecOf(text) }),
    mkBlock('c-far', '完全不相干的字符串', { vec: await vecOf('完全不相干的字符串') }),
  ]);

  const r = await semantic.semanticSearch(q(), pool, { client: c, model: MODEL, dim: DIM, privacy: 'derived' });

  assert.equal(r.status, 'ok');
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0].chunk_id, 'c-hit');
  assert.equal(r.hits[0].rank, 1);
  assert.equal(r.aboveFloor, 1);
  assert.equal(r.belowFloor, 1, '不相干那块被 floor 挡住，但会计数');
  assert.equal(r.scanned, 2);
  assert.ok(r.embedMs >= 0 && r.cosineMs >= 0 && r.durationMs >= 0);
});
