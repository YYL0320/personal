#!/usr/bin/env node
// 抽出已入库材料里所有带数字的句子，供人对着原件逐条核对。
// 用途：PDF/OCR 转换件有损，数字（发病率、目标值、剂量、周期）必须回原件核，
// 但块级检索会把数字直接喂给下游，所以要在入库后、被引用前过一遍人眼。
//
// 用法：node tools/kb-number-audit.mjs [--db data/kb.sqlite] [--doc <doc_id>] [--out <file.md>]

import { writeFileSync } from 'node:fs';
import { open, close, listDocuments, listSections, listChunks } from '../kb/db.mjs';

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};

const DB = arg('db', 'data/kb.sqlite');
const OUT = arg('out', null);
const onlyDoc = arg('doc', null);

// 不是「可核事实」的行：DOI、参考文献编号、页码、作者单位、收稿日期
const NOISE = [
  /^DOI[：:]/i,
  /^\[\d+\]/,
  /^\d{1,3}$/,
  /^[·—\-\s]+$/,
  /^作者单位/,
  /^（?收稿/,
  /^通信作者/,
  /基金项目/,
];

// 真正会改变临床含义的数字：血压值、阈值、区间、量级、剂量、时长、频次、年龄
// 只带「2025 版」年份的句子不算——年份是书名的一部分，不核也不会答错
const HIGH = [
  /\d+\s*mmHg/i,
  /\d+\s*kPa/i,
  /[＜<>≤≥]\s*\d+/,
  /\d+\s*[~～\-]\s*\d+/,
  /\d+(?:\.\d+)?\s*(?:亿|万|%|％)/,
  /\d+\s*(?:mg|g|ml|mL|μg|ug)\b/i,
  /\d+\s*(?:h|小时|周|个月|天|次)\b/i,
  /\d+\s*(?:周岁|岁)/,
  /\d+\s*个(?:方面|大类|类)/,
];

function sentences(text) {
  // 中文句末 + 换行；保留分号切出的并列项（剂量、目标值常以分号并列）
  return text
    .split(/(?<=[。！？；])|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// 引用标记、圈号、年份先剥掉：它们不是「值」，剥完还剩数字才算候选
const stripRefs = (s) =>
  s
    .replace(/\[\d+\]/g, '')
    .replace(/[\u2460-\u2469]/g, '')
    .replace(/(?:19|20)\d{2}/g, '');

function isWorth(s) {
  if (s.length < 6) return false;
  if (NOISE.some((re) => re.test(s))) return false;
  return /[0-9０-９]/.test(stripRefs(s));
}

const h = open(DB);
// 只查当前可检索的版本：superseded 版本的数字已不在检索池里，核它没意义
const docs = listDocuments(h).filter((d) => d.status === 'published');
const targets = onlyDoc ? docs.filter((d) => d.doc_id === onlyDoc) : docs;

const lines = [];
const seen = new Set();
let total = 0;
let highCount = 0;

lines.push('# 真材料待核数字清单', '');
lines.push('> 由 `tools/kb-number-audit.mjs` 从**已入库的块**里抽出，不是从原文档抽的——');
lines.push('> 所以要核的是「入了库的这一句」是否与原件的同一句一致。');
lines.push('> 核对方式：打开原件，按「节 + 块序」定位，原句逐字比对；一致打 `✓`，不一致写差异与以哪个为准。');
lines.push('');

for (const d of targets) {
  const sections = new Map(listSections(h, d.doc_id, d.doc_version).map((s) => [s.section_id, s]));
  const chunks = listChunks(h, d.doc_id, d.doc_version);

  lines.push(`## ${d.title}（\`${d.doc_id}\` v${d.doc_version}，${d.status}）`, '');
  lines.push(`块 ${chunks.length} 个，节 ${sections.size} 个。`, '');

  let n = 0;
  const high = [];
  const low = [];
  for (const c of chunks) {
    const sec = sections.get(c.section_id);
    const path = sec ? sec.title_path.join(' / ') : '（无节）';
    for (const s of sentences(c.text)) {
      if (!isWorth(s)) continue;
      const key = `${d.doc_id}::${s}`;
      if (seen.has(key)) continue;
      seen.add(key);
      n += 1;
      const clean = s.replace(/\|/g, '\\|');
      const where = path.replace(/\|/g, '\\|');
      if (HIGH.some((re) => re.test(s))) high.push(`| ${high.length + 1} | ${where} | ${c.seq} | ${clean} | ☐ |`);
      else low.push(`| ${low.length + 1} | ${where} | ${c.seq} | ${clean} | ☐ |`);
    }
  }
  total += n;
  highCount += high.length;

  lines.push(`### 需核（${high.length} 条）`, '');
  lines.push('数字会改变临床含义：血压值、阈值、区间、量级、剂量、时长、频次、年龄。**逐条对着原件核。**', '');
  lines.push('| # | 节 | 块 | 入库原句 | 核对 |');
  lines.push('|---|---|---|---|---|');
  lines.push(...(high.length ? high : ['| — | — | — | （无） | — |']), '');

  if (low.length) {
    lines.push(`### 低优先（${low.length} 条）`, '');
    lines.push('带数字但只是计数或版次，核错的后果是「引错版次」，不是「答错临床值」。扫一眼即可。', '');
    lines.push('| # | 节 | 块 | 入库原句 | 核对 |');
    lines.push('|---|---|---|---|---|');
    lines.push(...low, '');
  }
}

lines.push('---', '');
lines.push(
  total - highCount
    ? `合计 ${total} 条：需核 ${highCount} 条，低优先 ${total - highCount} 条。`
    : `合计 ${total} 条，全部需要核。`
);
lines.push('核对完在「核对」列打 `✓`；不一致的另起一段写清差异来源（转换丢字 / 原稿本身如此 / 我方误读）与以哪个为准。');
lines.push('');
lines.push('**哪里没覆盖**：中文数字（「五大类降压药物」「三原则」）不在此列——它们是通用表述，不构成可核的具体值；真要找的是会被原样引用出去的数字。');
lines.push('');
lines.push('**两个已知的呈现问题**，不影响核对：');
lines.push('');
lines.push('- 句子按句末标点与换行切，所以成对引号可能被拆到相邻两行（上一行以 `。` 收、下一行以 `”` 起）——合起来读即可。');
lines.push('- 「块」是块序号，同一节可能跨多块；定位不到时用节标题搜原件。');

const out = lines.join('\n');
if (OUT) {
  writeFileSync(OUT, out, 'utf8');
  console.log(`写入 ${OUT}：${total} 条`);
} else {
  console.log(out);
}
close(h);
