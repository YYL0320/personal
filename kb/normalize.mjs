// ② 归一：把一个 .md / .html 原件变成唯一文本基底。
//
// 纪律（M002 §4.1）：纯函数。不调网络、不看时间、不依赖遍历顺序。
// 同一份输入跑两次必须字节一致——这是 §15 第 1 条验收，也是后面所有
// char_span 能不能回指的前提。
//
// HTML 走自写转换器（design D6）：只承诺 7 类结构，不认识的标签降级为
// 纯文本并记进 droppedTags，绝不静默丢弃。

export class NormalizeError extends Error {
  constructor(message, code = 'normalize_failed', retryable = false) {
    super(message);
    this.code = code;
    this.retryable = retryable;
  }
}

const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;

/** 输入 → 文本。非 Buffer 一律当字符串。 */
export function decode(input) {
  if (typeof input === 'string') return input;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(input);
  } catch {
    throw new NormalizeError('编码不是合法 UTF-8，无法归一', 'bad_encoding', false);
  }
}

/**
 * Markdown 归一：去 BOM、去零宽、统一 LF、去行尾空白、压空行、末尾单换行。
 * 顺序敏感：BOM 必须在统一换行之前处理，否则 BOM+CRLF 会留下一个孤立的 \r。
 */
export function normalizeMarkdown(input) {
  let s = decode(input);
  s = s.replace(/^\uFEFF/, '');
  s = s.replace(ZERO_WIDTH, '');
  s = s.replace(/\r\n?/g, '\n');
  s = s.replace(/[ \t]+$/gm, '');
  s = s.replace(/\n{3,}/g, '\n\n');
  s = s.replace(/^[ \t]*\n+/, '');
  s = s.replace(/[ \t]+$/, '');
  s = s.replace(/\s*$/, '');
  return s + '\n';
}

// ---------------------------------------------------------------- html → md

const SKIP = new Set([
  'head', 'script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe',
  'object', 'embed', 'audio', 'video', 'map', 'area', 'source', 'track', 'meta', 'link', 'title',
]);

// 空元素：没有闭合标签，数 skip 深度时不能加一，否则 <meta> 一出现，
// 它后面的整篇正文都会被当成 script 内容丢掉
const VOID = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

const BLOCK = new Set([
  'html', 'body', 'address', 'article', 'aside', 'blockquote', 'caption', 'dd', 'div', 'dl', 'dt',
  'figcaption', 'figure', 'footer', 'form', 'header', 'main', 'nav', 'p', 'section', 'hr', 'br',
  'caption', 'table', 'tbody', 'thead', 'tfoot', 'tr', 'td', 'th', 'ul', 'ol', 'li', 'pre',
]);

const HEADING = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

const INLINE = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'font', 'i', 'img',
  'ins', 'kbd', 'label', 'mark', 'q', 's', 'samp', 'small', 'span', 'strong', 'sub', 'sup',
  'time', 'u', 'var', 'wbr',
]);

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", hellip: '…',
  mdash: '—', ndash: '–', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', middot: '·',
  times: '×', deg: '°', le: '≤', ge: '≥', plusmn: '±',
};

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (m, g) => {
    if (g[0] === '#') {
      const code = g[1] === 'x' || g[1] === 'X' ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) return String.fromCodePoint(code);
      return m;
    }
    return ENTITIES[g.toLowerCase()] ?? m;
  });
}

const RE_CLOSE = /<\/([a-zA-Z][\w:-]*)\s*>/y;
const RE_OPEN = /<([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/y;

function parseAttrs(raw) {
  const out = {};
  const re = /([a-zA-Z_:][\w:.-]*)\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+)|([a-zA-Z_:][\w:.-]*)/g;
  let m;
  while ((m = re.exec(raw))) {
    if (m[1]) out[m[1].toLowerCase()] = decodeEntities(m[2].replace(/^["']|["']$/g, ''));
    else if (m[3]) out[m[3].toLowerCase()] = '';
  }
  return out;
}

function cellsToRow(cells) {
  return `| ${cells.map((c) => c.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()).join(' | ')} |`;
}

/**
 * HTML → Markdown。只覆盖 h1~h6 / p / ul,ol,li / table / img / a / pre,code。
 * 返回值里的 droppedTags 是"不认识但文本被保留"的标签清单。
 */
export function htmlToMarkdown(input) {
  const html = decode(input);
  // 注释与 doctype 先整块切掉，省得扫描器在每个 < 上试一遍
  const src = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<![^>]*>/g, '');

  const out = [];
  const dropped = new Set();
  let buf = '';
  let pre = false;
  let skip = 0;
  const lists = [];
  const anchors = [];
  let heading = null;
  let table = null;
  let cell = null;

  const flush = () => {
    const t = buf.replace(/[ \t]+/g, ' ').trim();
    buf = '';
    if (t) out.push(t);
  };

  const pushText = (raw) => {
    if (skip > 0) return;
    if (cell !== null) {
      cell += decodeEntities(raw);
      return;
    }
    if (pre) {
      buf += raw;
      return;
    }
    // 浏览器行为：连续空白（含换行）折成一个空格
    const t = decodeEntities(raw).replace(/[ \t\n\r\f]+/g, ' ');
    buf += t;
  };

  const closeImplied = () => {
    if (cell !== null) {
      // 单元格未显式闭合：把文本收进当前行的最后一格
      const rows = table?.rows;
      if (rows && rows.length) rows[rows.length - 1].push(cell.trim());
      cell = null;
    }
  };

  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt < 0) {
      pushText(src.slice(i));
      break;
    }
    if (lt > i) pushText(src.slice(i, lt));

    RE_CLOSE.lastIndex = lt;
    const mc = RE_CLOSE.exec(src);
    if (mc) {
      const name = mc[1].toLowerCase();
      i = RE_CLOSE.lastIndex;
      if (SKIP.has(name)) {
        skip = Math.max(0, skip - 1);
        continue;
      }
      if (skip > 0) continue;
      if (HEADING.has(name)) {
        const level = Number(name[1]);
        const text = buf.replace(/[ \t\n\r]+/g, ' ').trim();
        buf = '';
        heading = null;
        if (text) out.push(`${'#'.repeat(level)} ${text}`);
        continue;
      }
      if (name === 'a') {
        const a = anchors.pop();
        if (a && a.href) {
          const label = buf.slice(a.at);
          buf = `${buf.slice(0, a.at)}[${label.trim()}](${a.href})`;
        }
        continue;
      }
      if (name === 'td' || name === 'th') {
        closeImplied();
        continue;
      }
      if (name === 'tr') {
        closeImplied();
        continue;
      }
      if (name === 'table') {
        closeImplied();
        flush();
        if (table && table.rows.length) {
          const rows = table.rows.filter((r) => r.length);
          if (rows.length) {
            // 表格必须是连续行，不能一行一段——中间插空行 markdown 就不认它是表
            const lines = [cellsToRow(rows[0]), `| ${rows[0].map(() => '---').join(' | ')} |`];
            for (const r of rows.slice(1)) lines.push(cellsToRow(r));
            out.push(lines.join('\n'));
          }
        }
        table = null;
        continue;
      }
      if (name === 'li') {
        flush();
        continue;
      }
      if (name === 'ul' || name === 'ol') {
        flush();
        lists.pop();
        continue;
      }
      if (name === 'pre') {
        const t = buf.replace(/^\n+|\n+$/g, '');
        buf = '';
        pre = false;
        if (t.trim()) out.push(...t.split('\n').map((l) => `    ${l}`.trimEnd()));
        continue;
      }
      if (name === 'code' && pre) continue;
      if (BLOCK.has(name)) {
        flush();
        continue;
      }
      if (!INLINE.has(name)) {
        flush();
      }
      continue;
    }

    RE_OPEN.lastIndex = lt;
    const mo = RE_OPEN.exec(src);
    if (mo) {
      const name = mo[1].toLowerCase();
      const attrs = parseAttrs(mo[2] || '');
      const selfClosing = /\/\s*$/.test(mo[2] || '');
      i = RE_OPEN.lastIndex;

      if (SKIP.has(name)) {
        if (!selfClosing && !VOID.has(name)) skip++;
        continue;
      }
      if (skip > 0) continue;

      if (HEADING.has(name)) {
        flush();
        heading = { level: Number(name[1]) };
        continue;
      }
      if (name === 'br') {
        buf += '\n';
        continue;
      }
      if (name === 'hr') {
        flush();
        out.push('---');
        continue;
      }
      if (name === 'img') {
        const alt = (attrs.alt || '').replace(/[[\]]/g, '');
        const srcAttr = attrs.src || '';
        if (srcAttr) buf += `![${alt}](${srcAttr})`;
        continue;
      }
      if (name === 'a') {
        anchors.push({ at: buf.length, href: attrs.href || '' });
        continue;
      }
      if (name === 'table') {
        flush();
        table = { rows: [] };
        continue;
      }
      if (name === 'tr') {
        closeImplied();
        if (!table) table = { rows: [] };
        table.rows.push([]);
        continue;
      }
      if (name === 'td' || name === 'th') {
        closeImplied();
        cell = '';
        continue;
      }
      if (name === 'ul' || name === 'ol') {
        flush();
        lists.push({ ordered: name === 'ol', counter: 0 });
        continue;
      }
      if (name === 'li') {
        flush();
        const top = lists[lists.length - 1] || { ordered: false, counter: 0 };
        const indent = '  '.repeat(Math.max(0, lists.length - 1));
        top.counter += 1;
        buf = indent + (top.ordered ? `${top.counter}. ` : '- ');
        continue;
      }
      if (name === 'pre') {
        flush();
        pre = true;
        continue;
      }
      if (name === 'code') {
        continue;
      }
      if (BLOCK.has(name)) {
        flush();
        continue;
      }
      if (!INLINE.has(name)) {
        dropped.add(name);
        flush();
      }
      continue;
    }

    // 不是标签的孤立 '<'：当文本
    pushText('<');
    i = lt + 1;
  }

  closeImplied();
  flush();

  const md = out.join('\n\n');
  return { markdown: md, droppedTags: [...dropped].sort() };
}

/**
 * 归一入口。
 * @param {Buffer|string} input
 * @param {'md'|'html'} kind
 * @returns {{text: string, warnings: Array, droppedTags: string[]}}
 */
export function normalize(input, kind) {
  const warnings = [];
  let text;
  let droppedTags = [];
  if (kind === 'html') {
    const r = htmlToMarkdown(input);
    text = normalizeMarkdown(r.markdown);
    droppedTags = r.droppedTags;
    if (droppedTags.length) {
      warnings.push({ code: 'dropped_tags', detail: droppedTags.join(',') });
    }
    if (!text.trim()) warnings.push({ code: 'empty_after_normalize', detail: 'html 里没有可提取的正文' });
  } else if (kind === 'md') {
    text = normalizeMarkdown(input);
    if (!text.trim()) warnings.push({ code: 'empty_after_normalize', detail: 'md 里没有正文' });
  } else {
    throw new NormalizeError(`不支持的 kind: ${kind}`, 'bad_kind', false);
  }
  return { text, warnings, droppedTags };
}
