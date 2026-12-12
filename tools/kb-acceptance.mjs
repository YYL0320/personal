// 摄入验收脚本：M002 §15 七条 + 从零重建 + 状态泄漏 + 待退回清单。
//
// 用法：node tools/kb-acceptance.mjs [--json]
//
// 它跑一遍真流水线（mock 向量），把每条验收的输出打出来。mock 只影响
// 「向量长什么样」，不影响块数、区间、幂等、状态泄漏——那七条验收本来就不测向量。
// 向量质量是 M004 的事。

import { mkdtempSync, mkdirSync, copyFileSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import { createContext, startIngest } from '../kb/ingest.mjs';
import { createMockClient, loadConfig } from '../kb/embed/client.mjs';
import * as db from '../kb/db.mjs';
import * as q from '../kb/query.mjs';
import * as basis from '../kb/basis.mjs';
import { structure } from '../kb/structure.mjs';
import { normalize } from '../kb/normalize.mjs';
import { reviewQueue } from '../kb/ingest.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, '..', 'kb', 'test', 'fixtures');
const MATERIALS = ['guide.html', 'notes.md'];

const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

function makeCtx(root) {
  const dataDir = join(root, 'data');
  const sources = join(root, 'sources');
  mkdirSync(sources, { recursive: true });
  const config = { ...loadConfig(), batch: 3 };
  const client = createMockClient({ model: config.model, dim: config.dim });
  return createContext({ dataDir, sourceDirs: [sources], client, config });
}

async function ingestAll(ctx, { overwrite = true } = {}) {
  const out = [];
  for (const m of MATERIALS) {
    const dest = join(ctx.sources, m);
    if (overwrite || !existsSync(dest)) copyFileSync(join(FIXTURES, m), dest);
    const t0 = performance.now();
    const r = await startIngest(ctx, {
      path: dest,
      tier: 'base',
      origin: 'external',
      authority: 'guideline',
      conditions: ['hypertension'],
      source_kind: 'human',
    });
    const done = await r.job;
    out.push({ file: m, doc_id: r.doc_id, status: done.status, ms: Math.round(performance.now() - t0) });
  }
  return out;
}

const triples = (h) =>
  db
    .listDocuments(h)
    .flatMap((d) => {
      const secs = new Map(db.listSections(h, d.doc_id, d.doc_version).map((s) => [s.section_id, s]));
      return db.listChunks(h, d.doc_id, d.doc_version).map((c) => {
        const s = secs.get(c.section_id);
        return `${d.title}|${s.title_path.join('/')}|${c.span.start}|${c.span.end}|${c.text_hash}`;
      });
    })
    .sort();

const check = (name, ok, evidence) => ({ name, ok, evidence });

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'kb-accept-'));
  const ctx = makeCtx(root);
  const runs = await ingestAll(ctx);
  const h = ctx.h;

  const docs = db.listDocuments(h);
  const chunks = docs.flatMap((d) => db.listChunks(h, d.doc_id, d.doc_version));
  const lens = chunks.map((c) => c.text.length).sort((a, b) => a - b);

  // ---- 1 归一确定性
  const file = join(FIXTURES, 'guide.html');
  const a1 = normalize(readFileSync(file), 'html').text;
  const a2 = normalize(readFileSync(file), 'html').text;
  const r1 = check('1 归一确定性', sha(a1) === sha(a2), `两次 sha256 ${sha(a1).slice(0, 16)}`);

  // ---- 2 结构完整性：块能追到节，节能追到文档
  let orphanSectionRef = 0;
  for (const d of docs) {
    const secs = new Set(db.listSections(h, d.doc_id, d.doc_version).map((s) => s.section_id));
    for (const c of db.listChunks(h, d.doc_id, d.doc_version)) if (!secs.has(c.section_id)) orphanSectionRef++;
  }
  const r2 = check('2 结构完整性', orphanSectionRef === 0, `块→节断链 ${orphanSectionRef} 个`);

  // ---- 3 孤儿块 0
  const tooShort = chunks.filter((c) => c.text.length < 80).length;
  const tooLong = chunks.filter((c) => c.text.length > 800).length;
  const r3 = check('3 孤儿块 0', tooShort === 0, `<80 字 ${tooShort} 块，>800 字 ${tooLong} 块`);

  // ---- 4 幂等：另起一个库跑同一批材料，块集合与区间一致
  const root2 = mkdtempSync(join(tmpdir(), 'kb-accept2-'));
  const ctx2 = makeCtx(root2);
  await ingestAll(ctx2);
  const t1 = triples(h);
  const t2 = triples(ctx2.h);
  const sameSet = t1.length === t2.length && t1.every((x, i) => x === t2[i]);
  const r4 = check('4 幂等（同四元组重跑）', sameSet, `${t1.length} 块 vs ${t2.length} 块，逐项${sameSet ? '一致' : '不一致'}`);

  // ---- 5 全量 vs 差量（改一节后重跑）
  const target = docs.find((d) => d.title === 'guide');
  const v1 = target.doc_version;
  const beforeEdit = triples(h); // 9.4 的对照快照：改动之前的派生层
  const original = readFileSync(join(FIXTURES, 'guide.html'), 'utf8');
  const edited = original.replace('测量前应静坐五分钟', '测量前应静坐五分钟以上');
  const vpath = join(ctx.sources, 'guide.html');
  writeFileSync(vpath, edited, 'utf8');
  const rv = await startIngest(ctx, {
    path: vpath,
    tier: 'base',
    origin: 'external',
    authority: 'guideline',
    conditions: ['hypertension'],
    source_kind: 'human',
    as_new_version_of: target.doc_id,
  });
  const vdone = await rv.job;

  const ctx3 = makeCtx(mkdtempSync(join(tmpdir(), 'kb-accept3-')));
  writeFileSync(join(ctx3.sources, 'guide.html'), edited, 'utf8');
  await ingestAll(ctx3, { overwrite: false });
  const inc = triplesOf(h, target.doc_id, rv.doc_version);
  const full = triplesOf(ctx3.h, db.listDocuments(ctx3.h).find((d) => d.title === 'guide').doc_id, 1);
  const equal = inc.length === full.length && inc.every((x, i) => x === full[i]);
  const report = JSON.parse(readFileSync(join(ctx.dataDir, 'base', target.doc_id, `v${rv.doc_version}.report.json`), 'utf8'));
  const r5 = check(
    '5 全量 vs 差量',
    vdone.status === 'published' && equal,
    `v${v1}→v${rv.doc_version}，复用 ${report.chunk.reused} 块 / 重切 ${report.chunk.fresh} 块，派生层逐项${equal ? '一致' : '不一致'}`
  );

  // ---- 6 状态泄漏 0
  const leak = q.leakageReport(h);
  const r6 = check('6 状态泄漏 0', leak.leaked === 0, `视图 ${leak.inView} 块，视图外 ${leak.outside} 块`);

  // ---- 7 可追溯：每节 ≥1 块；没有可判定断言的节进待退回清单（不拦入库）
  let emptySections = 0;
  for (const d of db.listDocuments(h).filter((x) => x.status === 'published')) {
    const secs = db.listSections(h, d.doc_id, d.doc_version);
    const bySec = new Set(db.listChunks(h, d.doc_id, d.doc_version).map((c) => c.section_id));
    emptySections += secs.filter((s) => !bySec.has(s.section_id)).length;
  }
  const review = reviewQueue(h);
  const r7 = check(
    '7 可追溯',
    emptySections === 0,
    `空节 ${emptySections} 个；待退回清单 ${review.length} 节（只告警）`
  );

  // ---- 9.4 从零重建
  const before = beforeEdit;
  const dataDir = ctx.dataDir;
  db.close(h);
  rmSync(dataDir, { recursive: true, force: true });
  const ctx4 = makeCtx(root);
  await ingestAll(ctx4);
  const after = triples(ctx4.h);
  const rebuilt = before.length === after.length && before.every((x, i) => x === after[i]);
  const r9 = check('9.4 从零重建', rebuilt, `删库重跑后 ${after.length} 块，逐项${rebuilt ? '一致' : '不一致'}`);

  // ---- 交付数据
  const metrics = {
    materials: runs,
    docs: db.listDocuments(ctx4.h).length,
    chunks: after.length,
    chunk_len: {
      min: lens[0],
      median: lens[Math.floor(lens.length / 2)],
      max: lens[lens.length - 1],
      under_80: tooShort,
      over_800: tooLong,
    },
    batch: loadConfig().batch,
    probe: db.getProbeBaseline(ctx4.h, loadConfig().model)?.registered_at ? 'baseline registered' : 'none',
    model_version: db.listDocuments(ctx4.h).length ? null : null,
    review_queue: review.length,
    dropped_sections: docs.map((d) => JSON.parse(readFileSync(join(ctx.dataDir, 'base', d.doc_id, `v${d.doc_version}.report.json`), 'utf8')).droppedSections?.length ?? 0),
  };
  const v = db.listDocuments(ctx4.h)[0];
  if (v) {
    const mv = db.getLatestVector(ctx4.h, db.listChunks(ctx4.h, v.doc_id, v.doc_version)[0].chunk_id);
    metrics.model_version = mv?.model_version ?? null;
  }

  const results = [r1, r2, r3, r4, r5, r6, r7, r9];
  const out = { results, metrics, files: runs };

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.log('| 验收项 | 结果 | 证据 |');
    console.log('|---|---|---|');
    for (const r of results) console.log(`| ${r.name} | ${r.ok ? 'PASS' : 'FAIL'} | ${r.evidence} |`);
    console.log('');
    console.log('数据：', JSON.stringify(metrics, null, 2));
  }

  const bad = results.filter((r) => !r.ok);
  return bad.length === 0 ? 0 : 1;
}

function triplesOf(h, doc_id, doc_version) {
  const secs = new Map(db.listSections(h, doc_id, doc_version).map((s) => [s.section_id, s]));
  const title = db.getDocument(h, doc_id, doc_version)?.title ?? '';
  return db
    .listChunks(h, doc_id, doc_version)
    .map((c) => {
      const s = secs.get(c.section_id);
      // 不带 doc_id：全量与差量跑的是两份不同的文档记录，doc_id 必然不同，
      // 要证的是「派生层内容一致」，所以只比标题路径、区间与文本哈希。
      return `${title}|${s.title_path.join('/')}|${c.span.start}|${c.span.end}|${c.text_hash}`;
    })
    .sort();
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(1);
  }
);
