// 配置加载（`config/`）：启动时一次读完、校验、只读。
//
// 三条硬规矩（`M004` / `M007` §3.2 铁律 2）：
//   1. runtime 代码里不出现病种字面量，病种只从 `config/conditions/*.json` 进来；
//   2. 缺文件、缺字段、版本对不上 → 启动就报错，不许带空槽跑（空槽等于把禁区交给模型自由发挥）；
//   3. 版本号 = 文件内容哈希（与 `config/lexicon` 同一套口径），改一个字就换版本。

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CONFIG_DIR = join(HERE, '..', 'config');

const VERSION_LEN = 12;
const hashOf = (text) => createHash('sha256').update(text, 'utf8').digest('hex').slice(0, VERSION_LEN);

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

function readJson(dir, rel, { required = true } = {}) {
  const path = join(dir, rel);
  if (!existsSync(path)) {
    if (!required) return null;
    throw new ConfigError(`config 缺失：${rel}（缺它就没有对应槽，不许带空槽启动）`);
  }
  const text = readFileSync(path, 'utf8');
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new ConfigError(`config 不是合法 JSON：${rel}（${e.message}）`);
  }
  return { raw, version: hashOf(text), path };
}

const need = (obj, fields, rel) => {
  for (const f of fields) {
    const v = obj?.[f];
    if (v == null || v === '' || (Array.isArray(v) && v.length === 0)) {
      throw new ConfigError(`config 缺字段：${rel} → ${f}`);
    }
  }
};

function loadPersona(dir) {
  const got = readJson(dir, 'persona.json');
  need(got.raw, ['name', 'role', 'address', 'style'], 'persona.json');
  return { ...got.raw, version: got.version };
}

function loadGuardrails(dir) {
  const got = readJson(dir, 'guardrails.json');
  need(got.raw, ['forbidden', 'fallback'], 'guardrails.json');
  need(got.raw.fallback, ['dose', 'diagnosis', 'ungrounded', 'tool_error'], 'guardrails.json → fallback');
  return { ...got.raw, version: got.version };
}

/** 列出所有登记的病种（不读内容，只看文件名）。 */
export function listConditions(dir = DEFAULT_CONFIG_DIR) {
  const cdir = join(dir, 'conditions');
  if (!existsSync(cdir)) throw new ConfigError('config 缺失：conditions/（一个病种都没有，没法开随访）');
  return readdirSync(cdir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.replace(/\.json$/, ''));
}

/**
 * `ask_sequence` 对象化（`M009` §4.3）：字符串视为只给 `question` 的简写。
 * 只有 `question` 必填；其余字段缺失就不渲染。类型不对直接 `ConfigError`，不带空槽启动。
 */
function normalizeAskSequence(raw, rel) {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new ConfigError(`config 字段类型不对：${rel} → ask_sequence 必须是数组`);
  const list = (v, field, i) => {
    if (v == null) return undefined;
    if (!Array.isArray(v)) throw new ConfigError(`config 字段类型不对：${rel} → ask_sequence[${i}].${field} 必须是数组`);
    return v.map((x) => String(x).trim()).filter(Boolean);
  };
  return raw.map((item, i) => {
    if (typeof item === 'string') {
      const question = item.trim();
      if (!question) throw new ConfigError(`config 缺字段：${rel} → ask_sequence[${i}]`);
      return { id: String(i + 1), question };
    }
    if (!item || typeof item !== 'object') {
      throw new ConfigError(`config 字段类型不对：${rel} → ask_sequence[${i}] 必须是字符串或对象`);
    }
    const question = String(item.question ?? '').trim();
    if (!question) throw new ConfigError(`config 缺字段：${rel} → ask_sequence[${i}].question`);
    const stop = item.stop_after;
    if (stop != null && (!Number.isInteger(stop) || stop <= 0)) {
      throw new ConfigError(`config 字段类型不对：${rel} → ask_sequence[${i}].stop_after 必须是正整数`);
    }
    return {
      id: String(item.id ?? i + 1),
      question,
      goal: item.goal == null ? undefined : String(item.goal),
      constraints: list(item.constraints, 'constraints', i),
      allowed: list(item.allowed, 'allowed', i),
      success: item.success == null ? undefined : String(item.success),
      stop_after: stop ?? undefined,
    };
  });
}

function loadCondition(dir, code) {
  const codes = listConditions(dir);
  let target = code;
  if (!target) {
    const primaries = codes.filter((c) => readJson(dir, join('conditions', `${c}.json`)).raw?.is_primary);
    if (primaries.length !== 1) {
      throw new ConfigError(`config 里 is_primary 必须恰好一个，实际 ${primaries.length} 个`);
    }
    target = primaries[0];
  }
  const rel = join('conditions', `${target}.json`);
  const got = readJson(dir, rel);
  need(got.raw, ['code', 'display', 'cadence', 'thresholds'], rel);
  return {
    ...got.raw,
    ask_sequence: normalizeAskSequence(got.raw.ask_sequence, rel),
    version: got.version,
    file: rel,
  };
}

/**
 * 一次读完。缺东西直接抛 `ConfigError`。
 * @param {{dir?:string, condition?:string}} [opts]
 * @returns {{persona:object, guardrails:object, condition:object, conditions:string[],
 *            dir:string, version:string}}
 */
export function loadConfig(opts = {}) {
  const dir = opts.dir ?? DEFAULT_CONFIG_DIR;
  if (!existsSync(dir)) throw new ConfigError(`config 目录不存在：${dir}`);

  const persona = loadPersona(dir);
  const guardrails = loadGuardrails(dir);
  const conditions = listConditions(dir);
  const condition = loadCondition(dir, opts.condition);

  // 配置整体版本：三个文件的版本拼起来再哈希，任何一个变了都换版本
  const version = hashOf([persona.version, guardrails.version, condition.version].join('|'));
  return { persona, guardrails, condition, conditions, dir, version };
}
