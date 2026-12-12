# kb —— 知识摄入

把一份 `.md` / `.html` 材料变成可检索的文档块。设计在 `docs/design/M002-知识摄入-v0.1.md`，
变更单在 `openspec/changes/knowledge-ingestion/`（本目录就是它的实现）。

一句话边界：**摄入不判断知识对错**，只保证进来的东西有出处、可定位、可重算、不重复；
整篇走完之前，任何一块都不可被检索。

## 目录

```
kb/
  index.mjs        公共入口：createKb() / query / 各模块
  db.mjs           唯一出现 SQL 的文件（换引擎只改这里）
  state.mjs        状态机唯一写入口，每次变更同事务写 status_log
  normalize.mjs    ② 归一（md 清洗 + 自写 html→md，只承诺 7 类结构）
  structure.mjs    ③ 拆结构（标题树、跳级、空节、目录双判据）
  chunk.mjs        ④ 切块（300~500 字、原子结构、同节 1 句重叠）
  dedupe.mjs       ⑤ 三层去重 + 节级差量
  embed/
    client.mjs     向量 provider（智谱 / mock，可注入）
    config.json    模型、维度、批大小；实测数字待 key 到位后回填
    probes.mjs     探针集（人工编写，不取自材料）
    mock.json      mock 响应模板
  probe.mjs        探针检测 + 基线指纹（= model_version）
  publish.mjs      ⑦ fail-closed 门槛 + 换版原子接管
  query.mjs        检索侧只读模块（M003 用这个，**不走 HTTP**）
  basis.mjs        文本基底落盘与校验
  registration.mjs 登记参数校验 + 路径白名单
  ingest.mjs       流水线编排、续跑、一致性检查、待退回清单
  http.mjs         运维接口（六个）
  test/            node --test 用例（71 条）
```

## 起库

不需要 npm install，也不需要编译。Node ≥ 22.5（用到内置 `node:sqlite`）。

```bash
# 1) 把材料放进白名单目录（默认 data/sources/）
mkdir -p data/sources && cp ~/某指南.html data/sources/

# 2) 起服务（会顺带建 data/kb.sqlite）
node app/server.mjs

# 3) 触发摄入
curl -s localhost:5180/api/kb/ingest \
  -H 'content-type: application/json' \
  -d '{"path":"'$PWD'/data/sources/某指南.html","tier":"base","origin":"external",
       "authority":"guideline","conditions":["hypertension"],"source_kind":"human"}'
# → 202 {"doc_id":"...","doc_version":1,"status":"normalized"}

# 4) 轮询进度（进度就是 status，没有第二个任务表）
curl -s localhost:5180/api/kb/docs/<doc_id> | jq '{status,failed_stage,counts}'
```

发布成功时 `status=published`，此时 `kb/query.mjs` 才拿得到块。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `ZHIPU_API_KEY` | 无 | 向量 provider 的 key。缺失时服务照起，但摄入会在第 ⑥ 段失败 |
| `KB_EMBED_CLIENT` | 跟随 `embed/config.json` 的 `provider` | 设成 `mock` 才用 mock。**mock 不许做默认值** |
| `KB_SOURCE_DIRS` | `data/sources` | 路径白名单，`;`（Windows）/`:` 分隔。只有这里的文件能被摄入 |
| `KB_EMBED_TIMEOUT_MS` | 30000 | 单批超时 |

`data/kb.sqlite`、`data/base/`、`data/sources/` 都在 `.gitignore` 里（`data/*` + 例外
`data/originals.lock.json`）。原件不进版本库，靠 `originals.lock.json` 里的 sha256 证明
「重新拿回来的是同一份」。

## 接口（只给运维，检索侧不走这里）

```
GET  /api/kb/docs                    文档清单（含 resumable 标记）
GET  /api/kb/docs/:doc_id            单篇详情（各段产物计数、失败原因、报告、状态日志）
POST /api/kb/ingest                  202 + doc_id，流水线后台跑
POST /api/kb/docs/:doc_id/resume     从失败段续跑
POST /api/kb/docs/:doc_id/status     {action: retire|publish|quarantine, reason, actor}
POST /api/kb/dedupe-check            {path} 只做三层预检，不入库
```

错误一律带 `code` / `failed_stage` / `reason` / `retryable` 四项。
`/ingest` 的 `path` 必须 `realpath` 后落在白名单内，UNC 与 `../` 穿越一律 403。

## 检索侧怎么用（M003）

```js
import * as kbQuery from '../kb/query.mjs';

const blocks = kbQuery.listBlocks(h, { model_version }); // 只返回 published + active
const one = kbQuery.getBlock(h, chunk_id);
kbQuery.countBlocks(h);
```

模块内部只查 `v_searchable` 视图，不导出任何能绕过它的句柄，也没有「关掉过滤」的参数。
同进程 `import` 而不是走 HTTP：1500 块 × 1024 维的暴力余弦预算只有 3ms，一次序列化就吃掉。

## 测试

```bash
node --test "kb/test/*.test.mjs"        # 71 条，约 3.5s
node tools/kb-acceptance.mjs             # M002 §15 七条 + 从零重建，打一张验收表
```

测试全部用 mock 向量。向量质量（检索召回）不在这套验收里——那是 `M004` 的事。

## 已知未完成

| 项 | 原因 | 怎么补 |
|---|---|---|
| ~~`1.1`–`1.4` 的 provider 实测数字~~ | 已实测：单条 8000 字通过、batch 64 稳定、model 串无版本 | 复跑：`node tools/kb-provider-measure.mjs --write` |
| 真材料验收（`2.8` / `9.x` 的实数） | 已入 1 份（PDF 转 md，19 块），缺第二份 | 再放一份进 `data/sources/`，`POST /api/kb/ingest` |
| 物理清理与墓碑 | 设计明确不在本轮 | 等 M003 接上、会话日志开始引用块之后单开变更 |
| FTS5 词面索引 | 中文分词在 FTS5 上不成立（见 `docs/adr/0001`） | 留给 M003 自建 bigram 倒排 |

## 实现与设计的偏差（都在 `design.md` 与 `M002` 里改过）

1. **`documents` 主键是 `(doc_id, doc_version)`**，不是 `doc_id`。`doc_id` 跨版本稳定，
   否则新版一进来所有 `chunk_id` 都变，`M002` §12.3 的「只换该换的块」就不成立。
2. **节级差量按 `(title_path, text_hash)` 比**，不把 `span` 算进键。内容没变而前面多了一段时
   span 会整体平移，算进去会让后面所有节都判成「变了」，差量等于没做。
3. **`char_span` 覆盖块原文全长（含重叠前缀）**，`overlap_prefix_len` 记录其中多少字是重复的。
   这样 `base.slice(span) === block.text` 恒成立，引用不会被重叠前缀带偏。
4. **孤儿块不跨节合并**。`M002` §9.4 原写「并入父节的上一个兄弟节的末块」，做不了：块的 `span`
   会越出所属节区间，违反 §3.1 的两条不变量。过短节在结构层解决（`min_section_chars = 80`）。
5. **原子结构超过 800 字按行切**，不「宁可超长」。`M002` §9.3 原写「宁可超长也不切」并给表格留了
   「≤1200 字」的口子，与 §9.2 硬上限 800 自相矛盾。硬上限是检索粒度的底线，优先于原子性，切了要告警。

另有一条**原设计没写、实现期补上的约束**：**块标识不含序号**。同一标题路径下出现完全相同的文本时，
把「第几次出现」塞进哈希会让「前面多一段」导致后面所有块标识全变、差量当场失效；所以重复文本只保留
第一块，后面的丢弃并写进 `report.chunk.warnings`。
