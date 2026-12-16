// 时间戳适配器（M006 §4.3，可选第 2 级时间源；MiMo 当前不保证词级时间戳）。
// 接上即用，形状 / 门控 / 平滑 / 饱满全部与自对齐共用。
//
// 处理四件事：
//   1) 同一词被拆成多行时间戳 → 按词序号 seq 增量合并（区间取并集，文本可续写）
//   2) 结束前的全句汇总行 → 幂等去重（同一区间只认一次，重复汇总不产生重复音节）
//   3) 多字词 → 按韵母时长权重拆成单字区间
//   4) 标点带显式静音区间 → 强制闭嘴（区间尾部静音仍由声学门控裁掉）
//
// 事件形状（时间为本句音频起点的毫秒偏移）：
//   { kind:'word', seq, word?, piece?, start, end }
//   { kind:'pause', start, end }
//   { kind:'summary', segments:[{ word, start, end, seq? }] }
//   word 为标点串（如 '，' '。'）等价于同区间的 pause。

const PUNCT_SET = new Set(['，', '。', '！', '？', '；', '：', '、', ',', '.', '!', '?', ';', ':', '…', '—', '（', '）', '(', ')']);
const isPunctChar = (c) => PUNCT_SET.has(c);
const isPunctText = (w) => !!w && [...w].length > 0 && [...w].every(isPunctChar);
const stripPunct = (w) => [...String(w ?? '')].filter((c) => !isPunctChar(c) && c.trim()).join('');

export function createTimestampAdapter({ syllablesPlans }) {
  const plans = syllablesPlans ?? [];
  const records = new Map(); // seq → { seq, word, start, end }
  const pauses = [];         // { start, end, word }
  const seenIntervals = new Set(); // `${word}|${start}|${end}` 幂等键
  const seenPauses = new Set();
  let layout = new Array(plans.length).fill(null);

  function addPause(start, end, word = '') {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return;
    const key = `${start}|${end}`;
    if (seenPauses.has(key)) return;
    seenPauses.add(key);
    pauses.push({ start, end, word });
  }

  function rebuild() {
    layout = new Array(plans.length).fill(null);
    const ordered = [...records.values()].sort((a, b) => a.seq - b.seq);
    let idx = 0;
    for (const rec of ordered) {
      const chars = [...rec.word];
      if (!chars.length) continue;
      if (idx + chars.length > plans.length) continue; // 字数对不上：不硬塞，留给预排/兜底
      const weights = [];
      for (let k = 0; k < chars.length; k++) weights.push(plans[idx + k]?.finalWeight ?? 0.95);
      const total = weights.reduce((a, b) => a + b, 0) || 1;
      let acc = 0;
      const dur = rec.end - rec.start;
      for (let k = 0; k < chars.length; k++) {
        const a = rec.start + (dur * acc) / total;
        acc += weights[k];
        const b = rec.start + (dur * acc) / total;
        layout[idx + k] = { startMs: a, endMs: b, wordSeq: rec.seq };
      }
      idx += chars.length;
      rec.charStart = idx - chars.length;
    }
  }

  function acceptWord(seq, rawWord, start, end) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return;
    const word = stripPunct(rawWord);
    if (!word) {
      if (isPunctText(rawWord)) addPause(start, end, rawWord);
      return;
    }
    if ([...word].length > plans.length) return; // 字数超过整句音节数：明显对不上，直接丢，不污染后续同 seq 的事件
    const intervalKey = `${word}|${start}|${end}`;
    if (seenIntervals.has(intervalKey)) return;
    seenIntervals.add(intervalKey);
    const existing = records.get(seq);
    if (existing) {
      existing.start = Math.min(existing.start, start);
      existing.end = Math.max(existing.end, end);
      // 同一词序号续写：取更完整/更长的文本
      if (word.length > existing.word.length && word.startsWith(existing.word)) existing.word = word;
    } else {
      records.set(seq, { seq, word, start, end });
    }
    rebuild();
  }

  function push(event) {
    if (!event || typeof event !== 'object') return getTimeline();

    if (event.kind === 'pause' || (isPunctText(event.word) && event.kind !== 'summary')) {
      addPause(event.start, event.end, event.word ?? '');
      return getTimeline();
    }

    if (event.kind === 'summary') {
      const segs = Array.isArray(event.segments) ? event.segments : [];
      segs.forEach((seg, i) => {
        if (!seg) return;
        const seq = seg.seq ?? i;
        if (isPunctText(seg.word)) {
          addPause(seg.start, seg.end, seg.word);
          return;
        }
        acceptWord(seq, seg.word, seg.start, seg.end);
      });
      return getTimeline();
    }

    if (event.kind === 'word' || event.word !== undefined || event.piece !== undefined) {
      const seq = event.seq ?? event.wordIndex ?? records.size;
      const existing = records.get(seq);
      let word = event.word;
      if (word === undefined) {
        // piece：同一词被拆成多行，按 seq 追加到已有文本
        const piece = stripPunct(event.piece ?? '');
        if (existing) {
          const base = existing.word;
          word = piece && base.endsWith(piece) ? base : base + piece;
        } else {
          word = piece;
        }
      }
      // 同一 seq 的多行区段只扩区间、不重复建词
      if (existing && word === existing.word) {
        const key = `${word}|${Math.min(existing.start, event.start)}|${Math.max(existing.end, event.end)}`;
        if (existing.start <= event.start && existing.end >= event.end) return getTimeline();
        existing.start = Math.min(existing.start, event.start);
        existing.end = Math.max(existing.end, event.end);
        rebuild();
        return getTimeline();
      }
      acceptWord(seq, word, event.start, event.end);
      return getTimeline();
    }
    return getTimeline();
  }

  function getTimeline() {
    return {
      ready: layout.some((v) => v !== null),
      complete: layout.length > 0 && layout.every((v) => v !== null),
      intervals: layout.map((v) => (v ? { ...v } : null)),
      pauses: pauses.map((p) => ({ ...p })),
      count: layout.filter(Boolean).length,
      total: layout.length,
    };
  }

  function reset() {
    records.clear();
    pauses.length = 0;
    seenIntervals.clear();
    seenPauses.clear();
    layout = new Array(plans.length).fill(null);
  }

  return { push, getTimeline, reset };
}

/** 时间点 tMs 是否落在显式标点静音区间内（强制闭嘴）。 */
export function inForcedPause(tMs, pauses) {
  for (const p of pauses) {
    if (tMs >= p.start && tMs < p.end) return true;
  }
  return false;
}
