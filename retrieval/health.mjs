// 健康状态与判决上限（tasks 5.4 先落 `verdictCap`，8.1–8.2 补自检与逐查询接线，design D9）
//
// 契约：verdict_cap ∈ {none, limited, full}。
//   两路皆 down → none；任一路降级 ∥ floor 未校准 ∥ 词典异常 → limited；否则 full。
// 启动自检要比"池内块数 / v_searchable 行数 ≥ 0.99"，差了就降级，不静默漏块。
//
// `retrieval_health` 是一个对象、三个出口（M003 §6.3）：启动自检写一次、
// 每次查询更新 `path_status`、probe 脚本打印快照 + 逐段耗时。
// 这里只维护"对象怎么合成"与"自检怎么判"；`path_status` 由各检索路逐查询更新，
// probe 脚本在 `tools/probe/retrieval-health.mjs`。

import { getConfig } from './config.mjs';

export const CAPS = Object.freeze(['none', 'limited', 'full']);

/**
 * 判决上限。纯函数：只看三路的当前状态与配置，不看时间、不看环境。
 *
 * 为什么 `none` 要按"两路都不可用"判而不是"没有结果"：没有结果可能是材料里真没有
 * （`no_hit` 是有效结论），而两路都不可用时**我们连"有没有"都不知道**，此时任何
 * 结论都是编的。
 *
 * @param {{ lexical?: {status?: string}, semantic?: {status?: string}, lexiconOk?: boolean, config?: object }} input
 */
export function verdictCap({ lexical, semantic, lexiconOk = true, config = getConfig() } = {}) {
  const down = (p) => p?.status === 'unavailable' || p?.status === 'off';
  if (down(lexical) && down(semantic)) return 'none';

  const degraded = (p) => p?.status === 'degraded';
  const floorEntry = config.entry?.('floor');
  const floorUncalibrated = floorEntry ? floorEntry.calibrated === false : false;

  if (degraded(lexical) || degraded(semantic) || floorUncalibrated || !lexiconOk) return 'limited';
  return 'full';
}

/** 启动自检的行数比门槛。低于它说明索引与库不同步，漏块不是"没材料"。 */
const ROW_RATIO_FLOOR = 0.99;

/** 抽样条数。抽 5 条能查到，说明索引不是"看着在、实际空"。 */
const SAMPLE_SIZE = 5;

/**
 * 启动自检。返回一个 `retrieval_health` 对象，并把判定合成 `verdict_cap`。
 *
 * 三件事（M003 §6.3 启动自检那一行）：
 *   1. 索引块数 / v_searchable 行数 ≥ 0.99（漏块即降级）
 *   2. 抽样 SAMPLE_SIZE 条能查到（索引不是空壳）
 *   3. 词典版本非空（词典空是故障 3，比 down 更危险）
 *
 * @param {object} input
 * @param {number} input.poolSize 池内块数（索引覆盖的块数）
 * @param {number} input.searchableRows v_searchable 行数
 * @param {string} input.lexiconVersion 词典版本（空 = 异常）
 * @param {(chunkId: string) => boolean} input.lookup 抽样查索引：给 chunk_id 看它在不在倒排里
 * @param {string[]} [input.sampleChunkIds] 抽样的块 id；缺省取池里前 SAMPLE_SIZE 条
 * @param {object} [input.lexical] 词面路状态
 * @param {object} [input.semantic] 语义路状态
 * @param {object} [input.config]
 */
export function selfCheck({
  poolSize,
  searchableRows,
  lexiconVersion,
  lookup = () => false,
  sampleChunkIds = [],
  lexical = {},
  semantic = {},
  config = getConfig(),
  now = new Date(),
} = {}) {
  const codes = [];
  const push = (code, detail) => codes.push(detail ? { code, detail } : { code });

  const ratio = searchableRows > 0 ? poolSize / searchableRows : 0;
  const rowRatioOk = ratio >= ROW_RATIO_FLOOR;
  if (!rowRatioOk) {
    push('row_ratio_low', `索引块数 ${poolSize} / 视图行数 ${searchableRows} = ${ratio.toFixed(4)} < ${ROW_RATIO_FLOOR}`);
  }

  const samples = sampleChunkIds.length > 0 ? sampleChunkIds.slice(0, SAMPLE_SIZE) : [];
  let sampleMiss = 0;
  const missed = [];
  for (const id of samples) {
    if (!lookup(id)) {
      sampleMiss += 1;
      missed.push(id);
    }
  }
  const sampleOk = samples.length > 0 && sampleMiss === 0;
  if (samples.length === 0) {
    push('sample_empty', '没有可抽样的块，无法验证索引是不是空壳');
  } else if (!sampleOk) {
    push('sample_miss', `抽样 ${samples.length} 条，${sampleMiss} 条查不到：${missed.join(', ')}`);
  }

  const lexiconOk = typeof lexiconVersion === 'string' && lexiconVersion !== '';
  if (!lexiconOk) {
    push('lexicon_empty', '词典版本为空：词面路整条不可用（M003 §6.1 故障 3）');
  }

  const cap = verdictCap({ lexical, semantic, lexiconOk, config });

  const health = {
    lexical: {
      status: lexical?.status ?? 'unknown',
      index_rows: poolSize,
      published_chunks: searchableRows,
      row_ratio: ratio,
      lexicon_version: lexiconVersion,
      sample_checked: samples.length,
      sample_miss: sampleMiss,
    },
    semantic: {
      status: semantic?.status ?? 'unknown',
    },
    verdict_cap: cap,
    codes,
    checked_at: now.toISOString(),
  };

  // 自检本身也是一次降级信号：有 code 说明启动期就有问题，verdict_cap 已经反映（limited/none）
  return Object.freeze(health);
}
