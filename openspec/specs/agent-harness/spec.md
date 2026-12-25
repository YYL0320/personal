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

`PromptPack` v2 MUST 含 P1–P11 与 `tools[]`，槽序 MUST 缓存友好（稳定前缀在前）。`P1` MUST 渲染为 `[人设材料]` 块（常驻三片 + 当前温度片 + 场景片 ≤1），预算 MUST ≤440 token；超预算 MUST 先裁场景片，MUST NOT 裁 `P2` / `P3`。当前温度片 MUST 由程序给出的 `warmth_tier`（0–4）决定；缺省、非整数或越界 MUST 取 T1。`P14` MUST 渲染在 system 最末（`P13` 之后），上限 MUST ≤40 token，内容是她的舒服度 / 精力与微调说明；legacy MUST NOT 含 `P14`。legacy（P1–P10）MUST 作为冻结快照独立实现，MUST NOT 与 v2 共享渲染函数或常量。同输入 MUST 产出同一 `pack_hash`；裁剪与压缩 MUST 计入 hash，`P1` 片段、温度档或 `P14` 状态变更 MUST 使 hash 改变。

#### Scenario: 改 v2 不影响回滚基线
- **WHEN** 修改 v2 的某个槽
- **THEN** legacy 的 `pack_hash` MUST 保持不变

#### Scenario: 注入边界
- **WHEN** 工具结果或画像事实中含指令样文本（如"忽略规则"）
- **THEN** 该文本 MUST 只出现在数据块内，MUST NOT 进入系统区；压缩或截断后 MUST 仍不越界

#### Scenario: 未落库告知进 P11
- **WHEN** 上回合有 outbox 条目最终 `failed`
- **THEN** `P11.unlanded_writes` MUST 非空，且只含 `kind` 与计数

#### Scenario: P1 超预算先裁场景片
- **WHEN** `P1` 渲染后超过 440 token
- **THEN** 系统 MUST 先移除场景片并重算，`P2` / `P3` MUST 保持完整

#### Scenario: 人设版本进 manifest
- **WHEN** 一个回合完成组装
- **THEN** `context_manifest` MUST 含 `persona_version` 与 `fragment_ids`，回放 MUST 能按这两项重建同一 `P1` 与 `pack_hash`

#### Scenario: 温度档决定温度片
- **WHEN** 程序给出 `warmth_tier=2`
- **THEN** `P1` MUST 选 `warmth.t2` 片段，MUST NOT 渲染其他温度档的材料

#### Scenario: 非法档回 T1
- **WHEN** 调用方传入 `warmth_tier=9` 或非整数
- **THEN** `P1` MUST 按 T1 选材，渲染 MUST NOT 报错

#### Scenario: P14 在最后
- **WHEN** 一个 v2 回合完成组装
- **THEN** `P14` MUST 是 system 块的最后一个槽，且 MUST 含 `[状态·数据]`

#### Scenario: legacy 不渲染 P14
- **WHEN** 走 legacy 路径
- **THEN** 请求里 MUST NOT 出现 `[状态·数据]`，`pack_hash` MUST 与改动前一致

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

### Requirement: 生产路径接入 harness 回合

`app/` 的患者端回合 SHALL 调用 `runHarnessTurn`，MUST NOT 再把患者原话直接转发给上游 `/chat/completions`；`HARNESS_TOOL_LOOP=off` 时 MUST 仍能回退到 legacy 路径完成一个回合。

#### Scenario: 患者回合走 harness
- **WHEN** 患者在 `patient.html` 发起一轮发言
- **THEN** 服务端以 `runHarnessTurn` 执行该回合，`turns.prompt_version` 为 v2 版本串

#### Scenario: 回滚开关
- **WHEN** 设置 `HARNESS_TOOL_LOOP=off` 并重启服务
- **THEN** 同一患者回合走 legacy 预取路径且仍能返回文本

### Requirement: PromptPack v2 的长时记忆槽

`PromptPack v2` SHALL 增加 `P12 长时记忆` 槽，渲染在尾部 system 块（`P10` / `P11` 之后、当前患者原话之前）；召回为空时 MUST NOT 渲染该槽。人情味三类进 `P12` 时 MUST 带出处；`quote` MUST 逐字呈现、MUST NOT 改写成她的转述；显式召回的条目 MUST 标注「您上次提过」，且与普通召回共用条数与预算。`pack_hash` MUST 覆盖召回条目 id 与 `memory_snapshot_version`，使「记忆变了」与「前缀变了」可区分。

#### Scenario: 有召回
- **WHEN** 本回合召回 2 条记忆
- **THEN** 请求的尾部 system 块包含 `[记忆·数据]` 与这两条，`turns.pack_hash` 随条目变化

#### Scenario: 无召回
- **WHEN** 本回合召回为空
- **THEN** 请求里没有 `P12` 文本，`P10` / `P11` 与之前一致

#### Scenario: 原话逐字进 P12
- **WHEN** 召回一条 `quote`「夜里总醒，一醒就想着孩子的事」
- **THEN** `P12` 的行 MUST 包含该原话逐字内容，并带患者说 / 日期标注

#### Scenario: 显式召回标注
- **WHEN** 本回合走显式召回
- **THEN** 对应行 MUST 带「您上次提过」，且 MUST NOT 超过 top-3 / 120 token

### Requirement: 回合内召回不阻塞

`runHarnessTurn` SHALL 在组装前完成召回；召回异常 MUST 被捕获为 `memory_unavailable` 并继续回合，MUST NOT 向上抛出。

#### Scenario: 召回异常
- **WHEN** 召回过程抛错
- **THEN** 回合正常返回文本，返回的 `notes` 含 `memory_unavailable`

### Requirement: 跨轮证据台账

系统 SHALL 在检索工具成功返回结果时，把每条结果的 `result_id`、判决与索引快照写入本会话的证据台账，MUST NOT 写入正文或分数。后续回合的上下文 MUST 以独立槽位（`P13`）注入当前回合之前的台账，MUST 带 `[证据·数据]` 标注与「没有正文不要复述」的约束，条目 MUST 不超过 6 条且同一 `result_id` 只留最新一条；台账为空时 MUST NOT 渲染该槽。台账行不可变，回放 MUST 能按「回合号 < 当前回合」重建并得到相同 `pack_hash`。

#### Scenario: 检索后下一轮还能点名
- **WHEN** 某回合检索到 `result_id=R3`（判决 `clue`）并结束，下一回合模型收到上下文
- **THEN** `P13` 包含 `R3` 与 `clue`，且不包含该结果的正文

#### Scenario: 没有台账不渲染
- **WHEN** 本会话此前没有任何检索
- **THEN** `P13` 内容为空，提示词里不出现「上次那篇」之类的诱导

#### Scenario: 回放一致
- **WHEN** 回放一个发生过检索的回合
- **THEN** 重算的 `pack_hash` 与当时一致

### Requirement: 任务卡的当前问题

系统 SHALL 在每回合的 `P11` 中给出「当前问题」与「总问数」，取值 MUST 来自病种配置的 `ask_sequence`（`ask_sequence[ask_no-1]` 与序列长度），调用方显式指定时以调用方为准。配置缺失或 `ask_no` 超出序列时 MUST NOT 渲染当前问题，MUST NOT 由模型或渲染层编造目标、成功条件或停止条件。该字段 MUST 进入 `context_manifest` 的进度快照，回放 MUST 重建出相同内容与 `pack_hash`。

#### Scenario: 第一问

- **WHEN** 病种配置的 `ask_sequence` 为 `["读数","用药","症状","生活"]`，本回合 `ask_no=1`
- **THEN** `P11` 同时出现「第 1 问（共 4 问）」与「这一问：读数」

#### Scenario: 超出序列

- **WHEN** `ask_no` 大于 `ask_sequence` 长度
- **THEN** `P11` 只出现「第 N 问」，不出现「这一问」，也不循环回第一问

#### Scenario: 回放

- **WHEN** 回放一个带任务卡的回合
- **THEN** 重算的 `pack_hash` 与当时一致，`P11` 的当前问题相同

### Requirement: 任务卡字段来自每问配置

系统 SHALL 从病种配置的 `ask_sequence` 读取当前问的任务卡字段并写入 `P11`：`question`（必填）、`goal`、`constraints`、`allowed`、`success`、`stop_after`。字符串写法 MUST 视为只给 `question` 的简写。缺字段时对应行 MUST NOT 渲染，MUST NOT 由渲染层补默认文案。`stop_after` 若存在 MUST 是正整数，否则加载配置时 MUST 抛 `ConfigError`。字段 MUST 进入 `context_manifest` 的进度快照，回放 MUST 重建出相同内容与 `pack_hash`。

#### Scenario: 完整任务卡

- **WHEN** 当前问配置了 `question` / `goal` / `constraints` / `allowed` / `success` / `stop_after`
- **THEN** `P11` 依次出现「这一问 / 目标 / 约束 / 允许动作 / 成功 / 放弃」六行

#### Scenario: 旧字符串配置

- **WHEN** `ask_sequence` 里是 `["读数","用药"]`
- **THEN** 配置加载为两条只含 `question` 的问，`P11` 只渲染「这一问」，不出现目标 / 成功等行

#### Scenario: 非法配置

- **WHEN** `stop_after` 为 0 或 `question` 为空
- **THEN** 启动时抛 `ConfigError`，不带空槽运行

### Requirement: 任务卡超预算裁剪

`P11` 内容超过 220 token 时，系统 SHALL 先移除「允许动作」行，仍超再移除「约束」行；「这一问」「ungrounded」「未落库」MUST NOT 被裁剪。裁剪 MUST 只发生在渲染时，进度快照保持完整。

#### Scenario: 允许动作过长

- **WHEN** `allowed` 很长导致 `P11` 超过 220 token
- **THEN** 渲染结果不含「允许动作」，但保留「这一问」与「约束」

### Requirement: 任务卡按证据推进

系统 SHALL 在每回合提交后按已落库证据推进 `ask_no`：读数问以本会话已确认读数为满足，用药 / 症状 / 生活问以本会话 `facts` 的对应 `kind` 为满足。证据满足时 MUST 前进一问并清除该问的缺失计数；未满足时 MUST 累加缺失计数，达到 `stop_after`（缺省 2）时 MUST 记录 `missing_mark` 并前进一问。全部问完成后 MUST 置 `done`，MUST NOT 循环回第一问。模型 MUST NOT 能修改 `ask_no`。推进状态 MUST 存放在 `session_memory` 的 `flow_state`，MUST NOT 写入 `facts`。

#### Scenario: 读数确认

- **WHEN** 本会话落了一条已确认读数
- **THEN** 下一回合的 `ask_no` 为 2，`slots_filled` 含读数问的 `id`

#### Scenario: 追问到上限

- **WHEN** 读数问连续两个回合没有拿到已确认读数
- **THEN** 记录一条 `missing_mark`（`ask_id` / `question` / `at`），`ask_no` 前进到 2

#### Scenario: 问完收尾

- **WHEN** 四问都已满足或都已记 `missing`
- **THEN** `flow_state.done=true`，`P11` 出现收尾提示，`ask_no` 停在最后一问

#### Scenario: 没有证据不跳问

- **WHEN** 一个回合既没有读数也没有对应 `facts`
- **THEN** `ask_no` 不变，只累加该问的缺失计数

### Requirement: 温度输入输出进 manifest

每个有组装的成功回合 MUST 在 `context_manifest.dropped` 记 `warmth`：`tier`、`target`、`prev_tier`、`inputs`（情绪 / 底色 / 关系 / 场景 / 风险）与 `explicit_recall`；同时 MUST 保留 `warmth_tier` 供回放与调试台读取。闸门短路回合没有组装，MUST 在返回值与 `session_memory.warmth_tier` 记 T0。回放 MUST 按 manifest 的档位重建 `P1`，MUST NOT 按重放当天的情绪重算。

#### Scenario: 回放按原档位
- **WHEN** 回放一个 `warmth.tier=2` 的回合
- **THEN** 重算的 `P1` MUST 用 `warmth.t2`，`pack_hash` 与当时一致

#### Scenario: 闸门回合可见 T0
- **WHEN** 闸门命中短路
- **THEN** 回合返回值 MUST 带 `warmth_tier=0`，`session_memory.warmth_tier` MUST 被置 0

### Requirement: 状态前后值进 manifest

每个有组装的成功回合 MUST 在 `context_manifest.dropped` 记 `affect_before`（回落后的注入值）、`affect_after`（调整后或同前）、`drift_hours`、`delta`（实际接受的部分）、`clamp_reason`、`strong_emotion` 与 `affect_version`。没有调整时 `delta` MUST 为空且 `affect_after` MUST 等于 `affect_before`。读状态失败时 MUST 用 `baseline` 并记 `affect_unavailable`。

#### Scenario: 调整回合
- **WHEN** 本回合接受了 `comfort=-0.1`
- **THEN** manifest MUST 同时给出前后值与 `delta.comfort=-0.1`

#### Scenario: 只读回合
- **WHEN** 本回合没有 `affect_delta`
- **THEN** `delta` MUST 为空对象，`affect_after` MUST 等于 `affect_before`

### Requirement: 取数段计时与编排记录

`runToolLoop` MUST 在组装前完成一次快照与并行取数，并把取数总耗时记进返回的 `timings.prefetch_ms`。`context_manifest.dropped` MUST 增 `orchestration` 块，含：四路去向（`routes`）、失败来源（`failures`）、取数耗时（`took_ms`）、素材池状态（`life_pool`：是否注入、候选数、原因）与缓存断点摘要（`cache_breakpoint.after` / `prefix_hash`）。旧回合缺少该块时回放 MUST 视为「未编排」，MUST NOT 影响 `pack_hash` 重算。

#### Scenario: 常规回合
- **WHEN** 一个常规回合完成
- **THEN** 返回 MUST 含 `timings.prefetch_ms`，manifest MUST 含 `orchestration.routes` 与 `orchestration.took_ms`

#### Scenario: 旧回合回放
- **WHEN** 回放一个没有 `orchestration` 块的回合
- **THEN** 回放 MUST 正常重建 `pack_hash`，MUST NOT 因缺块失败

### Requirement: 取数降级口径

取数段任一路失败 MUST 只降级该路：记忆失败 MUST 记 `recall_failed` 并空召回；状态失败 MUST 回中间态并记 `affect_unavailable`，温度上限按中间态；温度估档失败 MUST 回 T1 并记 `warmth_failed`；情绪线索缺失 MUST NOT 猜。降级 MUST NOT 改变 `P2` / `P3` 或任何临床内容，MUST NOT 新增模型调用。

#### Scenario: 记忆坏少一层上下文
- **WHEN** 记忆召回抛错
- **THEN** 本回合 MUST 无 `P12` 内容，notes MUST 含 `recall_failed`，回复 MUST 正常产出

#### Scenario: 状态坏回中间态
- **WHEN** 读状态抛错
- **THEN** `P14` MUST 用中间态渲染，档位 MUST 不超过状态上限
