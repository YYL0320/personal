// 探针：对付「同名模型静默升级」。
//
// M002 §11.5 的结论是硬性的：云端 provider 的响应里没有版本串，所以
// 「model_version」只能是我们自己登记出来的指纹。指纹不变不代表底层没换，
// 所以每次写入型摄入之前重嵌一遍固定探针，跟基线比余弦；漂了就停。
//
// 纪律：漂移时**不动基线**。基线只许人删——自动覆盖会让下一次漂移无从判定。

import { createHash } from 'node:crypto';
import * as db from './db.mjs';
import { cosine } from './embed/client.mjs';
import { PROBE_TEXTS } from './embed/probes.mjs';

const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

export function probeSetHash(texts = PROBE_TEXTS) {
  return sha256([...texts].join('\u0000')).slice(0, 16);
}

/**
 * model_version = 基线指纹（模型标识 + 探针集哈希）。
 *
 * 登记时刻**不进**指纹：它回答的是「哪一次登记」，不是「底层是不是同一套」。
 * 算进去的代价是同一模型换个库、或删库重建就换一个 model_version，而
 * `vectors` 的主键是 (chunk_id, model_version)——迁移时旧向量会挂在新指纹下，
 * 被当成另一批，备份恢复与跨环境对账都对不齐。登记时刻留在 `probe_baseline`
 * 表里，要查随时能查。
 */
export function fingerprint({ model, probe_set_hash }) {
  return sha256(`${model}\u0000${probe_set_hash}`).slice(0, 16);
}

async function embedAll(client, texts, { model, dim, batch }) {
  const out = [];
  for (let i = 0; i < texts.length; i += batch) {
    const slice = texts.slice(i, i + batch);
    const r = await client.embed({ texts: slice, model, dim });
    out.push(...r.vectors);
  }
  return out;
}

/**
 * 跑一次探针检查。第一次调用登记基线，之后每次比对。
 *
 * @returns {{ok:boolean, reason?:string, fingerprint:string, registered:boolean, min:number, drift:Array}}
 */
export async function runProbe(h, { client, model, dim, texts = PROBE_TEXTS, threshold = 0.9999, batch = 16, now = Date.now(), register = true }) {
  const setHash = probeSetHash(texts);
  const existing = db.getProbeBaseline(h, model);

  let vectors;
  try {
    vectors = await embedAll(client, texts, { model, dim, batch });
  } catch (e) {
    return { ok: false, reason: 'probe_failed', detail: e?.message, fingerprint: null, registered: false, min: 0, drift: [] };
  }
  for (const v of vectors) {
    if (v.length !== dim) {
      return {
        ok: false,
        reason: 'probe_dim_changed',
        detail: `探针向量维度 ${v.length}，配置是 ${dim}`,
        fingerprint: null,
        registered: false,
        min: 0,
        drift: [],
      };
    }
  }

  if (!existing) {
    if (!register) {
      return { ok: false, reason: 'no_baseline', fingerprint: null, registered: false, min: 0, drift: [] };
    }
    db.putProbeBaseline(h, { model, dim, registered_at: now, probe_set_hash: setHash, vecs: vectors });
    const fp = fingerprint({ model, registered_at: now, probe_set_hash: setHash });
    return { ok: true, fingerprint: fp, registered: true, min: 1, drift: [] };
  }

  if (existing.dim !== dim) {
    return {
      ok: false,
      reason: 'probe_dim_changed',
      detail: `基线维度 ${existing.dim}，配置 ${dim}`,
      fingerprint: fingerprint({ ...existing }),
      registered: false,
      min: 0,
      drift: [],
    };
  }

  // 探针集换了，基线就不能再代表当前模型——按漂移处理，但给出可辨识的原因
  if (existing.probe_set_hash !== setHash) {
    return {
      ok: false,
      reason: 'probe_set_changed',
      detail: '探针集与基线不是同一套，基线需要人工重置',
      fingerprint: fingerprint({ ...existing }),
      registered: false,
      min: 0,
      drift: [],
    };
  }

  const drift = [];
  let min = 1;
  for (let i = 0; i < vectors.length; i++) {
    const c = cosine(vectors[i], existing.vecs[i]);
    if (c < min) min = c;
    if (c < threshold) drift.push({ index: i, text: texts[i], cosine: c });
  }

  return {
    ok: drift.length === 0,
    reason: drift.length ? 'substrate_changed' : undefined,
    fingerprint: fingerprint({ ...existing }),
    registered: false,
    min,
    drift,
  };
}

/**
 * 探针闸门（spec「每次写入型摄入开始前 MUST 重嵌探针」）。
 *
 * 这里**不缓存跨请求的结果**：一个跑了一周的服务如果拿一周前的探针结论当准，
 * 「同名模型昨天被静默换掉」这件事永远发现不了。15 条探针=一次调用≈100ms、
 * 不到一分钱，省这一次调用换不来什么。
 *
 * 只保留「同一时刻并发提交共用一次」——那不是缓存过期问题，是别对着同一个
 * provider 同时打两遍同样的探针。
 */
export function createProbeGate(opts) {
  let pending = null;
  let last = null;
  return {
    async check(h) {
      if (pending) return pending;
      pending = runProbe(h, opts).then((r) => {
        pending = null;
        last = r;
        return r;
      });
      return pending;
    },
    reset() {
      pending = null;
      last = null;
    },
    get lastResult() {
      return last;
    },
  };
}
