// 拆结构验收：tasks 4.1–4.7，以及 3.4 / 3.5 的目录判据

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { normalize } from '../normalize.mjs';
import { structure, sha256 } from '../structure.mjs';
import { verifyBasis, writeBase } from '../basis.mjs';
import { FIXTURES, tempRoot } from './helpers.mjs';

const load = (n, title = n) => structure(normalize(readFileSync(join(FIXTURES, n)), n.endsWith('.html') ? 'html' : 'md').text, { title });

test('4.1 标题树：title_path 是数组、区间有序不重叠', () => {
  const r = load('skip-level.md');
  assert.equal(r.sections.length, 3);
  for (const s of r.sections) {
    assert.ok(Array.isArray(s.title_path), 'title_path 必须是数组');
    assert.ok(s.title_path.length >= 1);
    assert.ok(s.span.end > s.span.start);
  }
  for (let i = 1; i < r.sections.length; i++) {
    assert.ok(r.sections[i].span.start >= r.sections[i - 1].span.end, '节区间重叠');
  }
});

test('4.2 跳级：h2 直接到 h4，declared=4 / effective=3', () => {
  const r = load('skip-level.md');
  const h4 = r.sections.find((s) => s.title_path[s.title_path.length - 1] === '家庭自测');
  assert.ok(h4, '跳级的节被丢了');
  assert.equal(h4.declared_level, 4);
  assert.equal(h4.effective_level, 3);
  assert.deepEqual(h4.title_path, ['血压测量规范', '诊室测量', '家庭自测']);
});

test('4.3 空节不建，标题文本并入下一节', () => {
  const body = '这是一段足够长的正文，用来保证本节不会被当成过短节合并掉。'.repeat(4);
  const text = normalize(`# 甲\n\n${body}\n\n## 空节\n\n## 乙\n\n${body}\n`, 'md').text;
  const r = structure(text, { title: 't' });
  assert.equal(r.sections.length, 2, '空节不该单独成节');
  assert.ok(r.warnings.some((w) => w.code === 'empty_section_merged'));
  assert.ok(text.slice(r.sections[1].span.start, r.sections[1].span.end).includes('空节'), '空节标题文本应并入下一节');
});

test('4.4 无 heading 材料：整篇一个根节 + 告警', () => {
  const r = load('notes.md', 'notes');
  assert.equal(r.sections.length, 1);
  assert.deepEqual(r.sections[0].title_path, ['notes']);
  assert.ok(r.warnings.some((w) => w.code === 'no_headings'));
});

test('4.5 节区间自检：切基底能还原 text_hash', () => {
  for (const f of ['guide.html', 'toc.md', 'notes.md', 'skip-level.md', 'table.md']) {
    const text = normalize(readFileSync(join(FIXTURES, f)), f.endsWith('.html') ? 'html' : 'md').text;
    const r = structure(text, { title: f });
    for (const s of r.sections) {
      assert.equal(sha256(text.slice(s.span.start, s.span.end)), s.text_hash, `${f} 的节 ${s.title_path} 对不上`);
    }
  }
});

test('3.4 目录 / 修订记录 / 参考文献被丢弃且各留一笔', () => {
  const r = load('toc.md');
  const titles = r.sections.map((s) => s.title_path[s.title_path.length - 1]);
  assert.ok(!titles.includes('修订记录'), '修订记录没丢');
  assert.ok(!titles.includes('参考文献'), '参考文献没丢');
  const reasons = r.droppedSections.map((d) => d.title_path[d.title_path.length - 1]);
  assert.ok(reasons.includes('修订记录'), '修订记录丢弃没留痕');
  assert.ok(reasons.includes('参考文献'), '参考文献丢弃没留痕');

  // 目录行（点线 + 页码）也不该出现在任何节的正文里
  const text = normalize(readFileSync(join(FIXTURES, 'toc.md')), 'md').text;
  for (const s of r.sections) {
    assert.ok(!/\.{4,}\s*\d+/.test(text.slice(s.body_start, s.span.end)), '目录行进了正文');
  }
});

test('3.4 html 的目录（nav 里的点线行）整块丢弃', () => {
  const r = load('guide.html');
  const all = r.sections.map((s) => s.title_path.join('/'));
  assert.ok(!all.some((t) => t.includes('目录')), '目录节没丢');
  assert.ok(r.droppedSections.some((d) => d.reason === 'line_pattern'), '目录丢弃没留痕');
  assert.ok(
    r.droppedSections.every((d) => d.span.end > d.span.start),
    '丢弃条目要能追到区间'
  );
});

test('3.5 拿不准就保留并告警，绝不静默丢', () => {
  const body = '本节列出随访要点清单，共两条，供查阅。'.repeat(4);
  const text = normalize(`# 正文\n\n${body}\n\n1. 血压 ........ 12\n2. 用药 ........ 15\n\n${body}\n`, 'md').text;
  const r = structure(text, { title: 't' });
  assert.equal(r.sections.length, 1, '正文节被错丢了');
  assert.ok(
    r.warnings.some((w) => w.code === 'toc_like_kept'),
    '只有 2 行像目录，应当保留并告警'
  );
});

test('4.7 基底变了，旧区间判为不可用而不是「大概还能用」', () => {
  const root = tempRoot();
  const dataDir = join(root, 'data');
  const text = normalize(readFileSync(join(FIXTURES, 'notes.md')), 'md').text;
  const { hash } = writeBase(dataDir, 'doc1', 1, text);
  const block = { doc_id: 'doc1', doc_version: 1, basis_hash: hash, span: { start: 0, end: 20 } };

  assert.equal(verifyBasis(dataDir, block).ok, true);
  assert.equal(verifyBasis(dataDir, block).text, text.slice(0, 20));

  // 模拟基底被换掉（同一路径换内容）
  writeFileSync(join(dataDir, 'base', 'doc1', 'v1.md'), text + '追加了一句。', 'utf8');
  const r = verifyBasis(dataDir, block);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'basis_changed');
});
