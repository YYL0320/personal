// kb 的公共入口。外部（app/server.mjs、M003、验收脚本）只从这里进。
//
// 两条边界：
// - 运维动作走 HTTP（createKb().handle）；
// - 检索消费走 query.mjs，同进程 import，不经 HTTP（design D10）。

import { createContext, consistencyCheck } from './ingest.mjs';
import { createKbApi } from './http.mjs';
import * as query from './query.mjs';
import * as ingest from './ingest.mjs';
import * as db from './db.mjs';
import * as state from './state.mjs';
import * as basis from './basis.mjs';
import * as probe from './probe.mjs';
import { normalize } from './normalize.mjs';
import { structure } from './structure.mjs';
import { chunk } from './chunk.mjs';
import { AUTHORITIES, TIERS, ORIGINS, SOURCE_KINDS } from './registration.mjs';

export {
  createContext,
  consistencyCheck,
  createKbApi,
  query,
  ingest,
  db,
  state,
  basis,
  probe,
  normalize,
  structure,
  chunk,
  AUTHORITIES,
  TIERS,
  ORIGINS,
  SOURCE_KINDS,
};

/**
 * 起一个可用的 kb：开库、做启动一致性检查、给出 HTTP 处理器与查询模块。
 * 一致性检查失败不该拦住服务起来——它只是把可疑的行标成 failed。
 *
 * **不返回裸库句柄**（spec「MUST NOT 暴露绕过该视图的句柄」）。`query` 已经绑好
 * `dataDir`，调它就自动带基底校验；想绕过 `v_searchable` 得自己去 `import ./db.mjs`，
 * 那就不再是「消费检索」而是「改写库」了。
 */
export function createKb(opts = {}) {
  const ctx = createContext(opts);
  let check = { checked: 0, marked: [], error: null };
  try {
    check = consistencyCheck(ctx);
  } catch (e) {
    check = { checked: 0, marked: [], error: String(e?.message || e) };
  }

  const boundQuery = {
    listBlocks: (o = {}) => query.listBlocks(ctx.h, { ...o, dataDir: o.dataDir ?? ctx.dataDir }),
    getBlock: (chunk_id, o = {}) => query.getBlock(ctx.h, chunk_id, { ...o, dataDir: o.dataDir ?? ctx.dataDir }),
    countBlocks: () => query.countBlocks(ctx.h),
    leakageReport: () => query.leakageReport(ctx.h),
    DELIVERY_FIELDS: query.DELIVERY_FIELDS,
  };

  return {
    handle: createKbApi(ctx),
    query: boundQuery,
    check,
    info: () => ({ file: ctx.h.file, dataDir: ctx.dataDir, model: ctx.config.model, dim: ctx.config.dim }),
  };
}
