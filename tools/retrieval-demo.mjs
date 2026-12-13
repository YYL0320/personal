// 检索 demo（tasks 11.4）：一个问题文本 → 查询包 → 两批结果 → 判决，逐段打印。
//
// 用法：
//   RETRIEVAL_SEMANTIC_CLIENT=mock node tools/retrieval-demo.mjs
//   RETRIEVAL_SEMANTIC_CLIENT=mock node tools/retrieval-demo.mjs "血压150/90要紧吗"
//
// 演示 ADR 0003 的分批返回：第一批只有词面结果（verdict_partial=true），
// 第二批含语义增量 + 最终 verdict。调用方可以只等第一批。

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

import { query } from '../retrieval/index.mjs';
import { getLexicon } from '../retrieval/lexicon.mjs';
import { getConfig } from '../retrieval/config.mjs';
import { poolFromDb } from '../retrieval/pool.mjs';
import { createCiter } from '../retrieval/cite.mjs';
import * as kb from '../kb/db.mjs';

const RAW = process.argv[2] || '我天天吃咸菜，要紧吗';
const DB = join(ROOT, 'data', 'kb.sqlite');

const lexicon = getLexicon();
const config = getConfig();

// 池由上层建好复用（应用级单例）：倒排按池缓存，每查询新建池会让索引每查询重建。
const h = kb.open(DB);
const pool = poolFromDb(h, { condition: ['高血压'], lexiconVersion: lexicon.version, dataDir: join(ROOT, 'data') });
kb.close(h);

const pkg = {
  raw: RAW,
  terms: [
    { term: '钠盐摄入', source: 'raw' },
    { term: '血压', source: 'raw' },
  ],
  condition: ['高血压'],
  intent: 'risk',
};

console.log(`== 问题：${RAW} ==`);
console.log(`== 词典版本 ${lexicon.version}，池 ${pool.size} 块，snapshot=${pool.snapshot} ==\n`);

let batch = 0;
for await (const out of query(pkg, { pool, lexicon, config, dataDir: join(ROOT, 'data'), logDir: join(ROOT, 'data') })) {
  batch += 1;
  console.log(`── 第 ${batch} 批 ──────────────────────────────`);
  if (out.skipped === 'chitchat') {
    console.log(`  skipped = chitchat（不检索）`);
    continue;
  }
  console.log(`  verdict_partial = ${out.verdict_partial}`);
  console.log(`  verdict = ${out.verdict}${out.reason ? `（${out.reason}）` : ''}`);
  console.log(`  index_snapshot = ${out.index_snapshot}`);
  console.log(`  path_status = ${JSON.stringify(out.path_status)}`);
  console.log(`  结果 ${out.results.length} 条：`);
  const citer = createCiter(out.results, { dataDir: join(ROOT, 'data') });
  for (const r of out.results) {
    console.log(`    ${r.result_id}  ${r.evidence_grade}  tier=${r.tier}  authority=${r.authority}  support=${r.support_count}`);
    console.log(`        matched_by=[${r.matched_by.join(',')}]  fused_rank=${r.fused_rank}`);
    console.log(`        「${r.text.slice(0, 40)}${r.text.length > 40 ? '…' : ''}」`);
    const res = citer.resolve(r.result_id);
    if (res.ok) console.log(`        → ${res.chunk_id}  span=${JSON.stringify(res.char_span)}  basis_hash=${res.basis_hash}`);
  }
  if (out.codes.length > 0) {
    console.log(`  codes = ${out.codes.map((c) => c.code).join(', ')}`);
  }
  console.log('');
}

console.log('== 完毕。语义路隐私档 =', config.get('privacy'), '==');
