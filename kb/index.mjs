// kb 的公共入口。外部（app/server.mjs、M003、验收脚本）只从这里进。
//
// 两条边界：
// - 运维动作走 HTTP（createKb().handle）；
// - 检索消费走 query.mjs，同进程 import，不经 HTTP（design D10）。

import { createContext, consistencyCheck } from './ingest.mjs';
import { createKbApi } from './http.mjs';
import { createKbAdmin } from './admin.mjs';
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
// 检索层（M003）。只依赖 kb 的叶子模块（query/basis/embed/client），不依赖本文件，
// 所以这里可以安全地静态 import，不形成环。
import { getLexicon, getConfig as getRetrievalConfig, poolFromDb, query as queryRetrieval } from '../retrieval/index.mjs';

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

  // 检索侧（M003）。pool 单例惰性建在 ctx.h 上，复用同一个 db 句柄——
  // 检索消费走同进程 import，不经 HTTP（design D10）。倒排索引按池做 WeakMap 缓存，
  // 池必须由上层建好复用：这里建一次，每次检索 query 都传同一个 pool。
  let _pool = null;
  let _retrieval = null;
  function retrieval() {
    if (!_retrieval) {
      const lexicon = getLexicon();
      const config = getRetrievalConfig();
      _pool = poolFromDb(ctx.h, {
        condition: [],
        dataDir: ctx.dataDir,
        lexiconVersion: lexicon.version,
      });
      _retrieval = {
        lexicon,
        config,
        pool: _pool,
        /** 检索入口：把 query() 的 opts 预绑定到本库的 pool/lexicon/config/dataDir，调用方只传查询包 */
        search: (input, o = {}) =>
          queryRetrieval(input, {
            pool: _pool,
            lexicon,
            config,
            dataDir: ctx.dataDir,
            logDir: o.logDir ?? ctx.dataDir,
            sessionId: o.sessionId ?? null,
          }),
      };
    }
    return _retrieval;
  }

  return {
    handle: createKbApi(ctx),
    query: boundQuery,
    check,
    info: () => ({ file: ctx.h.file, dataDir: ctx.dataDir, model: ctx.config.model, dim: ctx.config.dim }),
    /** 检索能力（惰性初始化）。返回 { lexicon, config, pool, search }。 */
    retrieval,
    /** 管理后台只读门面（`M012` §13.4）：不外泄裸库句柄。 */
    admin: createKbAdmin({ h: ctx.h, ctx, retrieval, dataDir: ctx.dataDir }),
  };
}
