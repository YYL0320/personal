// 地基验收：tasks 2.2 / 2.3 / 2.4 / 2.5 / 6.4 / 8.1（静态部分）/ 9.3

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as db from '../db.mjs';
import * as state from '../state.mjs';
import { createHash } from 'node:crypto';

const KB = join(dirname(fileURLToPath(import.meta.url)), '..');
const h16 = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);

function seedDoc(h, over = {}) {
  const doc = {
    doc_id: 'd1',
    doc_version: 1,
    sha256_original: h16('orig'),
    content_hash: h16('content'),
    title: '测试材料',
    kind: 'md',
    source_path: '/tmp/a.md',
    tier: 'base',
    origin: 'external',
    authority: 'guideline',
    conditions: ['hypertension'],
    status: 'received',
    created_at: 1,
    registered_at: 1,
    ...over,
  };
  db.insertDocument(h, doc);
  return doc;
}

test('2.2 全部 SQL 只在 kb/db.mjs 出现', () => {
  const files = readdirSync(KB).filter((f) => f.endsWith('.mjs'));
  for (const f of files) {
    if (f === 'db.mjs') continue;
    const src = readFileSync(join(KB, f), 'utf8');
    assert.ok(!/DatabaseSync/.test(src), `${f} 直接用了 DatabaseSync`);
    assert.ok(!/\bSELECT\s+.+\s+FROM\b/i.test(src), `${f} 里有裸 SELECT`);
    assert.ok(!/\bUPDATE\s+\w+\s+SET\b/i.test(src), `${f} 里有裸 UPDATE`);
    assert.ok(!/\bINSERT\s+INTO\b/i.test(src), `${f} 里有裸 INSERT`);
  }
});

test('2.3 六张表、两个唯一约束、vectors 复合主键', () => {
  const h = db.open(':memory:');
  const tables = h.raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => r.name);
  for (const t of ['documents', 'sections', 'chunks', 'vectors', 'probe_baseline', 'status_log']) {
    assert.ok(tables.includes(t), `缺表 ${t}`);
  }

  // 复合主键另有一个 autoindex，所以按 origin 分开数：u = UNIQUE 约束，pk = 主键
  const uniq = h.raw
    .prepare("SELECT name, origin FROM pragma_index_list('documents') WHERE \"unique\" = 1")
    .all();
  const u = uniq.filter((r) => r.origin === 'u').map((r) => r.name);
  assert.equal(u.length, 2, 'documents 上应有两个 UNIQUE（原件哈希 + 内容哈希）');
  const cols = u
    .map((n) => h.raw.prepare(`SELECT name FROM pragma_index_info('${n}')`).all().map((r) => r.name).join(','))
    .sort();
  assert.deepEqual(cols, ['content_hash', 'sha256_original']);

  const pk = h.raw
    .prepare("SELECT name FROM pragma_table_info('vectors') WHERE pk > 0 ORDER BY pk")
    .all()
    .map((r) => r.name);
  assert.deepEqual(pk, ['chunk_id', 'model_version']);

  const view = h.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'view'").all().map((r) => r.name);
  assert.deepEqual(view, ['v_searchable']);
  db.close(h);
});

test('2.4 状态枚举在库层被拒（不是被代码拒）', () => {
  const h = db.open(':memory:');
  seedDoc(h, { doc_id: 'd1', status: 'received' });
  assert.throws(() => {
    h.raw.exec("UPDATE documents SET status = 'weird' WHERE doc_id = 'd1'");
  }, /CHECK|constraint/i);

  db.insertSection(h, {
    section_id: 's1',
    doc_version: 1,
    doc_id: 'd1',
    title_path: ['a'],
    declared_level: 1,
    effective_level: 1,
    span: { start: 0, end: 10 },
    body_start: 0,
    text_hash: 'h',
    seq: 0,
  });
  db.insertChunk(h, {
    chunk_id: 'c1',
    doc_version: 1,
    section_id: 's1',
    doc_id: 'd1',
    seq: 0,
    span: { start: 0, end: 10 },
    overlap_prefix_len: 0,
    text: 'x',
    text_hash: 'h',
    section_first_sentence: 'x',
    status: 'active',
  });
  assert.throws(() => {
    h.raw.exec("UPDATE chunks SET status = 'gone' WHERE chunk_id = 'c1'");
  }, /CHECK|constraint/i);
  db.close(h);
});

test('2.5 v_searchable 只放 published + active', () => {
  const h = db.open(':memory:');
  seedDoc(h, { doc_id: 'd1', status: 'retired' });
  db.insertSection(h, {
    section_id: 's1',
    doc_version: 1,
    doc_id: 'd1',
    title_path: ['a'],
    declared_level: 1,
    effective_level: 1,
    span: { start: 0, end: 10 },
    body_start: 0,
    text_hash: 'h',
    seq: 0,
  });
  db.insertChunk(h, {
    chunk_id: 'c1',
    doc_version: 1,
    section_id: 's1',
    doc_id: 'd1',
    seq: 0,
    span: { start: 0, end: 10 },
    overlap_prefix_len: 0,
    text: 'x',
    text_hash: 'h',
    section_first_sentence: 'x',
  });
  assert.equal(db.countSearchable(h), 0, 'retired 材料的块不该出现');

  // 这里故意绕过 state.mjs 直写库层：本条验的是「视图定义本身对不对」，
  // 走 state 会把迁移规则也算进来，验不出视图条件是否写对。
  // 生产路径没有这种用法（8.1 与 grep 都守着）。
  db.setDocumentStatus(h, { doc_id: 'd1', doc_version: 1, status: 'published' });
  assert.equal(db.countSearchable(h), 1);

  db.setChunkStatus(h, { doc_id: 'd1', doc_version: 1, status: 'quarantined' });
  assert.equal(db.countSearchable(h), 0, '非 active 块不该出现');
  db.close(h);
});

test('6.4 唯一约束在库层拦重复原件哈希', () => {
  const h = db.open(':memory:');
  seedDoc(h, { doc_id: 'd1' });
  assert.throws(() => {
    h.raw.exec(
      `INSERT INTO documents (doc_id, doc_version, sha256_original, content_hash, title, kind, source_path,
        tier, origin, authority, conditions, status, created_at, registered_at)
       VALUES ('d2', 1, '${h16('orig')}', '${h16('other')}', 't', 'md', '/x', 'base', 'external', 'guideline', '[]', 'received', 1, 1)`
    );
  }, /UNIQUE/i);
  db.close(h);
});

test('8.1 状态变更只有一个写入口，且每次都留痕', () => {
  const h = db.open(':memory:');
  seedDoc(h, { doc_id: 'd1' });
  state.transition(h, { doc_id: 'd1', doc_version: 1, to: 'normalized' });
  state.transition(h, { doc_id: 'd1', doc_version: 1, to: 'chunked' });
  const log = db.listStatusLog(h, 'd1', 1);
  assert.equal(log.length, 2);
  assert.deepEqual(log.map((l) => `${l.from_status}→${l.to_status}`), ['received→normalized', 'normalized→chunked']);

  // 块级变更压在一条日志里，但必须说清动了几块（`affected`），
  // 否则「哪几块被下线了」在排查时查不出来
  db.insertSection(h, {
    section_id: 's1', doc_id: 'd1', doc_version: 1, title_path: ['测试'],
    declared_level: 1, effective_level: 1, span: { start: 0, end: 200 }, body_start: 5,
    text_hash: h16('sec1'), seq: 0,
  });
  db.insertChunk(h, {
    chunk_id: 'c1', doc_id: 'd1', doc_version: 1, section_id: 's1', seq: 0,
    span: { start: 0, end: 100 }, overlap_prefix_len: 0, text: 'x'.repeat(100),
    text_hash: h16('t1'), adjacent_prev: null, adjacent_next: null, dup_of: null,
    section_first_sentence: '', status: 'active',
  });
  db.insertChunk(h, {
    chunk_id: 'c2', doc_id: 'd1', doc_version: 1, section_id: 's1', seq: 1,
    span: { start: 100, end: 200 }, overlap_prefix_len: 0, text: 'y'.repeat(100),
    text_hash: h16('t2'), adjacent_prev: 'c1', adjacent_next: null, dup_of: null,
    section_first_sentence: '', status: 'active',
  });
  state.transitionChunks(h, { doc_id: 'd1', doc_version: 1, to: 'superseded', reason: '换版' });
  const chunkLog = db.listStatusLog(h, 'd1', 1).filter((l) => l.to_status === 'superseded');
  assert.equal(chunkLog.length, 1, '一次批量下线应当只留一条');
  assert.equal(chunkLog[0].affected, 2, 'affected 应当说明这次动了两块');
  assert.equal(chunkLog[0].chunk_id, null, '批量变更没有单一 chunk_id');

  // 跳步被拒：normalized 不能直接 published
  seedDoc(h, { doc_id: 'd2', sha256_original: h16('o2'), content_hash: h16('c2') });
  state.transition(h, { doc_id: 'd2', doc_version: 1, to: 'normalized' });
  assert.throws(
    () => state.transition(h, { doc_id: 'd2', doc_version: 1, to: 'published' }),
    /不允许的迁移/
  );
  db.close(h);
});

test('8.2 事务回滚：写块中途抛错不留半截', () => {
  const h = db.open(':memory:');
  seedDoc(h, { doc_id: 'd1', status: 'normalized' });
  assert.throws(() =>
    db.tx(h, () => {
      db.insertSection(h, {
        section_id: 's1',
        doc_version: 1,
        doc_id: 'd1',
        title_path: ['a'],
        declared_level: 1,
        effective_level: 1,
        span: { start: 0, end: 10 },
        body_start: 0,
        text_hash: 'h',
        seq: 0,
      });
      throw new Error('boom');
    })
  );
  assert.equal(db.countSections(h, 'd1', 1), 0, '回滚后不该留下节');
  db.close(h);
});
