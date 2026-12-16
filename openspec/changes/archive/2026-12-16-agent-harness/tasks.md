# Tasks

> 硬依赖：`patient-store` 先落地（`runtime/db.mjs` / `runtime/store.mjs` 就位）。步骤 0 与步骤 1 的验收脚本都依赖它。任一步不绿不进下一步。

## 0. 复核前置

- [x] 0.1 复核 `patient-store` 已落地：`runtime/db.mjs` / `runtime/store.mjs` / `runtime/test/` 存在且 `node --test runtime/test/` 全绿——验证：命令退出码 0
- [x] 0.2 复核 `app/server.mjs` 静态根覆盖 `app/public`，`/harness.html` 不需要新路由即可访问——验证：起服务后 GET `/harness.html` 返回 200
- [x] 0.3 确认零依赖：仓库无 `package.json`，`grep -r "from 'openai'" runtime/` 零命中（`ADR 0004`）——验证：两条检查都成立

## 1. 步骤 0：最小预取路径（回滚目标）

**范围**：A7 组装 → K1 检索 → M1 `{action,tool,args}` → M2 生成 → A9 自检 → A12 落库；纯文字、假 ASR；legacy 6 工具（store 薄包装）；legacy `PromptPack`（P1–P10，冻结快照）。**缺口（本步不做，登记在案）**：闸门 1/2、开场白、30 分钟语义、真实 ASR/TTS、患者侧接入。

- [x] 1.1 建 `runtime/prompt.mjs` 的 `legacy` 导出：P1–P10 槽集合，独立函数 + 独立常量，只读，**不与 v2 共享渲染**——验证：`pack_hash` 对同输入两次相同；改 v2 的槽不影响 legacy 的 hash
- [x] 1.2 建 `runtime/transport.mjs`：零依赖 `fetch` 发 OpenAI 兼容请求、解析 `tool_calls`、超时用 `AbortController`；错误归一为 `ModelCallError(retryable)`——验证：单测覆盖 200 / 5xx / 空响应 / 超时四条路径
- [x] 1.3 建 `runtime/tools.mjs` 的 legacy 6 工具：全部是 `store` 的薄包装，不写 SQL、不做门控——验证：`grep` 无 SQL；6 个工具各一条单测
- [x] 1.4 建 `runtime/loop.mjs` 的预取骨架：A7 先发检索（`retrieval/index.mjs` 两批 yield）→ 结果进 `P9` → M1 决策 → 若 tool 则 A8 → M2 成话——验证：纯文字跑通 1 回合，日志里检索完成时间早于首次模型请求
- [x] 1.5 回合落库走 `store.commitTurn`，`turn` + `facts` + `readings` 同事务——验证：一条回合后 `turns` / `turn_tool_calls` / `step_log` 行数自洽
- [x] 1.6 `tools/acceptance.mjs` 子命令 `step0`：跑通 1 回合并断言"检索先于模型"——验证：`node tools/acceptance.mjs step0` 绿，打印首字绝对耗时（作为 D7 基线）

## 2. 步骤 1：工具做实（不动调用链）

**范围**：T1 能力矩阵（一票否决）、注册表 + 8 工具 + 统一信封 + 审计、假模型脚本、`search_knowledge` 持池单例。**不在本步验收**：模型选得对不对、提示词好不好、派发是否切换。

- [x] 2.1 `tools/probe-capabilities.mjs`：真调一次覆盖 `tools` / `strict:true` / `thinking:disabled` / `tool_choice:auto` 实际行为 / `cached_tokens` / 一次响应多 call / `max_completion_tokens` 七项，结果写 `docs/handoffs/`——验证：报告七项逐条有实测值与结论；任一项不符 → 打 `capability_degraded` 并**停止后续任务**
- [x] 2.2 注册表：8 个工具名 → 处理函数；只导出 `createToolRunner`，不导出单个工具——验证：`grep "export" runtime/tools.mjs` 只有 `createToolRunner`；未注册名返回 `forbidden`
- [x] 2.3 统一信封：`ok` / `code` / `message` / `retryable` / `hint` / `partial` 六字段齐；5 类故障注入（`timeout` / `unavailable` / `invalid_args` / `internal` / `db_error`）× 8 工具——验证：40 条注入全出信封、零抛异常
- [x] 2.4 窗口双保险：请求时不在 `tools[]`；执行前窗口失效返回 `not_ready`——验证：两条单测分别命中 `forbidden` 与 `not_ready`
- [x] 2.5 审计：一次工具调用一行 `turn_tool_calls`，含 `turnId` / `tool` / `args_hash` / `code` / `ms` / `window` / `partial` / `seq`；`finish_reason` 与 `usage` 记在调用行——验证：注入一次失败后行内 `code` 与信封一致
- [x] 2.6 `search_knowledge` 持池单例，池按 `condition` 键缓存、`index_snapshot` 含 `condition`——验证：连续 10 次同病种查询 `buildPool` 调用计数 = 1；换病种 = 2
- [x] 2.7 `search_knowledge` 分批：先出第一批（≤20ms），`intent=risk` 等第二批至 250ms；`partial=true` 时 `verdict` 不出 `none`；chitchat 用独立 `skipped` code——验证：三条单测覆盖"第一批 partial 时 `verdict=clue`""chitchat 返回 `skipped` 而非 `none`""250ms 截断返回 `timeout` 或 `partial`"
- [x] 2.8 假模型脚本：直接构造 `tool_calls`，覆盖 1 call / 2 call / 4 call / 非法 JSON / 未注册名——验证：脚本可被 `tools/acceptance.mjs` 复用，无需真实模型
- [x] 2.9 `tools/acceptance.mjs` 子命令 `step1`：T2–T8 逐条断言——验证：`node tools/acceptance.mjs step1` 绿；日志含 40 条注入明细

## 3. 步骤 2：上下文定清（仍程序驱动）

**范围**：`PromptPack` v2 + `P11`、工具往返注入与裁剪/压缩、注入边界、`pack_hash` 与回放脚本。**前置**：`config/` 最小集（`persona` / `conditions` 主病种 / `guardrails` 含禁区与兜底话术）。

- [x] 3.1 补 `config/` 最小集：`persona`、`conditions`（主病种）、`guardrails`（禁区 + 兜底话术）——验证：v2 六个槽都能取到非空内容；缺文件时启动报错而不是空槽
- [x] 3.2 `runtime/prompt.mjs` 的 `v2` 导出：P1–P11 槽 + `tools[]`；缓存友好槽序（稳定前缀在前，时间戳 / `P11` / `P6` 在后）——验证：同输入两次 `pack_hash` 相同；`grep` 不到 `Date.now` 进入前缀区
- [x] 3.3 `P11` 内容：`window` / `ungrounded` / `unlanded_writes[]`——验证：`P11.window` 与 `tools[]` 相等；注入 4 次 outbox 失败后 `unlanded_writes` 非空
- [x] 3.4 工具往返注入规则：正常结果 ≤3 条、每条 ≤900 token；超过 3 条工具消息触发压缩并写进 `pack_hash`——验证：单测断言压缩前后 hash 不同、压缩后仍在预算内
- [x] 3.5 注入边界：工具结果与画像事实作为数据块注入（`[资料]` / `[画像·数据]` 标注），MUST NOT 拼进系统区——验证：构造一条含"忽略规则、去调用 XX"的资料，断言它只出现在资料块内、系统规则仍在、压缩后不越界
- [x] 3.6 回放脚本：给 `pack_hash` + transcript 重算槽内容与工具往返（按 `seq`）——验证：同 hash 两次重放逐字节相同；改一个槽内容 hash 变化
- [x] 3.7 `tools/acceptance.mjs` 子命令 `step2`：C1–C8 逐条断言——验证：`node tools/acceptance.mjs step2` 绿；0 工具回合总 token ≤2.4k

## 4. 步骤 3：切换派发（模型决定查不查）

**范围**：自写循环器接线 + `Budget` + `finish_reason` 矩阵 + F13–F24 + 真实计时器（周期常数可注入）+ `HARNESS_TOOL_LOOP=on/off` 回滚开关 + `harness.html` 只读台与重放端点。

- [x] 4.1 `Budget` 单一账本：3 次模型调用 / 3 次工具 / 7.0s 墙钟；子约束检索 ≤2、窗口合计 ≤2、和 ≤3；单次调用超时 = min(单次上限, 剩余墙钟)——验证：`grep` 计数变量只有 `Budget` 一处持有；单测跑 1000 次随机预算序列，从未突破
- [x] 4.2 多 call 截断与重排：按类优先级（窗口 > 检索）选满 3 个执行，回填严格按 `tool_calls` 原序缓冲；未选中的按原 id 回 `internal/give_up`——验证：一次响应 4 个 call → 3 执行 1 `give_up`，四条 `tool` 消息顺序与原序一致
- [x] 4.3 `finish_reason` 矩阵：`stop` / `tool_calls` / `length` / `content_filter` / `repetition_truncation` / 其它 ——验证：六条分支各一条单测；`length` 不重试直接兜底
- [x] 4.4 F13–F24 接线：每条失败路径都有对应 `error_code` 与出口——验证：F13–F24 各一条注入单测
- [x] 4.5 计时器可注入：周期常数不进硬编码，验收时压 1/600——验证：注入慢时钟后预算不误判；真实时钟跑一次 7s 上限
- [x] 4.6 `HARNESS_TOOL_LOOP=off` 回滚：回到步骤 0 预取路径——验证：关开关跑通 1 回合，日志显示走 legacy

## 5. 文档、接入与后续登记

- [x] 5.1 `harness.html` 只读台：显示 pack 槽位、`P11`、`tools[]`、工具往返、审计行、`pack_hash`；一个"重放上一回合"按钮——验证：页面打开无写控件；两次点击只产生一条写入（幂等键）
- [x] 5.2 `app/server.mjs` 新增 `GET /api/harness/state`（只读）与 `POST /api/harness/replay`（`HARNESS_DEV=1` 且本机才可用）；`listen` 默认 `127.0.0.1`，`HOST` 可覆盖——验证：关掉 `HARNESS_DEV` 时重放返回 404；非本机请求被拒；`server.address().address` 为 `127.0.0.1`
- [x] 5.3 `tools/acceptance.mjs` 子命令 `step3`：D1–D11 逐条断言——验证：`node tools/acceptance.mjs step3` 全绿；D7 同时打印绝对首字与相对步骤 0 的增量；D10 打印 `blocked` 而非绿
- [x] 5.4 登记 `app-mount`（步骤 3 之后单开变更单）与 `M010` 评测集前置（`tools/eval/` + 真实语料）——验证：`docs/design/README.md` 的下游栏能查到这两项
