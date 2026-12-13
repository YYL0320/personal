// 引用解析器（tasks 10.1–10.3，design D12）。
//
// 三个方法，各管一件事：
//   resolve(result_id)         → 解到 chunk_id / section_id / char_span / basis_hash / title_path
//   quote(result_id, span)     → 从块文本按 span 截出 quote_text（系统截，不由模型填）
//   check(result_id)           → 重比基底，出 verified / stale / broken
//
// 三条硬边界（D12 + M003 §8）：
//   1. resolve 找不到就返回失败，**不许给"最相近的一条"**——编一个相似 id 等于编引用。
//   2. quote 只从块文本截，**不接受模型生成的引文**。`quote_text` 是块文本子串（去空白仍逐字）。
//   3. check 只比基底（basis_hash 与当前基底是否一致），不做 NLI、不做 answer_span 语义匹配。
//
// `result_id` 是本次查询的局部 id，只在检索进程内有效（§8.4「落库必须换成 chunk_id」）。
// 所以这三个方法都需要一份"result_id → 结果条目"的映射。设计成两类入口：
//   - 纯函数：`resolve` / `quote` / `check` 显式收 `ctx`（含 `results` 与 `dataDir`），无状态可测。
//   - 工厂：`createCiter(results, {dataDir})` 闭包持有这份映射，返回绑定的三件套，
//     检索入口把一次查询的结果交给它，harness 侧只调 `citer.resolve(id)` 这种单参形态。

import { verifyBasis } from '../kb/basis.mjs';

/** 三态，字面量写死。`partial`/`bound` 是会话层校验才有的，检索侧不产出。 */
export const STATUSES = Object.freeze(['verified', 'stale', 'broken']);

// ------------------------------------------------------------------ 小工具

function stripSpace(s) {
  return String(s ?? '').replace(/\s+/g, '');
}

/** 按 result_id 找结果条目。找不到返回 null，绝不"就近取一条"。 */
function findResult(results, result_id) {
  if (!Array.isArray(results)) return null;
  return results.find((r) => r?.result_id === result_id) ?? null;
}

/**
 * 从结果条目还原出"够 verifyBasis 用"的块形参。
 * 结果条目带 doc_id / doc_version / char_span（=span）/ basis_hash，正好是基底的键。
 */
function asBlock(result) {
  return {
    doc_id: result.doc_id,
    doc_version: result.doc_version,
    span: result.char_span,
    basis_hash: result.basis_hash,
  };
}

// ------------------------------------------------------------------ 1. resolve（10.1）

/**
 * 把 `result_id` 解到回指字段（M003 §8.4 的四层回指里的两层 + 基底 + 出处）。
 *
 * 失败返回 `{ok:false, reason}`，**不给最相近的一条**——spec「解析不到就报失败」。
 *
 * @param {string} result_id
 * @param {{ results?: object[] }} ctx 结果集（`assemble().results`）
 * @returns {{ok:true, chunk_id, section_id, char_span, basis_hash, title_path} | {ok:false, reason}}
 */
export function resolve(result_id, { results = [] } = {}) {
  const r = findResult(results, result_id);
  if (!r) {
    return { ok: false, reason: `result_id 不在本次结果集里：${result_id}` };
  }
  return {
    ok: true,
    chunk_id: r.chunk_id,
    section_id: r.section_id,
    char_span: r.char_span,
    basis_hash: r.basis_hash,
    title_path: r.title_path,
  };
}

// ------------------------------------------------------------------ 2. quote（10.1）

/**
 * 从块文本按 span 截引文。`quote_text` 由系统截，不由模型填（§8.4）。
 *
 * `span` 是块文本内的字符区间 `{start, end}`。截完验一次"去空白后仍是块文本子串"：
 * 这一验就是三级校验里的"逐字"级（§8.5 第 3 级），把"引文被拼接/改写"挡在检索侧。
 *
 * @param {string} result_id
 * @param {{start:number, end:number}} span 块文本内区间
 * @param {{ results?: object[] }} ctx
 * @returns {{ok:true, quote_text:string, char_span:{start,end}} | {ok:false, reason}}
 */
export function quote(result_id, span, { results = [] } = {}) {
  const r = findResult(results, result_id);
  if (!r) {
    return { ok: false, reason: `result_id 不在本次结果集里：${result_id}` };
  }
  if (!span || !Number.isFinite(span.start) || !Number.isFinite(span.end)) {
    return { ok: false, reason: 'answer_span 必须是 {start, end} 数值区间' };
  }
  if (span.start < 0 || span.end > r.text.length || span.start >= span.end) {
    return { ok: false, reason: `answer_span ${span.start}..${span.end} 越出块文本 ${r.text.length} 字` };
  }

  const quote_text = r.text.slice(span.start, span.end);

  // 逐字级校验：去空白后仍是块文本子串。这里 span 直接来自块文本，本该恒成立；
  // 验一遍是为了把"调用方传了个别的文本的 span"当场拦下，而不是让它流到下游。
  if (!stripSpace(r.text).includes(stripSpace(quote_text))) {
    return { ok: false, reason: 'quote_text 去空白后不是块文本子串' };
  }

  return { ok: true, quote_text, char_span: { start: span.start, end: span.end } };
}

// ------------------------------------------------------------------ 3. check（10.1 / 10.3）

/**
 * 重比基底，出三态（§8.3 / §8.5 第 2 级）。
 *
 *   `verified`  基底在且 hash 一致
 *   `stale`     基底在但 hash 不一致（材料换版）
 *   `broken`    基底缺失 / 没有 basis_hash / span 越界（结构坏，等于来源下线）
 *
 * 这里**只比基底**：D12 明确不做 NLI、不做 answer_span 语义匹配。`verified` 的含义是
 * "这条引文确实出自这段原文"，不是"这句话被文献支持"（§8.5）。
 *
 * @param {string} result_id
 * @param {{ results?: object[], dataDir?: string|null }} ctx
 * @returns {{ok:true, status:'verified'|'stale'|'broken', basis_hash:string} | {ok:false, reason}}
 */
export function check(result_id, { results = [], dataDir = null } = {}) {
  const r = findResult(results, result_id);
  if (!r) {
    return { ok: false, reason: `result_id 不在本次结果集里：${result_id}` };
  }

  const block = asBlock(r);

  if (!block.basis_hash) {
    return { ok: true, status: 'broken', reason: 'missing_basis_hash', basis_hash: null };
  }
  if (!dataDir) {
    // 没给 dataDir 就比不了基底——这是调用方的配置问题，不是引用坏了。
    return { ok: false, reason: 'check 需要 dataDir 才能重比基底' };
  }

  const basis = verifyBasis(dataDir, block);

  if (basis.ok) return { ok: true, status: 'verified', reason: null, basis_hash: block.basis_hash };

  if (basis.reason === 'basis_changed') {
    return { ok: true, status: 'stale', reason: 'basis_changed', basis_hash: block.basis_hash };
  }
  // basis_missing / missing_basis_hash / span_out_of_range → 结构坏，来源等于下线
  return { ok: true, status: 'broken', reason: basis.reason, basis_hash: block.basis_hash };
}

// ------------------------------------------------------------------ 工厂（绑定一次查询）

/**
 * 绑定一次查询的结果集，返回三件套。`result_id` 只在本次查询有效，闭包把它锁死：
 * 换一批结果就得换一个 citer，不存在"拿上一批的结果解这一批的引用"。
 *
 * @param {object[]} results `assemble().results`
 * @param {{ dataDir?: string|null }} [opts]
 * @returns {{resolve, quote, check}}
 */
export function createCiter(results, { dataDir = null } = {}) {
  const ctx = { results, dataDir };
  return {
    resolve: (result_id) => resolve(result_id, ctx),
    quote: (result_id, span) => quote(result_id, span, ctx),
    check: (result_id) => check(result_id, ctx),
  };
}
