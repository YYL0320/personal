// 健康自检与日志验收：tasks 8.1–8.4

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { selfCheck, verdictCap } from '../health.mjs';
import { writeGap, writeOov, GAP_VERDICTS } from '../gap.mjs';
import { loadConfig } from '../config.mjs';
import { buildPool } from '../pool.mjs';
import { buildInvertedIndex } from '../lexical.mjs';
import { getLexicon } from '../lexicon.mjs';
import * as kb from '../../kb/db.mjs';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('..', import.meta.url));
const DB = join(HERE, '..', 'data', 'kb.sqlite');
const CONFIG = loadConfig();

const tmp = () => mkdtempSync(join(tmpdir(), 'retrieval-log-'));

// ------------------------------------------------------------------ 8.1 启动自检

test('8.1 行数比 ≥0.99 才过，抽样 5 条能查到，词典版本非空', () => {
  // 全绿
  const ok = selfCheck({
    poolSize: 100,
    searchableRows: 100,
    lexiconVersion: 'lex-v1',
    sampleChunkIds: ['a', 'b', 'c', 'd', 'e'],
    lookup: () => true,
    lexical: { status: 'ok' },
    semantic: { status: 'ok' },
    config: {
      entry: (key) => (key === 'floor' ? { calibrated: true, value: 0.62 } : CONFIG.entry(key)),
    },
  });
  assert.equal(ok.lexical.row_ratio, 1.0);
  assert.equal(ok.codes.length, 0);
  assert.equal(ok.verdict_cap, 'full');

  // 行数比不足 → 降级 + code
  const low = selfCheck({
    poolSize: 90,
    searchableRows: 100,
    lexiconVersion: 'lex-v1',
    sampleChunkIds: ['a'],
    lookup: () => true,
    lexical: { status: 'ok' },
    semantic: { status: 'ok' },
  });
  assert.equal(low.lexical.row_ratio, 0.9);
  assert.ok(low.codes.some((c) => c.code === 'row_ratio_low'));
  assert.equal(low.verdict_cap, 'limited', '漏块即降级，不静默');
});

test('8.1 抽样查不到 → sample_miss；词典空 → lexicon_empty', () => {
  const miss = selfCheck({
    poolSize: 10,
    searchableRows: 10,
    lexiconVersion: 'lex-v1',
    sampleChunkIds: ['a', 'b', 'c', 'd', 'e'],
    lookup: (id) => id !== 'c', // 有一条查不到
    lexical: { status: 'ok' },
    semantic: { status: 'ok' },
  });
  assert.ok(miss.codes.some((c) => c.code === 'sample_miss'));
  assert.equal(miss.lexical.sample_miss, 1);

  const empty = selfCheck({
    poolSize: 10,
    searchableRows: 10,
    lexiconVersion: '',
    sampleChunkIds: ['a'],
    lookup: () => true,
    lexical: { status: 'degraded' },
    semantic: { status: 'ok' },
  });
  assert.ok(empty.codes.some((c) => c.code === 'lexicon_empty'));
  assert.equal(empty.verdict_cap, 'limited');
});

test('8.1 手工删掉倒排里一条 → 自检判降级并给出两侧行数', () => {
  const lexicon = getLexicon();
  const pool = buildPool({
    lexiconVersion: lexicon.version,
    condition: [],
    blocks: [
      { chunk_id: 'a', doc_id: 'd', doc_version: 1, text: '高血压患者应限盐' },
      { chunk_id: 'b', doc_id: 'd', doc_version: 1, text: '每日食盐不超过 5g' },
    ],
  });
  const index = buildInvertedIndex(pool, { lexicon });

  // 正常：两条都能查到
  const ok = selfCheck({
    poolSize: pool.size,
    searchableRows: 2,
    lexiconVersion: lexicon.version,
    sampleChunkIds: ['a', 'b'],
    lookup: (id) => index.chunksFor('高血压')?.has(id) || index.chunksFor('5g')?.has(id),
    lexical: { status: 'ok' },
    semantic: { status: 'ok' },
  });
  assert.equal(ok.codes.length, 0, '正常态不该有自检 code');

  // 手工"删掉"一条：lookup 对 b 恒 false，模拟倒排缺块
  const degraded = selfCheck({
    poolSize: pool.size,
    searchableRows: 2,
    lexiconVersion: lexicon.version,
    sampleChunkIds: ['a', 'b'],
    lookup: (id) => id === 'a',
    lexical: { status: 'degraded' },
    semantic: { status: 'ok' },
  });
  assert.ok(degraded.codes.some((c) => c.code === 'sample_miss'));
  assert.equal(degraded.lexical.index_rows, 2, '两侧行数要在：索引侧 2');
  assert.equal(degraded.lexical.published_chunks, 2, '两侧行数要在：视图侧 2');
  assert.equal(degraded.verdict_cap, 'limited');
});

// ------------------------------------------------------------------ 8.2 verdict_cap 三值合成

test('8.2 verdict_cap 三种输入组合：两路 down → none；未校准 → limited；全绿 → full', () => {
  const calibrated = { entry: (k) => (k === 'floor' ? { calibrated: true, value: 0.62 } : CONFIG.entry(k)) };

  assert.equal(verdictCap({ lexical: { status: 'unavailable' }, semantic: { status: 'unavailable' }, config: calibrated }), 'none');
  // 真实 config 的 floor 未校准
  assert.equal(verdictCap({ lexical: { status: 'ok' }, semantic: { status: 'ok' }, config: CONFIG }), 'limited');
  assert.equal(verdictCap({ lexical: { status: 'ok' }, semantic: { status: 'ok' }, config: calibrated }), 'full');
});

// ------------------------------------------------------------------ 8.3 gap_log

test('8.3 三种空各写一条；below_floor 必带 weak_candidates；unavailable 只写降级记录', () => {
  const dir = tmp();
  try {
    writeGap({ verdict: 'no_hit', query_terms: ['血压'], condition: ['高血压'], intent: 'risk', dir });
    writeGap({
      verdict: 'below_floor',
      query_terms: ['二甲双胍'],
      weak_candidates: [{ chunk_id: 'c1', coverage: 0.4 }],
      dir,
    });
    writeGap({ verdict: 'unavailable', query_terms: [], path_status: { lexical: { status: 'down' } }, dir });

    const lines = readFileSync(join(dir, 'gap-log.jsonl'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 3);
    const parsed = lines.map((l) => JSON.parse(l));
    assert.deepEqual(parsed.map((r) => r.verdict), ['no_hit', 'below_floor', 'unavailable']);
    assert.ok(Array.isArray(parsed[1].weak_candidates) && parsed[1].weak_candidates.length === 1);
    assert.ok(parsed[2].path_status.lexical.status === 'down');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('8.3 below_floor 不带 weak_candidates 直接抛错', () => {
  const dir = tmp();
  try {
    assert.throws(
      () => writeGap({ verdict: 'below_floor', query_terms: ['x'], dir }),
      /weak_candidates/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('8.3 非三种空不许写 gap_log', () => {
  const dir = tmp();
  try {
    assert.throws(() => writeGap({ verdict: 'answer', query_terms: ['x'], dir }), /三种空/);
    assert.throws(() => writeGap({ verdict: 'clue', query_terms: ['x'], dir }), /三种空/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('8.3 日志里不出现患者原话、患者 id、oov_terms', () => {
  const dir = tmp();
  try {
    // 试图塞原话和患者字段进去
    writeGap({
      verdict: 'no_hit',
      query_terms: ['血压'],
      raw: '我天天吃咸菜', // 会被 scrub
      patient_id: 'p-123',
      session_id: 's-1',
      path_status: { lexical: { status: 'ok' }, oov_terms: ['咸菜'] }, // oov_terms 不该进 gap_log
      dir,
    });

    const line = readFileSync(join(dir, 'gap-log.jsonl'), 'utf8');
    assert.equal(line.includes('我天天吃咸菜'), false, '不许出现患者原话');
    assert.equal(line.includes('p-123'), false, '不许出现患者 id');
    assert.equal(line.includes('oov_terms'), false, 'gap_log 不承载 OOV（那是 oov_log 的职责）');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ 8.4 oov_log

test('8.4 有命中的查询也落一条 OOV；chitchat 不落条', () => {
  const dir = tmp();
  try {
    // 有命中但含生词 → 也写
    writeOov({
      oov_terms: ['口重'],
      query_terms: ['血压', '钠盐摄入'],
      condition: ['高血压'],
      intent: 'risk',
      dir,
    });
    assert.equal(readFileSync(join(dir, 'oov-log.jsonl'), 'utf8').trim().split('\n').length, 1);

    // chitchat 不该调用 writeOov——这里断言的是"调用方在 chitchat 下不该调"，用空 oov 模拟会被拒
    assert.throws(() => writeOov({ oov_terms: [], dir }), /oov_terms/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('8.4 oov_log 与 gap_log 是两个文件', () => {
  const dir = tmp();
  try {
    writeGap({ verdict: 'no_hit', query_terms: ['x'], dir });
    writeOov({ oov_terms: ['口重'], query_terms: ['x'], dir });
    assert.ok(existsSync(join(dir, 'gap-log.jsonl')));
    assert.ok(existsSync(join(dir, 'oov-log.jsonl')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ 真实库冒烟

test('8.x 真实库：启动自检行数比 = 1.0，抽样 5 条全查到', () => {
  if (!existsSync(DB)) {
    test.skip('没有 data/kb.sqlite，跳过真实库用例');
    return;
  }
  const h = kb.open(DB);
  try {
    const lexicon = getLexicon();
    const pool = buildPool({
      lexiconVersion: lexicon.version,
      condition: ['高血压'],
      blocks: kb.listSearchable(h).map((b) => ({ ...b })),
    });
    const index = buildInvertedIndex(pool, { lexicon });
    const ids = pool.blocks.slice(0, 5).map((b) => b.chunk_id);

    const health = selfCheck({
      poolSize: pool.size,
      searchableRows: kb.countSearchable(h),
      lexiconVersion: lexicon.version,
      sampleChunkIds: ids,
      lookup: (id) => {
        // 块能不能被查到：它的文本切词后至少有一个词在倒排里
        const b = pool.byId(id);
        if (!b) return false;
        return index.postings && [...index.postings.keys()].some((k) => index.chunksFor(k)?.has(id));
      },
      lexical: { status: 'ok' },
      semantic: { status: 'degraded' }, // mock 向量，语义路降级
      config: CONFIG,
    });

    assert.equal(health.lexical.row_ratio, 1.0, '真实库行数比应是 1.0');
    assert.equal(health.lexical.sample_miss, 0, '抽样 5 条应全部能查到');
  } finally {
    kb.close(h);
  }
});
