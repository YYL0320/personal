// 归一验收：tasks 3.1 / 3.2 / 3.3 / 3.6

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { normalize, normalizeMarkdown, htmlToMarkdown } from '../normalize.mjs';
import { FIXTURES } from './helpers.mjs';

const read = (n) => readFileSync(join(FIXTURES, n));
const h = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

test('3.1 markdown 归一把 BOM / CRLF / 零宽 / 多余空行逐项纠正', () => {
  const raw = read('messy.md');
  assert.equal(raw[0], 0xef, 'fixture 本身应当带 BOM');
  const { text } = normalize(raw, 'md');

  assert.ok(!text.startsWith('\uFEFF'), 'BOM 还在');
  assert.ok(!text.includes('\r'), 'CR 还在');
  assert.ok(!/[\u200B-\u200D\u2060]/.test(text), '零宽字符还在');
  assert.ok(!/\n{3,}/.test(text), '还有连续空行');
  assert.ok(text.endsWith('\n') && !text.endsWith('\n\n'), '末尾应当恰好一个换行');
  assert.ok(text.includes('血压测量'), '正文被吃掉了');
});

test('3.1 纯 markdown 归一是幂等的', () => {
  const once = normalizeMarkdown('a\n\n\n\nb  \r\n');
  assert.equal(normalizeMarkdown(once), once);
});

test('3.2 html 覆盖 7 类结构：标题 / 段落 / 列表 / 表格 / 图片 / 链接 / 代码', () => {
  const { text } = normalize(read('guide.html'), 'html');
  assert.match(text, /^# 高血压基层管理指南/m, '缺 h1');
  assert.match(text, /^## 第一章 概述/m, '缺 h2');
  assert.match(text, /^- 减少钠盐摄入/m, '缺无序列表');
  assert.match(text, /^\| 分类 \| 收缩压（mmHg） \| 舒张压（mmHg） \|$/m, '缺表格');
  assert.match(text, /^\| --- \| --- \| --- \|$/m, '缺表格分隔行');
  assert.match(text, /!\[诊室血压测量示意图\]\(\/img\/bp-measure\.png\)/, '缺图片 alt/src');
  assert.match(text, /\[生活方式干预章节\]\(https:\/\/example\.org\/life\)/, '缺链接');
  assert.ok(text.includes('高血压是我国患病人数最多的慢性病之一'), '段落正文丢了');

  const code = htmlToMarkdown('<pre><code>line1\nline2</code></pre>');
  assert.ok(code.markdown.includes('line1'), 'pre 没保住');
});

test('3.3 不认识的标签降级为文本并记 droppedTags（不静默丢）', () => {
  const { text, droppedTags, warnings } = normalize(read('guide.html'), 'html');
  assert.ok(text.includes('本指南适用于基层医疗卫生机构'), '自定义标签里的正文被丢了');
  assert.ok(droppedTags.includes('custom-note'), 'droppedTags 没记');
  assert.ok(warnings.some((w) => w.code === 'dropped_tags'));
});

test('3.6 归一确定性：同一份输入两次跑字节一致', () => {
  for (const [file, kind] of [
    ['guide.html', 'html'],
    ['notes.md', 'md'],
    ['toc.md', 'md'],
  ]) {
    const a = normalize(read(file), kind).text;
    const b = normalize(read(file), kind).text;
    assert.equal(h(a), h(b), `${file} 两次归一不一致`);
    assert.equal(a, b, `${file} 两次归一字面不一致`);
  }
});

test('封装差异被归一吃掉：BOM+CRLF 与纯 LF 结果一致', () => {
  const base = '# 标题\n\n正文一段。\n';
  const messy = '\uFEFF' + base.replace(/\n/g, '\r\n');
  assert.equal(normalize(Buffer.from(messy, 'utf8'), 'md').text, normalize(Buffer.from(base, 'utf8'), 'md').text);
});

test('非法编码是非可重试失败', () => {
  const bad = Buffer.from([0xff, 0xfe, 0x00, 0x41]);
  assert.throws(() => normalize(bad, 'md'), /UTF-8/);
});
