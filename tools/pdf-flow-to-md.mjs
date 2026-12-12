// 把 `workbuddy-pdf -f structure` 产出的版面 JSON 清成可入库的 markdown。
//
// 为什么要有这一步：知识摄入的输入契约只有 md / html（`M002` §2），PDF 不在范围内。
// 而真实材料常常只有 PDF，所以 PDF → md 的转换不进流水线，只在入库前手动跑一次。
// 这一步必然有损，产出的 md 只用来跑「流水线在真实材料上的行为」，
// 不能当材料原文的替代品——原文永远是那份 PDF。
//
// 用法：
//   node tools/pdf-flow-to-md.mjs <struct.json> <out.md>
//
// 它处理五类版面问题，每一类都对应这份期刊里的具体坑：
//
// 1. 双栏。块带 `box.x`，左栏 < 200pt。必须读完左栏再读右栏，否则两栏句子交错。
// 2. 标题不在段首，而是粘在**上一块尾部**（`…提供一定的帮助。1 明职责，降血压…`），
//    或者与正文并列（`…等。2.1.2 发生其他心血管病危险因素多数原发性高血压…`）。
//    所以按 `runs` 切，不按段落切——`runs` 是排版器自己的边界，标题正好是一个独立 run。
// 3. 版面表格。边框全 `hidden` 的 table 不是表格，是排版容器，里面装的可能是正文尾句、
//    标题、甚至脚注。当表格渲染会得到 `| 1.4 | 控制血压… |` 这种假表。
//    这类表格拆成「带坐标的片段」，按栏插回页面顺序，不整块搬运。
// 4. 跨栏/跨页断句。块尾没有句末标点时说明这句被版面截断，与下一块直接拼接。
// 5. 脚注（`作者单位：` / `通信作者：` / `收稿：`）在版面里位于栏底，按位置读会插进正文中间。
//    同一栏里一旦出现脚注，该栏剩下的块一律当脚注收到文末。

import { readFileSync, writeFileSync } from 'node:fs';

const TERMINAL = /[。！？.]$/;
const FOOTNOTE = /^(作者单位|通信作者|收稿|本文编辑|（收稿|（本文编辑)/;
const HARD_BREAK = /^(【关键词】|DOI)/;
const PURE_NUMBER = /^\d{1,2}(?:\.\d{1,2}){0,2}$/;
const HAN = '\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff';
const isHan = (ch) => new RegExp(`[${HAN}]`).test(ch);

/** 汉字之间的空格是排版换行留下的，不是词间空白：`我 国` → `我国`。 */
function despace(text) {
  const chars = [...text];
  const out = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === ' ' && isHan(out[out.length - 1] ?? '') && isHan(chars[i + 1] ?? '')) continue;
    out.push(ch);
  }
  return out.join('');
}

/**
 * 整段就是一个编号标题时返回层级（`1` → 2，`1.1` → 3，`2.1.1` → 4，文题固定 1）。
 * 三条判据挡掉正文里的数字：标题必须以汉字开头（挡 `90 mmHg 且无合并症者…`）、
 * 不含句号分号（挡整句）、标题至少 4 字（挡 `2.45 亿`）。
 */
function headingLevelOf(text) {
  const t = text.trim();
  if (t === '参考文献') return 2;
  const m = t.match(/^(\d{1,2}(?:\.\d{1,2}){0,2})[\s\u3000]+(\S.*)$/);
  if (!m) return 0;
  if (/[。；]/.test(m[2])) return 0;
  if (!isHan([...m[2]][0] ?? '')) return 0;
  if ([...m[2]].length < 4) return 0;
  if (t.length > 32) return 0;
  return m[1].split('.').length + 1;
}

const isLayoutTable = (t) =>
  (t.cells || []).every((c) => {
    const b = c.borders || {};
    return ['left', 'right', 'top', 'bottom'].every((k) => (b[k]?.state || 'hidden') === 'hidden');
  });

/** 版面表格 → 带坐标的片段。不整块搬运，否则跨栏的尾句会被搬到错误的节里。 */
function tableFragments(t) {
  const out = [];
  for (const c of t.cells || []) {
    const text = (c.paragraphs || []).map((p) => p.text || '').join('').trim();
    if (!text) continue;
    out.push({ text, x: c.box?.x ?? 0, y: c.box?.y ?? 0, runs: (c.paragraphs || []).flatMap((p) => p.runs || []) });
  }
  return out;
}

/** 一页里所有「带坐标的正文片段」，按「栏 → 纵向位置 → 横向位置」排。 */
function positioned(sec) {
  const items = [];
  const push = (text, x, y, runs, role, colOverride) =>
    items.push({ text, x, y, runs, role, colOverride });
  const fromBlock = (b) => {
    const text = (b.text || '').trim();
    if (b.type === 'table') {
      if (isLayoutTable(b)) {
        const frags = tableFragments(b);
        // 右半边出现长文本，说明左右两栏装的是不同内容，按栏插回；
        // 否则整条是同一段被折行，按行读，并一律算到首格所在的栏
        const twoCol = frags.some(
          (f) => f.x >= 250 && [...f.text].length > 10 && !FOOTNOTE.test(f.text)
        );
        const firstX = frags[0]?.x ?? 0;
        for (const f of frags) {
          if (twoCol) push(f.text, f.x, f.y, f.runs, b.role);
          else push(f.text, f.x, f.y, f.runs, b.role, firstX < 200 ? 0 : 1);
        }
        return;
      }
      push(text, b.source?.box?.x ?? 0, b.source?.box?.y ?? 0, b.runs || [], b.role);
      return;
    }
    if (text) push(text, b.source?.box?.x ?? 0, b.source?.box?.y ?? 0, b.runs || [], b.role);
  };
  for (const b of sec.blocks || []) fromBlock(b);
  (sec.body_regions || []).forEach((r) => {
    for (const c of r.columns || []) for (const b of c.blocks || []) fromBlock(b);
  });
  const col = (x) => (x < 200 ? 0 : 1);
  return items.sort(
    (p, q) =>
      (p.colOverride ?? col(p.x)) - (q.colOverride ?? col(q.x)) || p.y - q.y || p.x - q.x
  );
}

/** 页眉页脚：期刊名 + 栏目标签，或者被重复描边的「指南解读」。 */
function isRunningHead(text) {
  const t = text.replace(/\s/g, '');
  if (!t) return true;
  if (t.includes('中国乡村医药') && t.includes('指南解读')) return true;
  return /^\|*指指南南解解读读\|*$/.test(t);
}

function main() {
  const [inPath, outPath] = process.argv.slice(2);
  if (!inPath || !outPath) {
    console.error('用法: node tools/pdf-flow-to-md.mjs <struct.json> <out.md>');
    process.exit(2);
  }
  const doc = JSON.parse(readFileSync(inPath, 'utf8'));
  const stat = { runningHead: 0, layoutFragments: 0, tables: 0, headings: 0, footnotes: 0 };

  const body = []; // {kind:'head'|'para', ...}
  const footnotes = [];
  let cur = '';
  let pendingNumber = '';
  let footnoteCol = null; // 当前栏一旦进入脚注区，后面的块也算脚注

  const flush = () => {
    const t = cur.trim();
    if (t) body.push({ kind: 'para', text: t });
    cur = '';
  };

  const append = (text) => {
    cur = cur ? cur + text : text;
  };

  for (const sec of doc.sections || []) {
    footnoteCol = null; // 脚注区只在当页当栏内延续
    for (const item of positioned(sec)) {
      const text = item.text.trim();
      if (!text) continue;

      if (isRunningHead(text)) {
        stat.runningHead++;
        continue;
      }

      // 用「有效栏」判定脚注区：通栏续排的片段虽然横坐标很大，但它属于首格所在的栏
      const col = item.colOverride ?? (item.x < 200 ? 0 : 1);
      if (footnoteCol !== null && footnoteCol === col) {
        footnotes.push(text);
        stat.footnotes++;
        continue;
      }
      if (FOOTNOTE.test(text)) {
        footnotes.push(text);
        stat.footnotes++;
        // 只有落在正文栏内的脚注才开启「本栏后续都是脚注」，
        // 右侧页边注（收稿 / 本文编辑）不开启，否则会把它上方的正文也吞掉
        if (item.x < 400) footnoteCol = col;
        continue;
      }

      // 被拆成两个单元格的标题（`1.4` + `控制血压是心脑肾保护的根本`）先拼回去
      if (PURE_NUMBER.test(text)) {
        pendingNumber = text;
        continue;
      }
      const hadNumber = !!pendingNumber;
      const joined = hadNumber ? `${pendingNumber} ${text}` : text;
      pendingNumber = '';

      // 版式标出来的标题块：文题是 h1，作者行单独成段。它们没有编号，
      // 编号标题的判定走下面的 headingLevelOf。
      if (item.role === 'heading' && !hadNumber) {
        flush();
        if (/^[\u4e00-\u9fff]{2,4}([\s\u3000]+[\u4e00-\u9fff]{2,4})+$/.test(text)) {
          // 作者名之间的空格是分隔符，不是换行残留，不能交给 despace
          body.push({ kind: 'para', text: text.replace(/[\s\u3000]+/g, ' '), raw: true });
        } else {
          body.push({ kind: 'head', level: 1, text });
          stat.headings++;
        }
        continue;
      }

      // 【关键词】与 DOI 是硬边界：前后都不许拼
      if (HARD_BREAK.test(joined)) {
        flush();
        body.push({ kind: 'para', text: joined });
        continue;
      }
      if (HARD_BREAK.test(cur.trim())) flush();

      // 拼过编号的片段不能再走 runs，否则拼上的编号会丢
      const runs = hadNumber || !item.runs.length ? [{ text: joined }] : item.runs;
      for (let i = 0; i < runs.length; i++) {
        const rt = (runs[i].text || '').trim();
        if (!rt) continue;
        // 页码会被混成段尾一个独立的数字 run（`…并发症的` + `2`），它不是正文
        if (i === runs.length - 1 && /^\d{1,2}$/.test(rt) && isHan(cur.slice(-1))) continue;
        const level = headingLevelOf(rt);
        if (level) {
          flush();
          body.push({ kind: 'head', level, text: rt });
          stat.headings++;
        } else {
          append(rt);
        }
      }
      // 段末有句末标点才算这一段结束，否则留给下一块续上（跨栏/跨页断句）
      if (TERMINAL.test(cur.trim())) flush();
    }
  }
  flush();

  const tidy = (n) => {
    const t = n.raw ? n.text : despace(n.text);
    return n.kind === 'head' ? `${'#'.repeat(n.level)} ${t}` : t.replace(/[ \t]{2,}/g, ' ');
  };
  const lines = body.map(tidy);
  if (footnotes.length) {
    lines.push('## 文末信息');
    lines.push(footnotes.map(despace).join('\n'));
  }

  const md = lines.filter((l) => l.trim()).join('\n\n') + '\n';
  writeFileSync(outPath, md, 'utf8');

  console.log(`写出 ${outPath}`);
  console.log(
    `标题 ${stat.headings}，正文段 ${body.filter((n) => n.kind === 'para').length}，脚注块 ${stat.footnotes}，共 ${[...md].length} 字`
  );
  console.log(`版面表格片段 ${stat.layoutFragments}（按栏插回），真表格 ${stat.tables}，丢弃页眉页脚 ${stat.runningHead}`);
}

main();
