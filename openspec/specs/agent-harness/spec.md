# agent-harness Specification

## Purpose
把"谁决定查不查、工具怎么执行、失败怎么回到模型、一回合几次、上下文放什么、怎么回滚与回放"从文档变成可验收的行为：程序管步、模型管步内三个自由度；8 个工具走同一个执行环；预算一本账；任何异常只回信不炸循环。

## Requirements

### Requirement: 四步落地，逐步过门

落地 MUST 分四步：步骤 0 最小预取路径（A7 → K1 → M1 → M2 → A9 → A12，纯文字、假 ASR）、步骤 1 工具做实、步骤 2 上下文定清、步骤 3 切换派发。每一步 MUST 有可运行的验收脚本与日志证据；上一步未全绿 MUST NOT 进入下一步。步骤 0 MUST 作为回滚目标保留。

#### Scenario: 上一步不绿不前进
- **WHEN** 步骤 1 的验收脚本有任一断言失败
- **THEN** 步骤 2 的工作 MUST NOT 开始

#### Scenario: 步骤 0 的缺口不冒充已完成
- **WHEN** 查看步骤 0 的验收记录
- **THEN** 闸门 1/2、开场白、30 分钟语义 MUST 被明确列为缺口，MUST NOT 计入通过项

### Requirement: 能力矩阵一票否决

步骤 1 开始前 MUST 真调一次能力矩阵，覆盖 `tools`、`strict:true`、`thinking:disabled`、`tool_choice` 实际行为、`cached_tokens`、一次响应多 call、`max_completion_tokens`。任一项与预期不符 MUST 停止在派发之前并留下实测结论。

#### Scenario: strict 不可用时停住
- **WHEN** 实测发现 `strict:true` 被忽略
- **THEN** 系统 MUST NOT 继续步骤 2/3，MUST 记录 `capability_degraded` 与实测证据

### Requirement: 程序管步，模型管步内动作

步序、闸门、预算、落库 MUST 由程序持有。模型 MUST 只在当前步内拥有三个自由度：查不查（`search_knowledge`）、换不换说法、查几次。闸门命中 MUST 短路，模型 MUST NOT 参与判定。

#### Scenario: 闸门命中不调模型
- **WHEN** 急症或冲突闸门命中
- **THEN** 回合 MUST 直接输出固定话术，MUST NOT 发起任何模型请求

### Requirement: 工具只经统一执行环

8 个工具 MUST 只能通过 `createToolRunner` 创建的执行环调用；模块 MUST NOT 导出单个工具。窗口内工具用 `tools[]` 可见性表达；请求时不在 `tools[]` 的工具 MUST 返回 `forbidden`，执行前窗口失效 MUST 返回 `not_ready`。工具层 MUST NOT 写 SQL。

#### Scenario: 窗口外工具不可见
- **WHEN** 当前窗口不是读数窗口，模型仍请求 `record_reading`
- **THEN** 执行环 MUST 返回 `forbidden`，MUST NOT 执行

#### Scenario: 窗口在请求与执行之间关闭
- **WHEN** 请求时工具在 `tools[]`，执行前窗口已失效
- **THEN** 执行环 MUST 返回 `not_ready`，MUST NOT 执行

### Requirement: 统一信封，异常不抛出

任何工具（含程序工具）MUST 只返回统一信封（`ok` / `code` / `message` / `retryable` / `hint` / `partial`），MUST NOT 抛异常。故障 MUST 覆盖五类：`timeout`、`unavailable`、`invalid_args`、`internal`、`db_error`。

#### Scenario: 数据库异常也回信封
- **WHEN** 工具遇到 `SQLITE_BUSY` 或磁盘写失败
- **THEN** 执行环 MUST 返回 `internal` 或 `db_error` 信封；写类工具 MUST 走 outbox，MUST NOT 让异常冒到回合外

#### Scenario: 一次响应多个 call 每条都有回填
- **WHEN** 一次响应返回 n 个 `tool_calls`
- **THEN** MUST 产生 n 条 `role:"tool"` 消息，`tool_call_id` 一一对齐；参数非法的 call MUST 也回一条，MUST NOT 缺 id

### Requirement: 预算一本账

一个回合 MUST 只由 `Budget` 持有计数：模型调用 3 次、模型发起的工具调用 3 次、S4 墙钟 7.0s。工具侧子约束为检索 ≤2、窗口工具合计 ≤2、两者之和 ≤3。单次模型调用超时 MUST 取 `min(单次上限, 剩余墙钟)`；同参重试 MUST NOT 占模型调用额度，但 MUST 占重试额度与墙钟。

#### Scenario: 子约束之和不超过硬顶
- **WHEN** 模型一回合内请求 2 次检索 + 2 次窗口工具
- **THEN** 实际执行 MUST 不超过 3 次，未执行的 call MUST 收到 `internal/give_up` 信封并在审计记 `budget_exhausted`

#### Scenario: 重排执行但按原序回填
- **WHEN** 一次响应同时含窗口工具与检索调用且额度只够 3 个
- **THEN** 执行顺序 MUST 为窗口优先，回填消息顺序 MUST 与 `tool_calls` 原序一致，未选中的 MUST 按原 id 回 `give_up`

#### Scenario: 墙钟截断不影响单次上限
- **WHEN** 剩余墙钟只剩 1.2s
- **THEN** 下一次模型调用的超时 MUST 为 1.2s，而不是单次上限

### Requirement: 零依赖 transport 与非流式 v1

传输层 MUST 零依赖自写（`ADR 0004`），MUST NOT 引入官方 `openai` SDK 或任何编排框架。v1 MUST 用非流式：收完整响应、`finish_reason` 到达后才执行工具。`thinking` MUST 显式关闭。`finish_reason` MUST 按矩阵处理 `stop` / `tool_calls` / `length` / `content_filter` / `repetition_truncation` / 其它 / 空。

#### Scenario: 截断不当正常回答
- **WHEN** `finish_reason` 为 `length`
- **THEN** MUST 走兜底句并记 `llm_truncated`，MUST NOT 重试

#### Scenario: transport 与 loop 分层
- **WHEN** 检查依赖
- **THEN** `runtime/loop.mjs` MUST NOT 直接发 HTTP；请求只出现在 `runtime/transport.mjs`

### Requirement: `search_knowledge` 的池、partial 与 skipped

检索池 MUST 按 `condition` 键缓存复用，`index_snapshot` MUST 含 `condition`。模型发起的检索 MUST 等到 250ms 内的第二批；`partial=true` 时 `verdict` MUST NOT 为 `none`（最多 `clue`）。chitchat 短路 MUST 用独立 `skipped` code，MUST NOT 复用 `none`。返回项 MUST NOT 带分数。

#### Scenario: 未查全不说成没资料
- **WHEN** 第一批返回可用结果但语义路尚未跑完
- **THEN** 信封 MUST 标 `partial:true`，`verdict` MUST 为 `clue` 或 `answer`，MUST NOT 为 `none`

#### Scenario: 换病种不复用旧池
- **WHEN** 同一进程内先查病种 A 再查病种 B
- **THEN** 池 MUST 重建一次（累计构建 2 次），`index_snapshot` MUST 不同

### Requirement: `PromptPack` v2 与 legacy 冻结

`PromptPack` v2 MUST 含 P1–P11 与 `tools[]`，槽序 MUST 缓存友好（稳定前缀在前）。legacy（P1–P10）MUST 作为冻结快照独立实现，MUST NOT 与 v2 共享渲染函数或常量。同输入 MUST 产出同一 `pack_hash`；裁剪与压缩 MUST 计入 hash。

#### Scenario: 改 v2 不影响回滚基线
- **WHEN** 修改 v2 的某个槽
- **THEN** legacy 的 `pack_hash` MUST 保持不变

#### Scenario: 注入边界
- **WHEN** 工具结果或画像事实中含指令样文本（如"忽略规则"）
- **THEN** 该文本 MUST 只出现在数据块内，MUST NOT 进入系统区；压缩或截断后 MUST 仍不越界

#### Scenario: 未落库告知进 P11
- **WHEN** 上回合有 outbox 条目最终 `failed`
- **THEN** `P11.unlanded_writes` MUST 非空，且只含 `kind` 与计数

### Requirement: 可回滚

回合 MUST 受 `HARNESS_TOOL_LOOP=on/off` 开关控制；`off` 时 MUST 回到步骤 0 的最小预取路径并跑通 1 回合。

#### Scenario: 关开关回旧路径
- **WHEN** `HARNESS_TOOL_LOOP=off`
- **THEN** 回合 MUST 走 legacy 预取路径，MUST NOT 出现模型自主工具调用

### Requirement: 调试台只读并支持重放

`app/public/harness.html` MUST 只读展示 pack 槽位、`P11`、`tools[]`、工具往返、审计行、`pack_hash`，并提供一个"重放上一回合"动作。重放 MUST 走同一个 `ToolRunner`，重复写靠幂等键去重。页面 MUST NOT 提供自由填写工具参数的写控件。读端点 MUST 为 `GET /api/harness/state`，重放端点 MUST 为 `POST /api/harness/replay` 且仅在 `HARNESS_DEV=1` 且本机访问时可用。服务 MUST 默认绑 `127.0.0.1`（`HOST` 可覆盖）。

#### Scenario: 开发模式关闭时无重放入口
- **WHEN** `HARNESS_DEV` 未设，请求 `POST /api/harness/replay`
- **THEN** MUST 返回 404，MUST NOT 触发任何写入

#### Scenario: 重放两次只写一条
- **WHEN** 连续点击两次"重放上一回合"
- **THEN** 写类工具 MUST 因幂等键只落一行

#### Scenario: 默认不暴露到局域网
- **WHEN** 未设置 `HOST` 启动服务
- **THEN** 监听地址 MUST 为 `127.0.0.1`
