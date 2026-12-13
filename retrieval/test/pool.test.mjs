// 检索池与快照验收：tasks 3.5 / 3.6 / 3.7

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildPool, indexSnapshot, poolFromDb } from '../pool.mjs';
import * as kb from '../../kb/db.mjs';

const HERE = fileURLToPath(new URL('..', import.meta.url));
const DB = join(HERE, '..', 'data', 'kb.sqlite');

const blk = (chunk_id, opts = {}) => ({
  chunk_id,
  doc_id: 'd1',
  doc_version: 1,
  conditions: ['高血压'],
  text: `正文 ${chunk_id}`,
  ...opts,
});

const LV = 'lexicon-test-0001';

test('3.5 同输入两次算同一快照，与输入顺序无关', () => {
  const blocks = [blk('a'), blk('b'), blk('c')];
  const s1 = indexSnapshot({ lexiconVersion: LV, blocks });
  const s2 = indexSnapshot({ lexiconVersion: LV, blocks: [blocks[2], blocks[0], blocks[1]] });
  assert.equal(s1, s2, '快照不许依赖遍历顺序，否则"同样的输入出不同的输出"');
  assert.match(s1, /^[0-9a-f]{16}$/);
});

test('3.5 改一个字、或换词典版本，快照就变', () => {
  const base = indexSnapshot({ lexiconVersion: LV, blocks: [blk('a', { text: '钠盐摄入过多' })] });

  const edited = indexSnapshot({ lexiconVersion: LV, blocks: [blk('a', { text: '钠盐摄入过多。' })] });
  assert.notEqual(edited, base, '改一个字必须让快照变');

  const newLexicon = indexSnapshot({ lexiconVersion: 'lexicon-test-0002', blocks: [blk('a', { text: '钠盐摄入过多' })] });
  assert.notEqual(newLexicon, base, '词典换代必须让快照变，否则快照追不到词典');
});

test('3.5 块自带 text_hash 时优先用它，省一次哈希', () => {
  const a = indexSnapshot({ lexiconVersion: LV, blocks: [blk('a', { text: 'x', text_hash: 'h1' })] });
  const b = indexSnapshot({ lexiconVersion: LV, blocks: [blk('a', { text: 'y', text_hash: 'h1' })] });
  assert.equal(a, b, '给了 text_hash 就不该再按 text 算');
});

test('3.5 空词典版本直接抛错', () => {
  assert.throws(() => indexSnapshot({ lexiconVersion: '', blocks: [] }), /必须有词典版本/);
});

test('3.5 池与快照都不读时钟', () => {
  const src = readFileSync(join(HERE, 'pool.mjs'), 'utf8');
  assert.doesNotMatch(src, /Date\.now|new Date\(/, '快照必须是内容指纹，不是时间戳');
});

test('3.6 四个硬过滤都在构建期：另一病种 / 旧版本 / 已退役 / 未发布', () => {
  const pool = buildPool({
    lexiconVersion: LV,
    condition: ['高血压'],
    blocks: [
      blk('keep', { doc_id: 'd-ok', doc_version: 2 }),
      blk('old', { doc_id: 'd-ok', doc_version: 1 }), // 旧版本
      blk('other-disease', { doc_id: 'd-dm', conditions: ['2型糖尿病'] }),
      blk('retired', { doc_id: 'd-retired', doc_status: 'retired' }),
      blk('inactive', { doc_id: 'd-inactive', chunk_status: 'retired' }),
    ],
  });

  assert.deepEqual(pool.blocks.map((b) => b.chunk_id), ['keep']);
  assert.equal(pool.size, 1);
  assert.equal(pool.dropped.stale_version, 1);
  assert.equal(pool.dropped.condition_miss, 1);
  assert.equal(pool.dropped.not_published, 1);
  assert.equal(pool.dropped.not_active, 1);
  assert.equal(pool.dropped.total, 4);
});

test('3.6 只留当前版本：同一材料三个发布版本只剩最大的那个', () => {
  const pool = buildPool({
    lexiconVersion: LV,
    condition: ['高血压'],
    blocks: [blk('v1', { doc_version: 1 }), blk('v2', { doc_version: 2 }), blk('v3', { doc_version: 3 })],
  });
  assert.deepEqual(pool.blocks.map((b) => b.chunk_id), ['v3']);
});

test('3.6 病种为空时不过滤——否则会造出假的 no_hit', () => {
  const pool = buildPool({
    lexiconVersion: LV,
    condition: [],
    blocks: [blk('a', { conditions: ['高血压'] }), blk('b', { conditions: ['2型糖尿病'] })],
  });
  assert.equal(pool.size, 2);
  assert.equal(pool.conditionFiltered, false);
  assert.equal(pool.dropped.condition_miss, 0);
});

test('3.6 池是不可变快照：块被冻结，改不动', () => {
  const pool = buildPool({ lexiconVersion: LV, blocks: [blk('a')] });
  assert.equal(Object.isFrozen(pool), true);
  assert.equal(Object.isFrozen(pool.blocks), true);
  assert.equal(Object.isFrozen(pool.blocks[0]), true);
  assert.throws(() => {
    pool.blocks[0].text = '改一下';
  }, TypeError);
});

test('3.7 池外块不许出现在候选里：pool.only 是守门人', () => {
  const pool = buildPool({ lexiconVersion: LV, blocks: [blk('a'), blk('b')] });

  assert.equal(pool.only([pool.blocks[0]]).length, 1);

  const foreign = blk('zzz', { doc_id: 'd-other' });
  assert.throws(() => pool.only([pool.blocks[0], foreign], '词面路'), /池外块：zzz/);
});

test('3.6 真实库：19 块建池，基底全部可校验，快照可复现', () => {
  if (!existsSync(DB)) {
    test.skip('没有 data/kb.sqlite，跳过真实库用例');
    return;
  }

  const h = kb.open(DB);
  try {
    const first = poolFromDb(h, { condition: ['高血压'], lexiconVersion: LV, dataDir: join(HERE, '..', 'data') });
    const second = poolFromDb(h, { condition: ['高血压'], lexiconVersion: LV, dataDir: join(HERE, '..', 'data') });

    assert.ok(first.size > 0, '真实库建池不许是空的');
    assert.equal(first.size, second.size);
    assert.equal(first.snapshot, second.snapshot, '同样的库与词典必须算出同一快照');
    assert.equal(first.usableCount, first.size, '基底校验不过说明 dataDir 传错了，引用会全部不可用');
    assert.deepEqual(first.modelVersions, ['f0b9285ef50f83b1']);
    assert.equal(first.conditionFiltered, true);
    assert.equal(first.byId(first.blocks[0].chunk_id).chunk_id, first.blocks[0].chunk_id);
  } finally {
    kb.close(h);
  }
});
