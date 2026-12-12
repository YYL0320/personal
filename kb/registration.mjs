// 登记参数：三维 + 病种 + 来源声明，以及路径白名单。
//
// authority 的五档是 M003 §3.6 定义的，摄入侧只负责「按这个词汇表收」——
// 所以常量集中在这里一处，且**故意不进数据库 CHECK**（design D2 / task 8.13）：
// 检索侧将来加一档（比如 expert_panel），进 CHECK 就意味着改 DDL、重建表，
// 把一个跨模块的词汇变更变成一次数据迁移。

import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, sep } from 'node:path';

export const AUTHORITIES = Object.freeze(['guideline', 'consensus', 'textbook', 'internal', 'popular']);
export const TIERS = Object.freeze(['base', 'supplement']);
export const ORIGINS = Object.freeze(['external', 'internal']);
export const SOURCE_KINDS = Object.freeze(['human', 'model']);

/** 权威度高低（只用于登记时的一致性校验，不做检索权重）。 */
const RANK = Object.freeze({ guideline: 5, consensus: 4, textbook: 3, internal: 2, popular: 1 });

export class RegistrationError extends Error {
  constructor(message, { code = 'invalid_registration', status = 400 } = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.retryable = false;
  }
}

/**
 * 校验并归一登记参数。缺项一律拒——「留半个文档记录」比拒收更难收拾。
 */
export function validateRegistration(body) {
  if (!body || typeof body !== 'object') throw new RegistrationError('body 必须是 JSON 对象');

  const pick = (k) => (typeof body[k] === 'string' ? body[k].trim() : '');
  const tier = pick('tier');
  const origin = pick('origin');
  const authority = pick('authority');
  const source_kind = pick('source_kind');

  if (!TIERS.includes(tier)) throw new RegistrationError(`tier 必须是 ${TIERS.join(' / ')}`, { code: 'bad_tier' });
  if (!ORIGINS.includes(origin)) {
    throw new RegistrationError(`origin 必须是 ${ORIGINS.join(' / ')}`, { code: 'bad_origin' });
  }
  if (!AUTHORITIES.includes(authority)) {
    throw new RegistrationError(`authority 必须是 ${AUTHORITIES.join(' / ')}`, { code: 'bad_authority' });
  }
  if (!SOURCE_KINDS.includes(source_kind)) {
    throw new RegistrationError('source_kind 必填，且只能是 human / model', { code: 'bad_source_kind' });
  }
  if (tier === 'base' && RANK[authority] < RANK.internal) {
    // base 是「可以当依据」的那一档，科普只能当线索
    throw new RegistrationError('tier=base 不能配 authority=popular', { code: 'inconsistent_tier_authority' });
  }

  const conditions = Array.isArray(body.conditions)
    ? body.conditions.filter((c) => typeof c === 'string' && c.trim()).map((c) => c.trim())
    : null;
  if (!conditions || conditions.length === 0) {
    throw new RegistrationError('conditions 必填，且至少一个病种', { code: 'missing_conditions' });
  }

  const as_new_version_of =
    typeof body.as_new_version_of === 'string' && body.as_new_version_of.trim()
      ? body.as_new_version_of.trim()
      : null;

  return { path: pick('path'), tier, origin, authority, conditions, source_kind, as_new_version_of };
}

/**
 * 路径白名单：realpath 之后再比，大小写归一，前缀必须落在分隔符边界上。
 *
 * 这是唯一一个「让 HTTP 请求读本地文件」的入口，不校验等于把服务器变成
 * 任意文件读取器。UNC 直接拒——`\\server\share` 的 realpath 在 Windows 上
 * 可能解析成网络路径，白名单语义就不再是「这台机器上的这个目录」。
 */
export function resolveSourcePath(input, whitelist) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new RegistrationError('path 必填', { code: 'missing_path' });
  }
  const raw = input.trim();
  if (raw.startsWith('\\\\') || raw.startsWith('//')) {
    throw new RegistrationError('不接受 UNC 路径', { code: 'unc_rejected', status: 403 });
  }
  if (!isAbsolute(raw)) {
    throw new RegistrationError('path 必须是绝对路径', { code: 'not_absolute' });
  }
  let real;
  try {
    real = realpathSync(raw);
  } catch {
    throw new RegistrationError('路径不存在或不可读', { code: 'path_not_found', status: 404 });
  }
  let st;
  try {
    st = statSync(real);
  } catch {
    throw new RegistrationError('路径不可读', { code: 'path_unreadable', status: 404 });
  }
  if (!st.isFile()) throw new RegistrationError('路径不是文件', { code: 'not_a_file' });

  const low = real.toLowerCase();
  for (const dir of whitelist) {
    let rd;
    try {
      rd = realpathSync(dir).toLowerCase();
    } catch {
      continue;
    }
    if (low === rd || low.startsWith(rd.endsWith(sep) ? rd : rd + sep)) {
      return { path: real, size: st.size };
    }
  }
  throw new RegistrationError('路径不在白名单目录内', { code: 'path_not_allowed', status: 403 });
}

/** 后缀 → 归一方式。其余格式这轮不支持（M002 只承诺 md / html）。 */
export function kindOf(path) {
  const p = path.toLowerCase();
  if (p.endsWith('.html') || p.endsWith('.htm')) return 'html';
  if (p.endsWith('.md') || p.endsWith('.markdown')) return 'md';
  throw new RegistrationError('只支持 .md / .markdown / .html / .htm', { code: 'bad_extension' });
}
