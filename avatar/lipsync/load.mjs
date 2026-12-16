// 读取与合并工具。Node 与浏览器共用：Node 走 fs，浏览器走 fetch。
// 数据文件（config.json / calibration.json / data/*.json）是唯一来源，代码里不复制常量。

const isNode = typeof process !== 'undefined' && !!process.versions?.node;

export async function loadLocalJson(rel) {
  const url = new URL(rel, import.meta.url);
  if (isNode) {
    const { readFileSync } = await import('node:fs');
    return JSON.parse(readFileSync(url, 'utf8'));
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`读取 ${rel} 失败：HTTP ${res.status}`);
  return res.json();
}

export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** 深合并：overrides 覆盖 base，返回新对象，不改入参。 */
export function mergeDeep(base, overrides) {
  if (!isPlainObject(base) || !isPlainObject(overrides)) {
    return overrides === undefined ? base : overrides;
  }
  const out = { ...base };
  for (const [k, v] of Object.entries(overrides)) {
    if (isPlainObject(v) && isPlainObject(base[k])) out[k] = mergeDeep(base[k], v);
    else out[k] = v;
  }
  return out;
}

export function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

export function lerp(a, b, t) {
  return a + (b - a) * t;
}
