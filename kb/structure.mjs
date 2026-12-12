// ③ 拆结构：归一后文本 → 节树。
//
// 标题层级是唯一边界。跳级要同时记「原文声明层级」与「实际生效层级」，
// 空节不建（标题文本并入相邻节）。目录类内容按 design D15 的双判据丢弃，
// 且拿不准就保留并告警——丢正文比留噪声贵得多。
//
// 一条容易踩的坑：文档第一行常常是 `# 标题`，紧接着就是 `## 第一章`。
// 那个 h1 自己没有正文，如果按「空节并入下一节」处理，它会从 title_path 里
// 消失，所有块的标题路径都不再带文档名。所以路径先对**全部**标题算完，
// 再决定哪些节不产出块——合并只改区间，不改层级。

import { createHash } from 'node:crypto';

const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

/** 标题黑名单：命中即整节丢弃。 */
export const DROP_TITLES = [
  '目录',
  'contents',
  'table of contents',
  '修订记录',
  '修订历史',
  '版本记录',
  '参考文献',
  '参考书目',
  '致谢',
  'appendix',
  '附录',
];

/** 行模式判据：以页码收尾、且有引导符（点线/省略号/中点/连续空白）。 */
const TOC_LINE = /^.{1,80}?(?:\.{2,}|…+|·{2,}|\s{3,})\s*\d{1,4}\s*$/;

const HEADING = /^(#{1,6})[ \t]+(.+)$/;

function dropTitleKey(path) {
  const last = (path[path.length - 1] || '').toLowerCase().trim();
  return DROP_TITLES.some((t) => last === t || last.startsWith(t + ' ') || last.startsWith(t + '：'));
}

/** 整段扫一遍文本，找「连续 ≥3 行目录行」的区间与其行数。 */
function scanTocRuns(text) {
  const runs = [];
  const weak = [];
  let runStart = -1;
  let runEnd = -1;
  let lines = 0;
  const flush = () => {
    if (lines >= 3) runs.push({ start: runStart, end: runEnd, lines });
    else if (lines > 0) weak.push({ start: runStart, end: runEnd, lines });
    runStart = -1;
    runEnd = -1;
    lines = 0;
  };
  let pos = 0;
  while (pos < text.length) {
    let nl = text.indexOf('\n', pos);
    if (nl < 0) nl = text.length;
    const line = text.slice(pos, nl);
    if (TOC_LINE.test(line.trim())) {
      if (runStart < 0) runStart = pos;
      runEnd = nl;
      lines += 1;
    } else if (line.trim() === '' && lines > 0) {
      // 目录行之间的空行不打断
    } else {
      flush();
    }
    pos = nl + 1;
  }
  flush();
  return { runs, weak };
}

function coveredRatio(ranges, start, end) {
  const total = Math.max(1, end - start);
  let covered = 0;
  for (const r of ranges) {
    const s = Math.max(r.start, start);
    const e = Math.min(r.end, end);
    if (e > s) covered += e - s;
  }
  return covered / total;
}

function trimEnd(text, start, end) {
  let e = end;
  while (e > start && /\s/.test(text[e - 1])) e--;
  return e;
}

/**
 * @param {string} text 归一后的文本
 * @param {{title?: string, min_section_chars?: number}} [opts]
 */
export function structure(text, opts = {}) {
  const title = (opts.title || '未命名材料').trim();
  const minSectionChars = opts.min_section_chars ?? 80;
  const warnings = [];
  const droppedSections = [];

  // ---- 1. 标题行
  const heads = [];
  let pos = 0;
  while (pos < text.length) {
    let nl = text.indexOf('\n', pos);
    if (nl < 0) nl = text.length;
    const m = HEADING.exec(text.slice(pos, nl));
    if (m) heads.push({ start: pos, bodyStart: nl + 1, level: m[1].length, title: m[2].trim() });
    pos = nl + 1;
  }

  const toc = scanTocRuns(text);

  // ---- 2. 无 heading：整篇一个根节
  if (heads.length === 0) {
    const start = 0;
    const end = trimEnd(text, 0, text.length);
    if (end <= start) {
      warnings.push({ code: 'empty_document', detail: '归一后没有正文' });
      return { sections: [], warnings, droppedSections, droppedRanges: [] };
    }
    warnings.push({ code: 'no_headings', detail: '材料没有标题，整篇作为一个根节' });
    if (toc.runs.length && coveredRatio(toc.runs, start, end) >= 0.6) {
      droppedSections.push({ title_path: [title], span: { start, end }, reason: 'line_pattern', detail: '整篇都是目录行' });
      return {
        sections: [],
        warnings,
        droppedSections,
        droppedRanges: toc.runs.map((r) => ({ start: r.start, end: r.end })),
      };
    }
    return {
      sections: [
        {
          seq: 0,
          title_path: [title],
          declared_level: 0,
          effective_level: 0,
          span: { start, end },
          body_start: start,
          text_hash: sha256(text.slice(start, end)),
          section_id: sha256(`${title}\u0000${sha256(text.slice(start, end))}`).slice(0, 16),
        },
      ],
      warnings,
      droppedSections,
      droppedRanges: [],
    };
  }

  // ---- 3. 全部节（含之后会被丢掉的），先把区间与层级算齐
  const all = heads.map((h, i) => ({
    start: h.start,
    bodyStart: h.bodyStart,
    end: i + 1 < heads.length ? heads[i + 1].start : text.length,
    level: h.level,
    title: h.title,
    isPreamble: false,
  }));
  if (all[0].start > 0 && text.slice(0, all[0].start).trim()) {
    all.unshift({ start: 0, bodyStart: 0, end: all[0].start, level: 0, title, isPreamble: true });
  }

  const stack = [];
  for (const s of all) {
    if (s.isPreamble) {
      s.title_path = [title];
      s.declared_level = 0;
      s.effective_level = 0;
      stack.length = 0;
      continue;
    }
    while (stack.length && stack[stack.length - 1].declared >= s.level) stack.pop();
    const parent = stack[stack.length - 1];
    s.effective_level = parent ? Math.min(s.level, parent.effective + 1) : s.level;
    s.declared_level = s.level;
    s.title_path = [...(parent ? parent.title_path : []), s.title];
    stack.push({ declared: s.level, effective: s.effective_level, title_path: s.title_path });
  }

  // ---- 4. 丢目录类内容：先按标题黑名单，再按行模式
  const dropped = new Set();
  const drop = (s, reason, detail) => {
    dropped.add(s);
    droppedSections.push({ title_path: s.title_path, span: { start: s.start, end: trimEnd(text, s.start, s.end) }, reason, detail });
  };

  for (const s of all) {
    if (!s.isPreamble && dropTitleKey(s.title_path)) drop(s, 'title_blacklist', s.title);
  }
  // 父节被丢，子节一起丢
  for (const s of all) {
    if (dropped.has(s)) continue;
    const prefixHit = [...dropped].some(
      (d) => s.title_path.length > d.title_path.length && d.title_path.every((t, i) => s.title_path[i] === t)
    );
    if (prefixHit) drop(s, 'title_blacklist', '父节被丢弃');
  }

  if (toc.runs.length) {
    for (const s of all) {
      if (dropped.has(s)) continue;
      const ratio = coveredRatio(toc.runs, s.bodyStart, s.end);
      const head = text.slice(s.bodyStart, Math.min(s.bodyStart + 32, s.end)).replace(/\s+/g, '');
      const titled = /^(目录|contents|tableofcontents)/i.test(head);
      if (ratio >= 0.5 || (titled && ratio > 0)) {
        drop(s, 'line_pattern', `${toc.runs.length} 段目录行，覆盖 ${(ratio * 100).toFixed(0)}%`);
      }
    }
  }
  // 只有 1~2 行像目录的，一律保留 + 告警：拿不准就不动，绝不给「静默丢正文」留口子
  if (toc.weak.length) {
    for (const s of all) {
      if (dropped.has(s)) continue;
      if (coveredRatio(toc.weak, s.bodyStart, s.end) > 0) {
        warnings.push({
          code: 'toc_like_kept',
          detail: `${s.title_path.join('/')} 有 ${toc.weak.reduce((a, b) => a + b.lines, 0)} 行像目录，已保留`,
        });
      }
    }
  }

  // ---- 5. 空节 / 过短节合并（只改区间，不改层级）
  const list = all.filter((s) => !dropped.has(s));
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    const bodyLen = text.slice(s.bodyStart, s.end).trim().length;
    if (bodyLen >= minSectionChars) continue;
    const next = list[i + 1];
    if (next) {
      next.start = s.start;
      // 父节被并进子节时，标题已经进了 title_path，不用再把标题行塞进正文
      if (s.level >= next.level) next.bodyStart = s.start;
      warnings.push({
        code: bodyLen === 0 ? 'empty_section_merged' : 'short_section_merged',
        detail: `${s.title || title} → 并入下一节`,
      });
      list.splice(i, 1);
      i--;
      continue;
    }
    if (i > 0) {
      list[i - 1].end = s.end;
      warnings.push({
        code: bodyLen === 0 ? 'empty_section_merged' : 'short_section_merged',
        detail: `${s.title || title} → 并入上一节`,
      });
      list.splice(i, 1);
      i--;
    }
    // 单节且过短：留着，交给切块判孤儿（那时确实没有任何可合并方向）
  }

  if (list.length === 0) warnings.push({ code: 'all_sections_dropped', detail: '全部节都被判为目录类内容' });

  // ---- 6. 成品
  const seen = new Map();
  const sections = list.map((s, i) => {
    const start = s.start;
    const end = trimEnd(text, start, s.end);
    const textHash = sha256(text.slice(start, end));
    const key = `${JSON.stringify(s.title_path)}\u0000${textHash}`;
    const occ = seen.get(key) ?? 0;
    seen.set(key, occ + 1);
    return {
      seq: i,
      title_path: s.title_path,
      declared_level: s.declared_level,
      effective_level: s.effective_level,
      span: { start, end },
      body_start: Math.min(Math.max(s.bodyStart, start), end),
      text_hash: textHash,
      occurrence: occ,
      section_id: sha256(`${s.title_path.join('\u0001')}\u0000${textHash}${occ ? `\u0000${occ}` : ''}`).slice(0, 16),
    };
  });

  return {
    sections,
    warnings,
    droppedSections,
    droppedRanges: toc.runs.map((r) => ({ start: r.start, end: r.end })),
  };
}

export { sha256 };
