// 向量 provider 封装：可注入，默认智谱 embedding-3。
//
// 纪律（M002 §11.1 / design D7）：
// - 维度显式传，不靠 provider 默认值；落库时记 model + model_version + dim 三项。
// - 批次是配置，不是运行时变量；失败不降批重试（否则两次跑的批数不同，日志无法比对）。
// - 请求体只许有 model / input / dimensions。多一个字段就可能是患者数据出域。

import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

export class EmbedError extends Error {
  constructor(message, { code = 'embed_failed', retryable = true, status = null } = {}) {
    super(message);
    this.code = code;
    this.retryable = retryable;
    this.status = status;
  }
}

export function loadConfig() {
  return JSON.parse(readFileSync(join(HERE, 'config.json'), 'utf8'));
}

/** 余弦。两侧都按 Float32Array 读，避免 Float64 混算带来最后一位抖动。 */
export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) throw new Error(`维度不一致 ${a?.length} vs ${b?.length}`);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const d = Math.sqrt(na) * Math.sqrt(nb);
  return d === 0 ? 0 : dot / d;
}

export function norm(a) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * a[i];
  return Math.sqrt(s);
}

/** 请求体只由这三样组成——7.7 就是断言这里没有第四个键。 */
export function buildBody({ texts, model, dim }) {
  return { model, input: texts, dimensions: dim };
}

// ---------------------------------------------------------------- 真实 provider

export function createZhipuClient({ apiKey, baseUrl, timeoutMs = 30000, fetchImpl = globalThis.fetch } = {}) {
  if (!apiKey) throw new EmbedError('缺少 ZHIPU_API_KEY', { code: 'missing_key', retryable: false });
  const root = (baseUrl || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/$/, '');
  const requests = [];

  return {
    kind: 'zhipu',
    requests,
    async embed({ texts, model, dim, timeoutMs: t = timeoutMs }) {
      const body = buildBody({ texts, model, dim });
      requests.push({ url: `${root}/embeddings`, body });
      let res;
      try {
        res = await fetchImpl(`${root}/embeddings`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(t),
        });
      } catch (e) {
        const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
        throw new EmbedError(timeout ? `embedding 请求超时（${t}ms）` : `embedding 网络失败：${e?.message || e}`, {
          code: timeout ? 'embed_timeout' : 'embed_network',
          retryable: true,
        });
      }
      const text = await res.text();
      if (!res.ok) {
        throw new EmbedError(`embedding 返回 ${res.status}：${text.slice(0, 300)}`, {
          code: res.status === 429 ? 'embed_rate_limited' : 'embed_http_error',
          retryable: res.status === 429 || res.status >= 500,
          status: res.status,
        });
      }
      let j;
      try {
        j = JSON.parse(text);
      } catch {
        throw new EmbedError('embedding 返回不是合法 JSON', { code: 'embed_bad_response', retryable: true });
      }
      const data = Array.isArray(j.data) ? j.data : [];
      if (data.length !== texts.length) {
        throw new EmbedError(`返回条数 ${data.length} 与请求 ${texts.length} 不符`, {
          code: 'embed_count_mismatch',
          retryable: false,
        });
      }
      const vectors = data
        .slice()
        .sort((x, y) => (x.index ?? 0) - (y.index ?? 0))
        .map((d) => Float32Array.from(d.embedding));
      for (const v of vectors) {
        if (v.length !== dim) {
          throw new EmbedError(`维度 ${v.length} 与请求的 ${dim} 不符`, { code: 'embed_dim_mismatch', retryable: false });
        }
      }
      // 响应里的 model 字段是「模型编码」，没有任何版本串——M002 §11.5 的前提就靠这条
      return { vectors, model: j.model || model, usage: j.usage || null };
    },
  };
}

// ---------------------------------------------------------------- mock

function pseudoVector(seedHex, dim) {
  const seed = Buffer.from(seedHex, 'hex');
  let x = seed.readUInt32LE(0) || 0x9e3779b9;
  const out = new Float32Array(dim);
  let acc = 0;
  for (let i = 0; i < dim; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    const v = (x / 0xffffffff) * 2 - 1;
    out[i] = v;
    acc += v * v;
  }
  const n = Math.sqrt(acc) || 1;
  for (let i = 0; i < dim; i++) out[i] /= n;
  return out;
}

/**
 * mock：向量由 sha256(model + salt + text) 派生，不是随机数。
 * 同一模型同一文本 → 同一向量（幂等验收才有意义）；换模型 → 向量全变（漂移阳性对照）。
 */
export function createMockClient({ model, dim, salt, latencyMs = 0, failWith = null, fixture = null } = {}) {
  const fx = fixture ?? JSON.parse(readFileSync(join(HERE, 'mock.json'), 'utf8'));
  const requests = [];
  const requestsLog = [];
  return {
    kind: 'mock',
    requests: requestsLog,
    async embed({ texts, model: m = model, dim: d = dim, timeoutMs = 30000 }) {
      const body = buildBody({ texts, model: m, dim: d });
      requests.push(body);
      requestsLog.push({ url: 'mock://embeddings', body, timeoutMs, fixture_salt: fx.salt });
      if (latencyMs > timeoutMs) {
        throw new EmbedError(`mock 超时（${latencyMs}ms > ${timeoutMs}ms）`, { code: 'embed_timeout', retryable: true });
      }
      if (failWith) throw failWith;
      const vectors = texts.map((t) => pseudoVector(createHash('sha256').update(`${m}\u0000${fx.salt}\u0000${t}`).digest('hex'), d));
      return { vectors, model: m, usage: { prompt_tokens: texts.join('').length, total_tokens: texts.join('').length } };
    },
  };
}

/**
 * 按配置取 client。mock 只许显式打开（KB_EMBED_CLIENT=mock），
 * 不许为了「让流水线能跑」把它塞进默认路径。
 */
export function resolveClient({ env = process.env, config = loadConfig() } = {}) {
  const kind = (env.KB_EMBED_CLIENT || config.provider || 'zhipu').toLowerCase();
  if (kind === 'mock') {
    return createMockClient({ model: config.model, dim: config.dim });
  }
  return createZhipuClient({
    apiKey: env.ZHIPU_API_KEY,
    baseUrl: env.ZHIPU_BASE_URL || config.base_url,
    timeoutMs: Number(env.KB_EMBED_TIMEOUT_MS || config.request_timeout_ms || 30000),
  });
}
