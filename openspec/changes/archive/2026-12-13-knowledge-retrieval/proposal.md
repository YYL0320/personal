# Proposal

## Why

`M002-知识摄入` 已实现并 `APPROVED`：库、七段流水线、71 条单测、8 项验收全过，`published` 块能取到了。但这些块**目前没有任何消费方**——`M003-知识检索` 定了"取、合、判、说、引"五件事，代码零行。不接检索，摄入只是一堆没人读的块。

开不了工的原因是设计里有一处洞必须自己补：`ADR 0001` 实测了 FTS5 的中文分词——`unicode61` 把整个 CJK 串当一个 token，`trigram` 双字词一律查不到（`钠盐` → 0 命中），而患者问的恰是"血压""吃药""盐"。ADR 因此决定摄入侧不建任何全文索引，并把词面方案**整块推给 `M003`**。`M003` §3.2 却仍写着"SQLite FTS5 索引"，没答这道题。照它实现，第一天就撞墙。

所以这次开两张：**先把 `M003` 那处补上（原地修订，`DRAFT` 允许）**，再按修订后的方案实现检索。

## What Changes

- **新增 `retrieval/` 目录**：检索的全部实现，与 `kb/` 平级、只读消费 `kb/query.mjs`。六块各自一个模块：检索池（`pool`）、查询改写（`query`）、词面路（`lexical`）、语义路（`semantic`）、融合与去重（`fuse`）、证据门槛与判定（`verdict`），外加 `cite`（引用解析）、`health`（健康状态）与 `gap`（缺口日志 / OOV 记录）。
- **词面路改为 lexicon 分词 + 精确词匹配 + 自建倒排**：不建 FTS5（`ADR 0001`）。索引在进程内构建（1500 块规模，全量载入内存），中文按 `config/lexicon/` 的词典切词后精确匹配，查询侧同样切词。判"像不像"仍用加权词覆盖率（`M003` §3.2），不用 BM25 绝对值。
- **补 `M003` §3.2 / §6.1 / §6.2**：词面路机制从 FTS5 改成词典倒排；六种故障里"索引不存在""词典空"的判据跟着改；顺手把 §3.6 那条已解除的依赖（`authority` 已由 `M002` §14.1 交付）和 §12.2 两条已落实的修订请求标结清。
- **新增 `config/lexicon/` 最小集**：高血压 + T2DM 的常见口语说法、药名别名、单位写法。这是词面路的前置条件，**排在检索代码之前**——词典没有，词面路召回率等于零。
- **新增证据门槛三档判决**：`answer` / `clue` / `none`，输入是结果的结构属性（`tier` + `authority` + `quote_ok` + `matched_by`），不是任何分数。`no_hit` 的默认值是 `unavailable`，必须走完可用性判定才能被改写成"真的没有"。
- **新增 `retrieval_health` 与 `path_status`**：一个对象三处出口（启动自检 / 每次查询 / `tools/probe/retrieval-health.mjs`）。核心字段是 `verdict_cap`（`full` / `limited` / `none`）——它回答的不是"服务活着吗"，而是"现在能下多严的判决"。
- **新增缺口日志 `gap_log`**：`no_hit` / `below_floor` / `unavailable` 三种空各落一条，形状一致、`verdict` 可区分，`weak_candidates[]` 必带。
- **不改**：摄入（`kb/`）、对话链路（`app/public/`）、形象层（`avatar/`）。检索不写话术、不认识患者。

**明确不在本变更内**（验收会挂起，不假装做过）：

- 话术与闸门 4（`gates/`、`dialog/` 尚未建立，无消费方）。
- 引用落库到会话层（`citation_id`、`answer_span` 归会话，检索只出 `quote_ok` 与 `basis_hash`）。
- `floor` 与 `margin` 的正式校准（校准集不存在，配置里标"未校准"，`verdict_cap` 落 `limited`）。
- 与 `M002` 的语义 chunk 化改造无关的一切。

## Capabilities

### New Capabilities

- `knowledge-retrieval`: 一个问题变成两路查询、两路结果合成一条、按证据资格判"能不能答"、以及"搜不到"与"路坏了"如何区分并被记录的全过程行为。覆盖查询改写三件事、词面覆盖率地板、语义路隐私档、分段到达与等待策略、RRF 与内容组去重、三档判决与降级阶梯、健康状态与 `verdict_cap`、缺口日志与引用可解析性。

### Modified Capabilities

（无。`knowledge-ingestion` 的行为不变，本变更只消费它的交付契约。`M003` 的修订是设计文档层，不改变已 `APPROVED` 的 `knowledge-ingestion` 规格。）

## Impact

**新增代码**

- `retrieval/`：`query` / `lexical` / `semantic` / `fuse` / `verdict` / `health` / `gap` 七个模块 + 一个公共入口，外加 `test/`。
- `config/lexicon/`：词典数据文件（术语归一、同义扩展、药名别名、单位写法），版本号随内容走。
- `tools/probe/retrieval-health.mjs`：一次性排查脚本（不算业务代码）。
- `tools/retrieval-acceptance.mjs`：`M003` §11 九条验收的执行脚本，挂起的条目打印原因。

**新增依赖与配置**

- **无 npm 包依赖**（沿用零依赖风格；倒排与覆盖率为纯内存计算）。
- 新增环境变量：`KB_QUERY_PRIVACY`（`off` / `derived` / `raw`，默认 `derived`）、`KB_RETRIEVAL_FLOOR`（未校准初值 0.42，必须带 `KB_RETRIEVAL_FLOOR_CALIBRATED=0`）。
- 复用已有 `ZHIPU_API_KEY`（查询向量化，与摄入同一个 provider 与 `model_version`）。

**对外契约**

- 对 `kb/`：只通过 `kb/query.mjs` 的三个出口取块（`listBlocks` / `getBlock` / `countBlocks`），不 import `kb/db.mjs`，不写 SQL，**不走 HTTP**。
- 对 harness（未建）：只交 `verdict` + 结果集 + `path_status`。不给分数，不给话术建议。
- 对 `M004`：交九条验收里可执行的七条（第 1–6、9 条）；第 7 条挂起（依赖闸门 4）、第 8 条合成可跑但真实数据待补。

**风险**

- **词面路可用性 = 词典覆盖率**。患者口语里词典没收录的表达，词面路召回不到。缓解：未登录词计入覆盖率分母（压低覆盖率而非虚高），并逐查询记 `oov_terms`。
- **库里只有一份 `supplement` 材料**（19 块，`tier=supplement` / `authority=consensus`）：`answer` 档在当前数据上**恒不可达**，验收第 7、8 条无法执行。本变更只承诺"门槛算得对"，不承诺"能判出 answer"。
- **无消费方**：`gates/` 不存在，检索的真实调用方还没写。本变更的验证只到模块级单测与验收脚本，**不等于"能接进会话"**。
