// 语义路（tasks 5.1–5.4，design D5）
//
// 契约（写在这里，免得实现时忘了）：
//   - 候选只能来自 pool.blocks，交出前必须过 pool.only()
//   - **只对同一 model_version 的向量算余弦**。混版本比余弦等于拿两把不同刻度的尺子量长度。
//   - `privacy=off` 时**一次网络请求都不许发**，且这条要在结构上成立，不靠 if 记得写。
//   - 交出时只带 `rank`，不带分数（D5：让"比分数"在类型上写不出来）。
//   - **发出去的文本不许进返回体、不许进日志**。返回体里只留 `{kind, chars}`。
//
// 三个实现上必须解释清楚的决定：
//
// 1. **复用 `kb/embed/client.mjs`，不另写一个 HTTP 客户端**。请求体只许有 model/input/dimensions
//    那条纪律在摄入侧已经写死并有用例（多一个字段就可能是患者数据出域）。检索侧另写一份，
//    两边的 body 迟早会漂移，而漂移的方向一定是"多传了点什么"。
// 2. **`derived` 发的是规范词，不是"删掉一些词的原话"**。改写已经把原话变成术语（`咸菜` →
//    `钠盐摄入`），所以 `derived` 直接发词表 join。构造不出词时**宁可整条不发**并报
//    `derived_empty`——回退到原话就等于偷偷把这一档降级成 `raw`，而知情同意是按档写的。
// 3. **缓存 key 含 `model_version`**。它不只含模型名：换了模型版本，同一个文本的向量不同，
//    只按文本缓存会把旧向量喂给新版本，且这种错**看起来完全正常**（余弦照样算得出来）。

import { performance } from 'node:perf_hooks';

import {
  EmbedError,
  cosine,
  createMockClient,
  createZhipuClient,
  loadConfig as loadEmbedConfig,
} from '../kb/embed/client.mjs';
import { getConfig } from './config.mjs';
import { tokenize } from './lexical.mjs';

/** 三档，字面量写死。配置里出现第四种值要立刻报错，不许归一到 derived。 */
export const PRIVACY_LEVELS = Object.freeze(['off', 'derived', 'raw']);

/** 缓存条数上限。查询是短文本，256 条足够覆盖一个会话的重复提问。 */
const CACHE_LIMIT = 256;

/** 单条查询最多往 provider 送几个词。超了就是"把原话拆成词再拼回去"，那已经不是改写。 */
const MAX_DERIVED_TERMS = 12;

const CACHE = new Map();

/** `kb/embed/config.json` 读一次就够：它是构建期配置，不是运行期变量。 */
let EMBED_CFG = null;
const embedCfg = () => (EMBED_CFG ??= loadEmbedConfig());

export function clearEmbedCache() {
  CACHE.clear();
}

export function embedCacheSize() {
  return CACHE.size;
}

// ---------------------------------------------------------------- 客户端

/**
 * 按环境变量取语义路客户端。**缺 key 不抛错**：那是部署配置问题，
 * 语义路降成 `unavailable`、词面路照跑，比整个检索起不来强。
 *
 * mock 只许显式打开（`RETRIEVAL_SEMANTIC_CLIENT=mock` 或 `KB_EMBED_CLIENT=mock`），
 * 与摄入侧同一条纪律：不许为了"让链路能跑"把 mock 塞进默认路径。
 */
export function resolveClient({ env = process.env } = {}) {
  const cfg = embedCfg();
  const model = cfg.model;
  const dim = cfg.dim;
  const kind = (env.RETRIEVAL_SEMANTIC_CLIENT || env.KB_EMBED_CLIENT || 'zhipu').toLowerCase();

  if (kind === 'mock') {
    // 必须复用 `createMockClient`：库里现有的向量就是它按 sha256(model+salt+text) 灌的。
    // 检索侧另写一套派生算法，两边向量不在同一个空间，余弦等于随机数——而且不报错。
    return { kind, client: createMockClient({ model, dim }), model, dim };
  }

  if (!env.ZHIPU_API_KEY) {
    return { kind, client: null, reason: 'missing_key', model, dim };
  }

  return {
    kind,
    client: createZhipuClient({
      apiKey: env.ZHIPU_API_KEY,
      baseUrl: env.ZHIPU_BASE_URL || cfg.base_url,
      timeoutMs: Number(env.RETRIEVAL_SEMANTIC_TIMEOUT_MS || cfg.request_timeout_ms || 30000),
    }),
    model,
    dim,
  };
}

// ---------------------------------------------------------------- 模型版本

/**
 * 池里该用哪个 `model_version`。
 *
 * 一个池里混了两个版本，说明有人换了模型但没重灌全部向量。这时**取块数最多的那个**并报
 * `model_version_mixed`：少数派块在语义路上会被跳过，记下来比静默少召回强。
 */
export function resolveModelVersion(pool) {
  const counts = new Map();
  for (const b of pool.blocks) {
    const v = b?.vector?.model_version ?? null;
    if (!v) continue;
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  if (counts.size === 0) return { model_version: null, code: 'no_vectors' };

  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
  const [winner, n] = ranked[0];
  if (ranked.length === 1) return { model_version: winner, code: null };

  const detail = ranked.map(([v, c]) => `${v}:${c}`).join(', ');
  return { model_version: winner, code: 'model_version_mixed', detail: `池里有两个以上向量版本（${detail}），取块数最多的 ${winner}` };
}

// ---------------------------------------------------------------- 发出去的文本

/**
 * 构造发给 provider 的文本。
 *
 * `derived`：只发规范词（`source !== 'synonym'`）。扩展词是别名的**原始写法**（`咸菜`），
 * 它比规范词更接近原话，放进 derived 等于把这一步的术语化抵消掉。
 * `raw`：发原话，没有原话时退回 derived（此时记 `raw_missing`）。
 */
export function buildRequestText(query, privacy, { lexicon } = {}) {
  if (!PRIVACY_LEVELS.includes(privacy)) {
    throw new Error(`未知隐私档 ${privacy}，只允许 ${PRIVACY_LEVELS.join(' / ')}`);
  }
  if (privacy === 'off') return { kind: 'off', text: null };

  const raw = typeof query?.raw === 'string' ? query.raw.trim() : '';
  if (privacy === 'raw' && raw) return { kind: 'raw', text: raw };

  let words = (query?.terms ?? [])
    .filter((t) => t?.source !== 'synonym' && typeof t.term === 'string')
    .map((t) => t.term.trim())
    .filter(Boolean);

  // 查询包没给 terms 时，退回原话切词——仍只发词，不发句子
  if (words.length === 0 && raw) {
    words = tokenize(raw, lexicon ? { lexicon } : undefined)
      .terms.map((t) => t.term)
      .filter(Boolean);
  }

  const unique = [...new Set(words)].slice(0, MAX_DERIVED_TERMS);
  if (unique.length === 0) {
    return { kind: 'derived', text: null, reason: 'derived_empty' };
  }
  return {
    kind: 'derived',
    text: unique.join(' '),
    note: privacy === 'raw' && !raw ? 'raw_missing' : null,
  };
}

// ---------------------------------------------------------------- 向量化

/**
 * 查询向量化，按 `model_version + dim + 文本` 缓存。
 *
 * 为什么 key 里要有 `dim`：同一个模型不同维度是两个不同的向量空间（`embedding-3` 支持
 * 1024/512），只按 model_version 缓存会让换维度后继续用旧维度的向量，而余弦会直接抛维度不一致
 * ——那算好的，怕的是上游悄悄改成"截断到较短的那边"。
 */
export async function embedQuery(text, { client, model, dim, modelVersion } = {}) {
  if (!client) throw new EmbedError('没有可用的语义路客户端', { code: 'missing_key', retryable: false });
  if (typeof text !== 'string' || text.trim() === '') {
    throw new EmbedError('空文本不向量化', { code: 'empty_text', retryable: false });
  }

  const key = `${modelVersion ?? '(no-version)'}\u0000${dim}\u0000${text}`;
  const hit = CACHE.get(key);
  if (hit) return { vec: hit, cached: true };

  const out = await client.embed({ texts: [text], model, dim });
  const vec = out.vectors?.[0];
  if (!vec) throw new EmbedError('provider 没返回向量', { code: 'embed_empty', retryable: true });
  if (vec.length !== dim) {
    throw new EmbedError(`向量维度 ${vec.length} 与请求的 ${dim} 不符`, { code: 'embed_dim_mismatch', retryable: false });
  }

  if (CACHE.size >= CACHE_LIMIT) CACHE.delete(CACHE.keys().next().value);
  CACHE.set(key, vec);
  return { vec, cached: false };
}

// ---------------------------------------------------------------- 池内余弦

/**
 * 池内暴力余弦。800~1500 块 × 1024 维在 3ms 量级（M003 §3.3），不需要任何索引结构。
 *
 * 返回项只带 `{chunk_id, rank}`：分数在这里被丢掉，下游拿不到也就比不了（D5）。
 * 低于 `floor` 的另放 `weak`，只给缺口日志的 `weak_candidates[]`。
 */
export function cosineTopK(pool, queryVec, { modelVersion, dim, floor, topK = 50 } = {}) {
  if (!(queryVec instanceof Float32Array) && !Array.isArray(queryVec)) {
    throw new TypeError('cosineTopK 需要查询向量');
  }
  if (typeof floor !== 'number' || !Number.isFinite(floor)) {
    throw new TypeError('cosineTopK 需要数值 floor（不许省略：省略等于默认放行）');
  }

  const skipped = { no_vector: 0, version_mismatch: 0, dim_mismatch: 0 };
  const scored = [];
  const below = [];

  for (const b of pool.blocks) {
    const meta = b?.vector;
    if (!b?.vec || !meta) {
      skipped.no_vector += 1;
      continue;
    }
    if (modelVersion && meta.model_version !== modelVersion) {
      skipped.version_mismatch += 1;
      continue;
    }
    if (dim && (meta.dim !== dim || b.vec.length !== dim)) {
      skipped.dim_mismatch += 1;
      continue;
    }

    const s = cosine(queryVec, b.vec);
    if (s >= floor) scored.push({ chunk_id: b.chunk_id, s });
    else below.push({ chunk_id: b.chunk_id, s });
  }

  // 同分按 chunk_id 排：不依赖 Map / 数组的遍历顺序，换台机器结果相同（M003 验收第 9 条）
  const byScore = (a, b) => b.s - a.s || String(a.chunk_id).localeCompare(String(b.chunk_id));
  scored.sort(byScore);
  below.sort(byScore);

  const hits = pool.only(
    scored.slice(0, topK).map((e, i) => ({ chunk_id: e.chunk_id, rank: i + 1 })),
    '语义路候选',
  );

  return {
    hits,
    weak: below.slice(0, 5).map((e) => e.chunk_id),
    scanned: pool.size,
    skipped,
    aboveFloor: scored.length,
    belowFloor: below.length,
  };
}

// ---------------------------------------------------------------- 串起来

/**
 * 语义路一次查询。
 *
 * `status`：
 *   `ok`          正常，`hits` 可能为空（全都低于 floor）
 *   `degraded`    隐私关闭 / 没构造出词 / provider 出错 / 超时——**仍然给了结论**，不是"没材料"
 *   `unavailable` 池空 / 没有向量 / 没有客户端——这条路根本没跑
 *
 * 注意 `privacy=off` 报的是 `degraded` 而不是 `unavailable`：M003 §6.2 的降级阶梯里
 * 它是 `degraded:semantic`（只走词面），不是"语义路不存在"。
 */
export async function semanticSearch(query, pool, opts = {}) {
  const config = opts.config ?? getConfig();
  const privacy = opts.privacy ?? config.get('privacy');
  const floorEntry = config.entry('floor');
  const topK = opts.topK ?? config.get('per_path_top_k');

  const startedAt = performance.now();
  const codes = [];
  const skip = (code, detail) => codes.push({ code, detail: detail ?? null });

  const base = {
    privacy,
    floor: { value: floorEntry.value, calibrated: floorEntry.calibrated },
    hits: [],
    weak: [],
    model_version: null,
    request: null,
    scanned: 0,
    skipped: { no_vector: 0, version_mismatch: 0, dim_mismatch: 0 },
    aboveFloor: 0,
    belowFloor: 0,
    embedMs: 0,
    cosineMs: 0,
    cached: false,
  };

  if (!PRIVACY_LEVELS.includes(privacy)) {
    throw new Error(`未知隐私档 ${privacy}，只允许 ${PRIVACY_LEVELS.join(' / ')}`);
  }

  if (!floorEntry.calibrated) {
    // 未校准不是"不能用"，是"用了只能撑到 limited"（D9）。标记必须逐查询带出去，
    // 否则它只活在配置文件的注释里，判决层永远看不见。
    skip('floor_uncalibrated', `floor=${floorEntry.value} 没有校准集，verdict_cap 只能到 limited`);
  }

  if (privacy === 'off') {
    skip('privacy_off', '隐私档 off：不发任何请求，语义路关闭');
    return finish('degraded');
  }

  if (pool.size === 0) {
    skip('pool_empty', '检索池是空的：没有可检索的块，不许报成 no_hit');
    return finish('unavailable');
  }

  const resolved = opts.modelVersion ? { model_version: opts.modelVersion, code: null } : resolveModelVersion(pool);
  base.model_version = resolved.model_version ?? null;
  if (resolved.code === 'no_vectors') {
    skip('no_vectors', '池里没有向量，语义路不可用');
    return finish('unavailable');
  }
  if (resolved.code) skip(resolved.code, resolved.detail);

  const built = buildRequestText(query, privacy, { lexicon: opts.lexicon });
  if (!built.text) {
    skip(built.reason ?? 'derived_empty', '构造不出可发送的查询文本：宁可不发，也不回退成原话');
    return finish('degraded');
  }
  base.request = { kind: built.kind, chars: built.text.length };
  if (built.note) skip(built.note, '查询包没有原话，raw 档只能发改写后的词');

  const clientBundle = opts.client
    ? { client: opts.client, model: opts.model ?? embedCfg().model, dim: opts.dim ?? embedCfg().dim }
    : resolveClient();
  if (!clientBundle.client || !clientBundle.model || !clientBundle.dim) {
    skip(clientBundle.reason ?? 'missing_key', '没有语义路客户端（缺 ZHIPU_API_KEY 或 RETRIEVAL_SEMANTIC_CLIENT=mock）');
    return finish('unavailable');
  }

  const t0 = performance.now();
  let vec;
  try {
    const out = await embedQuery(built.text, {
      client: clientBundle.client,
      model: clientBundle.model,
      dim: clientBundle.dim,
      modelVersion: base.model_version,
    });
    vec = out.vec;
    base.cached = out.cached;
    base.embedMs = performance.now() - t0;
  } catch (err) {
    const code = err instanceof EmbedError ? err.code : 'embed_failed';
    skip(code, err?.message ?? String(err));
    base.embedMs = performance.now() - t0;
    return finish('degraded');
  }

  const t1 = performance.now();
  const top = cosineTopK(pool, vec, {
    modelVersion: base.model_version,
    dim: clientBundle.dim,
    floor: floorEntry.value,
    topK,
  });
  base.cosineMs = performance.now() - t1;

  base.hits = top.hits;
  base.weak = top.weak;
  base.scanned = top.scanned;
  base.skipped = top.skipped;
  base.aboveFloor = top.aboveFloor;
  base.belowFloor = top.belowFloor;

  if (top.skipped.version_mismatch > 0) {
    skip('vector_version_mismatch', `${top.skipped.version_mismatch} 条向量的 model_version 与 ${base.model_version} 不符，已跳过`);
  }
  if (top.skipped.dim_mismatch > 0) {
    skip('vector_dim_mismatch', `${top.skipped.dim_mismatch} 条向量的维度与 ${clientBundle.dim} 不符，已跳过`);
  }

  return finish('ok');

  function finish(status) {
    return {
      ...base,
      status,
      codes,
      durationMs: performance.now() - startedAt,
    };
  }
}
