// 融合与去重（tasks 6.1–6.6，design D5 / D6）
//
// 三条不许破的边界：
//
// 1. **入参只有 rank。** 两路交出时已经把数值丢掉了（D5），这里连补算的入口都不给：
//    一旦这里拿得到数，"两路都平庸"和"一路精准"就又会开始比大小，RRF 退化成加权求和。
// 2. **合并只认内容哈希，不认 `title_path`。** 按标题并会把 supplement 并进 base，
//    等于把科普洗成指南（M003 §4.5）——本层最不能犯的错。
// 3. **五步顺序不能换**（D6）：分组 → 选代表 → 收出处 → 合重叠 → 算 `support_count`。
//    先选代表再合重叠会把代表选错；先合重叠再收出处会丢 `occurrences`。
//
// 另外两处刻意的选择：
//
// - **排序键只在层内传递，不进结果集。** 结果只带 `fused_rank`（M003 §5.1），
//   融合键（RRF 值）留在本层，出了这一层没人能比。
// - **重叠合并要对得上文本才肯并。** span 说有 55 字重合，就拿两段文本去对那 55 字；
//   对不上说明 span 与文本不同源（基底换过 / 归一过的文本不是同一份），此时**不并**并留码。
//   宁可两条重复结果，也不许把两段拼成一段不存在的原文。

import { createHash } from 'node:crypto';

import { getConfig } from './config.mjs';
import { AUTHORITY_RANK, GRADES, authorityOf, gradeOf } from './verdict.mjs';

const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

/** 内容组指纹长度。与 index_snapshot 同长度，日志里好认。 */
const GROUP_LEN = 16;

/** 两路的固定顺序。写死而不是遍历对象键：遍历顺序一变，同分次序就飘。 */
const PATHS = Object.freeze(['lexical', 'semantic']);

/**
 * 强命中：任一路进前三（M003 §3.5 规则 1）。
 * 这不是阈值，是规则定义本身，所以写死在代码里，不进配置——进配置就会有人去调它，
 * 一调"精准命中优先"就变成"某个数优先"。
 */
const STRONG_RANK = 3;

/** `base` 比 `supplement` 更能当代表。代表只决定展示哪段文字（M003 §4.3 第 2 步）。 */
const TIER_RANK = Object.freeze({ base: 2, supplement: 1 });

/** 结果必填字段（M003 §5.1）。缺一条就不许进结果集，不是"下游自己补"。 */
export const REQUIRED_FIELDS = Object.freeze([
  'result_id',
  'chunk_id',
  'section_id',
  'doc_id',
  'doc_version',
  'text',
  'title_path',
  'char_span',
  'basis_hash',
  'tier',
  'origin',
  'authority',
  'matched_by',
  'ranks',
  'fused_rank',
  'evidence_grade',
  'quote_ok',
  'support_count',
  'occurrences',
  'index_snapshot',
]);

// ------------------------------------------------------------------ 小工具

/** 块文本去掉全部空白再哈希。空白无关，是 M003 §4.2 对内容组的定义。 */
export function contentKey(block) {
  return sha256(String(block?.text ?? '').replace(/\s+/g, '')).slice(0, GROUP_LEN);
}

const stripSpace = (s) => String(s ?? '').replace(/\s+/g, '');

function spanOf(block) {
  const s = block?.span;
  if (s && Number.isFinite(s.start) && Number.isFinite(s.end)) return { start: s.start, end: s.end };
  const c = block?.char_span;
  if (Array.isArray(c) && c.length === 2) return { start: c[0], end: c[1] };
  if (c && Number.isFinite(c.start) && Number.isFinite(c.end)) return { start: c.start, end: c.end };
  return null;
}

function rrfOf(ranks, k) {
  let sum = 0;
  for (const path of PATHS) {
    const rank = ranks?.[path];
    if (rank != null) sum += 1 / (k + rank);
  }
  return sum;
}

/**
 * 融合次序（M003 §3.5 三条规则的实现顺序）。
 *
 * 第一级是"强命中"而不是"融合键大小"：两路都平庸的块相加一定比一路贴边的高，
 * 若不先把强命中拎出来，"一路 rank=1"会被"两路 rank=20"挤下去。
 * 第三级 `span.start` 只是为了确定性：同分的两条在两次运行里必须同序，
 * 否则回归测试永远在飘。
 */
function compareFused(a, b) {
  if (Boolean(a.strong_hit) !== Boolean(b.strong_hit)) return a.strong_hit ? -1 : 1;
  if (b.rrf !== a.rrf) return b.rrf - a.rrf;

  const ar = a.authority_rank ?? 0;
  const br = b.authority_rank ?? 0;
  if (ar !== br) return br - ar;

  const as = a.support_count ?? 0;
  const bs = b.support_count ?? 0;
  if (as !== bs) return bs - as;

  const ap = a.span_start ?? Infinity;
  const bp = b.span_start ?? Infinity;
  if (ap !== bp) return ap - bp;

  // 最后一级兜底：两条同名次、同权威、同支持、同位置（不同材料同位置很常见）。
  return a.chunk_id < b.chunk_id ? -1 : a.chunk_id > b.chunk_id ? 1 : 0;
}

/**
 * 读一路命中。只认 `rank`，`{chunk, rank}` 与 `{chunk_id, rank}` 两种形状都收
 * （D5 的签名写的是前者，实际模块交出的是后者）。
 */
function readHits(hits, path) {
  if (hits == null) return [];
  if (!Array.isArray(hits)) throw new TypeError(`${path} 命中必须是数组`);

  const out = [];
  const seen = new Set();
  for (const hit of hits) {
    const id = typeof hit?.chunk_id === 'string' ? hit.chunk_id : hit?.chunk?.chunk_id;
    if (typeof id !== 'string' || id === '') {
      throw new TypeError(`${path} 命中缺 chunk_id：融合不出候选`);
    }
    if (!Number.isInteger(hit?.rank) || hit.rank < 1) {
      throw new TypeError(`${path} 命中 ${id} 的 rank 不是正整数：融合只认名次，不认数值`);
    }
    if (seen.has(id)) continue; // 同一路重复出现只认第一次（名次更前）
    seen.add(id);
    out.push({ chunk_id: id, rank: hit.rank });
  }
  return out;
}

// ------------------------------------------------------------------ 1. 融合（6.1 / 6.2）

/**
 * 两路名次融合。
 *
 * @param {object[]} lexicalHits 词面路命中，`{chunk_id, rank}` 或 `{chunk, rank}`
 * @param {object[]} semanticHits 语义路命中，同上
 * @param {{ config?: object }} [opts]
 * @returns {{ candidates: object[], stats: object }} `candidates` 已按融合次序排好，
 *   每项只有 `chunk_id` / `ranks` / `strong_hit` / 层内融合键（`rrf`，不出本层）
 */
export function fuse(lexicalHits = [], semanticHits = [], { config = getConfig() } = {}) {
  const k = config.get('rrf_k');

  /** @type {Map<string, {chunk_id: string, ranks: object, rrf: number, strong_hit: boolean}>} */
  const entries = new Map();

  const absorb = (hits, path) => {
    for (const { chunk_id, rank } of readHits(hits, path)) {
      let entry = entries.get(chunk_id);
      if (!entry) {
        entry = { chunk_id, ranks: { lexical: null, semantic: null }, rrf: 0, strong_hit: false };
        entries.set(chunk_id, entry);
      }
      if (entry.ranks[path] == null || rank < entry.ranks[path]) entry.ranks[path] = rank;
    }
  };

  absorb(lexicalHits, 'lexical');
  absorb(semanticHits, 'semantic');

  for (const entry of entries.values()) {
    entry.rrf = rrfOf(entry.ranks, k);
    entry.strong_hit = PATHS.some((path) => entry.ranks[path] != null && entry.ranks[path] <= STRONG_RANK);
  }

  const candidates = [...entries.values()]
    .sort(compareFused)
    .map((e) =>
      Object.freeze({
        chunk_id: e.chunk_id,
        ranks: Object.freeze({ ...e.ranks }),
        strong_hit: e.strong_hit,
        rrf: e.rrf,
      }),
    );

  const count = (pred) => candidates.filter(pred).length;

  return Object.freeze({
    candidates: Object.freeze(candidates),
    stats: Object.freeze({
      rrfK: k,
      candidates: candidates.length,
      lexical: count((c) => c.ranks.lexical != null),
      semantic: count((c) => c.ranks.semantic != null),
      both: count((c) => c.ranks.lexical != null && c.ranks.semantic != null),
      strong: count((c) => c.strong_hit),
    }),
  });
}

// ------------------------------------------------------------------ 2. 内容组（6.3 / 6.4）

function pickRepresentative(blocks) {
  return blocks.reduce((best, b) => {
    const tb = TIER_RANK[b.tier] ?? 0;
    const bb = TIER_RANK[best.tier] ?? 0;
    if (tb !== bb) return tb > bb ? b : best;

    const ab = authorityOf({ tier: b.tier, authority: b.authority }).rank;
    const abBest = authorityOf({ tier: best.tier, authority: best.authority }).rank;
    if (ab !== abBest) return ab > abBest ? b : best;

    const vb = Number(b.doc_version ?? 0);
    const vBest = Number(best.doc_version ?? 0);
    if (vb !== vBest) return vb > vBest ? b : best;

    const sb = spanOf(b)?.start ?? Infinity;
    const sBest = spanOf(best)?.start ?? Infinity;
    if (sb !== sBest) return sb < sBest ? b : best;

    return b.chunk_id < best.chunk_id ? b : best; // 确定性兜底
  });
}

function occurrenceOf(block) {
  return Object.freeze({
    chunk_id: block.chunk_id,
    doc_id: block.doc_id,
    doc_version: block.doc_version,
    title_path: Object.freeze([...(block.title_path ?? [])]),
    char_span: Object.freeze(spanOf(block)),
    tier: block.tier,
    authority: block.authority ?? null,
  });
}

function materialize(members, key, config, { merged_overlap = false, text = null, span = null } = {}) {
  const blocks = members.map((m) => m.block);
  const rep = pickRepresentative(blocks);

  const ranks = { lexical: null, semantic: null };
  for (const m of members) {
    for (const path of PATHS) {
      const rank = m.ranks?.[path];
      if (rank != null && (ranks[path] == null || rank < ranks[path])) ranks[path] = rank;
    }
  }
  const strong_hit = PATHS.some((path) => ranks[path] != null && ranks[path] <= STRONG_RANK);

  // `support_count` 只数不同 doc_id 且只数 base（M003 §4.3 第 5 步）：
  // 三篇科普转同一篇指南不等于三份独立支持，把它们算进来就是给"洗稿"发支持票。
  const baseDocs = new Set(members.filter((m) => m.block.tier === 'base').map((m) => m.block.doc_id));

  const charSpan = span ?? spanOf(rep);

  return {
    chunk_id: rep.chunk_id,
    content_group: key,
    representative: rep,
    members: Object.freeze(members.map((m) => Object.freeze({ ...m }))),
    ranks: Object.freeze(ranks),
    rrf: rrfOf(ranks, config.get('rrf_k')),
    strong_hit,
    support_count: baseDocs.size,
    occurrences: Object.freeze(blocks.map(occurrenceOf)),
    text: text ?? String(rep.text ?? ''),
    char_span: charSpan ? Object.freeze(charSpan) : null,
    merged_overlap,
    authority_rank: authorityOf({ tier: rep.tier, authority: rep.authority }).rank,
    span_start: charSpan?.start ?? Infinity,
  };
}

/** 交集长度 ÷ 较短块长度。跨材料不算：两个 doc 的偏移不是同一把尺子。 */
function overlapRatio(a, b) {
  if (!a.char_span || !b.char_span) return 0;
  const ra = a.representative;
  const rb = b.representative;
  if (ra.doc_id !== rb.doc_id || ra.doc_version !== rb.doc_version) return 0;
  const inter = Math.min(a.char_span.end, b.char_span.end) - Math.max(a.char_span.start, b.char_span.start);
  if (inter <= 0) return 0;
  const shorter = Math.min(a.char_span.end - a.char_span.start, b.char_span.end - b.char_span.start);
  if (shorter <= 0) return 0;
  return inter / shorter;
}

/**
 * 按 span 算出的重合长度去对齐两段文本，对得上才给并集；对不上返回 null。
 * 最后还要验一次"文本长度 == 并集区间长度"——span 与文本必须同源。
 */
function unionText(a, b) {
  const inter = Math.min(a.char_span.end, b.char_span.end) - Math.max(a.char_span.start, b.char_span.start);
  const first = a.char_span.start <= b.char_span.start ? a : b;
  const second = first === a ? b : a;

  if (first.text.length < inter || second.text.length < inter) return null;
  const tail = first.text.slice(first.text.length - inter);
  const head = second.text.slice(0, inter);
  if (tail !== head) return null;

  const text = first.text + second.text.slice(inter);
  const span = { start: first.char_span.start, end: second.char_span.end };
  if (text.length !== span.end - span.start) return null;
  return { text, span };
}

function mergeOverlaps(groups, config, codes) {
  const threshold = config.get('overlap_merge');
  const out = groups.slice();
  let merged = 0;

  let i = 0;
  while (i < out.length) {
    let j = i + 1;
    while (j < out.length) {
      const a = out[i];
      const b = out[j];
      const ratio = overlapRatio(a, b);
      if (ratio > threshold) {
        const joined = unionText(a, b);
        if (joined) {
          out[i] = materialize([...a.members, ...b.members], a.content_group, config, {
            merged_overlap: true,
            text: joined.text,
            span: joined.span,
          });
          out.splice(j, 1);
          merged += 1;
          continue;
        }
        codes.push({
          code: 'overlap_text_mismatch',
          detail: `${a.chunk_id} 与 ${b.chunk_id} 的 span 重合 ${(ratio * 100).toFixed(0)}%，但文本对不上，不合并`,
        });
      }
      j += 1;
    }
    i += 1;
  }

  return { groups: out, merged };
}

/**
 * 五步合并（M003 §4.3）：分组 → 选代表 → 收出处 → 合重叠 → 算 `support_count`。
 *
 * @param {object[]} candidates `fuse()` 交出的候选
 * @param {{ pool?: object, config?: object }} [opts] `pool` 用来把 `chunk_id` 还原成块，
 *   并在 `dup_of` 与重算不一致时留痕
 * @returns {{ groups: object[], codes: object[], merged: number }}
 */
export function groupByContent(candidates, { pool = null, config = getConfig() } = {}) {
  if (!Array.isArray(candidates)) throw new TypeError('groupByContent 需要候选数组');

  const codes = [];
  const byKey = new Map();

  for (const cand of candidates) {
    const block = cand?.chunk ?? (typeof pool?.byId === 'function' ? pool.byId(cand?.chunk_id) : null);
    if (!block) {
      throw new Error(`融合候选 ${cand?.chunk_id ?? '(无 id)'} 不在池里：两路只许从池取（M003 §2.3）`);
    }

    const key = contentKey(block);

    // `dup_of` 只当快路径（D6）：与重算不一致时以重算为准，且要留一条码——
    // 摄入打的标记会滞后于新入库的材料，静默采用它就等于让旧标记决定新分组。
    if (block.dup_of) {
      const target = typeof pool?.byId === 'function' ? pool.byId(block.dup_of) : null;
      if (!target) {
        codes.push({ code: 'dup_of_unknown', detail: `${block.chunk_id} 指向池外的 ${block.dup_of}` });
      } else if (contentKey(target) !== key) {
        codes.push({
          code: 'dup_of_mismatch',
          detail: `${block.chunk_id} 的 dup_of 与内容哈希不一致，按重算`,
        });
      }
    }

    let group = byKey.get(key);
    if (!group) {
      group = [];
      byKey.set(key, group);
    }
    group.push({ block, ranks: cand.ranks ?? { lexical: null, semantic: null } });
  }

  const built = [...byKey.entries()].map(([key, members]) => materialize(members, key, config));
  const overlapped = mergeOverlaps(built, config, codes);
  const merged = overlapped.merged;

  const groups = overlapped.groups.sort(compareFused).map((g) => Object.freeze(g));

  return Object.freeze({ groups: Object.freeze(groups), codes: Object.freeze(codes), merged });
}

// ------------------------------------------------------------------ 3. 结果条目（6.5）

function missingFields(draft) {
  const missing = [];
  for (const field of REQUIRED_FIELDS) {
    const value = draft[field];

    if (value === undefined || value === null || value === '') {
      missing.push(field);
      continue;
    }
    if (field === 'title_path' || field === 'matched_by' || field === 'occurrences') {
      if (!Array.isArray(value)) missing.push(field);
      else if (field !== 'title_path' && value.length === 0) missing.push(field);
      continue;
    }
    if (field === 'char_span') {
      if (!Number.isFinite(value.start) || !Number.isFinite(value.end)) missing.push(field);
      continue;
    }
    if (field === 'ranks' && typeof value !== 'object') missing.push(field);
  }
  return missing;
}

/**
 * 把一个内容组变成一条结果。
 *
 * `evidence_grade` 在这里算，但规则不在这里：D8 规定单条资格只有 `verdict.gradeOf` 一处实现，
 * 这里只是调用方。`quote_ok` 直接取 `basis_ok`（D7），不重算基底——两处校验必然漂移。
 *
 * @param {object[]} groups `groupByContent()` 交出的组
 * @param {{ pool?: object, config?: object }} [opts]
 * @returns {{ results: object[], dropped: object[], index_snapshot: string|null }}
 */
export function buildResults(groups, { pool = null, config = getConfig() } = {}) {
  if (!Array.isArray(groups)) throw new TypeError('buildResults 需要内容组数组');

  const snapshot = pool?.snapshot ?? null;
  const results = [];
  const dropped = [];

  for (const group of groups) {
    const rep = group.representative;

    const matched_by = PATHS.filter((path) => group.ranks?.[path] != null);
    const auth = authorityOf({ tier: rep.tier, authority: rep.authority });
    const quote_ok = rep.basis_ok === true;

    const draft = {
      result_id: `r${results.length + 1}`,
      chunk_id: rep.chunk_id,
      section_id: rep.section_id,
      doc_id: rep.doc_id,
      doc_version: rep.doc_version,
      // 重叠合并过就是并集原文，没合并过就是代表块的原文——两种都是原文，不许是摘要
      text: group.text,
      title_path: Object.freeze([...(rep.title_path ?? [])]),
      char_span: group.char_span,
      basis_hash: rep.basis_hash,
      tier: rep.tier,
      origin: rep.origin,
      authority: auth.value,
      matched_by: Object.freeze(matched_by),
      ranks: Object.freeze({ lexical: group.ranks?.lexical ?? null, semantic: group.ranks?.semantic ?? null }),
      fused_rank: results.length + 1,
      evidence_grade: gradeOf({ tier: rep.tier, authority: auth.value, quote_ok, matched_by }),
      quote_ok,
      support_count: group.support_count,
      occurrences: group.occurrences,
      index_snapshot: snapshot,
    };

    // 退化取值要标出来：`authority` 是我们按 tier 补的，不是材料声明的（M003 §3.6）
    if (auth.degraded) draft.authority_degraded = true;
    if (group.merged_overlap) draft.merged_overlap = true;

    const missing = missingFields(draft);
    if (missing.length > 0) {
      dropped.push(Object.freeze({ chunk_id: rep.chunk_id, missing: Object.freeze(missing) }));
      continue;
    }

    // 单条只有两档。越界的值一律当 bug 丢掉，不许"归一到 clue"混过去
    if (!GRADES.includes(draft.evidence_grade)) {
      dropped.push(Object.freeze({ chunk_id: rep.chunk_id, missing: Object.freeze(['evidence_grade']) }));
      continue;
    }

    results.push(Object.freeze(draft));
  }

  return Object.freeze({
    results: Object.freeze(results),
    dropped: Object.freeze(dropped),
    index_snapshot: snapshot,
  });
}

// ------------------------------------------------------------------ 4. 近似重复（6.6）

/** 去空白后的字符二元组。比单字更能区分"同一件事的两种说法"与"同一个句式"。 */
function bigrams(text) {
  const s = stripSpace(text);
  const out = new Set();
  for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2));
  return out;
}

/** Dice 系数：2|交| / (|A|+|B|)。1 = 相同，0 = 无共同二元组。 */
export function similarity(a, b) {
  const x = bigrams(a);
  const y = bigrams(b);
  if (x.size === 0 || y.size === 0) return 0;
  let inter = 0;
  for (const g of x) if (y.has(g)) inter += 1;
  return (2 * inter) / (x.size + y.size);
}

function isAdjacent(a, b, byId) {
  const blockA = byId(a.chunk_id);
  const blockB = byId(b.chunk_id);

  if (blockA?.adjacent_next && blockA.adjacent_next === b.chunk_id) return true;
  if (blockB?.adjacent_next && blockB.adjacent_next === a.chunk_id) return true;
  if (blockA?.adjacent_prev === b.chunk_id || blockB?.adjacent_prev === a.chunk_id) return true;

  // 没有邻接指针时按 span 判：同节且首尾相接或轻微相交。留缝说明中间隔着别的块，不算相邻。
  if (!blockA || !blockB) return false;
  const sa = spanOf(blockA);
  const sb = spanOf(blockB);
  if (!sa || !sb) return false;
  return sa.end >= sb.start && sb.end >= sa.start;
}

/** 只给出处标记。给了正文，下游就会把两段拼起来当一条用（M003 §5.2）。 */
function markOf(result) {
  return Object.freeze({
    doc_id: result.doc_id,
    doc_version: result.doc_version,
    title_path: result.title_path,
  });
}

/**
 * 近似重复只并展示、不并条目、不动 `support_count`（M003 §4.1 ②）。
 *
 * 判据两条同时成立：同一 `section_id` 且相邻 / 去空白后的字符重合度 ≥ 配置值。
 * 重合度阈值与重叠合并同值纯属省一个配置项，**没有实测依据**（design Open Questions）。
 *
 * @param {object[]} results `buildResults()` 交出的结果
 * @param {{ pool?: object, config?: object }} [opts]
 */
export function nearDuplicates(results, { pool = null, config = getConfig() } = {}) {
  if (!Array.isArray(results) || results.length < 2) return Object.freeze([...(results ?? [])]);

  const threshold = config.get('near_duplicate');
  const byId = (chunkId) => (typeof pool?.byId === 'function' ? pool.byId(chunkId) : null);

  const marks = results.map(() => []);
  for (let i = 0; i < results.length; i += 1) {
    for (let j = i + 1; j < results.length; j += 1) {
      const a = results[i];
      const b = results[j];
      if (a.section_id !== b.section_id) continue;
      if (!isAdjacent(a, b, byId)) continue;
      if (similarity(a.text, b.text) < threshold) continue;
      marks[i].push(markOf(b));
      marks[j].push(markOf(a));
    }
  }

  return Object.freeze(
    results.map((r, i) =>
      marks[i].length > 0 ? Object.freeze({ ...r, near_duplicates: Object.freeze(marks[i]) }) : r,
    ),
  );
}

// ------------------------------------------------------------------ 5. 一条链路

/**
 * 融合 → 分组 → 结果 → 近似重复。入口（第 9 组）只调这一个函数即可。
 *
 * 不按 `top_n` 截断：截断属入口，且 ADR 0003 要求第二批"只追加与重排、不撤回"，
 * 所以整份有序结果必须留着——在层内截掉，被挤出去的那条就真的消失了。
 */
export function assemble({ lexicalHits = [], semanticHits = [], pool, config = getConfig() } = {}) {
  const fused = fuse(lexicalHits, semanticHits, { config });
  const grouped = groupByContent(fused.candidates, { pool, config });
  const built = buildResults(grouped.groups, { pool, config });
  const results = nearDuplicates(built.results, { pool, config });

  return Object.freeze({
    results,
    dropped: built.dropped,
    codes: grouped.codes,
    index_snapshot: built.index_snapshot,
    stats: Object.freeze({
      ...fused.stats,
      groups: grouped.groups.length,
      merged_overlap: grouped.merged,
      results: results.length,
    }),
  });
}

export { AUTHORITY_RANK, GROUP_LEN, STRONG_RANK };
