// 检索池（tasks 3.5 / 3.6 / 3.7，design D11）
//
// 池存在的唯一理由：**过滤必须发生在打分之前**（M003 §2.3）。先取 top-50 再过滤，
// 被过滤掉的块会占掉名额，最后返回 3 条还理直气壮说"就这些"。
// 所以这里把四个硬过滤做成"构建期一次性"的动作，产出一个不可变快照，
// 词面路与语义路都只能在这个快照上算——不存在"某一路自己又过滤一遍"的位置。
//
// 池同时也是 index_snapshot 的计算对象（design D3）：池一变，索引和向量都得跟着换，
// 两件事绑在同一个对象上才不会不同步。

import { createHash } from 'node:crypto';
import * as kb from '../kb/query.mjs';

const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

const SNAPSHOT_LEN = 16;

/**
 * 内容指纹，不含时间戳。
 * 时间戳会让"同样的输入出不同的输出"（M002 §12.2 同一条纪律）。
 *
 * 用 `sha256(text)` 而不是 kb 的 `text_hash`：M002 §14.1 的交付清单里没有 text_hash，
 * 不为一个快照去改 M002 的契约。块自带 text_hash 时优先用它，省一次哈希。
 */
export function indexSnapshot({ lexiconVersion, blocks }) {
  if (!lexiconVersion) {
    throw new Error('index_snapshot 必须有词典版本：空版本会让快照失去"词典换代"这一维');
  }
  const lines = blocks.map((b) => `${b.chunk_id}:${b.text_hash ?? sha256(b.text ?? '')}`).sort();
  return sha256([`lexicon:${lexiconVersion}`, `n:${blocks.length}`, ...lines].join('\n')).slice(0, SNAPSHOT_LEN);
}

/**
 * 从块数组建池。纯函数：不读时钟、不碰网络、不依赖输入顺序（除了丢弃计数）。
 *
 * @param {object} opts
 * @param {object[]} opts.blocks 候选块（通常来自 kb/query.mjs 的 listBlocks）
 * @param {string[]} [opts.condition] 查询的病种。空数组=不按病种过滤，并记 degraded
 * @param {string} opts.lexiconVersion 词典版本，进 index_snapshot
 */
export function buildPool({ blocks, condition = [], lexiconVersion, origin = 'unknown' } = {}) {
  if (!Array.isArray(blocks)) throw new TypeError('buildPool 需要 blocks 数组');
  if (!lexiconVersion) throw new Error('buildPool 需要 lexiconVersion（index_snapshot 要它）');

  const dropped = { not_published: 0, not_active: 0, stale_version: 0, condition_miss: 0 };

  // 第 1、2 道：发布态与块态。视图已经过滤过一遍，这里是对"上游没过滤"的二次确认——
  // 块上没带这两个字段时（视图出来的块就是这样）视为已确认，带了就必须自己判。
  const live = [];
  for (const b of blocks) {
    if (b.doc_status && b.doc_status !== 'published') {
      dropped.not_published += 1;
      continue;
    }
    if (b.chunk_status && b.chunk_status !== 'active') {
      dropped.not_active += 1;
      continue;
    }
    live.push({ ...b, text_hash: b.text_hash ?? sha256(b.text ?? '') });
  }

  // 第 3 道：当前版本。同一份材料存在多个发布版本时只留最大的 doc_version。
  const latest = new Map();
  for (const b of live) {
    const cur = latest.get(b.doc_id);
    if (cur == null || b.doc_version > cur) latest.set(b.doc_id, b.doc_version);
  }

  // 第 4 道：病种任一命中。空 condition 不过滤——把那当"全不命中"会造出假的 no_hit，
  // 而 no_hit 的意思是"材料里没有"，不是"调用方忘传病种"（M003 §6.4）。
  const wanted = new Set(condition);
  const kept = [];
  for (const b of live) {
    if (latest.get(b.doc_id) !== b.doc_version) {
      dropped.stale_version += 1;
      continue;
    }
    if (wanted.size > 0) {
      const hit = (b.conditions ?? []).some((c) => wanted.has(c));
      if (!hit) {
        dropped.condition_miss += 1;
        continue;
      }
    }
    kept.push(Object.freeze(b));
  }

  const byId = new Map(kept.map((b) => [b.chunk_id, b]));
  const frozenBlocks = Object.freeze(kept);
  const droppedTotal = Object.values(dropped).reduce((a, b) => a + b, 0);

  const pool = {
    origin,
    blocks: frozenBlocks,
    size: frozenBlocks.length,
    snapshot: indexSnapshot({ lexiconVersion, blocks: frozenBlocks }),
    lexiconVersion,
    condition: Object.freeze([...wanted]),
    conditionFiltered: wanted.size > 0,
    dropped: Object.freeze({ ...dropped, total: droppedTotal }),
    /** 基底校验通过的块数。为 0 说明 dataDir 不对或基底全丢——健康自检要看见这个 */
    usableCount: frozenBlocks.filter((b) => b.usable !== false).length,
    /** 池内出现的向量指纹。语义路只对同一 model_version 的向量算余弦（tasks 5.2） */
    modelVersions: Object.freeze([...new Set(frozenBlocks.map((b) => b.vector?.model_version ?? null))]),

    byId(chunkId) {
      return byId.get(chunkId) ?? null;
    },

    /**
     * 两路取候选的守门人（tasks 3.7）。词面路与语义路都必须把候选交给它过一遍：
     * 池外的块出现在任一路结果里，是"事后过滤"混回来的最直接证据。
     */
    only(list, who = '候选') {
      if (!Array.isArray(list)) throw new TypeError('pool.only 需要数组');
      const outside = list.filter((item) => !byId.has(item?.chunk_id));
      if (outside.length > 0) {
        const ids = outside.map((b) => b?.chunk_id ?? '(无 chunk_id)').join(', ');
        throw new Error(`${who} 里有 ${outside.length} 个池外块：${ids}。两路只许从池取（M003 §2.3）`);
      }
      return list;
    },
  };

  return Object.freeze(pool);
}

/**
 * 从库里建池。`dataDir` 用来做基底校验：不传（或传 null）时所有块 `usable=false`，
 * 引用会全部不可用——所以默认给仓库的 `data/`，而不是"不校验"。
 */
export function poolFromDb(
  h,
  { condition = [], dataDir = 'data', model_version = null, lexiconVersion, limit = 5000 } = {},
) {
  const blocks = kb.listBlocks(h, { dataDir, model_version, limit });
  return buildPool({ blocks, condition, lexiconVersion, origin: 'kb.sqlite' });
}
