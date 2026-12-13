// 引用解析器验收：tasks 10.1–10.3（design D12）

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { resolve, quote, check, createCiter, STATUSES } from '../cite.mjs';
import { writeBase } from '../../kb/basis.mjs';
import { poolFromDb } from '../pool.mjs';
import { lexicalSearch } from '../lexical.mjs';
import { assemble } from '../fuse.mjs';
import { loadConfig } from '../config.mjs';
import { getLexicon } from '../lexicon.mjs';
import * as kb from '../../kb/db.mjs';

const HERE = fileURLToPath(new URL('..', import.meta.url));
const DB = join(HERE, '..', 'data', 'kb.sqlite');
const DATA_DIR = join(HERE, '..', 'data');
const LEXICON = getLexicon();
const CONFIG = loadConfig();

// ------------------------------------------------------------------ 工具

/** 造一条结果条目（贴合 assemble 的 buildResults 输出形状）。 */
const result = (result_id, opts = {}) => ({
  result_id,
  chunk_id: opts.chunk_id ?? `chunk-${result_id}`,
  section_id: opts.section_id ?? 's1',
  doc_id: opts.doc_id ?? 'd1',
  doc_version: opts.doc_version ?? 1,
  title_path: opts.title_path ?? ['第三章', '3.2 限盐'],
  char_span: opts.char_span ?? { start: 0, end: 30 },
  basis_hash: opts.basis_hash ?? 'hash-abc',
  text: opts.text ?? '每人每日食盐摄入量不超过 5g，咸菜腌制品是隐形盐的主要来源。',
  tier: 'base',
  origin: 'external',
  authority: 'guideline',
});

const TMP = mkdtempSync(join(tmpdir(), 'cite-'));
const DATA = join(TMP, 'data');

test.after(() => rmSync(TMP, { recursive: true, force: true }));

// ------------------------------------------------------------------ 10.1

test('10.1 resolve 正常解析：解到回指字段与出处', () => {
  const r = resolve('r1', { results: [result('r1', { chunk_id: 'c9', section_id: 's3' })] });
  assert.equal(r.ok, true);
  assert.equal(r.chunk_id, 'c9');
  assert.equal(r.section_id, 's3');
  assert.deepEqual(r.title_path, ['第三章', '3.2 限盐']);
  assert.equal(r.basis_hash, 'hash-abc');
  assert.deepEqual(r.char_span, { start: 0, end: 30 });
});

test('10.1 resolve 不存在的 result_id 返回失败，不给最相近的一条', () => {
  const r = resolve('r99', { results: [result('r1'), result('r2')] });
  assert.equal(r.ok, false);
  assert.ok(/不在本次结果集/.test(r.reason));
  assert.equal('chunk_id' in r, false, '失败不许带 chunk_id——那就是"就近取一条"');
});

test('10.1 quote 从块文本截引文，是块文本子串且去空白仍逐字', () => {
  const text = '每人每日食盐摄入量不超过 5g，咸菜腌制品是隐形盐的主要来源。';
  const q = quote('r1', { start: 8, end: 18 }, { results: [result('r1', { text })] });
  assert.equal(q.ok, true);
  assert.equal(q.quote_text, text.slice(8, 18));
  assert.ok(text.includes(q.quote_text), 'quote_text 必须是块文本子串');
});

test('10.1 quote 越界或非法 span 返回失败', () => {
  const text = '短文本';
  const out = quote('r1', { start: 0, end: 999 }, { results: [result('r1', { text })] });
  assert.equal(out.ok, false);
  assert.ok(/越出/.test(out.reason));

  const bad = quote('r1', null, { results: [result('r1', { text })] });
  assert.equal(bad.ok, false);
});

// ------------------------------------------------------------------ 10.3（check 三态）

test('10.3 check 基底一致 → verified', () => {
  const text = '每人每日食盐摄入量不超过 5g。';
  const { hash } = writeBase(DATA, 'd1', 1, text);
  const c = check('r1', {
    results: [result('r1', { doc_id: 'd1', doc_version: 1, basis_hash: hash, char_span: { start: 0, end: text.length }, text })],
    dataDir: DATA,
  });
  assert.equal(c.ok, true);
  assert.equal(c.status, 'verified');
});

test('10.3 check 基底 hash 不一致 → stale，不误判 verified', () => {
  const text = '每人每日食盐摄入量不超过 5g。';
  writeBase(DATA, 'd2', 1, text); // 当前基底是这份
  // 结果条目指向一个"旧 hash"（模拟材料换版）
  const c = check('r1', {
    results: [result('r1', { doc_id: 'd2', doc_version: 1, basis_hash: '旧版本的hash', char_span: { start: 0, end: 5 }, text })],
    dataDir: DATA,
  });
  assert.equal(c.ok, true);
  assert.equal(c.status, 'stale');
  assert.equal(c.reason, 'basis_changed');
});

test('10.3 check 基底缺失 → broken（来源等于下线）', () => {
  const c = check('r1', {
    results: [result('r1', { doc_id: 'd-none', doc_version: 1, basis_hash: 'x' })],
    dataDir: DATA,
  });
  assert.equal(c.ok, true);
  assert.equal(c.status, 'broken');
  assert.equal(c.reason, 'basis_missing');
});

test('10.3 check 缺 dataDir 时明确报错，不假装比过基底', () => {
  const c = check('r1', { results: [result('r1')], dataDir: null });
  assert.equal(c.ok, false);
  assert.ok(/dataDir/.test(c.reason));
});

// ------------------------------------------------------------------ 工厂

test('10.1 createCiter 绑定一批结果，三件套都能用', () => {
  const text = '每人每日食盐摄入量不超过 5g。';
  const { hash } = writeBase(DATA, 'd3', 1, text);
  const citer = createCiter(
    [result('r1', { doc_id: 'd3', doc_version: 1, basis_hash: hash, char_span: { start: 0, end: text.length }, text })],
    { dataDir: DATA },
  );

  assert.equal(citer.resolve('r1').ok, true);
  assert.equal(citer.quote('r1', { start: 0, end: 5 }).ok, true);
  assert.equal(citer.check('r1').status, 'verified');
  assert.equal(citer.resolve('r-none').ok, false, '换一批也不该"就近取一条"');
});

test('10.1 STATUSES 只有三态：检索侧不产出 bound/partial', () => {
  assert.deepEqual(STATUSES, ['verified', 'stale', 'broken']);
});

// ------------------------------------------------------------------ 10.2（验收第 5 条：真实查询 result_id 全可解析）

test('10.2 真实库：一次查询的全部 result_id 逐个解析，失败数为 0', () => {
  if (!existsSync(DB)) {
    test.skip('没有 data/kb.sqlite，跳过真实库用例');
    return;
  }

  const h = kb.open(DB);
  try {
    const pool = poolFromDb(h, {
      condition: ['高血压'],
      lexiconVersion: LEXICON.version,
      dataDir: DATA_DIR,
    });
    const q = {
      raw: '我天天吃咸菜，要紧吗',
      terms: [
        { term: '钠盐摄入', source: 'raw' },
        { term: '血压', source: 'raw' },
      ],
      condition: ['高血压'],
      intent: 'risk',
      status: { degraded: [] },
    };
    const lex = lexicalSearch(q, pool, { lexicon: LEXICON, config: CONFIG });
    const out = assemble({ lexicalHits: lex.hits, pool, config: CONFIG });

    assert.ok(out.results.length > 0, '前提：真实查询有结果，否则这条验收空转');

    const citer = createCiter(out.results, { dataDir: DATA_DIR });
    let failed = 0;
    for (const r of out.results) {
      const resolved = citer.resolve(r.result_id);
      if (!resolved.ok) failed += 1;
    }
    assert.equal(failed, 0, `验收第 5 条：${failed} 条 result_id 解析失败`);

    // 附带验证：真实库每条的 quote_text 都是块文本子串，且基底可重比
    for (const r of out.results) {
      const q2 = citer.quote(r.result_id, { start: 0, end: Math.min(5, r.text.length) });
      assert.equal(q2.ok, true);
      assert.ok(r.text.includes(q2.quote_text));
      const c = citer.check(r.result_id);
      assert.ok(c.ok, '真实库基底应能重比（dataDir 已给）');
      assert.ok(STATUSES.includes(c.status));
    }
  } finally {
    kb.close(h);
  }
});
