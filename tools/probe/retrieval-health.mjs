// 检索健康探测（tasks 8.5）：打印健康对象 + 一次真实查询的逐段耗时，
// 并把快照落 data/retrieval-health.json（该目录已在 .gitignore）。
//
// 用法：
//   node tools/probe/retrieval-health.mjs                 # 默认查询"我天天吃咸菜，要紧吗"
//   node tools/probe/retrieval-health.mjs "血压150/90要紧吗"
//   RETRIEVAL_SEMANTIC_CLIENT=mock node tools/probe/retrieval-health.mjs   # 语义路走 mock
//
// 五段耗时：池 / 词面 / 语义 / 融合 / 判决。逐段打，不是只报一个总数——
// 超预算时能看出是哪一段超的（M003 §10 的调试口径）。

import { performance } from 'node:perf_hooks';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

import { getLexicon } from '../../retrieval/lexicon.mjs';
import { getConfig } from '../../retrieval/config.mjs';
import { normalizeQuery } from '../../retrieval/query.mjs';
import { poolFromDb } from '../../retrieval/pool.mjs';
import { lexicalSearch, buildInvertedIndex } from '../../retrieval/lexical.mjs';
import { semanticSearch } from '../../retrieval/semantic.mjs';
import { assemble } from '../../retrieval/fuse.mjs';
import { verdictOf } from '../../retrieval/verdict.mjs';
import { verdictCap, selfCheck } from '../../retrieval/health.mjs';
import { writeGap } from '../../retrieval/gap.mjs';
import * as kb from '../../kb/db.mjs';

const DB = join(ROOT, 'data', 'kb.sqlite');
const RAW = process.argv[2] || '我天天吃咸菜，要紧吗';

const lexicon = getLexicon();
const config = getConfig();

// ---------------------------------------------------------------- 建池 + 自检

let t0 = performance.now();
const h = kb.open(DB);
const pool = poolFromDb(h, { condition: ['高血压'], lexiconVersion: lexicon.version, dataDir: join(ROOT, 'data') });
const poolMs = performance.now() - t0;

const index = buildInvertedIndex(pool, { lexicon });
const health = selfCheck({
  poolSize: pool.size,
  searchableRows: kb.countSearchable(h),
  lexiconVersion: lexicon.version,
  sampleChunkIds: pool.blocks.slice(0, 5).map((b) => b.chunk_id),
  lookup: (id) => [...index.postings.keys()].some((k) => index.chunksFor(k)?.has(id)),
  lexical: { status: 'ok' },
  semantic: { status: config.get('privacy') === 'off' ? 'off' : 'ok' },
  config,
});
kb.close(h);

// ---------------------------------------------------------------- 一次查询

const query = normalizeQuery({
  raw: RAW,
  terms: [
    { term: '钠盐摄入', source: 'raw' },
    { term: '血压', source: 'raw' },
  ],
  condition: ['高血压'],
  intent: 'risk',
});

t0 = performance.now();
const lex = lexicalSearch(query, pool, { lexicon, config });
const lexicalMs = performance.now() - t0;

t0 = performance.now();
const sem = await semanticSearch(query, pool, { config });
const semanticMs = performance.now() - t0;

t0 = performance.now();
const assembled = assemble({ lexicalHits: lex.hits, semanticHits: sem.hits, pool, config });
const fuseMs = performance.now() - t0;

t0 = performance.now();
const verdict = verdictOf({
  lexical: { status: lex.status },
  semantic: { status: sem.status },
  results: assembled.results,
  gates: { lexical: lex.gate, semantic: { passed: sem.status === 'ok' && sem.aboveFloor > 0 } },
  verdictCap: verdictCap({ lexical: { status: lex.status }, semantic: { status: sem.status }, lexiconOk: !!lexicon.version, config }),
});
const verdictMs = performance.now() - t0;

// ---------------------------------------------------------------- 落快照 + 打印

const snapshot = {
  retrieval_health: health,
  query: {
    raw_chars: RAW.length,
    verdict: verdict.verdict,
    reason: verdict.reason,
    result_count: assembled.results.length,
  },
  timings_ms: {
    pool: Math.round(poolMs * 100) / 100,
    lexical: Math.round(lexicalMs * 100) / 100,
    semantic: Math.round(semanticMs * 100) / 100,
    fuse: Math.round(fuseMs * 100) / 100,
    verdict: Math.round(verdictMs * 100) / 100,
  },
  paths: {
    lexical: { status: lex.status, coverage: lex.coverage.ratio, hits: lex.hits.length, oov: lex.oov.length },
    semantic: { status: sem.status, aboveFloor: sem.aboveFloor, scanned: sem.scanned, hits: sem.hits.length },
  },
  results: assembled.results.map((r) => ({
    result_id: r.result_id,
    chunk_id: r.chunk_id,
    tier: r.tier,
    authority: r.authority,
    evidence_grade: r.evidence_grade,
    support_count: r.support_count,
    matched_by: r.matched_by,
  })),
};

mkdirSync(join(ROOT, 'data'), { recursive: true });
writeFileSync(join(ROOT, 'data', 'retrieval-health.json'), JSON.stringify(snapshot, null, 2), 'utf8');

// 三种空才落 gap_log；有命中/有结果时只打印，不写日志
if (['no_hit', 'below_floor', 'unavailable'].includes(verdict.verdict)) {
  writeGap({
    verdict: verdict.verdict,
    query_terms: query.terms.map((t) => t.term),
    condition: ['高血压'],
    intent: 'risk',
    path_status: { lexical: { status: lex.status }, semantic: { status: sem.status } },
    weak_candidates: verdict.verdict === 'below_floor' ? lex.weak.map((w) => ({ chunk_id: w.chunk_id })) : null,
    dir: join(ROOT, 'data'),
  });
}

console.log('== 检索健康 ==');
console.log(JSON.stringify(health, null, 2));
console.log('\n== 逐段耗时（ms）==');
console.log(`  池    ${snapshot.timings_ms.pool}`);
console.log(`  词面  ${snapshot.timings_ms.lexical}  (coverage=${lex.coverage.ratio.toFixed(2)}, hits=${lex.hits.length}, oov=${lex.oov.length})`);
console.log(`  语义  ${snapshot.timings_ms.semantic}  (status=${sem.status}, aboveFloor=${sem.aboveFloor}, scanned=${sem.scanned})`);
console.log(`  融合  ${snapshot.timings_ms.fuse}  (results=${assembled.results.length})`);
console.log(`  判决  ${snapshot.timings_ms.verdict}  (verdict=${verdict.verdict}, reason=${verdict.reason})`);
console.log('\n快照已落 data/retrieval-health.json');
