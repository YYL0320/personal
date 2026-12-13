// 查询包校验与改写（tasks 3.3 / 3.4）
//
// 两条边界写在最前面，因为它们是这一层存在的理由：
//   1. 只收查询包，不收患者原话字符串。收字符串就意味着这一层开始做解析，解析一旦进来，
//      "改写"会慢慢长成"重新理解问题"，而 M003 §2.2 明确只允许三件事。
//   2. 缺项一律走退化并留痕，不许补默认值。补默认值的坏处不是"多一个字段"，
//      是"事后没人知道这次检索其实缺了东西"。

import { getLexicon } from './lexicon.mjs';

export const INTENTS = Object.freeze(['risk', 'howto', 'dose', 'symptom', 'chitchat']);

export const SOURCES = Object.freeze(['raw', 'lexicon', 'synonym', 'context']);

/**
 * 覆盖率分母只算这三种。`synonym` 排除在外：同义扩展只用来召回，不用来判"像不像"——
 * 让它进分母，等于允许"靠一堆扩展词把覆盖率堆上去"（M003 §3.2）。
 * 注意 `lexicon` 与 `context` 要算进去：`口重 → 钠盐摄入` 是改名不是扩充，
 * 少了它分母就空了，覆盖率会变成 0/0。
 */
const CORE_SOURCES = new Set(['raw', 'lexicon', 'context']);

/** 指代消解的触发词。只认这些，不做模型判断。 */
const PRONOUNS = Object.freeze(['这个', '那个', '这种', '那种', '这些', '那些', '它', '上面说的', '前面说的']);

/** 患者标识字段一律不许进查询包。查询包是检索的输入，不是会话的输入。 */
const PATIENT_FIELD = /^(?:patient|user|session|profile|portrait|name|phone|mobile|idcard|openid|unionid|member|患者|姓名|手机|身份证|档案)/i;
const PATIENT_FIELD_EXACT = new Set(['id', 'sid', 'pid', 'uid']);

/** 一个"词"的长度上限。超过它、或含句子标点、或含虚词，就不用它做指代补全。 */
const MAX_TERM_CHARS = 12;
const SENTENCE_PUNCT = /[。！？?，,；;：:]/;
/**
 * 虚词表。长度和标点都拦不住"我天天吃咸菜要不要紧"这种没标点的原话（10 个字），
 * 而真正的医学词几乎不含虚词。词典里已有的写法直接放行，不受这条约束。
 */
const FUNCTION_WORD = /[我你他她它吗呢吧啊呀的了着过把被就都也还又很太要不要能会这个些]/;

function degrade(list, code, detail) {
  list.push(detail ? { code, detail } : { code });
}

function readTermList(input, degraded, assumed) {
  const out = [];

  if (!Array.isArray(input)) {
    degrade(degraded, input == null ? 'terms_missing' : 'terms_invalid');
    return out;
  }
  if (input.length === 0) {
    degrade(degraded, 'terms_empty');
    return out;
  }

  for (const item of input) {
    let term = null;
    let source = null;

    if (typeof item === 'string') {
      term = item;
      source = 'raw';
      // 不是静默补：写进 assumed，日志里能看见"这条 source 是我们补的"
      assumed.push({ field: 'terms.source', detail: `"${item}" 未标 source，按 raw 处理` });
    } else if (item && typeof item === 'object') {
      term = item.term;
      source = item.source;
      if (!SOURCES.includes(source)) {
        degrade(degraded, 'term_source_invalid', `"${term}" 的 source=${JSON.stringify(source)} 不在 ${SOURCES.join('/')}`);
        source = 'raw';
      }
    }

    if (typeof term !== 'string' || term.trim() === '') continue;
    out.push({ term: term.trim(), source });
  }

  if (out.length === 0) degrade(degraded, 'terms_empty');
  return out;
}

function readCondition(input, degraded) {
  if (input == null) {
    degrade(degraded, 'condition_missing');
    return [];
  }
  if (!Array.isArray(input)) {
    degrade(degraded, 'condition_invalid');
    return [];
  }
  const out = [];
  for (const c of input) {
    if (typeof c === 'string' && c.trim()) out.push(c.trim());
  }
  if (out.length === 0) degrade(degraded, 'condition_missing');
  return out;
}

function readIntent(input, degraded) {
  if (input == null) {
    degrade(degraded, 'intent_missing');
    return null;
  }
  if (!INTENTS.includes(input)) {
    degrade(degraded, 'intent_unknown', JSON.stringify(input));
    return null;
  }
  return input;
}

/**
 * 历史只留最近一轮的 `terms`。
 * 传原话进来一律丢弃，不从原话里推断指代——那会把"补全"变成"重新理解"。
 */
function readHistory(input, degraded, notes, lexicon) {
  if (input == null) return null;

  let turn = input;
  if (Array.isArray(input)) {
    if (input.length === 0) return null;
    turn = input[input.length - 1];
    notes.push({ code: 'history_trimmed', detail: `收到 ${input.length} 轮，只取最近一轮` });
  }

  const list = Array.isArray(turn) ? turn : turn?.prev_terms;
  if (!Array.isArray(list)) {
    degrade(degraded, 'history_invalid');
    return null;
  }

  const kept = [];
  const dropped = [];
  for (const item of list) {
    const text = typeof item === 'string' ? item : item?.term;
    if (typeof text !== 'string' || text.trim() === '') continue;
    const trimmed = text.trim();

    // 词典认得的一律放行；认不得的才按"像不像一句话"判（长度 / 标点 / 虚词）
    const suspicious =
      !lexicon.has(trimmed) &&
      (trimmed.length > MAX_TERM_CHARS || SENTENCE_PUNCT.test(trimmed) || FUNCTION_WORD.test(trimmed));

    if (suspicious) {
      dropped.push(trimmed);
      continue;
    }
    kept.push(trimmed);
  }
  if (dropped.length) {
    notes.push({ code: 'history_not_terms', detail: `丢弃疑似原话：${dropped.join('、')}` });
  }

  return kept.length ? { prev_terms: kept } : null;
}

/**
 * 校验 + 改写。纯函数：不读时钟、不碰网络、不看遍历顺序。
 *
 * @param {object} input 查询包
 * @param {{ lexicon?: object }} [opts]
 */
export function normalizeQuery(input, { lexicon = getLexicon() } = {}) {
  if (typeof input === 'string') {
    throw new TypeError('检索只接受查询包，不接受患者原话字符串（M003 §2.1）');
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('查询包必须是对象');
  }

  const degraded = [];
  const rejected = [];
  const assumed = [];
  const notes = [];

  for (const key of Object.keys(input)) {
    if (PATIENT_FIELD.test(key) || PATIENT_FIELD_EXACT.has(key.toLowerCase())) rejected.push(key);
  }

  // raw：缺了就没法切词，但也不抛——抛出去调用方会以为检索坏了（M003 §2.1 要求退化并说明）
  let raw = null;
  if (typeof input.raw === 'string' && input.raw.trim()) raw = input.raw.trim();
  else degrade(degraded, 'raw_missing');

  const incoming = readTermList(input.terms, degraded, assumed);
  const condition = readCondition(input.condition, degraded);
  const intent = readIntent(input.intent, degraded);
  const history = readHistory(input.history, degraded, notes, lexicon);

  /** @type {Map<string, {term: string, source: string, surface?: string}>} */
  const terms = new Map();

  const normalizeSurface = (surface) => {
    const hit = lexicon.lookup(surface);
    if (!hit || hit.canonical === surface) return { term: surface };
    return { term: hit.canonical, surface };
  };

  const addTerm = (rawTerm, source, { normalize = true, from = null } = {}) => {
    const normalized = normalize ? normalizeSurface(rawTerm) : { term: rawTerm };
    const { term, surface } = normalized;
    if (!term) return;
    if (terms.has(term)) return; // 先来的优先：入参 > 同义扩展 > 上下文

    const entry = { term, source };
    if (surface) entry.surface = surface;
    if (from) entry.from = from;
    terms.set(term, entry);
  };

  for (const { term, source } of incoming) {
    // 术语归一：命词典就用规范词，但 source 保留原意（raw 来的还是 raw）
    addTerm(term, source);
  }

  // 一跳同义：只对原话词与词典词做，且只做一跳。多跳会让"召回涨"和"跑偏涨"分不开。
  //
  // 扩展词**故意不再归一**。归一过一遍的话，"咸菜"会缩回"钠盐摄入"，和核心词撞成同一个，
  // 一条 synonym 都产不出来——扩展就成了空转。扩展的意义恰恰是"换个表面串再去碰一次材料"，
  // 所以它带着原始写法进池，且只用来召回：不进覆盖率分母（见 CORE_SOURCES）。
  //
  // 已经出现过的写法（本轮的核心词、或它们的原写法）不再扩回来：把"口重"扩成"口重"没有意义。
  const taken = new Set();
  for (const t of terms.values()) {
    taken.add(t.term.toLowerCase());
    if (t.surface) taken.add(t.surface.toLowerCase());
  }

  for (const item of [...terms.values()]) {
    if (item.source !== 'raw' && item.source !== 'lexicon') continue;
    for (const alias of lexicon.expand(item.term)) {
      const key = alias.toLowerCase();
      if (taken.has(key)) continue;
      addTerm(alias, 'synonym', { normalize: false, from: item.term });
      taken.add(key);
    }
  }

  // 一轮指代：有指代词且有上一轮 terms 才补；history 缺失时一条都不产生
  const wantsContext = typeof raw === 'string' && PRONOUNS.some((p) => raw.includes(p));
  if (wantsContext) {
    if (history?.prev_terms.length) {
      for (const prev of history.prev_terms) addTerm(prev, 'context');
    } else {
      notes.push({ code: 'context_unavailable', detail: '本轮含指代词，但没有可用的上一轮 terms' });
    }
  }

  const list = [...terms.values()];
  const bySource = { raw: 0, lexicon: 0, synonym: 0, context: 0 };
  for (const t of list) bySource[t.source] += 1;

  return {
    raw,
    terms: list,
    condition,
    intent,
    history,
    status: {
      degraded,
      rejected,
      assumed,
      notes,
      sources: bySource,
      /** 有退化就算 degraded，供 path_status / verdict_cap 用 */
      degradedEver: degraded.length > 0,
    },
  };
}

/** 覆盖率分母用的核心词。`synonym` 不在里面。 */
export function coreTerms(query) {
  return query.terms.filter((t) => CORE_SOURCES.has(t.source));
}
