// 检索配置加载器（tasks 3.2，design D10）
//
// 为什么每项都要 `calibrated`：M003 §3.7 说"先跑通可以，但必须标未校准"。写进注释等于没写，
// 只有做成机器可读的字段，verdict_cap 才有输入（D9）。所以这里的规则是硬的：
//   缺 `calibrated` → 抛错，不取默认值。默认值一旦能被取，就没人会补这个字段。

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CONFIG_PATH = join(HERE, 'config.json');

const ENV_PREFIX = 'RETRIEVAL_';

/** 数值项按数字读，字符串项（privacy）原样。不做类型猜测：声明类型由 JSON 里的值决定。 */
function coerce(raw, template) {
  if (typeof template === 'number') {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error(`环境变量 ${raw} 不是数字（该项应为 number）`);
    return n;
  }
  if (typeof template === 'boolean') {
    if (raw === 'true' || raw === '1') return true;
    if (raw === 'false' || raw === '0') return false;
    throw new Error(`环境变量 ${raw} 不是布尔（应为 true/false）`);
  }
  return raw;
}

/**
 * @param {{ file?: string, env?: NodeJS.ProcessEnv }} [opts]
 */
export function loadConfig({ file = DEFAULT_CONFIG_PATH, env = process.env } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`检索配置读不出或不是合法 JSON（${file}）：${err.message}`);
  }

  const declared = parsed?.items;
  if (!declared || typeof declared !== 'object' || Array.isArray(declared)) {
    throw new Error(`检索配置缺 items（${file}）`);
  }

  const items = new Map();

  for (const [key, item] of Object.entries(declared)) {
    if (!item || typeof item !== 'object') {
      throw new Error(`配置项 ${key} 必须是对象（{ value, calibrated, basis }）`);
    }
    if (typeof item.calibrated !== 'boolean') {
      throw new Error(
        `配置项 ${key} 缺 calibrated（true/false）。不许取默认值：未标注的值会被当成已校准用出去`,
      );
    }
    if (!('value' in item)) {
      throw new Error(`配置项 ${key} 缺 value`);
    }

    const entry = {
      key,
      value: item.value,
      calibrated: item.calibrated,
      basis: item.basis ?? null,
      source: 'file',
    };

    const envName = `${ENV_PREFIX}${key.toUpperCase()}`;
    if (env[envName] != null && env[envName] !== '') {
      entry.value = coerce(env[envName], item.value);
      entry.source = 'env';
      // calibrated 不从环境变量改：覆盖一个值不等于把它校准了
    }

    items.set(key, Object.freeze(entry));
  }

  const config = {
    path: file,
    has: (key) => items.has(key),
    /** 取一项。没配过就抛错——静默返回 undefined 会让调用方自己编一个默认值。 */
    get(key) {
      const item = items.get(key);
      if (!item) throw new Error(`检索配置里没有 ${key}`);
      return item.value;
    },
    entry(key) {
      const item = items.get(key);
      if (!item) throw new Error(`检索配置里没有 ${key}`);
      return item;
    },
    all: () => [...items.values()],
    /** 未校准的项，写进 retrieval_health 与日志用 */
    uncalibrated: () => [...items.values()].filter((i) => !i.calibrated).map((i) => i.key),
    /** 未校准的阈值只能撑到 limited（design D9），调用方据此合成 verdict_cap */
    fullyCalibrated: () => [...items.values()].every((i) => i.calibrated),
  };

  return Object.freeze(config);
}

let cached = null;

export function getConfig() {
  if (!cached) cached = loadConfig();
  return cached;
}
