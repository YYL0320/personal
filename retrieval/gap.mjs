// 缺口日志与 OOV 记录（tasks 8.3–8.4，design D13）
//
// 契约：两个文件、两种用途。
//   gap-log.jsonl 只在三种空结果时写，回答"材料缺什么"，带 weak_candidates；
//   oov-log.jsonl 每次查询都写（chitchat 除外），回答"词典缺什么"。
// 写在一起会让补词的人和补材料的人看到同一堆记录，然后互相顶替（M003 §6.1 故障 4）。
//
// 一条硬纪律：**两个日志都不许出现患者原话、患者 id、会话原话**。
// 日志会被人拿去当运营数据看，出现一个"我天天吃咸菜"就是一次出域。
// 所以这里只收已经脱敏过的东西：`query_terms` 是改写后的词、`session_id` 是匿名标识，
// `raw`/患者字段在写入前就被外面挡掉（这一层再兜一层，双保险）。

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** 只写这三种空。`answer`/`clue` 不是缺口，不该落 gap_log。 */
const GAP_VERDICTS = new Set(['no_hit', 'below_floor', 'unavailable']);

/** 会被当成"原话泄露"的键名，任何一层都不许落进日志。 */
const FORBIDDEN_KEYS = /^(raw|text|原话|patient|user_id|openid|unionid|phone|mobile|name|姓名|手机|身份证)$/i;

/**
 * 一层兜底的脱敏：把对象里长得像原话/患者标识的键剥掉。
 * 调用方应该已经过滤过了，这一层是"写日志的人可能忘了"的保险，不是主防线。
 */
function scrub(input) {
  if (input == null || typeof input !== 'object') return input;
  if (Array.isArray(input)) return input.map(scrub);
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (FORBIDDEN_KEYS.test(k)) continue;
    if (k === 'oov_terms') continue; // OOV 是 oov_log 的职责，gap_log 一律不承载（D13）
    out[k] = typeof v === 'object' && v !== null ? scrub(v) : v;
  }
  return out;
}

function openLog(dir, filename) {
  mkdirSync(dir, { recursive: true });
  return join(dir, filename);
}

function appendLine(file, obj) {
  appendFileSync(file, `${JSON.stringify(scrub(obj))}\n`, 'utf8');
}

/**
 * 写一条缺口记录。只在 `no_hit` / `below_floor` / `unavailable` 三种空时调用；
 * `below_floor` 必须带 `weak_candidates[]`，`unavailable` 只写降级记录。
 *
 * @param {object} entry
 * @param {string} entry.verdict 必须是三种空之一
 * @param {string[]} entry.query_terms 改写后的词（已脱敏）
 * @param {string[]} [entry.condition]
 * @param {string} [entry.intent]
 * @param {object} [entry.path_status]
 * @param {string} [entry.session_id]
 * @param {object[]} [entry.weak_candidates] below_floor 时必填
 * @param {string} [entry.dir] 日志目录，默认 data/
 * @returns {{ verdict: string, at: string, bytes: number }} 落盘信息（`at` 是时间，只给观测用，不参与任何哈希/快照）
 */
export function writeGap({
  verdict,
  query_terms = [],
  condition = [],
  intent = null,
  path_status = null,
  session_id = null,
  weak_candidates = null,
  dir = 'data',
  now = new Date(),
} = {}) {
  if (!GAP_VERDICTS.has(verdict)) {
    throw new Error(`writeGap 只收三种空（no_hit/below_floor/unavailable），收到 ${verdict}`);
  }
  if (verdict === 'below_floor' && !Array.isArray(weak_candidates)) {
    throw new Error('below_floor 必须带 weak_candidates[]——它是补材料的罗盘，缺了这条日志没用');
  }

  const record = {
    ts: now.toISOString(),
    verdict,
    query_terms,
    condition,
    intent,
    path_status,
    session_id,
  };
  if (verdict === 'below_floor') record.weak_candidates = weak_candidates;

  const file = openLog(dir, 'gap-log.jsonl');
  const before = record;
  appendLine(file, record);
  return { verdict, at: record.ts, bytes: JSON.stringify(scrub(before)).length };
}

/**
 * 写一条 OOV 记录。每次查询一条（有无命中都写，`chitchat` 除外）。
 * `oov_terms` 是"词典该补什么"的唯一入口，最该留的样本恰恰是"有命中但含生词"的查询。
 *
 * @param {object} entry
 * @param {string[]} entry.oov_terms 未登录词（无命中也写空数组？不——无 OOV 时调用方不该调它）
 * @param {string[]} [entry.query_terms]
 * @param {string[]} [entry.condition]
 * @param {string} [entry.intent]
 * @param {string} [entry.session_id]
 * @param {string} [entry.dir]
 */
export function writeOov({
  oov_terms,
  query_terms = [],
  condition = [],
  intent = null,
  session_id = null,
  dir = 'data',
  now = new Date(),
} = {}) {
  if (!Array.isArray(oov_terms) || oov_terms.length === 0) {
    // 没有 OOV 就不该写。调用方在"有 OOV 才调"，这里挡"空写"。
    throw new Error('writeOov 只在有 oov_terms 时调用——没有生词就没有补词典的信号');
  }

  const record = {
    ts: now.toISOString(),
    oov_terms,
    query_terms,
    condition,
    intent,
    session_id,
  };

  const file = openLog(dir, 'oov-log.jsonl');
  appendLine(file, record);
  return { count: oov_terms.length, at: record.ts, bytes: JSON.stringify(scrub(record)).length };
}

/** 导出给单测做断言用：确认两个日志文件确实分开。 */
export const GAP_FILE = 'gap-log.jsonl';
export const OOV_FILE = 'oov-log.jsonl';
export { GAP_VERDICTS };
