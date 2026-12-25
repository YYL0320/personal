// 后台的文件读取（`M012` §2.5）：只读 JSON / 台账 / JSONL 尾读，不写任何文件。
//
// 三个原则：
//   1. 文件不存在 → `{ok:false, missing:true}`，由资源层转 `not_ready`，不返回 0 条；
//   2. 解析失败 → `{ok:false, error}`，由资源层转 `error` / `unknown`；
//   3. JSONL 只读尾部一段（默认 128KB / 200 条），不做全文件扫描。

import { openSync, fstatSync, readSync, closeSync, readFileSync, existsSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

export function readJson(file) {
  if (!existsSync(file)) return { ok: false, missing: true, file };
  try {
    return { ok: true, file, value: JSON.parse(readFileSync(file, 'utf8')) };
  } catch (e) {
    return { ok: false, missing: false, file, error: String(e?.message || e) };
  }
}

export function fileStat(file) {
  try {
    const st = statSync(file);
    return { exists: true, bytes: st.size, mtime: st.mtimeMs };
  } catch {
    return { exists: false, bytes: null, mtime: null };
  }
}

/** 尾读 JSONL：只读末尾一段，丢掉首条半行，坏行跳过。 */
export function tailJsonl(file, limit = 200, bytes = 128 * 1024) {
  if (!existsSync(file)) return { ok: true, missing: true, rows: [] };
  let fd = null;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const parts = buf.toString('utf8').split('\n').filter(Boolean);
    if (start > 0) parts.shift();
    const rows = [];
    for (const line of parts.slice(-limit)) {
      try {
        rows.push(JSON.parse(line));
      } catch {
        /* 坏行跳过 */
      }
    }
    return { ok: true, missing: false, rows: rows.reverse() };
  } catch (e) {
    return { ok: false, missing: false, error: String(e?.message || e), rows: [] };
  } finally {
    if (fd != null) closeSync(fd);
  }
}

export function sha256Of(file) {
  try {
    return { ok: true, sha256: createHash('sha256').update(readFileSync(file)).digest('hex') };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

/** 原件台账：`data/originals.lock.json` 的 `originals[]`，不改字段（`M012` §8.3）。 */
export function originals(dataDir) {
  const r = readJson(join(dataDir, 'originals.lock.json'));
  if (!r.ok) return r;
  const list = Array.isArray(r.value?.originals) ? r.value.originals : [];
  return { ok: true, file: r.file, rows: list };
}

/** URL / anysearch 登记：第一版只读；文件不存在就是 `not_ready`（Q14）。 */
export function urlSources(dataDir) {
  const r = readJson(join(dataDir, 'url-sources.json'));
  if (!r.ok) return r;
  const list = Array.isArray(r.value?.sources) ? r.value.sources : [];
  return {
    ok: true,
    file: r.file,
    updated_at: r.value?.updated_at ?? null,
    rows: list.map((s) => ({ ...s, kind: s.discovered_by === 'anysearch' ? 'anysearch' : 'url' })),
  };
}

/** 检索健康快照：过期由调用方判断（`M012` §5.3 / §11.3）。 */
export function retrievalHealth(dataDir) {
  const r = readJson(join(dataDir, 'retrieval-health.json'));
  if (!r.ok) return r;
  const h = r.value?.retrieval_health ?? {};
  const at = h.checked_at ? Date.parse(h.checked_at) : null;
  return {
    ok: true,
    file: r.file,
    at: Number.isFinite(at) ? at : null,
    verdict_cap: h.verdict_cap ?? null,
    path_status: r.value?.paths ?? null,
    pool_size: h.lexical?.index_rows ?? null,
    usable: h.lexical?.published_chunks ?? null,
    raw: r.value,
  };
}

/** 评测索引：不存在 → `not_implemented`（`M012` §9.6）。 */
export function evalIndex(dataDir) {
  return readJson(join(dataDir, 'eval', 'index.json'));
}
