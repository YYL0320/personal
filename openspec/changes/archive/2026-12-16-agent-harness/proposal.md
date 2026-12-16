# Proposal

## Why

`M005` 的回合管线把"先预取检索、再让模型说话"写死了，模型的任务从"判断要不要查"退化成"把已给的证据圆进去"；也没有执行环、没有协议闭环、没有预算账本、没有失败出口。`M007`/`M008`/`M009` 已经把这五件事重新划过一遍（程序管步、工具三分法、统一信封、预算一本账、只回信不抛），但代码零行。

同时有两处前提必须先落：患者库（`patient-store`）先于本变更；`transport` 不引官方 SDK（`ADR 0004`），否则"零依赖"这条从第一行代码就被推翻。

## What Changes

- **`runtime/` 七个文件**：`transport.mjs`（零依赖、非流式 v1）、`tools.mjs`（注册表 + 8 工具 + 统一信封 + 审计）、`loop.mjs`（自写循环 + `Budget`）、`prompt.mjs`（`legacy` 冻结快照 + `v2` 两套导出）、`app/public/harness.html`（只读 + 重放）、`tools/probe-capabilities.mjs`、`tools/acceptance.mjs`。硬上限：`tools.mjs` 超 600 行才把 `search_knowledge` 拆出。
- **四个步骤，每步自带验收门，前一步不绿不进下一步**：
  - **步骤 0 最小预取路径**（A7 → K1 → M1 → M2 → A9 → A12，纯文字、假 ASR）——作回滚目标；闸门 1/2、开场、30 分钟语义**不在本步**，列为缺口。
  - **步骤 1 工具做实**（不动调用链）——T1 能力矩阵**一票否决**：`tools` / `strict` / `thinking` / `tool_choice` / `cached_tokens` / 多 call / `max_completion_tokens`，任一项不符就停在派发之前。
  - **步骤 2 上下文定清**（仍程序驱动）——`PromptPack` v2 + `P11`、工具往返注入与裁剪压缩、注入边界、`pack_hash` 与回放。前置：补 `config/` 最小集（`persona` / `conditions` 主病种 / `guardrails`）。
  - **步骤 3 切换派发**——循环器 + 预算 + `finish_reason` 矩阵 + F13–F24 + 真实计时器（周期常数可注入）+ `HARNESS_TOOL_LOOP=on/off` 回滚开关。
- **预算口径钉死**：3 次模型调用 / 3 次工具 / 7.0s 墙钟；工具侧子约束检索 ≤2、窗口合计 ≤2、**和 ≤3**；执行按类优先级重排（窗口优先），回填严格按 `tool_calls` 原序缓冲，未选中的按原 id 回 `internal/give_up`。
- **`write_fact` 不传 `confidence`**：由 store 赋值并回带；返回 `ok/pending/outbox_id`。
- **`search_knowledge`**：池按 `condition` 缓存；`partial=true` 时 `verdict` 不出 `none`；`skipped` 与 `none` 分列（chitchat 用独立 code）；模型发起的检索等到 250ms 内第二批。
- **`harness.html` 只读 + 重放**：新增 `GET /api/harness/state`（只读）与 `POST /api/harness/replay`（`HARNESS_DEV=1` + 本机才可用）；重放走同一 `ToolRunner`，靠幂等键去重；不提供自由填参的写入口。`server.listen` 默认绑 `127.0.0.1`（`HOST` 可覆盖）。

**明确不在本变更内**：`app-mount`（把 runtime 接进真实对话路径）、`M010` 评测题集与 `tools/eval/`（D10 标 blocked）、流式 transport（v2 适配器）、`gates/` 独立项目、C3 记忆写入侧、真实临床语料补库。

## Capabilities

### New Capabilities

- `agent-harness`: 一个回合里"谁决定查不查、工具怎么被执行、失败怎么回到模型、一回合几次、上下文里放什么、怎么回滚与回放"的全过程行为。覆盖四个步骤的门、T1 能力矩阵、8 工具与统一信封、预算与截断重排、`finish_reason` 矩阵与 F13–F24、`PromptPack` v2 与注入边界、只读调试台与重放。

### Modified Capabilities

（无。`M005` §4.3–§4.8 被本变更取代，但那是设计文档层；`knowledge-retrieval` 的对外契约不变，只改池缓存键。）

## Impact

**新增代码**

- `runtime/transport.mjs`、`runtime/tools.mjs`、`runtime/loop.mjs`、`runtime/prompt.mjs`；`app/public/harness.html`；`tools/probe-capabilities.mjs`、`tools/acceptance.mjs`；测试在 `runtime/test/`。

**改动既有代码**

- `app/server.mjs`：新增两个 harness 端点；`listen` 默认 `127.0.0.1`。
- `retrieval/index.mjs` / `kb/index.mjs`：池缓存改按 `condition` 键的惰性 Map，`index_snapshot` 口径含 `condition`；调用方签名不变。

**依赖与配置**

- 零 npm 依赖（`ADR 0004`）。新增环境变量 `HARNESS_TOOL_LOOP`（`on`/`off`，默认 `off` 至步骤 3 完成）、`HARNESS_DEV`（`1` 才开重放）、`HOST`（默认 `127.0.0.1`）。
- 复用 `ZHIPU_API_KEY` 与 `app/.env` 的 MiMo 配置。

**风险**

- 非流式把首字再推后 0.3–0.8s，而四条延迟红线 0/4：D7 同时记绝对首字与相对步骤 0 的增量，绝对红线归 `docs/main` v0.4 待决第 1 条，本变更不承诺过线。
- 步骤 0 从零建整条管线，患者侧路径冻结：本变更的全部验证面是脚本与 `harness.html`，不等于"患者侧能听到"。
- D10 工具选择质量依赖 `tools/eval/` 与真实语料（当前库只有 19 块），标 blocked，未就绪不得出绿。
