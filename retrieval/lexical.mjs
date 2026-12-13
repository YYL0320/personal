// 词面路（tasks 4.1–4.6）
//
// 契约（写在这里，免得实现时忘了）：
//   - 候选只能来自 pool.blocks，交出前必须过 pool.only()
//   - 返回项只带 rank，不带任何分数（design D5：让"比分数"在类型上写不出来）
//   - 词典版本为空时必须自报 degraded，不许"尽力而为"（M003 §6.1 故障 3）
//   - **索引侧要同时落规范词与原始表面串**：查询侧 `source=synonym` 的扩展词带的是
//     原始写法（不归一），索引只存规范词的话这些扩展词永远命不中，扩展就成了空转。
//
// 四个实现上必须解释清楚的决定：
//
// 1. **前缀树，不是逐长度试查表**。1500 块 × 300 字，如果在每个字符位置试遍 1..12 种长度，
//    就是每次查询几百万次 Map 查找。树走一遍是 O(文本长度)。
// 2. **停用词与词表合成同一棵树**。"吃咸了" 是别名、"吃" 是停用词，必须让长的赢；
//    分成两张表就会变成"按表的查询顺序决定切法"。
// 3. **数字 + 单位单独认，且单位不进倒排**。`5g` / `5mg` 要精确区分（§3.1 第一行），
//    而 `U` / `次` 这类单位写法进了倒排就会在 `amlodipine` 里误匹配（见 lexicon 文件头）。
//    所以剂量词是"数字+单位"组合出来的整词，单独 post；单位写法本身不 post。
//    **血压是例外：单位归一掉**（`150/90` 与 `150/90mmHg` 同 term）。理由见 matchDose 上面那段。
// 4. **覆盖率是查询级比值，排序另有一套**。`coverage` 回答"这个问题有多少被材料覆盖"，
//    门槛看它；块与块之间的先后按"命中了多少个核心词、这些词有多稀"排，两者都不外泄成分数。

import { performance } from 'node:perf_hooks';

import { getLexicon } from './lexicon.mjs';
import { getConfig } from './config.mjs';
import { coreTerms } from './query.mjs';

/** 未登录词的最短长度。单字不进核心词集（§3.2），也就不值得进日志。 */
const MIN_OOV_LEN = 2;

/** 数字后面最多往右看几个字符去找单位。最长单位写法是 `milligram`（9 字）。 */
const MAX_DOSE_UNIT_LEN = 12;

/**
 * 认出来是"数字+单位"但不该当词的量纲：时间与长度。
 * `3个月`、`18周`、`24小时` 是病程描述，不是剂量也不是阈值——把它们当词，等于给每次
 * "吃了多久"的提问加一个几乎必然不命中的分母成员，覆盖率被无端压低。
 * 这类整段按填充处理：不出词，也不进 OOV。
 */
const FILLER_DIMENSIONS = new Set(['time', 'length']);

/** 写完就冻住的空数组，避免调用方 push 进来 */
const EMPTY = Object.freeze([]);

const ASCII_ALNUM = /[0-9a-z]/;
const TEXT_CHAR = /[0-9a-z\u4e00-\u9fff]/;

/**
 * 全角转半角 + 英文小写。两者都是 1:1 变换，所以字符下标可以直接当原文下标用
 * （后面算 `end` 和 `at` 全靠这个性质）。
 * 只折 ASCII 大小写，不用 `toLowerCase()`：后者对少数特殊字符会变长度。
 */
function normalizeText(s) {
  return s
    .replace(/[\uff01-\uff5e]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

/** 标点、空白、符号都算填充，用来切断未登录词的连续串。 */
function isFillerChar(ch) {
  return !TEXT_CHAR.test(ch);
}

/**
 * 前缀树：词表写法与停用词合成一棵。节点上 `canonical` 表示"到这里是词"，
 * `stop` 表示"到这里是停用词"。加载器已拒绝同一写法兼两职，所以不会打架。
 */
function buildTrie(lexicon) {
  const root = { children: new Map(), canonical: null, stop: false };

  const insert = (surface, patch) => {
    let node = root;
    for (let k = 0; k < surface.length; k += 1) {
      const ch = surface[k];
      let next = node.children.get(ch);
      if (!next) {
        next = { children: new Map(), canonical: null, stop: false };
        node.children.set(ch, next);
      }
      node = next;
    }
    Object.assign(node, patch);
  };

  for (const surface of lexicon.surfaces()) {
    const hit = lexicon.lookup(surface);
    if (hit) insert(surface, { canonical: hit.canonical });
  }
  for (const word of lexicon.stopwords()) insert(word, { stop: true });

  return root;
}

const TRIE_CACHE = new Map();
const TRIE_CACHE_LIMIT = 4;

function getTrie(lexicon) {
  const key = lexicon.version || '(no-version)';
  const cached = TRIE_CACHE.get(key);
  if (cached) return cached;
  const trie = buildTrie(lexicon);
  if (TRIE_CACHE.size >= TRIE_CACHE_LIMIT) TRIE_CACHE.delete(TRIE_CACHE.keys().next().value);
  TRIE_CACHE.set(key, trie);
  return trie;
}

/**
 * 从 `i` 开始最长匹配。词比停用词优先，同长不可能冲突（加载期已拒）。
 *
 * ASCII 边界检查：`ARB` 不许在 `ARBIE` 中间起匹配，缩写也不许被当成更长英文串的一段。
 * 中文没有词边界问题，不做检查。
 */
function longestMatch(s, i, root) {
  let node = root;
  let bestTerm = null;
  let bestStop = null;
  let k = i;

  while (k < s.length) {
    const next = node.children.get(s[k]);
    if (!next) break;
    node = next;
    k += 1;
    if (node.canonical) bestTerm = { end: k, canonical: node.canonical };
    if (node.stop) bestStop = { end: k };
  }

  const best =
    bestTerm && (!bestStop || bestTerm.end >= bestStop.end)
      ? { kind: 'term', end: bestTerm.end, canonical: bestTerm.canonical }
      : bestStop
        ? { kind: 'stop', end: bestStop.end }
        : null;
  if (!best) return null;

  if (ASCII_ALNUM.test(s[i]) && i > 0 && ASCII_ALNUM.test(s[i - 1])) return null;
  if (ASCII_ALNUM.test(s[best.end - 1]) && best.end < s.length && ASCII_ALNUM.test(s[best.end])) return null;

  return best;
}

/**
 * 数字 + 单位 → 剂量整词（`5 克` 与 `5g` 都归到 `5g`，`5mg` 仍是 `5mg`）。
 *
 * 血压两串都认：`150/90` 与 `150/90mmHg` 归到同一个 term `150/90`（单位归一掉）。
 * 顺序不能反——先试带单位的一路，没命中才回退裸比值。反过来的话 `150/90mmHg`
 * 会被裸比值截在 `150/90`，剩下的 `mmHg` 掉进 OOV，凭空给查询加一个必然不命中的
 * 分母成员。
 */
function matchDose(s, i, lexicon) {
  // 斜杠两边允许空格：ASR 与手打都会输出 `150 / 90`
  const number = /^\d+(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)?/.exec(s.slice(i));
  if (!number) return null;

  let j = i + number[0].length;
  while (s[j] === ' ') j += 1;

  const run = /^[a-z\u4e00-\u9fff/]+/.exec(s.slice(j));
  if (run) {
    const max = Math.min(run[0].length, MAX_DOSE_UNIT_LEN);
    for (let len = max; len >= 1; len -= 1) {
      const dose = lexicon.normalizeDose(number[0] + run[0].slice(0, len));
      if (dose) return { term: dose.term, dimension: dose.dimension, end: j + len };
    }
  }

  const bare = lexicon.normalizeDose(number[0]);
  if (bare) return { term: bare.term, dimension: bare.dimension, end: i + number[0].length };

  return null;
}

/**
 * 切词。
 *
 * @returns {{ terms: {term: string, surface: string|null, kind: 'term'|'dose', at: number}[],
 *             oov: {text: string, len: number, at: number}[] }}
 */
export function tokenize(text, { lexicon = getLexicon(), trie = null } = {}) {
  if (typeof text !== 'string' || text === '') return { terms: [], oov: [] };

  const s = normalizeText(text);
  const root = trie ?? getTrie(lexicon);
  const terms = [];
  const oov = [];
  let i = 0;
  let oovStart = -1;

  const flushOov = (end) => {
    if (oovStart < 0) return;
    const span = s.slice(oovStart, end);
    if (span.length >= MIN_OOV_LEN) oov.push({ text: span, len: span.length, at: oovStart });
    oovStart = -1;
  };

  while (i < s.length) {
    const ch = s[i];

    // 数字优先于词表：`5g` 里的 `5` 不是词，但它和后面的单位构成一个整词
    if (ch >= '0' && ch <= '9') {
      const dose = matchDose(s, i, lexicon);
      if (dose && FILLER_DIMENSIONS.has(dose.dimension)) {
        flushOov(i);
        i = dose.end;
        continue;
      }
      if (dose) {
        flushOov(i);
        // 剂量词不挂 surface：`5 克` 的表面写法带空格，post 它没有意义，
        // 归一后的 `5g` 才是索引键
        terms.push({ term: dose.term, surface: null, kind: 'dose', at: i });
        i = dose.end;
        continue;
      }
    }

    const hit = longestMatch(s, i, root);
    if (hit) {
      flushOov(i);
      if (hit.kind === 'term') {
        terms.push({ term: hit.canonical, surface: s.slice(i, hit.end), kind: 'term', at: i });
      }
      i = hit.end;
      continue;
    }

    if (isFillerChar(ch)) {
      flushOov(i);
      i += 1;
      continue;
    }

    if (oovStart < 0) oovStart = i;
    i += 1;
  }

  flushOov(s.length);
  return { terms, oov };
}

/**
 * 池内倒排：`写法(小写) → chunk_id 集合`。
 *
 * 规范词与原始写法都 post（文件头第 4 条），所以同一块里 "血压有点高" 会同时挂到
 * `高血压` 与 `血压有点高` 两个键上——前者让规范词查询命中，后者让同义扩展命中。
 *
 * @returns 冻结的索引对象，含 `dfOf` / `chunksFor` 两个只读方法
 */
export function buildInvertedIndex(pool, { lexicon = getLexicon() } = {}) {
  const startedAt = performance.now();
  const trie = getTrie(lexicon);
  const postings = new Map();
  let postingsCount = 0;

  for (const block of pool.blocks) {
    const { terms } = tokenize(block.text ?? '', { lexicon, trie });
    const seen = new Set();

    const post = (rawKey) => {
      if (!rawKey) return;
      const key = rawKey.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      let bucket = postings.get(key);
      if (!bucket) {
        bucket = new Set();
        postings.set(key, bucket);
      }
      bucket.add(block.chunk_id);
      postingsCount += 1;
    };

    for (const token of terms) {
      post(token.term);
      if (token.surface && token.surface !== token.term) post(token.surface);
    }
  }

  const builtMs = performance.now() - startedAt;

  return Object.freeze({
    lexiconVersion: lexicon.version ?? null,
    snapshot: pool.snapshot ?? null,
    chunks: pool.size,
    terms: postings.size,
    postingCount: postingsCount,
    builtMs,
    postings,
    dfOf: (key) => postings.get(String(key).toLowerCase())?.size ?? 0,
    chunksFor: (key) => postings.get(String(key).toLowerCase()) ?? null,
  });
}

/**
 * 索引缓存。池是不可变快照，所以按池对象做 WeakMap 键最贴切：池一换、索引自动失联。
 * 没有这层缓存，1500 块的池每次查询都要重建一遍，20ms 的首屏预算直接作废。
 */
const INDEX_CACHE = new WeakMap();

export function getIndex(pool, lexicon = getLexicon()) {
  const key = lexicon.version || '(no-version)';
  let byLexicon = INDEX_CACHE.get(pool);
  if (!byLexicon) {
    byLexicon = new Map();
    INDEX_CACHE.set(pool, byLexicon);
  }
  const cached = byLexicon.get(key);
  if (cached) return cached;
  const index = buildInvertedIndex(pool, { lexicon });
  byLexicon.set(key, index);
  return index;
}

/**
 * 词权重。df=0 的词（未登录词、词表认识但材料里没有的词）**按 df=1 计**。
 *
 * 为什么不按 df=0 取 idf：公式 `log(1 + N/(1+df))` 在 df=0 时给的是全局最大值，
 * 一个生词就能把任何查询压到 below_floor。那不是保守，是让词面路整体失效。
 * 按 df=1 计等于说"当作最稀的已知词"，它仍然比常见词重，只是不封顶。
 */
export function termWeight(df, chunks) {
  return Math.log(1 + chunks / (1 + Math.max(df, 1)));
}

/**
 * 查询级加权覆盖率：`Σ idf(命中核心词) / Σ idf(全部核心词)`（M003 §3.2）。
 *
 * 注意这个比值的性质：全部命中就是 1，与 idf 高低无关；只有**未命中**的词才拉低它。
 * 所以"常见词匹配上、稀有词没匹配上"会被准确惩罚，这正是要的。
 *
 * @param {{ core: string[], oov?: {text:string}[], index: object }} input
 */
export function coverage({ core = [], oov = [], index }) {
  const seen = new Set();
  const terms = [];
  for (const t of [...core, ...oov.map((o) => o.text)]) {
    const key = String(t).toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    terms.push(key);
  }

  let total = 0;
  let matched = 0;
  const unmatched = [];
  for (const key of terms) {
    const df = index.dfOf(key);
    const w = termWeight(df, index.chunks);
    total += w;
    if (df > 0) matched += w;
    else unmatched.push(key);
  }

  return { ratio: total > 0 ? matched / total : 0, total, matched, terms, unmatched };
}

function degrade(codes, code, detail) {
  codes.push(detail ? { code, detail } : { code });
}

/**
 * 词面检索。
 *
 * 返回形状（调用方会把 `status` / `codes` / `coverage` / `gate` 放进 `path_status.lexical`）：
 *   hits   —— 过门槛后的候选，只带 `rank` 与命中的核心词，无分数
 *   weak   —— 没过门槛时的候选，只给 `gap_log` 的 `weak_candidates[]` 用，不许进结果集
 *   gate   —— `passed` 与未过原因，判决层据此判 `below_floor`
 *
 * 门槛不过时 `hits` 是**空数组**而不是"打个标记的候选"：让"未过门槛的块进结果集"
 * 在数据结构上就不可能发生（M003 §3.2 的进池门槛）。
 */
export function lexicalSearch(query, pool, { lexicon = getLexicon(), config = getConfig(), index = null } = {}) {
  const startedAt = performance.now();
  const codes = [];
  const done = (payload) => Object.freeze({ durationMs: performance.now() - startedAt, codes, ...payload });

  // 故障 3：词典没加载 / 版本为空。不许"尽力而为"——它的失败方式是"返回一堆看起来正常的
  // 结果"，靠人眼看日志发现不了，只能靠自检（M003 §6.1）。
  if (!lexicon || !lexicon.version) {
    degrade(codes, 'lexicon_unavailable', '词典版本为空：词面路整条不可用，不是降级');
    return done({
      status: 'unavailable',
      hits: EMPTY,
      weak: EMPTY,
      coverage: { ratio: 0, total: 0, matched: 0, terms: EMPTY, unmatched: EMPTY },
      gate: { passed: false, reason: 'lexicon_unavailable', minCoverage: null, topTerms: EMPTY },
      oov: EMPTY,
      index: { chunks: 0, terms: 0, postings: 0, builtMs: 0 },
    });
  }

  if (!pool || pool.size === 0) {
    degrade(codes, 'pool_empty', '检索池为空：没有可检索的块，这不等于"材料里没有"');
    return done({
      status: 'degraded',
      hits: EMPTY,
      weak: EMPTY,
      coverage: { ratio: 0, total: 0, matched: 0, terms: EMPTY, unmatched: EMPTY },
      gate: { passed: false, reason: 'pool_empty', minCoverage: null, topTerms: EMPTY },
      oov: EMPTY,
      index: { chunks: 0, terms: 0, postings: 0, builtMs: 0 },
    });
  }

  let status = 'ok';
  const idx = index ?? getIndex(pool, lexicon);

  // ── 分母成员 ───────────────────────────────────────────────────────────────
  // 三处来源合并：查询包给的核心词（raw/lexicon/context）、原话切出来的词、生词。
  // 原话切出来的词即使包里没列也算进分母——漏一个真词进分母，覆盖率就会虚高。
  const coreByKey = new Map();
  const addCore = (text) => {
    const key = String(text).toLowerCase();
    if (key && !coreByKey.has(key)) coreByKey.set(key, { text: String(text) });
  };

  const coreList = Array.isArray(query?.terms) ? coreTerms(query) : [];
  for (const t of coreList) addCore(t.term);

  const tokenized = query?.raw ? tokenize(query.raw, { lexicon }) : { terms: [], oov: [] };
  for (const t of tokenized.terms) addCore(t.term);

  const oovByKey = new Map();
  const addOov = (text) => {
    const key = String(text).toLowerCase();
    if (key.length >= MIN_OOV_LEN && !oovByKey.has(key)) oovByKey.set(key, { text: String(text), len: key.length });
  };
  for (const o of tokenized.oov) addOov(o.text);
  // 包里给的词也可能词表根本不认识——那同样是"该补词典"的信号
  for (const t of coreList) if (!lexicon.has(t.term)) addOov(t.term);

  // 查询包缺 terms 时，词面路只能靠原话。这在 §2.2 是退化的，必须留痕。
  const termsBroken = (query?.status?.degraded ?? []).some((d) =>
    ['terms_missing', 'terms_empty', 'terms_invalid'].includes(d.code),
  );
  if (termsBroken) {
    degrade(codes, 'raw_only', '查询包缺 terms，词面路只用原话切词');
    status = 'degraded';
  }

  const cov = coverage({ core: [...coreByKey.values()].map((v) => v.text), oov: [...oovByKey.values()], index: idx });

  // ── 候选 ───────────────────────────────────────────────────────────────────
  // 匹配键比分母宽：同义扩展带的是原始写法，也要拿去碰一次材料。
  const matchKeys = new Set(coreByKey.keys());
  for (const t of query?.terms ?? []) {
    if (typeof t.term === 'string') matchKeys.add(t.term.toLowerCase());
    if (typeof t.surface === 'string') matchKeys.add(t.surface.toLowerCase());
  }
  for (const t of tokenized.terms) matchKeys.add(t.term.toLowerCase());

  const perChunk = new Map();
  for (const key of matchKeys) {
    const bucket = idx.chunksFor(key);
    if (!bucket) continue;
    const isCore = coreByKey.has(key);
    const weight = termWeight(idx.dfOf(key), idx.chunks);
    for (const chunkId of bucket) {
      let entry = perChunk.get(chunkId);
      if (!entry) {
        entry = { chunkId, coreWeight: 0, coreKeys: new Set() };
        perChunk.set(chunkId, entry);
      }
      if (isCore && !entry.coreKeys.has(key)) {
        entry.coreKeys.add(key);
        entry.coreWeight += weight;
      }
    }
  }

  // ── 门槛 ───────────────────────────────────────────────────────────────────
  // 「至少命中一个 IDF 最高的核心词」按**每块**判：只命中常见词的块正是"看着相关"的噪声，
  // 只按查询级判的话，这条几乎没有约束力（覆盖率已经隐含了"高档词被命中"）。
  let topWeight = -1;
  const topKeys = new Set();
  for (const key of coreByKey.keys()) {
    const df = idx.dfOf(key);
    if (df === 0) continue; // 材料里没有的词不可能被"命中"，不参与最高档
    const w = termWeight(df, idx.chunks);
    if (w > topWeight + 1e-12) {
      topWeight = w;
      topKeys.clear();
      topKeys.add(key);
    } else if (Math.abs(w - topWeight) <= 1e-12) {
      topKeys.add(key);
    }
  }

  const ranked = [...perChunk.values()]
    .filter((e) => e.coreKeys.size > 0)
    .filter((e) => topKeys.size === 0 || [...e.coreKeys].some((k) => topKeys.has(k)))
    .sort((a, b) => {
      if (b.coreWeight !== a.coreWeight) return b.coreWeight - a.coreWeight;
      if (b.coreKeys.size !== a.coreKeys.size) return b.coreKeys.size - a.coreKeys.size;
      return a.chunkId < b.chunkId ? -1 : a.chunkId > b.chunkId ? 1 : 0; // 稳定序：同分不随遍历顺序变
    });

  const topK = config.get('per_path_top_k');
  const minCoverage = config.get('min_coverage');

  const shaped = ranked.slice(0, topK).map((e, i) => ({
    chunk_id: e.chunkId,
    rank: i + 1,
    matched: [...e.coreKeys].map((k) => coreByKey.get(k).text),
  }));

  // 守门人（tasks 3.7）。索引是从池建的，理论上不该有池外块；这里过一遍是为了让"事后过滤"
  // 那条路当场炸，而不是在某次池与索引不同步时安静地返回一条不该出现的块。
  if (typeof pool.only === 'function') pool.only(shaped, '词面路候选');

  let reason = null;
  if (coreByKey.size === 0) reason = 'no_core_terms';
  else if (cov.ratio < minCoverage) reason = 'low_coverage';
  else if (shaped.length === 0) reason = 'no_candidate';
  const passed = reason === null;

  // 慢：不是错，但要让调用方看见（M003 §6.2 的 `degraded:lexical` 触发条件之一）
  const slowMs = config.has('lexical_slow_ms') ? config.get('lexical_slow_ms') : 50;
  const durationMs = performance.now() - startedAt;
  if (durationMs > slowMs) {
    degrade(codes, 'lexical_slow', `${durationMs.toFixed(1)}ms > ${slowMs}ms`);
    status = 'degraded';
  }

  const hits = passed ? shaped.map((h) => Object.freeze(h)) : EMPTY;
  const weak = passed ? EMPTY : shaped.map((h) => Object.freeze(h));

  return Object.freeze({
    status,
    codes,
    hits,
    weak,
    coverage: Object.freeze({
      ratio: cov.ratio,
      total: cov.total,
      matched: cov.matched,
      terms: Object.freeze(cov.terms),
      unmatched: Object.freeze(cov.unmatched),
    }),
    gate: Object.freeze({
      passed,
      reason,
      minCoverage,
      topTerms: Object.freeze([...topKeys].map((k) => coreByKey.get(k).text)),
    }),
    oov: Object.freeze([...oovByKey.values()].map((o) => Object.freeze({ ...o }))),
    index: Object.freeze({ chunks: idx.chunks, terms: idx.terms, postings: idx.postingCount, builtMs: idx.builtMs }),
    durationMs,
  });
}
