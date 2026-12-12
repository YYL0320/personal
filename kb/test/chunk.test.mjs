// 切块验收：tasks 5.1–5.7

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { normalize } from '../normalize.mjs';
import { structure } from '../structure.mjs';
import { chunk, assignIds, linkAdjacency, skeletonOf } from '../chunk.mjs';
import { FIXTURES } from './helpers.mjs';

function run(file, opts = {}) {
  const kind = file.endsWith('.html') ? 'html' : 'md';
  const base = normalize(readFileSync(join(FIXTURES, file)), kind).text;
  const st = structure(base, { title: file });
  const r = chunk(base, st.sections, { exclude: st.droppedRanges, ...opts });
  return { base, st, ...r };
}

const median = (a) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)];

test('5.1 块长中位数落在 300~500', () => {
  const r = run('guide.html');
  const lens = r.chunks.map((c) => c.text.length);
  assert.ok(r.chunks.length >= 3, `块太少（${r.chunks.length}），中位数没有意义`);
  const m = median(lens);
  assert.ok(m >= 300 && m <= 500, `中位数 ${m} 不在 300~500`);
});

test('5.2 不存在 <80 或 >800 的块', () => {
  for (const f of ['guide.html', 'notes.md', 'toc.md', 'skip-level.md', 'table.md']) {
    const r = run(f);
    for (const c of r.chunks) {
      assert.ok(c.text.length >= 80, `${f} 出现 ${c.text.length} 字的块`);
      assert.ok(c.text.length <= 800, `${f} 出现 ${c.text.length} 字的块`);
    }
  }
});

test('5.2 超 800 字的表格按行切开并告警，不产生超长块', () => {
  const rows = Array.from({ length: 80 }, (_, i) => `| 条目${i} | 说明文字说明文字说明文字 | 每日 1 次 |`);
  const md = `# 大表\n\n| 名称 | 说明 | 频次 |\n| --- | --- | --- |\n${rows.join('\n')}\n`;
  const base = normalize(md, 'md').text;
  const st = structure(base, { title: 't' });
  const r = chunk(base, st.sections, {});
  assert.ok(r.warnings.some((w) => w.code === 'atomic_block_split'), '应当记录切开的事实');
  for (const c of r.chunks) assert.ok(c.text.length <= 800, `仍有 ${c.text.length} 字的块`);
});

test('5.3 表格整表落在一个块内', () => {
  const r = run('guide.html');
  const withTable = r.chunks.filter((c) => c.text.includes('| 分类 | 收缩压'));
  assert.equal(withTable.length, 1);
  const t = withTable[0].text;
  assert.ok(t.includes('| 3 级高血压 | ≥180 | ≥110 |'), '表格被切断了');
});

test('5.3 指代句「如下」与其指代内容同块', () => {
  const r = run('table.md');
  const c = r.chunks.find((x) => x.text.includes('如下'));
  assert.ok(c, '找不到含「如下」的块');
  assert.ok(c.text.includes('| 方案 | 组成 | 适用人群 |'), '「如下」与表格被切到两个块');
});

test('5.4 同节重叠 1 句、跨节重叠 0，且重叠长度自洽', () => {
  const r = run('notes.md');
  const bySection = new Map();
  for (const c of r.chunks) {
    if (!bySection.has(c.section_id)) bySection.set(c.section_id, []);
    bySection.get(c.section_id).push(c);
  }
  for (const list of bySection.values()) {
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1];
      const cur = list[i];
      assert.equal(
        cur.span.start + cur.overlap_prefix_len,
        prev.span.end,
        '重叠起点与上一块终点对不上'
      );
      assert.ok(cur.overlap_prefix_len > 0 && cur.overlap_prefix_len <= 120, '同节重叠缺失或过长');
      assert.equal(
        r.base.slice(prev.span.end - cur.overlap_prefix_len, prev.span.end),
        cur.text.slice(0, cur.overlap_prefix_len),
        '重叠部分不是原文'
      );
    }
    assert.equal(list[0].overlap_prefix_len, 0, '首块不该有重叠');
  }

  // 跨节：任意两个不同节的块区间不相交
  const secs = [...bySection.values()];
  for (let i = 1; i < secs.length; i++) {
    const prevEnd = Math.max(...secs[i - 1].map((c) => c.span.end));
    const curStart = Math.min(...secs[i].map((c) => c.span.start));
    assert.ok(curStart >= prevEnd, '跨节区间相交');
  }
});

test('5.5 单节且过短 → 孤儿，不入库', () => {
  const base = normalize('# 短\n\n太短了。\n', 'md').text;
  const st = structure(base, { title: 't' });
  const r = chunk(base, st.sections, {});
  assert.equal(r.chunks.length, 0);
  assert.equal(r.orphans.length, 1);
});

test('5.5 过短节能被相邻节吸收', () => {
  const long = '这是一段足够长的正文，用来保证本节不会被当成过短节合并掉。'.repeat(4);
  const base = normalize(`# 甲\n\n${long}\n\n## 短\n\n只有一句话。\n\n## 乙\n\n${long}\n`, 'md').text;
  const st = structure(base, { title: 't' });
  assert.ok(st.warnings.some((w) => w.code === 'short_section_merged'));
  const r = chunk(base, st.sections, {});
  assert.equal(r.orphans.length, 0);
  for (const c of r.chunks) assert.ok(c.text.length >= 80);
});

test('5.6 chunk_id 的分隔符防撞：["ab","c"] ≠ ["a","bc"]', () => {
  const mk = (path) => [
    {
      title_path: path,
      text: '同样的正文',
      span: { start: 0, end: 5 },
      section_id: 's',
      overlap_prefix_len: 0,
      text_hash: 'h',
    },
  ];
  const a = assignIds(mk(['ab', 'c']), 'doc1').chunks;
  const b = assignIds(mk(['a', 'bc']), 'doc1').chunks;
  assert.notEqual(a[0].chunk_id, b[0].chunk_id);
  assert.equal(a[0].chunk_id.length, 16);
});

test('5.6 块标识不含序号：同路径同文本只留一块并告警，前面多一段不影响后面的 id', () => {
  const mk = (path, text) => ({
    title_path: path,
    text,
    span: { start: 0, end: text.length },
    section_id: 's1',
    overlap_prefix_len: 0,
    text_hash: `h-${text.length}`,
  });

  // 同路径下两段完全相同的文本：第二块被丢弃（不是靠序号区分）
  const twice = assignIds([mk(['A'], '同样的正文'), mk(['A'], '同样的正文')], 'doc1');
  assert.equal(twice.chunks.length, 1, '重复文本应当只保留一块');
  assert.equal(twice.dropped.length, 1, '丢弃必须留告警');
  assert.equal(twice.dropped[0].reason, 'duplicate_chunk_text');

  // 前面插入另一段后，原来那块 id 不变（序号会毁掉这件事）
  const before = assignIds([mk(['A'], '第一段'), mk(['A'], '第二段')], 'doc1').chunks;
  const after = assignIds([mk(['A'], '新插的一段'), mk(['A'], '第一段'), mk(['A'], '第二段')], 'doc1').chunks;
  const bySuffix = (cs, s) => cs.find((c) => c.text === s).chunk_id;
  assert.equal(bySuffix(before, '第二段'), bySuffix(after, '第二段'), '插入前文后原块的 id 不该变');
  assert.equal(bySuffix(before, '第一段'), bySuffix(after, '第一段'));
});

test('5.7 邻接链：首块无 prev、末块无 next', () => {
  const r = run('guide.html');
  const ids = r.chunks.map((c) => c.chunk_id ?? `c${c.span.start}`);
  r.chunks.forEach((c, i) => (c.chunk_id = ids[i]));
  linkAdjacency(r.chunks);
  assert.equal(r.chunks[0].adjacent_prev, null);
  assert.equal(r.chunks[r.chunks.length - 1].adjacent_next, null);
  for (let i = 1; i < r.chunks.length; i++) {
    assert.equal(r.chunks[i].adjacent_prev, r.chunks[i - 1].chunk_id);
    assert.equal(r.chunks[i - 1].adjacent_next, r.chunks[i].chunk_id);
  }
});

test('5.7 骨架句 ≤40 字、不是目录行、不是标题行', () => {
  const r = run('guide.html');
  for (const c of r.chunks) {
    assert.ok(c.section_first_sentence.length <= 40, `骨架句 ${c.section_first_sentence.length} 字`);
    assert.ok(!/^#/.test(c.section_first_sentence));
    assert.ok(!/\.{4,}\s*\d+$/.test(c.section_first_sentence));
    assert.ok(c.section_first_sentence.length > 0);
  }
  assert.equal(skeletonOf('| a | b |\n正文第一句。第二句。', ['t']).includes('|'), false);
});

test('同一节的所有块共用同一个骨架句', () => {
  const r = run('notes.md');
  const bySection = new Map();
  for (const c of r.chunks) {
    if (!bySection.has(c.section_id)) bySection.set(c.section_id, new Set());
    bySection.get(c.section_id).add(c.section_first_sentence);
  }
  for (const s of bySection.values()) assert.equal(s.size, 1);
});
