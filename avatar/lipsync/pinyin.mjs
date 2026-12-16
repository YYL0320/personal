// 汉字 → 拼音音节（M006 §5.1）。
// 词典数据由 pinyin-pro 生成（data/pinyin-single.json、data/pinyin-phrases.json），
// 药名/商品名单独走 data/meds-pinyin.json（与 config/lexicon/drugs.json 同源），不靠通用词典猜。
// 查找顺序：词组级拼音词典最长匹配（多音字按词定音，如「血压」xuè yā）→ 单字词典 → 兜底音。
// 词典未命中的字：兜底读「a」并标 unknown，形状层不配声母起音（只留主元音），不因一个错音炸整句。

import { loadLocalJson } from './load.mjs';

const DATA = {
  single: await loadLocalJson('./data/pinyin-single.json'),
  phrases: await loadLocalJson('./data/pinyin-phrases.json'),
  meds: await loadLocalJson('./data/meds-pinyin.json'),
};

export const PUNCT_CHARS = new Set([
  '，', '。', '！', '？', '；', '：', '、', ',', '.', '!', '?', ';', ':', '…', '—', '－', '-',
  '（', '）', '(', ')', '“', '”', '"', '‘', '’', "'", '《', '》', '〈', '〉', '【', '】', '「', '」',
  '『', '』', '·', '\n', '\r', '\t',
]);

const HAN_RE = /^[\u4e00-\u9fff]$/;

export function splitTone(raw) {
  const m = String(raw ?? '').trim().toLowerCase().match(/^([a-zü]+)([0-5])?$/);
  if (!m) return { pinyin: String(raw ?? '').toLowerCase(), tone: 5 };
  return { pinyin: m[1].replace(/v/g, 'ü'), tone: m[2] === undefined ? 5 : Number(m[2]) };
}

const INITIALS = ['zh', 'ch', 'sh', 'b', 'p', 'm', 'f', 'd', 't', 'n', 'l', 'g', 'k', 'h', 'j', 'q', 'x', 'z', 'c', 's', 'r', 'y', 'w'];

/**
 * 拼音串 → 声母 / 韵母。同时把 y/w 的拼写还原成实际韵母（yu→ü、ye→ie、wu→u、wei→uei…），
 * 并把 j/q/x 后的 u 还原成 ü（j/q/x 只跟撮口呼相拼），这样形状层只认一张韵母表。
 */
export function decomposePinyin(base) {
  let s = String(base).toLowerCase().replace(/v/g, 'ü').replace(/[0-5]/g, '');
  let initial = '';
  for (const ini of INITIALS) {
    if (s.startsWith(ini)) { initial = ini; s = s.slice(ini.length); break; }
  }
  let final = s;

  if (initial === 'y') {
    if (s.startsWith('i')) final = s;
    else if (s.startsWith('u')) final = 'ü' + s.slice(1);
    else if (s === 'e') final = 'ie';
    else if (['a', 'ao', 'an', 'ang', 'ou', 'ong'].includes(s)) final = 'i' + s;
    else final = s;
  } else if (initial === 'w') {
    if (s === 'u') final = 'u';
    else final = 'u' + s;
  } else if ((initial === 'j' || initial === 'q' || initial === 'x') && s.startsWith('u')) {
    final = 'ü' + s.slice(1);
  }

  const apical = final === 'i' && ['zh', 'ch', 'sh', 'r', 'z', 'c', 's'].includes(initial);
  return { initial, final, apical };
}

function buildLexicon(opts = {}) {
  const single = opts.single ?? DATA.single;
  const phrases = new Map();
  const addPhrase = (term, arr) => {
    if (typeof term !== 'string' || !term || !Array.isArray(arr)) return;
    if ([...term].length !== arr.length) return;
    if (![...term].every((ch) => HAN_RE.test(ch))) return;
    phrases.set(term, arr);
  };
  for (const [term, arr] of Object.entries(opts.phrases ?? DATA.phrases)) addPhrase(term, arr);
  for (const [term, arr] of Object.entries(opts.meds ?? DATA.meds)) addPhrase(term, arr);
  if (opts.medsObj) {
    for (const [term, arr] of Object.entries(opts.medsObj)) addPhrase(term, arr);
  }
  let maxLen = 1;
  for (const k of phrases.keys()) maxLen = Math.max(maxLen, [...k].length);
  return { single, phrases, maxLen };
}

const DEFAULT_LEXICON = buildLexicon();

/**
 * 文本 → 音节/停顿序列。
 * @returns {{ items: Array, syllables: Array, pauses: Array }}
 *   items: 按原文顺序的 `{type:'syllable', syllable}` 与 `{type:'pause', char}`
 */
export function parsePinyinText(text, opts = {}) {
  const lex = opts.lexicon ?? (opts.single || opts.phrases || opts.meds ? buildLexicon(opts) : DEFAULT_LEXICON);
  const chars = [...String(text ?? '')];
  const items = [];
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i];
    if (HAN_RE.test(ch)) {
      // 1) 词组最长匹配（只在连续汉字里找）
      let matched = null;
      for (let len = Math.min(lex.maxLen, chars.length - i); len >= 1; len--) {
        let ok = true;
        for (let k = 0; k < len; k++) if (!HAN_RE.test(chars[i + k])) { ok = false; break; }
        if (!ok) continue;
        const term = chars.slice(i, i + len).join('');
        const arr = lex.phrases.get(term);
        if (arr) { matched = { term, arr }; break; }
      }
      if (matched) {
        for (let k = 0; k < matched.arr.length; k++) {
          const { pinyin, tone } = splitTone(matched.arr[k]);
          items.push(makeSyllableItem(chars[i + k], pinyin, tone, 'phrase', matched.term));
        }
        i += matched.arr.length;
        continue;
      }
      // 2) 单字词典
      const singleRaw = lex.single[ch];
      if (singleRaw) {
        const { pinyin, tone } = splitTone(singleRaw);
        items.push(makeSyllableItem(ch, pinyin, tone, 'single', null));
      } else {
        // 3) 兜底：中性主元音，无口头起音
        items.push(makeSyllableItem(ch, 'a', 5, 'fallback', null, true));
      }
      i += 1;
      continue;
    }
    if (PUNCT_CHARS.has(ch)) {
      items.push({ type: 'pause', char: ch });
      i += 1;
      continue;
    }
    i += 1; // 空白与其它符号：丢弃
  }
  const syllables = items.filter((it) => it.type === 'syllable').map((it) => it.syllable);
  const pauses = items.filter((it) => it.type === 'pause').map((it) => ({ char: it.char, beforeIndex: countSyllablesBefore(items, it) }));
  return { items, syllables, pauses };
}

function countSyllablesBefore(items, target) {
  let n = 0;
  for (const it of items) { if (it === target) return n; if (it.type === 'syllable') n += 1; }
  return n;
}

function makeSyllableItem(char, pinyin, tone, source, phrase, unknown = false) {
  const { initial, final, apical } = decomposePinyin(pinyin);
  const syllable = {
    char, pinyin, tone,
    initial, final, apical,
    source, phrase,
    unknown: unknown || source === 'fallback',
  };
  return { type: 'syllable', syllable };
}

export function syllablesFromItems(items) {
  return items.filter((it) => it.type === 'syllable').map((it) => it.syllable);
}
