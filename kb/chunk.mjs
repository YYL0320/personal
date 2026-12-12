// ④ 切块：节 → 块。
//
// 目标 300~500 字，硬下限 80、硬上限 800。表格 / 有序步骤 / 预处理块是原子结构，
// 宁超长也不切（design D6 的同一思路：切坏了没人知道）。
// 同节内允许 1 句重叠，跨节重叠为 0——跨节重叠会让引用指向错误的节。
//
// 纯函数：只看文本，不看时间、不看 doc_id。chunk_id 由调用方在之后拼
// （design D4），这样「同一份文本换个 doc_id」派生层结构完全相同。

import { createHash } from 'node:crypto';

const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

export const PARAMS = Object.freeze({
  target_min: 300,
  target_max: 500,
  hard_min: 80,
  hard_max: 800,
  overlap_sentences: 1,
  overlap_max: 120,
});

const SENT_END = '。！？；!?;';
const CLOSERS = '”’）」』】)]';
const LIST_LINE = /^\s*(?:[-*+]|\d+[.)])\s+/;
const TABLE_LINE = /^\s*\|/;
const CODE_LINE = /^\s{4,}\S/;
const HEADING_LINE = /^#{1,6}\s/;
const REFER = /(如下|如下表|如下所示|以下|下列)[：:]?$/;

/** 把 [start,end) 切成「连续非空行」的块。 */
function blocksOf(text, start, end) {
  const out = [];
  let pos = start;
  let cur = null;
  while (pos < end) {
    let nl = text.indexOf('\n', pos);
    if (nl < 0 || nl > end) nl = end;
    const line = text.slice(pos, nl);
    if (line.trim() === '') {
      if (cur) {
        out.push(cur);
        cur = null;
      }
    } else if (!cur) {
      cur = { start: pos, end: nl };
    } else {
      cur.end = nl;
    }
    pos = nl + 1;
  }
  if (cur) out.push(cur);
  return out;
}

/** 块的中心落在被丢弃区间里就整块跳过（目录行通常是独立成块的）。 */
function isExcluded(b, exclude) {
  const mid = (b.start + b.end) / 2;
  return exclude.some((r) => mid >= r.start && mid <= r.end);
}

function classify(text, b) {
  const lines = text.slice(b.start, b.end).split('\n');
  const n = lines.length;
  const count = (re) => lines.filter((l) => re.test(l)).length;
  const table = count(TABLE_LINE);
  // 表头 + 分隔行 + 若干行，只要过半是表格行就整块当原子表格
  if (table >= 2 && table / n >= 0.5) return 'table';
  if (count(HEADING_LINE) === n) return 'heading';
  if (count(CODE_LINE) === n) return 'code';
  if (count(LIST_LINE) === n) return 'list';
  return 'para';
}

/** 句子切分：以句末标点与换行为界，吸收紧跟的右引号/右括号。 */
function sentencesOf(text, start, end) {
  const out = [];
  let s = start;
  for (let i = start; i < end; i++) {
    const ch = text[i];
    if (ch === '\n') {
      if (i > s) out.push({ start: s, end: i });
      s = i + 1;
      continue;
    }
    if (SENT_END.includes(ch)) {
      let j = i + 1;
      while (j < end && CLOSERS.includes(text[j])) j++;
      out.push({ start: s, end: j });
      s = j;
      i = j - 1;
    }
  }
  if (s < end) out.push({ start: s, end });
  return out.filter((u) => text.slice(u.start, u.end).trim() !== '');
}

/**
 * 超长单元硬切。切点优先落在逗号/顿号/空白之后；都找不到时退到 limit，
 * 但不能把一个「数字 + 单位」切开（5|g、135|/85 这种切法会让块自相矛盾）。
 */
function hardSplit(text, start, end, limit) {
  const out = [];
  let s = start;
  while (end - s > limit) {
    const hard = s + limit;
    let cut = -1;
    for (let i = hard; i > s + Math.floor(limit * 0.6); i--) {
      const ch = text[i - 1];
      if (ch === '，' || ch === '、' || ch === '；' || ch === ' ' || ch === ',' || ch === '\n') {
        cut = i;
        break;
      }
    }
    if (cut < 0) {
      cut = hard;
      // 往回收：如果切点落在数字与单位/字母之间，退到数字串前面
      let k = cut;
      while (k > s && /[0-9.]/.test(text[k - 1])) k--;
      if (k > s && k < cut && /[a-zA-Z%℃/]/.test(text[cut])) cut = k;
    }
    if (cut <= s) cut = hard;
    out.push({ start: s, end: cut });
    s = cut;
  }
  if (s < end) out.push({ start: s, end });
  return out;
}

/** 段 → 单元序列。原子结构整块一个单元，段落按句切。exclude 是被丢掉的目录区间。 */
function unitsOf(text, start, end, warnings, exclude = []) {
  const units = [];
  for (const b of blocksOf(text, start, end)) {
    if (exclude.length && isExcluded(b, exclude)) continue;
    const kind = classify(text, b);
    if (kind === 'para') {
      for (const s of sentencesOf(text, b.start, b.end)) {
        if (s.end - s.start > PARAMS.hard_max) {
          warnings.push({ code: 'long_sentence_split', detail: `偏移 ${s.start} 的句子超 800 字，已按标点硬切` });
          units.push(...hardSplit(text, s.start, s.end, PARAMS.hard_max).map((u) => ({ ...u, kind })));
        } else units.push({ ...s, kind });
      }
      continue;
    }
    if (b.end - b.start > PARAMS.hard_max) {
      // 原子结构超上限：按行切，宁可破坏原子性也不能出现 800 字以上的块。
      // 切点落在「再加一行就超」之前，否则一个分段会到 800+行长。
      warnings.push({ code: 'atomic_block_split', detail: `${kind} 超 800 字，按行切开` });
      const lines = [];
      let p = b.start;
      for (;;) {
        let nl = text.indexOf('\n', p);
        if (nl < 0 || nl > b.end) nl = b.end;
        lines.push({ s: p, e: nl });
        if (nl >= b.end) break;
        p = nl + 1;
      }
      let gs = lines[0].s;
      let ge = lines[0].e;
      for (let i = 1; i < lines.length; i++) {
        const L = lines[i];
        if (L.e - gs > PARAMS.hard_max) {
          units.push({ start: gs, end: ge, kind });
          gs = L.s;
        }
        ge = L.e;
      }
      units.push({ start: gs, end: ge, kind });
      continue;
    }
    units.push({ start: b.start, end: b.end, kind });
  }
  return units;
}

/**
 * 上一块最后一句的起点（重叠的起算位置）。
 * 只有一句、或末句超过 120 字时返回 -1：重叠一句 300 字的段落，等于把上一块复制过来。
 */
function overlapStart(text, contentStart, end) {
  let cut = end;
  for (let i = end - 1; i > contentStart; i--) {
    if (SENT_END.includes(text[i - 1]) || text[i - 1] === '\n') {
      cut = i;
      break;
    }
  }
  if (cut >= end) return -1;
  if (end - cut > PARAMS.overlap_max) return -1;
  return cut;
}

/**
 * @param {string} base 归一后文本
 * @param {Array} sections structure() 的输出
 * @param {object} [params] 可覆盖 PARAMS，另可传 exclude:[{start,end}] 跳过被丢掉的区间
 * @returns {{chunks: Array, warnings: Array, orphans: Array, stats: object}}
 */
export function chunk(base, sections, params = {}) {
  const P = { ...PARAMS, ...params };
  const exclude = params.exclude ?? [];
  const warnings = [];
  const chunks = [];
  const orphans = [];

  for (const sec of sections) {
    const bodyStart = Math.max(sec.body_start, sec.span.start);
    const bodyEnd = sec.span.end;
    if (bodyEnd <= bodyStart) continue;

    const units = unitsOf(base, bodyStart, bodyEnd, warnings, exclude);
    if (units.length === 0) continue;

    // --- 打包
    // 长度一律按「含重叠前缀」算：块原文的长度才是硬上限要管的东西，
    // 只按 contentStart 算，800 字内容加 24 字重叠就变成 824 了。
    const packed = [];
    const startNew = (u) => {
      const prev = packed[packed.length - 1];
      let ov = 0;
      if (prev) {
        const s = overlapStart(base, prev.contentStart, prev.end);
        if (s > 0 && s >= bodyStart) ov = prev.end - s;
      }
      // 重叠不能把这一块顶过硬上限：一个 790 字的原子单元配 32 字重叠就是 822
      ov = Math.min(ov, Math.max(0, P.hard_max - (u.end - u.start)));
      return { contentStart: u.start, end: u.end, spanStart: u.start - ov, lastUnitStart: u.start };
    };
    let cur = null;
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (!cur) {
        cur = startNew(u);
        continue;
      }
      const len = u.end - cur.spanStart;
      const canJoin = len <= P.target_max || (len <= P.hard_max && len < P.target_min);
      const referBind =
        len <= P.hard_max &&
        (u.kind === 'table' || u.kind === 'list') &&
        REFER.test(base.slice(cur.lastUnitStart ?? cur.contentStart, cur.end).trim());
      if (canJoin || referBind) {
        cur.end = u.end;
        cur.lastUnitStart = u.start;
      } else {
        packed.push(cur);
        cur = startNew(u);
      }
    }
    if (cur) packed.push(cur);

    // --- 下限合并
    let list = packed.map((p) => ({ spanStart: p.spanStart, contentStart: p.contentStart, end: p.end }));
    let changed = true;
    let orphaned = false;
    while (changed) {
      changed = false;
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (c.end - c.contentStart >= P.hard_min) continue;
        const next = list[i + 1];
        const prev = list[i - 1];
        if (next && next.end - c.spanStart <= P.hard_max) {
          next.spanStart = c.spanStart;
          next.contentStart = c.contentStart;
          list.splice(i, 1);
          changed = true;
          break;
        }
        if (prev) {
          prev.end = c.end;
          list.splice(i, 1);
          changed = true;
          break;
        }
        orphans.push({
          section_id: sec.section_id,
          title_path: sec.title_path,
          span: { start: c.contentStart, end: c.end },
          length: c.end - c.contentStart,
          reason: 'unmergeable_short_block',
        });
        orphaned = true;
        list.splice(i, 1);
        changed = true;
        break;
      }
    }

    if (list.length === 0 && !orphaned && bodyEnd > bodyStart) {
      orphans.push({
        section_id: sec.section_id,
        title_path: sec.title_path,
        span: { start: bodyStart, end: bodyEnd },
        length: bodyEnd - bodyStart,
        reason: 'section_shorter_than_min',
      });
    }

    for (const c of list) {
      const text = base.slice(c.spanStart, c.end);
      chunks.push({
        section_id: sec.section_id,
        section_seq: sec.seq,
        title_path: sec.title_path,
        span: { start: c.spanStart, end: c.end },
        content_start: c.contentStart,
        overlap_prefix_len: c.contentStart - c.spanStart,
        text,
        text_hash: sha256(text),
      });
    }
  }

  // --- 骨架句（每节首块首句，≤40 字，不是目录行）
  const firstOfSection = new Map();
  for (const c of chunks) {
    if (!firstOfSection.has(c.section_id)) firstOfSection.set(c.section_id, c);
  }
  for (const c of chunks) {
    const first = firstOfSection.get(c.section_id);
    if (first === c) {
      c.section_first_sentence = skeletonOf(c.text, c.title_path);
    }
  }
  for (const c of chunks) {
    if (c.section_first_sentence == null) {
      c.section_first_sentence = firstOfSection.get(c.section_id)?.section_first_sentence ?? '';
    }
  }

  const stats = {
    sections: sections.length,
    chunks: chunks.length,
    chars: chunks.reduce((a, c) => a + c.text.length, 0),
  };
  return { chunks, warnings, orphans, stats };
}

/** 取首句骨架：跳过标题行与表格行，句末标点为界，截到 40 字。 */
export function skeletonOf(text, titlePath) {
  const lines = text.split('\n').filter((l) => {
    const t = l.trim();
    return t && !HEADING_LINE.test(t) && !TABLE_LINE.test(t);
  });
  const body = lines.join(' ').trim();
  if (!body) return (titlePath?.[titlePath.length - 1] || '').slice(0, 40);
  let cut = body.length;
  for (let i = 0; i < body.length; i++) {
    if (SENT_END.includes(body[i])) {
      cut = i + 1;
      break;
    }
  }
  const s = body.slice(0, Math.min(cut, 40)).replace(/\s+/g, ' ').trim();
  return s || (titlePath?.[titlePath.length - 1] || '').slice(0, 40);
}

/**
 * 拼 chunk_id。用 NUL / SOH 做分隔符：标题里本来就有顿号、冒号、`>`，
 * 用 `|` 或 `>` 会撞（["ab","c"] 与 ["a","bc"] 拼出来一样）。
 *
 * **不含序号**（spec「块标识 MUST NOT 含序号」）。同一标题路径下出现完全相同的文本时，
 * 语义上就是同一块，后来的直接丢弃并告警——而不是把第几次出现塞进哈希：
 * 那会让「前面多一段」导致后面所有块的标识全变，差量当场失效。
 */
export function assignIds(chunks, doc_id) {
  const seen = new Set();
  const kept = [];
  const dropped = [];
  for (const c of chunks) {
    const base = `${doc_id}\u0000${c.title_path.join('\u0001')}\u0000${c.text}`;
    const id = sha256(base).slice(0, 16);
    if (seen.has(id)) {
      dropped.push({
        section_id: c.section_id,
        title_path: c.title_path,
        span: c.span,
        text_hash: c.text_hash,
        reason: 'duplicate_chunk_text',
      });
      continue;
    }
    seen.add(id);
    c.chunk_id = id;
    kept.push(c);
  }
  return { chunks: kept, dropped };
}

/** 前后邻接：按文档内顺序串成一条链，首块无 prev、末块无 next。 */
export function linkAdjacency(chunks) {
  for (let i = 0; i < chunks.length; i++) {
    chunks[i].seq = i;
    chunks[i].adjacent_prev = i > 0 ? chunks[i - 1].chunk_id : null;
    chunks[i].adjacent_next = i + 1 < chunks.length ? chunks[i + 1].chunk_id : null;
  }
  return chunks;
}
