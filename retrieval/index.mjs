// 检索层入口（tasks 3.1 / 9.1）
//
// 十一块各管一段，import 关系只有一条方向：index → {pool, query, lexicon, config}
// → {lexical, semantic, fuse, verdict, cite, health, gap}。
// 谁都不许反向 import index，否则单测一定得整棵树一起起。
//
// `query()` 是唯一的对外入口，按 ADR 0003 固定成 async generator，分两批 yield：
// 第一批只含词面融合结果 + `verdict_partial=true`，第二批含语义增量 + 最终 `verdict`。
// 第二批只许追加与重排、不许撤回（以 `chunk_id` 为锚点保证集合只增不减）。
// 等不等第二批由调用方按 `intent` 决定，检索不替 harness 决定。
// `intent=chitchat` 直接短路：yield 一个 `{verdict:'none', skipped:'chitchat'}` 标记批，
// 不建池、不调 provider、不写 gap_log。
//
// 池必须由上层建好复用（`opts.pool`）：倒排索引按池做 WeakMap 缓存，每次查询新建池
// 会让缓存永不命中、索引每查询重建一遍，20ms 首屏预算当场作废。缺 pool 又缺 db 时报错。

import { getLexicon } from './lexicon.mjs';
import { getConfig } from './config.mjs';
import { normalizeQuery } from './query.mjs';
import { buildPool, poolFromDb } from './pool.mjs';
import { lexicalSearch } from './lexical.mjs';
import { semanticSearch } from './semantic.mjs';
import { assemble } from './fuse.mjs';
import { verdictOf } from './verdict.mjs';
import { verdictCap } from './health.mjs';
import { writeGap, writeOov } from './gap.mjs';

export { getLexicon, loadLexicon, DEFAULT_DIR as LEXICON_DIR, CATEGORIES } from './lexicon.mjs';
export { getConfig, loadConfig, DEFAULT_CONFIG_PATH } from './config.mjs';
export { normalizeQuery, coreTerms, INTENTS, SOURCES } from './query.mjs';
export { buildPool, poolFromDb, indexSnapshot } from './pool.mjs';

export * as lexical from './lexical.mjs';
export * as semantic from './semantic.mjs';
export * as fuse from './fuse.mjs';
export * as verdict from './verdict.mjs';
export { resolve, quote, check, createCiter, STATUSES as CITE_STATUSES } from './cite.mjs';
export * as cite from './cite.mjs';
export * as health from './health.mjs';
export * as gap from './gap.mjs';

/** 十一块。3.1 的验收拿它数文件，别在测试里另抄一份名单。 */
export const MODULES = Object.freeze([
  'index',
  'pool',
  'query',
  'lexicon',
  'lexical',
  'semantic',
  'fuse',
  'verdict',
  'cite',
  'health',
  'gap',
]);

/** 语义路的 gate 形状：只有 status===ok 且 aboveFloor>0 才算"过了门槛"。 */
function semanticGate(sem) {
  return { passed: sem.status === 'ok' && sem.aboveFloor > 0 };
}

/**
 * 检索入口。两批 yield（ADR 0003）：
 *   第一批只含词面融合结果 + `verdict_partial=true`（≤20ms）
 *   第二批含语义增量 + 最终 `verdict`（≤175ms），只许追加与重排，不许撤回
 *
 * 等不等由调用方按 `intent` 决定，检索不替 harness 决定（ADR 0003 决策第 3 条）。
 * `intent=chitchat` 直接短路：yield 一个 `{verdict:'none', skipped:'chitchat'}` 标记批，
 * 不建池、不调 provider、不写日志（spec「chitchat 不检索」）。
 *
 * @param {object} input 查询包（原话 + terms + condition + intent），交给 `normalizeQuery`
 * @param {object} [opts]
 * @param {object} [opts.pool] 已建好的池；缺省时用 `db` 从库里建
 * @param {object} [opts.db] kb.sqlite 的 open handle（建池用，见 `poolFromDb`）
 * @param {string} [opts.dataDir] 基底校验目录，默认 'data'
 * @param {object} [opts.lexicon] 词典，默认 `getLexicon()`
 * @param {object} [opts.config] 配置，默认 `getConfig()`
 * @param {object} [opts.semanticClient] 语义路客户端（含 model/dim），测试打桩用
 * @param {object} [opts.semanticModel] 语义模型名（覆盖客户端默认）
 * @param {object} [opts.semanticDim] 向量维度（覆盖客户端默认）
 * @param {string} [opts.sessionId] 匿名会话标识，只进 gap_log/oov_log，不进返回体
 * @param {string} [opts.logDir] 日志目录，默认 'data'
 * @yields {object} 第一批 / 第二批 / chitchat 标记批
 */
export async function* query(input, opts = {}) {
  const lexicon = opts.lexicon ?? getLexicon();
  const config = opts.config ?? getConfig();

  const normalized = normalizeQuery(input, { lexicon });

  // ── chitchat 短路（spec「chitchat 不检索」）──────────────────────────────
  if (normalized.intent === 'chitchat') {
    yield Object.freeze({
      verdict: 'none',
      skipped: 'chitchat',
      verdict_partial: false,
      index_snapshot: null,
      results: Object.freeze([]),
      path_status: Object.freeze({ lexical: { status: 'off' }, semantic: { status: 'off' } }),
      codes: Object.freeze([{ code: 'chitchat_skipped', detail: null }]),
    });
    return;
  }

  // ── 建池（chitchat 之后才建：跳过的查询不碰库）──────────────────────────
  // 池由上层建好复用（M003 §2.3「过滤发生在打分之前」是一次性动作，索引按池缓存，
  // 每次查询新建池会让倒排每查询重建一遍，首屏预算作废）。缺 pool 又缺 db 时，
  // 这里必须点明，而不是让 poolFromDb 对 undefined handle 抛一个看不懂的 TypeError。
  if (!opts.pool && !opts.db) {
    throw new Error('检索需要检索池：传入 pool（复用单例）或 db（kb.sqlite open handle）之一');
  }

  const pool =
    opts.pool ??
    poolFromDb(opts.db, {
      condition: normalized.condition,
      dataDir: opts.dataDir ?? 'data',
      lexiconVersion: lexicon.version,
    });

  // ── 词面路（同步，第一批的原料）────────────────────────────────────────
  const lexical = lexicalSearch(normalized, pool, { lexicon, config });

  const lexicalOnly = assemble({ lexicalHits: lexical.hits, semanticHits: [], pool, config });

  const cap = verdictCap({
    lexical: { status: lexical.status },
    semantic: { status: 'unknown' },
    lexiconOk: !!lexicon.version,
    config,
  });

  const partialVerdict = verdictOf({
    lexical: { status: lexical.status },
    semantic: { status: 'unknown' },
    results: lexicalOnly.results,
    gates: { lexical: lexical.gate, semantic: { passed: false } },
    verdictCap: cap,
  });

  // ── 第一批：词面结果，verdict_partial=true ─────────────────────────────
  yield Object.freeze({
    verdict: partialVerdict.verdict,
    reason: partialVerdict.reason,
    verdict_partial: true,
    index_snapshot: pool.snapshot,
    results: Object.freeze([...lexicalOnly.results]),
    path_status: Object.freeze({
      lexical: { status: lexical.status, coverage: lexical.coverage.ratio },
      semantic: { status: 'pending' },
    }),
    codes: Object.freeze([...lexical.codes, ...lexicalOnly.codes]),
  });

  // ── 语义路（异步，第二批的增量）────────────────────────────────────────
  const semantic = await semanticSearch(normalized, pool, {
    config,
    lexicon,
    client: opts.semanticClient,
    model: opts.semanticModel,
    dim: opts.semanticDim,
  });

  const full = assemble({ lexicalHits: lexical.hits, semanticHits: semantic.hits, pool, config });

  const fullCap = verdictCap({
    lexical: { status: lexical.status },
    semantic: { status: semantic.status },
    lexiconOk: !!lexicon.version,
    config,
  });

  const finalVerdict = verdictOf({
    lexical: { status: lexical.status },
    semantic: { status: semantic.status },
    results: full.results,
    gates: { lexical: lexical.gate, semantic: semanticGate(semantic) },
    verdictCap: fullCap,
  });

  // ── 日志（三种空落 gap_log；有 OOV 落 oov_log）────────────────────────
  const terms = normalized.terms.map((t) => t.term);
  if (['no_hit', 'below_floor', 'unavailable'].includes(finalVerdict.verdict)) {
    writeGap({
      verdict: finalVerdict.verdict,
      query_terms: terms,
      condition: normalized.condition,
      intent: normalized.intent,
      session_id: opts.sessionId ?? null,
      path_status: { lexical: { status: lexical.status }, semantic: { status: semantic.status } },
      weak_candidates: finalVerdict.verdict === 'below_floor' ? lexical.weak.map((w) => ({ chunk_id: w.chunk_id })) : null,
      dir: opts.logDir ?? 'data',
    });
  }
  if (lexical.oov.length > 0) {
    writeOov({
      oov_terms: lexical.oov.map((o) => o.text),
      query_terms: terms,
      condition: normalized.condition,
      intent: normalized.intent,
      session_id: opts.sessionId ?? null,
      dir: opts.logDir ?? 'data',
    });
  }

  // ── 第二批：语义增量 + 最终 verdict ─────────────────────────────────────
  yield Object.freeze({
    verdict: finalVerdict.verdict,
    reason: finalVerdict.reason,
    verdict_partial: false,
    index_snapshot: pool.snapshot,
    results: Object.freeze([...full.results]),
    path_status: Object.freeze({
      lexical: { status: lexical.status, coverage: lexical.coverage.ratio },
      semantic: {
        status: semantic.status,
        aboveFloor: semantic.aboveFloor,
        request: semantic.request, // 只含 {kind, chars}，不含文本
      },
    }),
    codes: Object.freeze([...lexical.codes, ...semantic.codes, ...full.codes]),
  });
}
