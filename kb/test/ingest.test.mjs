// 流水线端到端验收：tasks 6.1–6.9 / 7.2–7.5 / 8.3 / 8.12 / 8.14 / 8.15 / 9.2 / 9.3 / 9.5

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import * as db from '../db.mjs';
import * as state from '../state.mjs';
import * as pub from '../publish.mjs';
import * as query from '../query.mjs';
import { continueIngest, startIngest, reviewQueue, consistencyCheck, IngestError } from '../ingest.mjs';
import { createMockClient, loadConfig, EmbedError } from '../embed/client.mjs';
import { PROBE_TEXTS } from '../embed/probes.mjs';
import { createProbeGate } from '../probe.mjs';
import { FIXTURES, makeCtx, putFixture, putText, baseBody, ingestFixture } from './helpers.mjs';

const cfg = loadConfig();

const triples = (h, doc_id, v) =>
  db
    .listChunks(h, doc_id, v)
    .map((c) => {
      const sec = db.listSections(h, doc_id, v).find((s) => s.section_id === c.section_id);
      return `${sec.title_path.join('/')}|${c.span.start}|${c.span.end}|${c.text_hash}`;
    })
    .sort();

test('首篇摄入：走到 published，交付 11 项齐备，块可检索', async () => {
  const ctx = makeCtx();
  const { doc_id, doc_version, done } = await ingestFixture(ctx, 'guide.html');
  assert.equal(done.status, 'published');

  const doc = db.getDocument(ctx.h, doc_id, doc_version);
  assert.equal(doc.status, 'published');

  const blocks = query.listBlocks(ctx.h, { limit: 100 });
  assert.ok(blocks.length >= 5);
  for (const b of blocks) {
    for (const f of ['chunk_id', 'section_id', 'doc_id', 'doc_version', 'title_path', 'span', 'basis_hash', 'text', 'vector', 'tier', 'origin', 'authority', 'conditions', 'section_first_sentence', 'adjacent_prev', 'adjacent_next', 'dup_of']) {
      assert.ok(b[f] !== undefined, `缺交付字段 ${f}`);
    }
    assert.ok(Array.isArray(b.title_path));
    assert.ok(Array.isArray(b.conditions) && b.conditions.length > 0);
    assert.ok(b.vector.model && b.vector.model_version && b.vector.dim === cfg.dim);
    assert.equal(b.text, readFileSync(join(ctx.dataDir, 'base', doc_id, `v${doc_version}.md`), 'utf8').slice(b.span.start, b.span.end));
  }

  // 状态链完整
  const log = db.listStatusLog(ctx.h, doc_id, doc_version).map((l) => l.to_status);
  assert.deepEqual(log, ['normalized', 'chunked', 'indexed', 'published']);
});

test('4.6 块文本 ⊆ 所属节文本，区间落在节内', async () => {
  const ctx = makeCtx();
  const { doc_id, doc_version } = await ingestFixture(ctx, 'guide.html');
  const base = readFileSync(join(ctx.dataDir, 'base', doc_id, `v${doc_version}.md`), 'utf8');
  const sections = new Map(db.listSections(ctx.h, doc_id, doc_version).map((s) => [s.section_id, s]));
  for (const c of db.listChunks(ctx.h, doc_id, doc_version)) {
    const s = sections.get(c.section_id);
    assert.ok(c.span.start >= s.span.start && c.span.end <= s.span.end, `块 ${c.chunk_id} 越出节区间`);
    assert.ok(base.slice(s.body_start, s.span.end).includes(c.text), `块 ${c.chunk_id} 含节里没有的字符`);
  }
});

test('6.1 文件级重复：拒绝并返回已有 doc_id，库中只有一条', async () => {
  const ctx = makeCtx();
  const path = putFixture(ctx, 'notes.md');
  const first = await startIngest(ctx, baseBody(path));
  await first.job;

  await assert.rejects(
    () => startIngest(ctx, baseBody(path)),
    (e) => e instanceof IngestError && e.code === 'duplicate_file' && e.detail.doc_id === first.doc_id
  );
  assert.equal(db.listDocuments(ctx.h).length, 1);
});

test('6.2 内容级重复：换封装但正文相同，不产生新版本', async () => {
  const ctx = makeCtx();
  const text = readFileSync(join(FIXTURES, 'notes.md'), 'utf8');
  const a = await startIngest(ctx, baseBody(putText(ctx, 'a.md', text)));
  await a.job;

  const repacked = '\uFEFF' + text.replace(/\n/g, '\r\n') + '\n\n';
  await assert.rejects(
    () => startIngest(ctx, baseBody(putText(ctx, 'b.md', repacked))),
    (e) => e.code === 'duplicate_content' && e.detail.doc_id === a.doc_id
  );
  assert.equal(db.listDocuments(ctx.h).length, 1);
});

test('6.3 块级重复：两块都留，其中一块带 dup_of', async () => {
  const ctx = makeCtx();
  const shared = '减少钠盐摄入的具体做法包括：烹调时使用限盐勺，出锅前再放盐；少用酱油、蚝油与豆瓣酱；少吃腌菜、腊肉与加工肉制品；外出就餐时主动要求少盐，并把菜在清水中涮一下再吃。以上做法需要逐条落实，只做其中一两条效果有限。';
  const intro = '本节说明生活方式干预里最容易被忽视的一环，即钠盐摄入的具体控制手段。'.repeat(3);
  const docA = `# 指南正文\n\n${intro}\n\n## 限盐\n\n${shared}\n`;
  const docB = `# 科普解读\n\n${intro}\n\n## 限盐\n\n${shared}\n`;

  const a = await startIngest(ctx, baseBody(putText(ctx, 'a.md', docA)));
  await a.job;
  const b = await startIngest(ctx, baseBody(putText(ctx, 'b.md', docB), { authority: 'textbook' }));
  await b.job;

  const bChunks = db.listChunks(ctx.h, b.doc_id, 1);
  const dup = bChunks.find((c) => c.dup_of);
  assert.ok(dup, '跨文档同文本应当打 dup_of');
  assert.ok(db.listChunks(ctx.h, a.doc_id, 1).some((c) => c.text === dup.text), '被指向的块要真存在');
  assert.equal(bChunks.length, db.listChunks(ctx.h, a.doc_id, 1).length, '重复块不能被删');
});

test('6.5 / 6.8 换版：接管前旧版仍可检索，接管后只剩新版', async () => {
  const ctx = makeCtx();
  const v1 = await ingestFixture(ctx, 'notes.md');
  const before = query.countBlocks(ctx.h);
  assert.ok(before > 0);

  const text = readFileSync(join(FIXTURES, 'notes.md'), 'utf8');
  const v2text = text.replace('第四个分歧是随访间隔。', '第四个分歧是随访间隔与记录格式。');
  const r2 = await startIngest(ctx, baseBody(putText(ctx, 'notes-v2.md', v2text), { as_new_version_of: v1.doc_id }));
  assert.equal(r2.doc_version, 2);
  // 后台还没跑完时，旧版必须还在池子里
  assert.equal(query.countBlocks(ctx.h), before, '新版未就绪时旧版不该消失');

  const done = await r2.job;
  assert.equal(done.status, 'published');
  assert.equal(done.superseded, 1);
  assert.equal(db.getDocument(ctx.h, v1.doc_id, 1).status, 'superseded');
  const versionsInView = new Set(query.listBlocks(ctx.h).map((b) => b.doc_version));
  assert.deepEqual([...versionsInView], [2], '切换后只剩新版可检索');
});

test('6.6 / 6.7 差量：未变块 chunk_id 不变，未变节重算计数为 0', async () => {
  const ctx = makeCtx();
  const v1 = await ingestFixture(ctx, 'skip-level.md');
  const oldChunks = db.listChunks(ctx.h, v1.doc_id, 1);

  const text = readFileSync(join(FIXTURES, 'skip-level.md'), 'utf8').replace(
    '患者静坐五分钟，背部有支撑',
    '患者静坐五分钟以上，背部有支撑'
  );
  const r2 = await startIngest(ctx, baseBody(putText(ctx, 'skip-level-v2.md', text), { as_new_version_of: v1.doc_id }));
  const done = await r2.job;
  assert.equal(done.status, 'published', done.reason);

  const report = JSON.parse(readFileSync(join(ctx.dataDir, 'base', v1.doc_id, 'v2.report.json'), 'utf8'));
  assert.ok(report.chunk.reused > 0, '没有复用任何块，差量等于没做');
  assert.ok(report.chunk.diff.reused >= 2, `应当复用 2 节，实际 ${report.chunk.diff.reused}`);
  assert.equal(report.chunk.diff.added, 1, '只有改动的这一节要重切');

  const newChunks = db.listChunks(ctx.h, v1.doc_id, 2);
  const oldById = new Map(oldChunks.map((c) => [c.chunk_id, c]));
  const kept = newChunks.filter((c) => oldById.has(c.chunk_id));
  assert.ok(kept.length > 0, '未改动的块应当保持同一个 chunk_id');
  for (const c of kept) {
    const old = oldById.get(c.chunk_id);
    assert.equal(c.text, old.text, '未改动的块正文变了');
    assert.equal(c.span.end - c.span.start, old.span.end - old.span.start, '未改动的块长度变了');
    assert.ok(c.span.start > old.span.start, '前面改了 2 个字，后面的块区间应当整体后移');
  }

  // 上面只证明「复用的那些确实对」。这里反过来钉住另一头：
  // 内容没变的节，它下面的**每一块**都必须被复用——少一块就是差量漏做了。
  const oldSections = db.listSections(ctx.h, v1.doc_id, 1);
  const newHashByPath = new Map(
    db.listSections(ctx.h, v1.doc_id, 2).map((s) => [s.title_path.join('\u0001'), s.text_hash])
  );
  const unchanged = oldSections.filter((s) => newHashByPath.get(s.title_path.join('\u0001')) === s.text_hash);
  const unchangedSectionIds = new Set(unchanged.map((s) => s.section_id));
  const shouldReuse = oldChunks.filter((c) => unchangedSectionIds.has(c.section_id));
  assert.ok(shouldReuse.length > 0, '这一版至少该留下几个未变节，否则这条断言是空的');
  const newIds = new Set(newChunks.map((c) => c.chunk_id));
  const missed = shouldReuse.filter((c) => !newIds.has(c.chunk_id));
  assert.equal(missed.length, 0, `${missed.length} 个未变节的块没被复用，差量漏做了`);
  // 旧版的行没被删，只是状态变了
  assert.equal(db.listChunks(ctx.h, v1.doc_id, 1).length, oldChunks.length);
  assert.ok(db.listChunks(ctx.h, v1.doc_id, 1).every((c) => c.status === 'superseded'));
});

test('6.9 差量与全量等价（按节三元组比，避开 doc_id 差异）', async () => {
  const ctx = makeCtx();
  const v1 = await ingestFixture(ctx, 'skip-level.md');
  const text = readFileSync(join(FIXTURES, 'skip-level.md'), 'utf8').replace('患者静坐五分钟，背部有支撑', '患者静坐五分钟以上，背部有支撑');
  const r2 = await startIngest(ctx, baseBody(putText(ctx, 'skip-level-v2.md', text), { as_new_version_of: v1.doc_id }));
  await r2.job;

  // 全量：同一份内容在另一个空库里作为新文章摄入（文件名保持一致，标题才可比）
  const ctx2 = makeCtx();
  const rFull = await startIngest(ctx2, baseBody(putText(ctx2, 'skip-level.md', text)));
  await rFull.job;

  assert.deepEqual(
    triples(ctx.h, v1.doc_id, 2),
    triples(ctx2.h, rFull.doc_id, 1),
    '差量跑出来的派生层与全量不一致'
  );
});

test('8.3 缺一块向量 → 门槛拒绝，整篇不进 v_searchable', () => {
  const ctx = makeCtx();
  const h = ctx.h;
  db.insertDocument(h, {
    doc_id: 'gatedoc',
    doc_version: 1,
    sha256_original: 'a'.repeat(64),
    content_hash: 'b'.repeat(64),
    title: 't',
    kind: 'md',
    source_path: '/x.md',
    tier: 'base',
    origin: 'external',
    authority: 'guideline',
    conditions: ['hypertension'],
    status: 'received',
    created_at: 1,
    registered_at: 1,
  });
  state.transition(h, { doc_id: 'gatedoc', doc_version: 1, to: 'normalized' });
  db.insertSection(h, {
    section_id: 's1',
    doc_version: 1,
    doc_id: 'gatedoc',
    title_path: ['x'],
    declared_level: 1,
    effective_level: 1,
    span: { start: 0, end: 40 },
    body_start: 0,
    text_hash: 'h',
    seq: 0,
  });
  for (let i = 0; i < 2; i++) {
    db.insertChunk(h, {
      chunk_id: `c${i}`,
      doc_version: 1,
      section_id: 's1',
      doc_id: 'gatedoc',
      seq: i,
      span: { start: i * 20, end: i * 20 + 20 },
      overlap_prefix_len: 0,
      text: 'x'.repeat(20),
      text_hash: `h${i}`,
      section_first_sentence: 'x',
    });
  }
  state.transition(h, { doc_id: 'gatedoc', doc_version: 1, to: 'chunked' });
  db.insertVector(h, { chunk_id: 'c0', model: cfg.model, model_version: 'mv1', dim: 4, vec: Float32Array.from([1, 0, 0, 0]) });
  state.transition(h, { doc_id: 'gatedoc', doc_version: 1, to: 'indexed' });

  const g = pub.gate(h, { doc_id: 'gatedoc', doc_version: 1, model_version: 'mv1' });
  assert.equal(g.ok, false);
  assert.ok(g.reasons.some((r) => r.startsWith('vectors_1_of_2')));
  assert.equal(db.getDocument(h, 'gatedoc', 1).status, 'indexed');
  assert.equal(query.countBlocks(h), 0, '未发布的块不能被检索到');
});

test('8.15a 交付契约齐备：每个可检索块的字段一个不缺', async () => {
  const ctx = makeCtx();
  await ingestFixture(ctx, 'guide.html');
  const blocks = query.listBlocks(ctx.h, { dataDir: ctx.dataDir });
  assert.ok(blocks.length > 0);
  for (const b of blocks) {
    for (const f of query.DELIVERY_FIELDS) {
      assert.ok(f in b, `块 ${b.chunk_id} 缺交付字段 ${f}`);
    }
    // 交付字段不许是 undefined：null 表示「确实没有」，undefined 表示「忘了填」
    for (const f of query.DELIVERY_FIELDS) {
      assert.notEqual(b[f], undefined, `块 ${b.chunk_id} 的 ${f} 是 undefined`);
    }
  }
});

test('8.15 病种跟着材料走：改标签后块返回新值，块行不用重写', async () => {
  const ctx = makeCtx();
  const { doc_id, doc_version } = await ingestFixture(ctx, 'guide.html');
  const before = query.listBlocks(ctx.h, { limit: 1 })[0];
  assert.deepEqual(before.conditions, ['hypertension']);

  ctx.h.raw.exec(`UPDATE documents SET conditions = '["hypertension","diabetes"]' WHERE doc_id = '${doc_id}'`);
  const after = query.listBlocks(ctx.h, { limit: 1 })[0];
  assert.deepEqual(after.conditions, ['hypertension', 'diabetes']);
  assert.equal(after.chunk_id, before.chunk_id);
  void doc_version;
});

test('8.12 登记参数：五种非法组合全部拒收且不落文档行', async () => {
  const ctx = makeCtx();
  const path = putFixture(ctx, 'notes.md');
  const bad = [
    [{ tier: 'base', authority: 'popular' }, 'inconsistent_tier_authority'],
    [{ authority: 'unknown' }, 'bad_authority'],
    [{ tier: 'other' }, 'bad_tier'],
    [{ conditions: [] }, 'missing_conditions'],
    [{ source_kind: undefined }, 'bad_source_kind'],
  ];
  for (const [over, code] of bad) {
    await assert.rejects(
      () => startIngest(ctx, baseBody(path, over)),
      (e) => e.code === code,
      `组合 ${JSON.stringify(over)} 应当报 ${code}`
    );
  }
  assert.equal(db.listDocuments(ctx.h).length, 0);
});

test('8.14 source_kind=model 直接拒收，流水线不启动', async () => {
  const ctx = makeCtx();
  const path = putFixture(ctx, 'notes.md');
  await assert.rejects(
    () => startIngest(ctx, baseBody(path, { source_kind: 'model' })),
    (e) => e.code === 'model_generated_rejected' && e.status === 400
  );
  assert.equal(db.listDocuments(ctx.h).length, 0);
});

test('7.4 / 7.5 探针漂移：阻止摄入、不写文档行、不动基线', async () => {
  const ctx = makeCtx();
  await ingestFixture(ctx, 'notes.md');
  const baseline = db.getProbeBaseline(ctx.h, cfg.model);
  const docsBefore = db.listDocuments(ctx.h).length;

  // 同名模型、底层换了权重（用另一个 salt 模拟静默升级）
  const shifted = createMockClient({ model: cfg.model, dim: cfg.dim, fixture: { salt: 'kb-mock-upgraded' } });
  ctx.probeGate = createProbeGate({ client: shifted, model: cfg.model, dim: cfg.dim, threshold: cfg.probe_threshold });

  await assert.rejects(
    () => startIngest(ctx, baseBody(putFixture(ctx, 'guide.html'))),
    (e) => e.code === 'substrate_changed'
  );
  assert.equal(db.listDocuments(ctx.h).length, docsBefore, '漂移时不许写文档行');
  assert.deepEqual(db.getProbeBaseline(ctx.h, cfg.model), baseline, '基线被覆盖了');
});

test('7.4 阴性对照：同模型连跑两次不报漂移', async () => {
  const ctx = makeCtx();
  await ingestFixture(ctx, 'notes.md');
  ctx.probeGate = createProbeGate({ client: ctx.client, model: cfg.model, dim: cfg.dim, threshold: cfg.probe_threshold });
  const r = await ctx.probeGate.check(ctx.h);
  assert.equal(r.ok, true);
  assert.equal(r.min, 1);
});

test('8.8 启动一致性检查：状态前进了但产物缺 → failed(inconsistent)，不自动续跑', () => {
  const ctx = makeCtx();
  db.insertDocument(ctx.h, {
    doc_id: 'half',
    doc_version: 1,
    sha256_original: 'c'.repeat(64),
    content_hash: 'd'.repeat(64),
    title: 't',
    kind: 'md',
    source_path: '/x.md',
    tier: 'base',
    origin: 'external',
    authority: 'guideline',
    conditions: [],
    status: 'received',
    created_at: 1,
    registered_at: 1,
  });
  state.transition(ctx.h, { doc_id: 'half', doc_version: 1, to: 'normalized' });
  state.transition(ctx.h, { doc_id: 'half', doc_version: 1, to: 'chunked' });

  const r = consistencyCheck(ctx);
  assert.equal(r.marked.length, 1);
  const doc = db.getDocument(ctx.h, 'half', 1);
  assert.equal(doc.status, 'failed');
  assert.equal(doc.failed_stage, 'consistency');
  assert.match(doc.failed_reason, /inconsistent/);
  assert.equal(doc.retryable, false);
});

test('8.3 向量段失败后可续跑，且不重新归一', async () => {
  const good = createMockClient({ model: cfg.model, dim: cfg.dim });
  const picky = {
    kind: 'mock',
    requests: [],
    async embed(p) {
      if (p.texts.every((t) => PROBE_TEXTS.includes(t))) return good.embed(p);
      throw new EmbedError('模拟向量段失败', { code: 'embed_http_error', retryable: false });
    },
  };
  const ctx = makeCtx({ client: picky });
  const path = putFixture(ctx, 'notes.md');
  const r = await startIngest(ctx, baseBody(path));
  const done = await r.job;
  assert.equal(done.status, 'failed');
  assert.equal(done.failed_stage, 'embed');

  const doc1 = db.getDocument(ctx.h, r.doc_id, 1);
  assert.equal(doc1.retryable, false);

  ctx.client = good;
  const res = await continueIngest(ctx, { doc_id: r.doc_id, doc_version: 1 });
  assert.equal(res.status, 'published');

  const normRuns = db.listStatusLog(ctx.h, r.doc_id, 1).filter((l) => l.to_status === 'normalized').length;
  assert.equal(normRuns, 2, '一次请求内归一 + 一次续跑补状态，不该有第三次归一');
  const report = JSON.parse(readFileSync(join(ctx.dataDir, 'base', r.doc_id, 'v1.report.json'), 'utf8'));
  assert.ok(report.chunk.chunks > 0);
});

test('8.4b 人工 publish 必须接管旧版：两版不能同时在可检索集合里', async () => {
  const ctx = makeCtx();
  const v1 = await ingestFixture(ctx, 'notes.md');
  assert.equal(db.getDocument(ctx.h, v1.doc_id, 1).status, 'published');

  // 造一个 v2（同 doc_id、新版本，内容要改一处否则撞原件哈希）
  const text = readFileSync(join(FIXTURES, 'notes.md'), 'utf8').replace(
    '第四个分歧是随访间隔。',
    '第四个分歧是随访间隔与记录格式。'
  );
  const r = await startIngest(ctx, baseBody(putText(ctx, 'notes-v2.md', text), { as_new_version_of: v1.doc_id }));
  await r.job;
  const v2 = { doc_id: r.doc_id, doc_version: r.doc_version };
  assert.ok(v2.doc_version > 1, '应当是第二个版本');

  // 流水线已自动接管；这里直接改库把它回退成"没接管"的状态，
  // 好验证人工 publish 路径自己也会接管（此时不走 state 的日志，是刻意的）
  db.setDocumentStatus(ctx.h, { doc_id: v2.doc_id, doc_version: v2.doc_version, status: 'indexed' });
  db.setChunkStatus(ctx.h, { doc_id: v2.doc_id, doc_version: v2.doc_version, status: 'active' });
  db.setDocumentStatus(ctx.h, { doc_id: v1.doc_id, doc_version: 1, status: 'published' });
  db.setChunkStatus(ctx.h, { doc_id: v1.doc_id, doc_version: 1, status: 'active' });

  const res = state.applyManualAction(ctx.h, {
    doc_id: v2.doc_id,
    doc_version: v2.doc_version,
    action: 'publish',
    reason: '人工复核后上线',
  });
  assert.equal(res.superseded, 1, '人工 publish 应当把 v1 接管掉');
  assert.equal(db.getDocument(ctx.h, v1.doc_id, 1).status, 'superseded');
  assert.equal(db.getDocument(ctx.h, v2.doc_id, v2.doc_version).status, 'published');

  // 视图里同一份材料只剩一个版本
  const rows = db.listSearchable(ctx.h);
  const versions = new Set(rows.filter((r) => r.doc_id === v2.doc_id).map((r) => r.doc_version));
  assert.deepEqual([...versions], [v2.doc_version], '可检索集合里出现了两个版本');
});

test('9.3 状态泄漏：视图计数与全表对得上，泄漏 0', async () => {
  const ctx = makeCtx();
  await ingestFixture(ctx, 'notes.md');
  const v1 = db.listDocuments(ctx.h)[0];
  await ingestFixture(ctx, 'guide.html');
  state.applyManualAction(ctx.h, {
    doc_id: v1.doc_id,
    doc_version: 1,
    action: 'retire',
    reason: '材料过期',
  });

  const rep = query.leakageReport(ctx.h);
  assert.equal(rep.leaked, 0, `泄漏 ${rep.leaked} 块`);
  assert.ok(rep.inView > 0);
  assert.equal(db.getDocument(ctx.h, v1.doc_id, 1).status, 'retired');
});

test('9.5 待退回清单：只告警不拦入库，每条能追到节', async () => {
  const ctx = makeCtx();
  const { doc_id } = await ingestFixture(ctx, 'guide.html');
  const q = reviewQueue(ctx.h, { doc_id });
  for (const item of q) {
    assert.ok(item.section_id && item.title_path.length > 0 && item.span.end > item.span.start);
    assert.equal(item.reason, 'no_decidable_assertion');
  }
  assert.equal(db.getDocument(ctx.h, doc_id, 1).status, 'published', '清单非空也必须能发布');
});

test('9.2 两份材料 × 3 个改动版本，差量与全量逐项一致', async () => {
  const cases = [
    {
      file: 'notes.md',
      edits: [
        ['改一节', (t) => t.replace('第二个分歧是家庭自测血压的上报周期。', '第二个分歧是家庭自测血压的上报周期与记录格式。')],
        ['加一节', (t) => t + '\n第五个分歧是随访记录留档年限。记录保存不少于五年，便于回溯与质控。\n'],
        ['删一节', (t) => t.replace(/第四个分歧[^\n]*\n/, '')],
      ],
    },
    {
      file: 'skip-level.md',
      edits: [
        ['改一节', (t) => t.replace('患者静坐五分钟，背部有支撑', '患者静坐五分钟以上，背部有支撑')],
        ['加一节', (t) => t + '\n## 记录\n\n每次测量结果都要记录日期、时间、体位与读数，记录表由科室统一印制。\n'],
        ['删一节', (t) => t.replace(/## 动态血压[\s\S]*$/, '')],
      ],
    },
  ];

  for (const c of cases) {
    const ctx = makeCtx();
    const v1 = await ingestFixture(ctx, c.file);
    const original = readFileSync(join(FIXTURES, c.file), 'utf8');

    for (const [label, edit] of c.edits) {
      const text = edit(original);
      assert.notEqual(text, original, `${c.file} 的「${label}」没有真的改动`);
      const r = await startIngest(ctx, baseBody(putText(ctx, `v-${label}.md`, text), { as_new_version_of: v1.doc_id }));
      const done = await r.job;
      assert.equal(done.status, 'published', `${c.file} ${label} 没发布：${done.reason}`);

      const ctx2 = makeCtx();
      const rFull = await startIngest(ctx2, baseBody(putText(ctx2, c.file, text)));
      await rFull.job;

      assert.deepEqual(
        triples(ctx.h, v1.doc_id, r.doc_version),
        triples(ctx2.h, rFull.doc_id, 1),
        `${c.file} 的「${label}」差量与全量不一致`
      );
    }
  }
});

test('4.7b 基底被替换后，检索出口把块的引用判成不可用（不是「大概还能用」）', async () => {
  const ctx = makeCtx();
  const v = await ingestFixture(ctx, 'notes.md');
  const block = query.listBlocks(ctx.h, { dataDir: ctx.dataDir, limit: 1 })[0];
  assert.ok(block, '应当有可检索块');
  assert.equal(block.usable, true, '基底正常时块应当可用');

  // 模拟换版后旧基底被替换：把基底文件改掉一个字
  const p = join(ctx.dataDir, 'base', v.doc_id, 'v1.md');
  writeFileSync(p, readFileSync(p, 'utf8') + '\n多出来的一行\n', 'utf8');

  const after = query.getBlock(ctx.h, block.chunk_id, { dataDir: ctx.dataDir });
  assert.equal(after.usable, false, '基底变了还判可用');
  assert.equal(after.basis_reason, 'basis_changed');
  assert.equal(
    query.getBlock(ctx.h, block.chunk_id, { dataDir: ctx.dataDir, requireUsable: true }),
    null,
    'requireUsable 时不该返回这块'
  );

  // 没给 dataDir 时不能假装校验过
  const unchecked = query.getBlock(ctx.h, block.chunk_id);
  assert.equal(unchecked.usable, false);
  assert.equal(unchecked.basis_reason, 'basis_not_checked');
});
