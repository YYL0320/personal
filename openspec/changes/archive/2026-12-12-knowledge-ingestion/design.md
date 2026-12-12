# Design

## Context

现状：`app/server.mjs` 是 197 行零依赖 Node HTTP 服务（静态资源 + MiMo 三接口代理），仓库里没有 `package.json`、没有数据库、没有任何材料文件。`kb/` 目录不存在。

约束（来自 `M002`，此处不重复理由）：

- **D1** 原件不可变、派生层可全量重算 → 回滚策略是"删库重跑"，不需要迁移脚本。
- **D2** 只有一个文本基底 `normalized.md`，`char_span` 相对它、按 UTF-16 code unit 计。
- **D5** `published` 之前一切不可检索（fail-closed）。
- **§4.1** ②③④ 必须是纯函数：不调网络、不看时间、不依赖遍历顺序。
- **§12.4** 三层唯一约束必须落在数据库里，不在代码判断里。
- **§11.5** 版本串拿不到 → 探针 + 基线向量。

运行环境：Node v22.23.4，`node:sqlite` 可用（SQLite 3.53.4），带 ExperimentalWarning。零 npm 依赖是本项目现有风格。

## Goals / Non-Goals

**Goals:**

- 一篇材料从 `path` 进来到落成 `published` 块，路径可跑通、可中断、可从失败那一段续跑。
- 归一与切分的确定性可**被证明**（同一份 golden fixture 跑两次字节一致），不是"应该没问题"。
- `chunk_id` 由内容决定，改一段话只有那段换 id（M002 §6、§12.3）。
- 检索侧（M003）拿到的每个块都带齐 10 个交付字段，且 `published` 以外的东西一个都出不去。

**Non-Goals:**

- **不建 FTS5 索引。** 词面检索是 `M003` 的事，而且中文分词在 FTS5 上不成立（实测：`unicode61` 对 CJK 整串当一个 token，"钠盐"查不到"减少钠盐摄入"；`trigram` 要求查询 ≥3 字符，"血压""血糖"一律 0 命中）。这轮只保证块文本与元数据齐备，把"怎么建索引"整块留给 M003，避免在这里锁死一个行不通的方案。
- **不做文件上传（multipart）。** 摄入是科室运维动作，材料本来就在这台机器上。
- **不做物理清理与墓碑。** `M002` §7 允许对 `retired` 且超 90 天且无引用的材料物理删除并留墓碑行。这轮不做：库里还没有一份真实材料，"90 天无引用"这个条件永远不成立，写了是空转；而墓碑的全部价值在"删了之后还能回溯"，没有删除就没有它要解决的问题。等 `M003` 接上、会话日志开始引用块之后再做。
- **不做检索用的 HTTP 接口。** 运维接口（清单 / 详情 / 触发 / 改状态 / 预检）走 HTTP；**检索侧不走 HTTP**，见 D10。
- **不做块级差量。** 只做节级（未变节整节跳过），见 D12。
- **不做分片入库、不做增量监听目录。**
- **不判断知识对错。** 摄入只保证"有出处、可定位、可重算、不重复"（M002 §0）。
- **不写话术、不碰患者数据**（M002 §16）。
- **不改对话链路与形象层。**

## Decisions

### D1 数据库：`node:sqlite` + 一层薄包装

选它：零依赖、SQLite 3.53.4、`DatabaseSync` 同步 API 对"离线批处理"正好、唯一约束与事务都可用。

备选与放弃理由：`better-sqlite3` 性能更好但要在 Windows 上走 node-gyp + MSVC 编译，为一个离线小库引入原生构建链不值；纯 JSON 文件做不到唯一约束（M002 §12.4 明确要求约束在库里）。

代价是 `node:sqlite` 被标为 experimental、API 可能变。**缓解**：所有 SQL 走 `kb/db.mjs` 一层薄包装（`open` / `exec` / `prepare` / `tx`），换引擎只改这一个文件。

### D2 表结构：六组，唯一约束写进 DDL

```
documents     (doc_id, doc_version) 复合主键, sha256_original UNIQUE, content_hash UNIQUE,
              title, kind, source_path, tier, origin, authority, conditions(json),
              status, failed_stage, failed_reason, retryable, created_at, registered_at
sections      (section_id, doc_version) 复合主键, doc_id, title_path(json),
              declared_level, effective_level, char_span start/end, body_start, text_hash, seq
chunks        (chunk_id, doc_version) 复合主键, section_id, doc_id, seq,
              char_span start/end, overlap_prefix_len, text, text_hash,
              adjacent_prev, adjacent_next, dup_of, section_first_sentence, status
vectors       chunk_id, model, model_version, dim, vec BLOB, PK(chunk_id, model_version)
probe_baseline model PK, dim, registered_at, vecs(json), probe_set_hash
status_log    log_id PK, doc_id, doc_version, chunk_id(NULL), from_status, to_status,
              reason, actor, at
```

不变量（写进建库脚本并逐条测）：

- `chunks.section_id` 外键到 `sections`；`chunks.char_span` 必须落在该 section 的 span 内（M002 §3.1 第 3 条）。
- `status` 只允许八标签 / 四态枚举值（M002 §8），**用 CHECK 约束**，不用代码判。
- `vectors` 主键是 `(chunk_id, model_version)` 而非 `chunk_id`——§11.3 要求新旧两套并存能力，这个能力在 schema 层就要有，不能等将来改表。
- `documents.content_hash` 与 `sha256_original` 都是 UNIQUE。后者挡"同一文件传两次"，前者挡"同内容不同封装"（M002 §5）。
- **`doc_id` 跨版本稳定，所以三张表的键都带 `doc_version`。** 原稿写的是 `documents doc_id PK`，实现时改成复合键：`chunk_id` 只吃 `doc_id + title_path + text`，若 `doc_id` 随版本变，新版一进来所有 `chunk_id` 全变，`M002` §12.3 的「只换该换的块」直接不成立；而旧版本的行在接管前必须保留（D11），一个 `doc_id` 一行放不下两个版本。

`text_hash` 单独存而不从 `text` 现算，是为了差量比对（§12.3）能走索引。

**为什么状态变更是日志表而不是一个字段**：`M002` §8.3 要求人工动作（`retired` / `quarantined` / 重新启用）"写原因"，§7 还要求撤回与清理可审计。表上挂一个 `status_reason` 只能留最后一笔——"这篇材料谁在什么时候因为什么被撤回"，问第二次就答不上来。所以独立 `status_log`，`documents` / `chunks` 上不加原因字段。**代价**：所有状态变更必须走同一个函数（`kb/state.mjs`），不许裸 `UPDATE`——这也是 `8.1` 要验的东西。

### D3 HTTP 接口形状：传路径，不传字节

```
GET  /api/kb/docs                    → 文档清单（id / 标题 / 状态 / 块数 / 版本）
GET  /api/kb/docs/:doc_id            → 单篇详情（各段产物计数、失败原因、可续跑标记）
POST /api/kb/ingest                  → 202 + {doc_id}，流水线在后台跑
                                        body: {path, tier, origin, authority, conditions[], source_kind, as_new_version_of?}
POST /api/kb/docs/:doc_id/resume     → 从失败那段续跑
POST /api/kb/docs/:doc_id/status     → {action: retire|publish|quarantine, reason, actor}
POST /api/kb/dedupe-check            → {path} 只做三层去重预检，不入库
```

body 是 JSON，`path` 是**服务端可读的绝对路径**。

**安全约束（必须实现，不是建议）**：`path` 必须 `realpath` 后落在配置的 `KB_SOURCE_DIRS` 白名单内，否则 403。理由：这是唯一一个"让 HTTP 请求读任意本地文件"的入口，不校验等于把服务器变成任意文件读取器。现有 `server.mjs` 对静态资源已有 `normalize().startsWith` 的同类校验，沿用同一思路。

不上 multipart 的理由：材料 ≤20MB，base64 进 JSON 会变成 27MB+，要么破 24MB body 限制、要么额外写流式解析器；而这些材料本来就在本机。**代价**：将来若要"网页拖拽上传"，需要另开一个接口，届时再说。

**执行模型：异步，但不建任务队列。** 一份 1000 块的指南，归一 + 十几批嵌入要一到三分钟，同步 `POST` 会让浏览器和 curl 一起挂在那儿等。所以 `ingest` 立刻返 202 和 `doc_id`，流水线在后台跑，客户端轮询 `GET /api/kb/docs/:doc_id` 看 `status`。

不建 `jobs` 表的理由：**`documents.status` 本身就是进度**。D9 规定"每段一个事务、产物提交后才推进状态"，这条纪律本来就是为了断点续跑；既然状态在库里，进度就是一次查询，不需要第二套队列去和它同步——两套状态机迟早不一致。

**进程重启的处置**（这是异步方案真正的软肋）：启动时扫一遍 `status ∈ {normalized, chunked, indexed}` 的行，做两件事：

1. 检查产物是否齐（`normalized` 有没有基底、`chunked` 有没有块、`indexed` 是不是每块有向量）。状态前进了但产物缺 → 标 `failed(permanent, inconsistent)`，因为这说明上一轮写到一半被打断了。
2. 其余不自动续跑，只在 `GET /docs` 里标"可续跑"，由人 `POST /resume`。

不自动续跑的理由：改十次代码就重启十次，自动续跑等于打十轮 provider；而重启不属于 `M002` §13.1 的 `transient`，§8.3 写的是"自动重试**仅 transient**"。

### D4 纯函数边界：②③④ 的形状

```
normalize(input: Buffer, kind: 'md'|'html') -> {text, warnings[], droppedSections[]}
structure(text: string)                     -> {sections[{titlePath, span, level{declared,effective}, textHash}]}
chunk(sections, params)                     -> {chunks[{sectionId, span, text, overlapPrefixLen}]}
```

三个函数都不接受 `doc_id`、不接受时间、不接受回调。`doc_id` 由调用方在 `chunk` **之后**拼进 `chunk_id`——这样"同一份文本换一个 doc_id"仍能得到结构完全相同的派生层，测试可以只比结构不比 id。

这直接支撑 §12.1 的幂等验收：同一 fixture 跑两次，`structure` / `chunk` 的返回值必须**深度相等**，可以逐字段 diff，而不是"看着差不多"。

### D5 `chunk_id` 的拼接必须带分隔符

```js
chunk_id = sha256(doc_id + '\u0000' + title_path.join('\u0001') + '\u0000' + text).slice(0, 16)
```

用 NUL / SOH 做分隔符而不是 `|` 或 `>`：标题里本来就会出现顿号、冒号、`>`（M002 §10.1 拒绝把 title_path 拼成字符串，同一个理由在哈希这里也成立）。不加分隔符会撞：`["ab","c"]` 与 `["a","bc"]` 拼出来一样。

### D6 HTML→Markdown 自己写，且失败要可见

备选：引 `turndown`（破坏零依赖）、或起 headless 浏览器（为一个转换引一个 Chromium，不成立）。

自写一个只覆盖 7 类结构的转换器：`h1~h6`、`p`、`ul/ol/li`、`table`、`img`（保留 alt 与 src）、`a`（保留文本与 href）、`pre/code`（降级为缩进文本）。

**关键取舍**：不认识的标签不是静默丢弃，而是**降级为纯文本段落并记进 `dropped_tags`**，跟 §9.1 的 `dropped_sections` 同一思路。理由：静默丢标签会造出"内容少了一段但没人知道"的材料，而这种材料进了检索池就是断章取义。可见的降级至少能在审校时被发现。

### D7 向量：先实测再定批大小

`M002` §11.1 写"单批 64 条"是照厂商上限拍的，**不是**测出来的。实际限制可能是内存或响应体大小。所以：

- 第一版按 **16 条/批**实现，配置项 `KB_EMBED_BATCH` 可调；
- 用真实长度的块（800 字）实测 16 / 32 / 64 三档的成功率与耗时，选最大的稳定值，写回配置；
- 超时 30s/批，整篇设总超时（§11.1）。

**不做**：失败时降批重试。理由：那会让"同一篇材料两次跑出不同批数"，虽然不影响 `chunk_id`，但会让失败日志无法比对。批大小是配置，不是运行时变量。

**实测结论（2026-12-12，智谱 `embedding-3`，`tools/kb-provider-measure.mjs`）**：原定的「16 起步」没有必要，64 直接可用。

| 项 | 实测 |
|---|---|
| 单条长度 | 800 / 2500 / 4000 / 6000 / 8000 字全部通过（每 8000 字约 4800 token，`usage.prompt_tokens` 实测） |
| 批大小（每条约 800 字） | 16 → 546ms，32 → 814ms，64 → **1337ms**，全部通过 |
| 响应 `model` | 恒为 `"embedding-3"`，响应顶层只有 `data / model / object / usage`，**无任何版本串字段** |
| 维度 | 1024，与请求的 `dimensions` 一致 |

所以配置默认值定为 **`batch: 64`**，与 `M002` §11.1 一致，不需要为厂商限流改文档。
"单条 3072 token"这条上限没有撞到：8000 字（约 4800 token）仍被接受，保守取 8000 字作为实现侧上限即可。

**没有 key 时怎么办**：provider 封装写成可注入的（`embed({texts, dim, model})` 由构造期传入的 client 实现），另配一份 mock client 回放固定响应 fixture。这样第 2~6 组和第 8 组都能在 mock 下写完并验完，只有 `1.1`–`1.4` 的实测数字要等 key。**不许**为了让流水线"能跑"而把 mock 塞进默认路径——mock 只能由配置显式打开。

### D8 探针的执行点：摄入前，不是摄入中

`probe` 在**任何一次写入型摄入开始前**跑一次，结果缓存在进程内存里（同一进程生命周期内不重复调）。理由：探针本身是网络调用，每篇跑一次是浪费；但跨进程必须重跑，否则一个长期不重启的服务会带着过期判断工作。

漂移时的行为：**停止本次摄入**（不写任何 Document 行），返回 `failed` + `reason=substrate_changed`，并**不动基线**（§11.5.2 第 2 条：基线只许人删）。

**探针文本从哪来**：人工编写的固定短句，10~20 条，覆盖纯术语、数字加单位、整句断言三种形态各 ≥3 条，**不取自任何入库材料**。理由：探针测的是"同一模型对同一输入的输出是否稳定"，内容有没有医学意义不影响这件事；而一旦取自材料，材料换版或删档就会让探针和基线脱节——**而这个脱节恰好发生在最需要探针的时候**。代价：探针抓不到"模型对医学术语的敏感度变化"，但那不是探针的职责，那是 `M004` 的抽样查询要验的。

### D9 状态推进：每段一个事务，且只有一个写入口

```
received → normalized → chunked → indexed → published ──→ superseded（换版本）
                                                │
                                                └─────→ retired（撤回，可回来）
        any ──→ failed(stage, reason, retryable)   ← 横向诊断态，不占流程位置
```

八个标签，七个流程态 + `failed`。`failed` 不从属于某一段：它可以从任何一段落上去，也可以从它上面回到原处。块级另有四态（`active` / `superseded` / `retired` / `quarantined`），两套枚举各自进 CHECK 约束。

每段产物落库提交后才推进状态，避免"状态说 chunked 但块只写了一半"。重跑时按 `status` 决定从哪段起：已有 `normalized` 且 `basis_hash` 对得上就跳过 ②（§13.3）。

**唯一写入口**：所有 `status` 变更走 `kb/state.mjs` 的一个函数，它同时往 `status_log` 写一行（from / to / reason / actor / at）。裸 `UPDATE ... SET status` 一律算 bug——没有这一条，`status_log` 会缺记录而且查不出缺。

### D10 「可检索」是一个数据库视图，不是一个 WHERE 子句

```
CREATE VIEW v_searchable AS
  SELECT ... FROM chunks c JOIN documents d ON c.doc_id = d.doc_id AND c.doc_version = d.doc_version
  WHERE d.status = 'published' AND c.status = 'active';
```

`M003` 通过 `kb/query.mjs` 拿块，模块内部只查这个视图，**不导出任何能绕过它的句柄**。

理由：D5 是 fail-closed，如果"可检索"散落在各处 `WHERE` 里，`§15` 第 6 条（状态泄漏 0 次）只能证明"我写的那几处没漏"，证明不了系统没有第六个入口。做成视图，泄漏检查就退化成对视图的一次计数。

**检索不走 HTTP**：`M003` 的延迟预算是"1500 块 × 1024 维暴力余弦 ≤3ms"，一次 HTTP 序列化就能吃掉它。同进程 `import` 一个只读模块，既省掉序列化，也把"只许 `published`"封在模块里。HTTP 那五个接口只给运维。

### D11 换版：新版发布的那一刻原子接管

```
旧版 published ──┐
                 ├─ 同一事务 ──→ 旧版全树 superseded，新版 published
新版 indexed ────┘
```

注册、归一、切块、向量都可以慢慢来，**旧版在这期间一直可检索**；新版跑到 `indexed` 之后，用**一个事务**同时做"新版 `published`"和"旧版全树 `superseded`"。

理由：两个极端都不能要。登记时就撤旧版 → 新版跑到一半失败，检索池里一篇可用材料都没有；等异步清理 → 切换窗口里两版都在池子里，同一段话命中两次，引用还会指向两个不同的 `doc_version`。原子切换的代价是多一个事务边界（`6.5` 那条任务要按住这个写）。

### D12 差量：节级，不做块级

新版本进来时，比的是**节**：`(title_path, text_hash)` 两元组。

- 都相同 → 整节跳过，不重切、不重嵌；旧块整体平移 `delta = 新 body_start − 旧 body_start`，
  `chunk_id` 不变（它只吃 `doc_id + title_path + text`），向量直接复用；
- `text_hash` 变了 → 重切这一节，只有 `chunk_id` 变了的块重嵌；
- 新节 → 切 + 嵌；消失的节 → 旧块随旧版本一起在接管时标 `superseded`。

**为什么原稿的三元组里去掉 `span`**：内容没变而前面多了一段时，span 会整体平移，把 span 算进键
会让后面所有节都判成「变了」——差量等于没做。内容相同即意味着节内块的相对布局相同，
平移 delta 就能精确还原，所以 span 不是判据，是结果。

不做块级 diff 的理由：块身份是内容哈希，节内改一句话会让后面所有块的边界平移，块级 diff 就要做序列对齐（LCS 之类），复杂度翻几倍而收益只是"少嵌一两个块"。节级已经能砍掉 90% 的重算量（改一节只重算一节）。

**纪律**：差量只优化"重算的量"，不改变"结果的内容"。`§15` 第 5 条就是拿全量去证这件事。

### D13 `source_kind`：登记时的一次性参数，不是库里的字段

`M002` §2.2 说"`generated` 字段不需要存在"，指的是**入库后**每处下游都要记得判的那个标记字段。`source_kind`（`human` / `model`）不落库、不参与检索、不进交付，只在 `POST /ingest` 的入参上出现一次：值为 `model` 直接 400 拒收。

这不是绕过那条口径：模型生成文本仍然一个字都进不了库，而且没有任何"入库后靠标记降级使用"的通道——那个通道正是 §2.2 第 3 条要堵的东西。

### D14 `§15` 第 7 条：工具只出清单，不下判决

"块内至少 1 个可判定的断言"没法直接程序判定。做法是一条**启发式规则**：块内至少命中一项——数字+单位（`5g`、`135/85`）、阈值/区间、剂量频次（`每日 1 次`）、条件连词（`若…则…`、`除非`）。

命中不了一律进"待退回清单"，**只告警不拦入库**。理由：`§15` 原文说该"退回重排"，那是人做的动作；工具替人下判决，就会把一份合格但写法特殊的材料挡在门外。同时这条规则不能调模型去判——那会让一条确定性验收变成概率性的（`§4.1` 的纪律）。

### D15 目录类内容：双判据，且拿不准就保留

`M002` §9.1 要求目录 / 修订记录 / 参考文献 / 致谢一律丢弃并记 `dropped_sections`，但没给判据。

两条判据同时用：① 标题命中黑名单（`目录` / `Contents` / `修订记录` / `参考文献` / `致谢` / `Appendix`）→ 整节丢弃；② 一段正文里连续 ≥3 行匹配"编号 + 点线/大段空白 + 页码"→ 判为目录块丢弃。

**保守规则优先于两条判据**：拿不准就保留并告警，绝不静默丢。丢目录的代价是检索少几行噪声，丢正文的代价是那段话永远不在库里且没人知道——两者不对称。

## Risks / Trade-offs

| 风险 | 缓解 |
|---|---|
| `node:sqlite` 是 experimental，将来 API 变动 | 所有 SQL 走 `kb/db.mjs` 一层；换引擎改一个文件 |
| 手写 HTML→MD 漏结构（嵌套列表、合并单元格、脚注） | 只承诺 7 类结构；其余降级为文本并记 `dropped_tags`；用 M004 §3.1 要求的"含表格 html"当 fixture |
| 归一确定性做不到（正则边界、BOM、零宽字符） | golden fixture 两次跑比字节（§15 第 1 条），做成 CI 级断言而不是人工看 |
| 20MB 文件整读进内存，归一后可能膨胀 3~5 倍 | 离线可接受；若实测撑爆再改流式，不改契约 |
| 智谱单条 token 上限官方两处文档冲突（3072 vs 8K） | 接入时用 800 字块实测；超限就按 §11.1 截断并记 warning，不静默 |
| 真材料未到，合成 fixture 跑通不等于能用 | 明确区分"流水线跑通"与"材料能用"；后者必须等 M004 §3.1 的真材料 |
| **没有智谱 key 时整条流水线停在第 6 段** | provider 封装写成可注入 + 一份 mock 响应 fixture（`1.6`），前五段与发布门槛都能在 mock 下验完；`1.1`–`1.4` 的实测数字留空，key 到位当天补 |
| 后台任务在进程重启时被打断 | 启动时做一致性检查（状态前进了但产物缺 → `failed(inconsistent)`），续跑由人触发，不自动打 provider |

## Migration Plan

无历史数据，无迁移。

- **首次部署**：起服务 → 首次写入型请求时自动建 `data/kb.sqlite` 与全部表/视图/约束。
- **回滚**：删 `data/kb.sqlite` 与 `data/originals/`，重跑摄入。这就是 D1「派生层可重算」的直接兑现——不需要降级脚本。前提是原件能重新取回，所以 `data/originals.lock.json`（文件名 + sha256 + 来源 + 抓取日期）**要进版本库**，原件本身不进。
- **换 embedding 模型**：不动表结构（`vectors` 主键含 `model_version`），重嵌后并存，按 §11.3 比对通过再切默认版本。

## Open Questions

- **`authority` 由谁填、谁复核**：接口上是必填参数，但"谁有资格判一份材料是 `guideline` 还是 `consensus`"是流程问题，不是技术问题。当前按"登记人填、审校人复核"处理，不阻塞实现；等有了真实登记记录再定角色。
- ~~20MB 上限~~ 已收口：保持 20MB、不做分片（`M002` §17 已从「待确认」移入「已拍」）。

## 实现期回写（2026-12-12）

实现跑通后，有四处设计原稿的说法被证伪或自相矛盾，已在 `M002` 原地修订（DRAFT 允许），要点记在这里：

- **D2 表结构**：三张表主键带 `doc_version`，不是单 `doc_id`。`chunk_id` 只吃 `doc_id + title_path + text`，若 `doc_id` 随版本变，新版一进来所有 `chunk_id` 全变，「只换该换的块」直接不成立；而旧版本的行在接管前必须保留（D11），一个 `doc_id` 一行放不下两个版本。
- **D12 差量键**：`(title_path, text_hash)` 两元组，不是三元组。内容没变而前面多了一段时 `span` 会整体平移，算进键会让后面所有节都判成「变了」，差量等于没做。`span` 不是判据，是 `delta` 平移之后的结果。
- **D9 孤儿块的第三方向作废**：原写「并入父节的上一个兄弟节的末块」，做不了——块的 `span` 会越出所属节区间，违反「块只属于一节」与「块区间落在节区间内」两条不变量。过短节在结构层（`min_section_chars = 80`）解决，不到块层跨节补救。
- **§9.3 原子块与硬上限打架**：「宁可超长也不切」与「硬上限 800、超过必须切」互斥，还给表格留了「≤1200 字」的口子。实现按硬上限走（超限按行切 + 告警），`M002` 已把口径说准：硬上限是检索粒度的底线，优先于原子性。

另有一条**不是偏差、而是新增约束**：块标识不含序号。原设计没写这一条，实现期发现「同一标题路径下出现完全相同的文本」必须处理——塞序号进哈希会让「前面多一段」导致后面所有块标识全变，差量当场失效。改为：重复文本只保留第一块，后来的丢弃并告警。

**指纹去掉登记时刻（2026-12-12，评审 C3）**：`model_version = sha256(model + probe_set_hash)`，不再含 `registered_at`。原写法让同一模型换个库、或删库重建就换一个指纹，而 `vectors` 主键是 `(chunk_id, model_version)`——迁移时旧向量会挂在新指纹下被当成另一批。`9.4` 当时能过，是靠只比 `chunk_id` 与 `span`（都不含指纹）绕过去的。理由与代价见 `M002` §11.5.4；库内 19 条向量已用 `db.renameModelVersion` 改挂、未重嵌（模型没变，变的只是算法）。

**范围收窄（2026-12-12）：真材料只入 1 份。** 原 `tasks.md` 写「2 份真材料」，现定为 1 份。理由是第二份要证的命题——「差量换一份材料也成立」——已由 `9.2` 的两份异构 fixture（`notes.md` / `skip-level.md`，后者跨级标题）覆盖：改一节 / 加一节 / 删一节 × 全量/差量逐项比 `chunk_id` 与区间；真材料不可替代的作用只剩端到端与从零重建，1 份即足。连带作废「`data/originals/` 下放副本」：原件留 `data/sources/`（不进版本库），`lock.json` 只记字节哈希与来源。真材料的来源形态覆盖（表格 / 目录 / 双栏）留给 `M004` §3.1 的 3 份材料，登记即验证。
