// KB 适配层：把 `retrieval/index.mjs` 的两批 yield 收成「一次调用一个结果包」，
// 并持有按 condition 键缓存的检索池。
//
// 为什么池要在这里缓存：倒排是按池缓存建的（`M003` §2.3）。每次查询新建池 =
// 每次查询重建一遍倒排，首屏 20ms 预算直接作废。上层拿到 retriever 就该一直是同一个。
//
// 两批的语义（`ADR 0003`）：第一批只有词面结果（`verdict_partial=true`），
// 第二批补齐语义路并给最终 `verdict`。等不等由这里按 `intent` 与 `deadline_ms` 决定。

export const DEFAULT_DEADLINE_MS = 250;

const stripScore = (r) => ({
  result_id: r.result_id,
  title_path: r.title_path,
  tier: r.tier,
  authority: r.authority,
  text: r.text,
  quote: r.quote ?? null,
  // 分数一律不给（`M003` D5 / `M005` §3.3）：给了模型就会拿它当依据
});

function healthOf(path_status) {
  const lex = path_status?.lexical?.status;
  const sem = path_status?.semantic?.status;
  if (lex === 'down' && sem === 'down') return 'down';
  if (lex === 'down') return 'degraded:lexical';
  if (sem === 'down') return 'degraded:semantic';
  return 'ok';
}

/**
 * @param {{condition?:string[], queryImpl?:Function, poolFactory?:(condition:string[])=>object,
 *          lexicon?:object, config?:object, dataDir?:string, logDir?:string,
 *          deadlineMs?:number, now?:()=>number, semanticClient?:object}} opts
 */
export function createKnowledgeRetriever(opts = {}) {
  const now = opts.now ?? (() => Date.now());
  const condition = opts.condition ?? [];
  const deadlineDefault = opts.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const queryImpl = opts.queryImpl ?? null;
  const poolFactory = opts.poolFactory ?? null;

  const stats = { builds: 0, batches: { first: [], second: [] } };
  const cache = new Map();
  const cacheKey = (cond) => cond.join('|');

  function pool(cond) {
    const k = cacheKey(cond);
    if (cache.has(k)) return cache.get(k);
    if (!poolFactory) throw new Error('retriever 需要 poolFactory（池必须由上层建好复用）');
    const p = poolFactory(cond);
    stats.builds += 1;
    cache.set(k, p);
    return p;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const withTimeout = (p, ms) => Promise.race([p, sleep(ms).then(() => ({ __timedOut: true }))]);

  /**
   * 一次检索。
   * @param {string} text 患者原话
   * @param {{intent?:string, deadlineMs?:number, condition?:string[]}} [o]
   * @returns {Promise<{verdict:string, health:string, index_snapshot:string|null,
   *   condition:string[], results:object[], partial:boolean, skipped:string|null,
   *   took_ms:{first_batch:number, total:number}}>}
   */
  async function retrieve(text, o = {}) {
    const intent = o.intent ?? 'howto';
    const cond = o.condition ?? condition;
    const deadline = o.deadlineMs ?? deadlineDefault;
    const t0 = now();

    const runQuery =
      queryImpl ??
      (await import('../retrieval/index.mjs')).query;

    // chitchat 不建池、不调 provider（检索侧自己会短路，但池不能先建）
    const it = runQuery(
      { raw: text, terms: [], condition: cond, intent },
      {
        ...(intent === 'chitchat' ? { pool: null } : { pool: pool(cond) }),
        lexicon: opts.lexicon,
        config: opts.config,
        dataDir: opts.dataDir,
        logDir: opts.logDir,
        semanticClient: opts.semanticClient,
      }
    );

    let last = null;
    let partial = true;
    let skipped = null;
    let firstBatchMs = null;
    let batches = 0;

    for (;;) {
      const remaining = Math.max(0, deadline - (now() - t0));
      const step = await withTimeout(it.next(), batches === 0 ? Math.max(remaining, deadline) : remaining);
      if (step.__timedOut) {
        // 到点就走：有第一批就叫 partial，没第一批就是 timeout。
        // 不 await return()——生成器正卡在自己的 await 里，等它收尾等于没超时。
        it.return?.()?.catch?.(() => {});
        break;
      }
      if (step.done) break;
      batches += 1;
      const b = step.value;
      if (batches === 1) {
        firstBatchMs = now() - t0;
        stats.batches.first.push(firstBatchMs);
      } else {
        stats.batches.second.push(now() - t0);
      }
      if (b.skipped === 'chitchat') {
        skipped = 'chitchat';
        last = b;
        partial = false;
        break;
      }
      last = b;
      if (b.verdict_partial === false) {
        partial = false;
        break;
      }
    }

    const verdictRaw = last?.verdict ?? 'none';
    // 未查全不许说成查不到（`M008` §5.1）：partial 时 verdict 最多到 clue
    const verdict = partial && verdictRaw === 'none' ? 'clue' : verdictRaw;

    const snapshot = last?.index_snapshot ?? null;
    return {
      verdict,
      health: last ? healthOf(last.path_status) : skipped === 'chitchat' ? 'ok' : 'down',
      skipped,
      partial,
      // 快照带上病种：同一个快照串既能追版本，也能说明是哪一档池
      index_snapshot: snapshot == null ? null : `${snapshot};cond:${cond.join('+') || '-'}`,
      condition: cond,
      results: (last?.results ?? []).map(stripScore),
      took_ms: { first_batch: firstBatchMs, total: now() - t0 },
    };
  }

  return { retrieve, pool, stats, condition };
}
