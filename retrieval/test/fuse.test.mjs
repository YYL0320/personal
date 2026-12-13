// 融合与去重验收：tasks 6.1–6.6

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  REQUIRED_FIELDS,
  assemble,
  buildResults,
  contentKey,
  fuse,
  groupByContent,
  nearDuplicates,
  similarity,
} from '../fuse.mjs';
import { buildPool, poolFromDb } from '../pool.mjs';
import { loadConfig } from '../config.mjs';
import { lexicalSearch } from '../lexical.mjs';
import { semanticSearch } from '../semantic.mjs';
import { createMockClient } from '../../kb/embed/client.mjs';
import * as kb from '../../kb/db.mjs';

const HERE = fileURLToPath(new URL('..', import.meta.url));
const DB = join(HERE, '..', 'data', 'kb.sqlite');
const LV = 'lexicon-fuse-0001';
const CONFIG = loadConfig();

const block = (chunk_id, opts = {}) => {
  const text = opts.text ?? `正文内容：${chunk_id} 的描述文字`;
  return {
    chunk_id,
    section_id: opts.section_id ?? 's1',
    doc_id: opts.doc_id ?? 'd1',
    doc_version: opts.doc_version ?? 1,
    title_path: opts.title_path ?? ['第三章 生活方式干预', '3.2 减少钠盐摄入'],
    span: opts.span ?? { start: 0, end: text.length },
    basis_hash: 'basis_hash' in opts ? opts.basis_hash : `bh-${chunk_id}`,
    basis_ok: opts.basis_ok ?? true,
    text,
    tier: opts.tier ?? 'base',
    origin: opts.origin ?? 'external',
    authority: 'authority' in opts ? opts.authority : 'guideline',
    conditions: opts.conditions ?? ['高血压'],
    vec: opts.vec ?? null,
    vector: opts.vector ?? null,
    adjacent_prev: opts.adjacent_prev ?? null,
    adjacent_next: opts.adjacent_next ?? null,
    dup_of: opts.dup_of ?? null,
  };
};

const makePool = (blocks) => buildPool({ blocks, condition: ['高血压'], lexiconVersion: LV });

const hits = (...pairs) => pairs.map(([chunk_id, rank]) => ({ chunk_id, rank }));

/** 定长中文串，按 seed 取不同字，保证两段"看起来像但不一样"。 */
const chars = (n, seed = 0) =>
  Array.from({ length: n }, (_, i) => String.fromCharCode(0x4e00 + ((i * 7 + seed * 13) % 800))).join('');

// ------------------------------------------------------------------ 6.1

test('6.1 融合模块里不存在数值字段名，两路交出时也只带名次', async () => {
  const src = readFileSync(join(HERE, 'fuse.mjs'), 'utf8');
  assert.doesNotMatch(src, /score|bm25|cos/i, '融合模块里一旦出现数值字段名，"不比数值"就只剩注释（D5）');

  // 词面路：真实跑一次，检查交出形状
  const pool = makePool([
    block('a', { text: '每人每日食盐摄入量不超过 5g，咸菜腌制品是隐形盐的主要来源' }),
    block('b', { doc_id: 'd2', text: '减少钠盐摄入可降低血压，建议使用限盐勺' }),
  ]);
  const query = {
    raw: '我天天吃咸菜要紧吗',
    terms: [
      { term: '钠盐摄入', source: 'raw' },
      { term: '血压', source: 'raw' },
    ],
    condition: ['高血压'],
    intent: 'risk',
    status: { degraded: [] },
  };
  const lex = lexicalSearch(query, pool, { config: CONFIG });
  for (const hit of lex.hits) {
    assert.deepEqual(Object.keys(hit).sort(), ['chunk_id', 'matched', 'rank']);
    assert.equal(typeof hit.rank, 'number');
    assert.equal('score' in hit || 'cos' in hit || 'bm25' in hit, false);
  }

  // 语义路：用 mock 客户端 + 把 floor 压到 0，只为看结构（阈值测试在第 5 组）
  const vec = Array.from({ length: 1024 }, (_, i) => ((i % 9) - 4) / 10);
  const withVec = makePool([
    block('c', { vec, vector: { model: 'embedding-3', model_version: 'mv1', dim: 1024 } }),
  ]);
  const fakeConfig = {
    ...CONFIG,
    get: (key) => (key === 'per_path_top_k' ? 50 : key === 'privacy' ? 'derived' : CONFIG.get(key)),
    entry: (key) => (key === 'floor' ? { key, value: 0, calibrated: true, basis: null } : CONFIG.entry(key)),
  };
  const sem = await semanticSearch(query, withVec, {
    config: fakeConfig,
    client: createMockClient({ model: 'embedding-3', dim: 1024 }),
    model: 'embedding-3',
    dim: 1024,
  });
  assert.equal(sem.status, 'ok', `语义路要真的出结果才验得到结构：${JSON.stringify(sem.codes)}`);
  assert.ok(sem.hits.length > 0);
  for (const hit of sem.hits) {
    assert.deepEqual(Object.keys(hit).sort(), ['chunk_id', 'rank']);
  }

  // 融合：入参只有 rank，交出只有名次与层内排序键
  const fused = fuse(lex.hits, sem.hits.map((h) => ({ chunk_id: 'c', rank: h.rank })), { config: CONFIG });
  for (const cand of fused.candidates) {
    assert.deepEqual(Object.keys(cand).sort(), ['chunk_id', 'ranks', 'rrf', 'strong_hit']);
  }

  // 池外块进不来：候选必须在池里
  assert.throws(() => groupByContent([{ chunk_id: 'zzz', ranks: { lexical: 1, semantic: null } }], { pool, config: CONFIG }), /不在池里/);
});

test('6.1 缺 rank 的命中直接抛错——不许在这里补算一个"大概的名次"', () => {
  assert.throws(() => fuse([{ chunk_id: 'a' }], [], { config: CONFIG }), /rank 不是正整数/);
  assert.throws(() => fuse([{ chunk_id: 'a', rank: 0 }], [], { config: CONFIG }), /rank 不是正整数/);
});

// ------------------------------------------------------------------ 6.2

test('6.2 强命中保护：一路 rank=1 压过两路 rank=10', () => {
  const pool = makePool([block('precise'), block('mediocre', { doc_id: 'd2' })]);
  const lex = hits(['precise', 1], ['mediocre', 10]);
  const sem = hits(['mediocre', 10]);

  // 纯 RRF 会把 mediocre 排前面：1/70+1/70 > 1/61。这正是规则 1 存在的理由。
  assert.ok(2 / (60 + 10) > 1 / (60 + 1), '前提：两路平庸的融合键确实比一路精准大');

  const fused = fuse(lex, sem, { config: CONFIG });
  assert.deepEqual(fused.candidates.map((c) => c.chunk_id), ['precise', 'mediocre']);
  assert.equal(fused.candidates[0].strong_hit, true);
  assert.equal(fused.candidates[1].strong_hit, false);

  const grouped = groupByContent(fused.candidates, { pool, config: CONFIG });
  assert.deepEqual(grouped.groups.map((g) => g.chunk_id), ['precise', 'mediocre']);
});

test('6.2 同分三级次序：权威度 → 支持数 → 位置，且两次执行同序', () => {
  // A 与 B 的融合键完全相等（名次互换），只是权威度不同
  const poolA = makePool([
    block('low', { authority: 'textbook' }),
    block('high', { doc_id: 'd2', authority: 'guideline' }),
  ]);
  const lex = hits(['low', 1], ['high', 2]);
  const sem = hits(['high', 1], ['low', 2]);

  const first = groupByContent(fuse(lex, sem, { config: CONFIG }).candidates, { pool: poolA, config: CONFIG });
  const second = groupByContent(fuse(lex, sem, { config: CONFIG }).candidates, { pool: poolA, config: CONFIG });

  assert.equal(first.groups[0].chunk_id, 'high', '融合键相等时权威度高者先');
  assert.deepEqual(first.groups.map((g) => g.chunk_id), second.groups.map((g) => g.chunk_id), '同输入必须同序');

  // 同权威、同支持数时看 char_span.start：早的在前
  const poolB = makePool([
    block('late', { span: { start: 500, end: 530 }, text: chars(30, 1) }),
    block('early', { doc_id: 'd2', span: { start: 10, end: 40 }, text: chars(30, 2) }),
  ]);
  const tieLex = hits(['late', 1], ['early', 2]);
  const tieSem = hits(['early', 1], ['late', 2]);
  const tie = groupByContent(fuse(tieLex, tieSem, { config: CONFIG }).candidates, { pool: poolB, config: CONFIG });
  assert.deepEqual(tie.groups.map((g) => g.chunk_id), ['early', 'late']);
});

// ------------------------------------------------------------------ 6.3

test('6.3a 逐字重复并成一条：两个出处、support_count=2', () => {
  const text = '每人每日食盐摄入量不超过 5g，咸菜腌制品是隐形盐的主要来源。';
  const pool = makePool([
    block('g1', { doc_id: 'doc-htn', text, tier: 'base', authority: 'guideline' }),
    block('s1', { doc_id: 'doc-dash', text, tier: 'base', authority: 'consensus' }),
  ]);

  const rejected = assemble({
    lexicalHits: hits(['g1', 1], ['s1', 2]),
    semanticHits: hits(['s1', 3]),
    pool,
    config: CONFIG,
  });

  assert.equal(rejected.results.length, 1, '逐字相同必须并成一条');
  const [r] = rejected.results;
  assert.equal(r.occurrences.length, 2);
  assert.equal(r.support_count, 2, '两篇 base 是两个独立来源');
  assert.equal(r.chunk_id, 'g1', '代表按 tier → authority 取，guideline 胜出');
  assert.deepEqual(r.matched_by, ['lexical', 'semantic']);
  assert.deepEqual(r.ranks, { lexical: 1, semantic: 3 });
});

test('6.3b 措辞不同不合并，各自 support_count=1', () => {
  const pool = makePool([
    block('a', { doc_id: 'doc-a', text: '减少钠盐摄入可以降低血压，建议每日食盐不超过 5 克。' }),
    block('b', { doc_id: 'doc-b', text: chars(40, 3), section_id: 's2' }),
  ]);

  const out = assemble({ lexicalHits: hits(['a', 1], ['b', 2]), pool, config: CONFIG });
  assert.equal(out.results.length, 2);
  assert.deepEqual(out.results.map((r) => r.support_count), [1, 1]);
});

test('6.3c 标题相似但 tier 不同：绝不合并，supplement 也不被洗成 base', () => {
  const title = ['中国高血压防治指南', '3.2 减少钠盐摄入'];
  const pool = makePool([
    block('guide', { doc_id: 'doc-htn', text: chars(50, 4), tier: 'base', authority: 'guideline', title_path: title }),
    block('read', { doc_id: 'doc-read', text: chars(50, 5), tier: 'supplement', authority: 'popular', title_path: title }),
  ]);

  const out = assemble({ lexicalHits: hits(['guide', 1], ['read', 2]), pool, config: CONFIG });
  assert.equal(out.results.length, 2, '合并只认内容哈希，不认标题（M003 §4.5）');
  assert.deepEqual(out.results.map((r) => r.tier), ['base', 'supplement']);
  assert.equal(out.results[1].evidence_grade, 'clue', 'supplement 永远只能当线索');
});

test('6.3 内容组只按去空白后的文本算：空白不同也算同组，标点不同不算', () => {
  assert.equal(
    contentKey({ text: '每日 食盐 不超过 5g' }),
    contentKey({ text: '每日食盐不超过5g' }),
    '空白无关是内容组的定义（M003 §4.2）',
  );
  assert.notEqual(contentKey({ text: '每日食盐不超过5g' }), contentKey({ text: '每日食盐不超过5g。' }));
});

// ------------------------------------------------------------------ 6.4

test('6.4 重叠合并：交集 61% 合并成一条，text 取并集区间', () => {
  const shared = chars(55, 7);
  const aText = chars(35, 8) + shared; // 90 字，span 0..90
  const bText = shared + chars(35, 9); // 90 字，span 35..125
  assert.equal(aText.length, 90);
  assert.equal(bText.length, 90);

  const pool = makePool([
    block('a', { doc_id: 'doc-x', span: { start: 0, end: 90 }, text: aText }),
    block('b', { doc_id: 'doc-x', span: { start: 35, end: 125 }, text: bText }),
  ]);

  const out = assemble({ lexicalHits: hits(['a', 1], ['b', 2]), pool, config: CONFIG });

  assert.equal(out.results.length, 1, '交集 55/90 = 61% > 60%，必须并');
  const [r] = out.results;
  assert.equal(r.merged_overlap, true);
  assert.equal(r.text, aText + chars(35, 9), 'text 是并集区间原文，不是任何一段');
  assert.equal(r.text.length, 125);
  assert.deepEqual(r.char_span, { start: 0, end: 125 });
  assert.equal(r.support_count, 1, '同一篇材料的两个块，不是两份独立支持');
});

test('6.4 交集 20% 不合并，两条都留', () => {
  const shared = chars(20, 10);
  const aText = chars(80, 11) + shared; // 100 字，0..100
  const bText = shared + chars(80, 12); // 100 字，80..180

  const pool = makePool([
    block('a', { doc_id: 'doc-y', span: { start: 0, end: 100 }, text: aText }),
    block('b', { doc_id: 'doc-y', span: { start: 80, end: 180 }, text: bText }),
  ]);

  const out = assemble({ lexicalHits: hits(['a', 1], ['b', 2]), pool, config: CONFIG });
  assert.equal(out.results.length, 2);
  assert.equal(out.results.every((r) => r.merged_overlap === undefined), true);
});

test('6.4 span 说重合、文本对不上：不合并并留码（宁可不并，不许拼出一段不存在的原文）', () => {
  const pool = makePool([
    block('a', { doc_id: 'doc-z', span: { start: 0, end: 90 }, text: chars(90, 13) }),
    block('b', { doc_id: 'doc-z', span: { start: 35, end: 125 }, text: chars(90, 14) }),
  ]);

  const out = assemble({ lexicalHits: hits(['a', 1], ['b', 2]), pool, config: CONFIG });
  assert.equal(out.results.length, 2);
  assert.ok(
    out.codes.some((c) => c.code === 'overlap_text_mismatch'),
    `要有 overlap_text_mismatch，实际 ${JSON.stringify(out.codes)}`,
  );
});

// ------------------------------------------------------------------ 6.5

test('6.5 缺必填字段的条目被丢弃并记原因，不静默补', () => {
  const pool = makePool([
    block('good'),
    block('nohash', { doc_id: 'd2', basis_hash: undefined, text: chars(30, 15) }),
  ]);

  const out = assemble({ lexicalHits: hits(['good', 1], ['nohash', 2]), pool, config: CONFIG });

  assert.equal(out.results.length, 1);
  assert.equal(out.dropped.length, 1);
  assert.equal(out.dropped[0].chunk_id, 'nohash');
  assert.ok(out.dropped[0].missing.includes('basis_hash'), JSON.stringify(out.dropped[0]));
});

test('6.5 必填字段齐全，单条资格只有 basis/clue，且不返回向量与数值', () => {
  const vec = Array.from({ length: 8 }, () => 0.5);
  const pool = makePool([
    block('a', { text: '每日食盐不超过 5g', vec, vector: { model: 'x', model_version: 'mv', dim: 8 } }),
    block('b', { doc_id: 'd2', text: chars(30, 16), tier: 'supplement', authority: 'popular' }),
  ]);

  const out = assemble({ lexicalHits: hits(['a', 1], ['b', 2]), pool, config: CONFIG });

  for (const r of out.results) {
    for (const field of REQUIRED_FIELDS) {
      assert.ok(r[field] !== undefined && r[field] !== null, `${r.chunk_id} 缺 ${field}`);
    }
    assert.ok(['basis', 'clue'].includes(r.evidence_grade), `evidence_grade 越界：${r.evidence_grade}`);
    assert.deepEqual(Object.keys(r.ranks).sort(), ['lexical', 'semantic']);
    assert.equal(r.fused_rank, out.results.indexOf(r) + 1);
  }

  const serialized = JSON.stringify(out.results);
  assert.doesNotMatch(serialized, /"vec"|"vector"|"score"|"cos"/, '结果里不许出现向量或数值');
  assert.equal(out.results[0].evidence_grade, 'basis', 'base + guideline + quote_ok + 非仅语义 = basis');
  assert.equal(out.results[1].evidence_grade, 'clue', 'supplement 只能是线索');
});

test('6.5 仅语义命中一律降到 clue：即使 tier=base、基底也对得上', () => {
  const pool = makePool([block('a', { text: '氨氯地平 5mg 每日一次' })]);
  const out = assemble({ semanticHits: hits(['a', 1]), pool, config: CONFIG });

  assert.equal(out.results.length, 1);
  assert.deepEqual(out.results[0].matched_by, ['semantic']);
  assert.equal(out.results[0].evidence_grade, 'clue');
});

test('6.5 quote_ok 直接取 basis_ok，不重算基底（D7）', () => {
  const pool = makePool([block('a', { basis_ok: false })]);
  const out = assemble({ lexicalHits: hits(['a', 1]), pool, config: CONFIG });
  assert.equal(out.results[0].quote_ok, false);
  assert.equal(out.results[0].evidence_grade, 'clue');
});

// ------------------------------------------------------------------ 6.6

test('6.6 近似重复只报数量与出处，各指对方，support_count 不增', () => {
  const base = '每日食盐摄入量应控制在五克以内，注意酱油咸菜等隐形盐来源，逐步减量更容易坚持。';
  const variant = `每日食盐摄入量应控制在五克以内，注意酱油、咸菜等隐形盐的来源，逐步减量会更容易坚持。`;

  const pool = makePool([
    block('a', { doc_id: 'doc-a', section_id: 's-htn-3-2', span: { start: 0, end: base.length }, text: base }),
    block('b', {
      doc_id: 'doc-b',
      section_id: 's-htn-3-2',
      span: { start: base.length, end: base.length + variant.length },
      text: variant,
      adjacent_prev: 'a',
    }),
    block('c', { doc_id: 'doc-c', section_id: 's-htn-3-2', span: { start: 900, end: 930 }, text: chars(30, 20) }),
  ]);

  const out = assemble({ lexicalHits: hits(['a', 1], ['b', 2], ['c', 3]), pool, config: CONFIG });
  const byId = new Map(out.results.map((r) => [r.chunk_id, r]));

  assert.ok(similarity(base, variant) >= 0.6, '前提：这两段的二元组重合度要到 0.6 以上');

  assert.equal(byId.get('a').near_duplicates.length, 1);
  assert.equal(byId.get('a').near_duplicates[0].doc_id, 'doc-b', '各指对方');
  assert.equal(byId.get('b').near_duplicates[0].doc_id, 'doc-a');
  assert.equal(byId.get('c').near_duplicates, undefined, '不相邻、不相似的不许挂近似');

  assert.equal(byId.get('a').support_count, 1, '近似不算独立支持');
  assert.equal(byId.get('b').support_count, 1);

  const mark = JSON.stringify(byId.get('a').near_duplicates);
  assert.equal(mark.includes(variant.slice(0, 10)), false, '近似条目里不许出现对方正文');
});

test('6.6 不同节的相似文本不算近似', () => {
  const text = chars(60, 21);
  const pool = makePool([
    block('a', { doc_id: 'doc-a', section_id: 's1', text }),
    block('b', { doc_id: 'doc-b', section_id: 's2', span: { start: 60, end: 120 }, text }),
  ]);

  const out = assemble({ lexicalHits: hits(['a', 1], ['b', 2]), pool, config: CONFIG });
  assert.equal(out.results.every((r) => r.near_duplicates === undefined), true);
});

// ------------------------------------------------------------------ 真实库冒烟

test('6.x 真实库：词面结果走完整条融合链路，字段齐全', () => {
  if (!existsSync(DB)) {
    test.skip('没有 data/kb.sqlite，跳过真实库用例');
    return;
  }

  const h = kb.open(DB);
  try {
    const pool = poolFromDb(h, { condition: ['高血压'], lexiconVersion: LV, dataDir: join(HERE, '..', 'data') });
    const query = {
      raw: '我天天吃咸菜，要紧吗',
      terms: [
        { term: '钠盐摄入', source: 'raw' },
        { term: '血压', source: 'raw' },
      ],
      condition: ['高血压'],
      intent: 'risk',
      status: { degraded: [] },
    };
    const lex = lexicalSearch(query, pool, { config: CONFIG });
    const out = assemble({ lexicalHits: lex.hits, pool, config: CONFIG });

    assert.equal(out.index_snapshot, pool.snapshot);
    assert.equal(out.stats.lexical, lex.hits.length);
    for (const r of out.results) {
      assert.equal(r.index_snapshot, pool.snapshot);
      assert.ok(Array.isArray(r.occurrences) && r.occurrences.length >= 1);
      assert.equal(typeof r.support_count, 'number');
      assert.equal(r.tier, 'supplement', '库里只有 supplement，answer 恒不可达');
      assert.equal(r.evidence_grade, 'clue');
    }
    // 库里只有一份材料，近似重复与重叠合并都不该凭空出现
    assert.equal(out.stats.merged_overlap, 0);
  } finally {
    kb.close(h);
  }
});
