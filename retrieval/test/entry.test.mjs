// 检索入口验收：tasks 9.1–9.4（ADR 0003 分批返回 + chitchat 短路 + 两个延迟预算）

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { query } from '../index.mjs';
import { buildPool } from '../pool.mjs';
import { loadConfig } from '../config.mjs';
import { getLexicon } from '../lexicon.mjs';
import { getIndex } from '../lexical.mjs';
import { clearEmbedCache } from '../semantic.mjs';

const HERE = fileURLToPath(new URL('..', import.meta.url));
const LV = 'lexicon-query-0001';
const LEXICON = getLexicon();

// ------------------------------------------------------------------ 工具

const block = (chunk_id, opts = {}) => {
  const text = opts.text ?? `正文内容：${chunk_id} 的描述文字`;
  return {
    chunk_id,
    section_id: opts.section_id ?? 's1',
    doc_id: opts.doc_id ?? 'd1',
    doc_version: opts.doc_version ?? 1,
    title_path: opts.title_path ?? ['第三章 生活方式干预', '3.2 减少钠盐摄入'],
    span: opts.span ?? { start: 0, end: text.length },
    basis_hash: opts.basis_hash ?? `bh-${chunk_id}`,
    basis_ok: opts.basis_ok ?? true,
    text,
    tier: opts.tier ?? 'base',
    origin: opts.origin ?? 'external',
    authority: opts.authority ?? 'guideline',
    conditions: opts.conditions ?? ['高血压'],
    vec: opts.vec ?? null,
    vector: opts.vector ?? null,
    adjacent_prev: opts.adjacent_prev ?? null,
    adjacent_next: opts.adjacent_next ?? null,
  };
};

const makePool = (blocks) => buildPool({ blocks, condition: ['高血压'], lexiconVersion: LV });

/** 把 floor 压到 0 且标 calibrated，让 mock 向量也全 aboveFloor（语义 hits 非空）。 */
const zeroFloorConfig = () => {
  const base = loadConfig();
  return {
    ...base,
    entry: (key) => (key === 'floor' ? { key, value: 0, calibrated: true, basis: null } : base.entry(key)),
    get: (key) => (key === 'floor' ? 0 : base.get(key)),
  };
};

/** 可人为延迟 + 记录调用次数的语义客户端。返回固定向量，让余弦有区分度。 */
function makeSemanticClient({ latencyMs = 0, calls = null } = {}) {
  const requests = [];
  const model = 'embedding-3';
  const dim = 4;
  return {
    client: {
      requests,
      async embed({ texts }) {
        if (calls) calls.count = (calls.count ?? 0) + 1;
        if (latencyMs > 0) await new Promise((r) => setTimeout(r, latencyMs));
        const vecs = texts.map((t) => {
          let h = 0;
          for (const c of t) h = (h * 31 + c.charCodeAt(0)) >>> 0;
          const base = [((h % 7) - 3) / 10, ((h % 11) - 5) / 10, ((h % 5) - 2) / 10, ((h % 13) - 6) / 10];
          const norm = Math.sqrt(base.reduce((s, x) => s + x * x, 0)) || 1;
          return base.map((x) => x / norm);
        });
        return { vectors: vecs, model };
      },
    },
    model,
    dim,
  };
}

/** 给池里的块补上同维向量，语义路才有东西可算。 */
function withVec(blocks, dim = 4) {
  return blocks.map((b, i) => {
    const vec = Array.from({ length: dim }, (_, j) => ((i * 13 + j * 7) % 9 - 4) / 10);
    const norm = Math.sqrt(vec.reduce((s, x) => s + x * x, 0)) || 1;
    return { ...b, vec: vec.map((x) => x / norm), vector: { model: 'embedding-3', model_version: 'mv1', dim } };
  });
}

const PKG = (over = {}) => ({
  raw: '我天天吃咸菜，血压也高，要紧吗',
  terms: [
    { term: '钠盐摄入', source: 'raw' },
    { term: '血压', source: 'raw' },
  ],
  condition: ['高血压'],
  intent: 'risk',
  ...over,
});

const drain = async (gen) => {
  const out = [];
  for await (const batch of gen) out.push(batch);
  return out;
};

// ------------------------------------------------------------------ 9.1

test('9.1 分两批 yield，第一批在语义完成前就交出来', async () => {
  const pool = makePool(withVec([block('a', { text: '每日食盐摄入量不超过 5g，咸菜腌制品是隐形盐的主要来源' })]));
  const sem = makeSemanticClient({ latencyMs: 80 });

  const batches = await drain(query(PKG(), {
    pool,
    lexicon: LEXICON,
    config: zeroFloorConfig(),
    semanticClient: sem.client,
    semanticModel: sem.model,
    semanticDim: sem.dim,
    logDir: join(HERE, '.tmp-query'),
  }));

  assert.equal(batches.length, 2, '应恰好两批');
  assert.equal(batches[0].verdict_partial, true, '第一批 verdict_partial 必须是 true');
  assert.equal(batches[1].verdict_partial, false, '第二批 verdict_partial 必须是 false');
  assert.equal(batches[0].path_status.semantic.status, 'pending', '第一批时语义路尚未出结果');
  assert.notEqual(batches[1].path_status.semantic.status, 'pending', '第二批语义路已出结果');
  assert.ok(Array.isArray(batches[0].results));
  assert.ok(Array.isArray(batches[1].results));
  assert.equal(typeof batches[0].index_snapshot, 'string');
  assert.equal(batches[1].index_snapshot, batches[0].index_snapshot, '两批同一次查询，快照相同');
});

test('9.1 语义客户端只被调用一次（第一批不该触发向量化）', async () => {
  clearEmbedCache(); // 清掉跨测试的向量缓存，确保 embed 真走 client
  const pool = makePool(withVec([block('a')]));
  const calls = { count: 0 };
  const sem = makeSemanticClient({ calls });

  await drain(query(PKG(), {
    pool,
    lexicon: LEXICON,
    config: zeroFloorConfig(),
    semanticClient: sem.client,
    semanticModel: sem.model,
    semanticDim: sem.dim,
    logDir: join(HERE, '.tmp-query'),
  }));

  assert.equal(calls.count, 1, '语义路只该被调一次');
});

// ------------------------------------------------------------------ 9.2

test('9.2 第二批只追加与重排，不撤回已 yield 的条目', async () => {
  const pool = makePool(withVec([
    block('a', { text: '每人每日食盐摄入量不超过 5g，咸菜是隐形盐来源' }),
    block('b', { text: '减少钠盐摄入可降低血压' }),
    block('c', { text: '高血压患者应限盐' }),
    block('d', { text: '每天吃咸菜会升高血压' }),
    block('e', { text: '低盐饮食有助于控制血压' }),
  ]));

  const sem = makeSemanticClient();
  const batches = await drain(query(PKG(), {
    pool,
    lexicon: LEXICON,
    config: zeroFloorConfig(),
    semanticClient: sem.client,
    semanticModel: sem.model,
    semanticDim: sem.dim,
    logDir: join(HERE, '.tmp-query'),
  }));

  const firstIds = new Set(batches[0].results.map((r) => r.chunk_id));
  const secondIds = new Set(batches[1].results.map((r) => r.chunk_id));

  assert.ok(firstIds.size > 0, '第一批有词面结果');
  for (const id of firstIds) {
    assert.ok(secondIds.has(id), `第一批的 ${id} 不许在第二批被撤回`);
  }
  assert.ok(secondIds.size >= firstIds.size, '第二批集合只增不减');
});

// ------------------------------------------------------------------ 9.3

test('9.3 chitchat 短路：零 provider 调用、verdict=none、不写日志', async () => {
  const pool = makePool(withVec([block('a')]));
  const calls = { count: 0 };
  const sem = makeSemanticClient({ calls });

  const logDir = join(HERE, '.tmp-chitchat');
  rmSync(logDir, { recursive: true, force: true });
  mkdirSync(logDir, { recursive: true });

  const batches = await drain(query(PKG({ intent: 'chitchat' }), {
    pool,
    lexicon: LEXICON,
    config: zeroFloorConfig(),
    semanticClient: sem.client,
    semanticModel: sem.model,
    semanticDim: sem.dim,
    logDir,
  }));

  assert.equal(batches.length, 1, 'chitchat 只 yield 一个标记批');
  assert.equal(batches[0].verdict, 'none');
  assert.equal(batches[0].skipped, 'chitchat');
  assert.equal(calls.count, 0, 'chitchat 不得调用语义 provider');
  assert.equal(batches[0].results.length, 0, 'chitchat 不产候选集');
  assert.equal(existsSync(join(logDir, 'gap-log.jsonl')), false, 'chitchat 不写 gap_log');
  assert.equal(existsSync(join(logDir, 'oov-log.jsonl')), false, 'chitchat 不写 oov_log');
});

// ------------------------------------------------------------------ 9.4

test('9.4 首批 ≤20ms、完整批 ≤175ms（1500 块合成池）', async () => {
  const blocks = withVec(
    Array.from({ length: 1500 }, (_, i) =>
      block(`b${i}`, { text: i % 3 === 0 ? '每日食盐摄入不超过 5g' : `高血压相关材料第 ${i} 段` }),
    ),
  );
  const pool = makePool(blocks);
  const sem = makeSemanticClient({ latencyMs: 30 });

  // 预热倒排：首屏预算针对"索引已就绪"的稳态（M003 §10「词面路是纯内存倒排 10ms 出结果」）。
  // 冷启动建索引是启动自检的一部分，不是每查询成本——索引按池 WeakMap 缓存，池复用则只建一次。
  getIndex(pool, LEXICON);

  const gen = query(PKG(), {
    pool,
    lexicon: LEXICON,
    config: zeroFloorConfig(),
    semanticClient: sem.client,
    semanticModel: sem.model,
    semanticDim: sem.dim,
    logDir: join(HERE, '.tmp-budget'),
  });

  let t0 = Date.now();
  const first = await gen.next();
  const firstMs = Date.now() - t0;

  t0 = Date.now();
  await gen.next();
  const fullMs = Date.now() - t0;

  assert.equal(first.done, false, '第一批存在');
  assert.ok(firstMs <= 20, `首批 ${firstMs}ms 超出 20ms 预算（若超，是索引冷启动混进来了，非查询稳态）`);
  assert.ok(fullMs <= 175, `第二批 ${fullMs}ms 超出 175ms 预算`);
});

// ------------------------------------------------------------------ 收尾

test.after(() => {
  for (const d of ['.tmp-query', '.tmp-chitchat', '.tmp-budget']) {
    rmSync(join(HERE, d), { recursive: true, force: true });
  }
});
