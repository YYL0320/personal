# 0004. transport 零依赖自写，不引官方 openai SDK

- 状态：accepted
- 日期：2026-12-16

## 背景

`M007` v0.1 与 v0.2 原写"自写循环 + 官方 `openai` SDK，只让它发请求与解析 `tool_calls`，版本钉死"。这条写法有三个问题：

1. **仓库是零依赖的**：无 `package.json`、无 lockfile，`kb/` 与 `retrieval/` 全部用 Node 内置能力。引入 SDK 会带来第一份依赖树、第一次 `npm install`、第一份安全公告响应义务。
2. **我们只需要一种请求形状**：`POST /chat/completions`、Bearer 认证、解析 `choices[0].message.tool_calls` 与 `finish_reason`。这一层没有 SDK 才能做的事。
3. **升级面不可控**：SDK 的 major 会静默改解析行为，而我们的回归靠 `pack_hash` 与工具审计行，不靠 SDK 的 changelog。

## 决策

`runtime/transport.mjs` **自写**：Node 内置 `fetch` 发请求、手写 `tool_calls` 解析与 `finish_reason` 归一、`AbortController` 做超时与取消；**不引入官方 `openai` SDK，也不引入任何编排框架**。协议口径仍以 `M007` §4.6 为准（`tool_call.id` 回填、一 call 一 `tool` 消息、assistant 原样回显、`finish_reason` 矩阵）。

## 备选方案

- **官方 `openai` SDK + lockfile**：解析与重试现成，代价是零依赖这条从第一行代码就被推翻，且"SDK 怎么解析"会变成需要验证的未知数。
- **`fetch` 直接写在 `loop.mjs`**：省一个文件，但 v2 要开流式时只能改循环内部，验收也无法单独打传输层。
- **引一个轻量 HTTP 客户端**：只解决重试与超时，问题不在这一层，收益抵不过新依赖。
- **引编排框架（LangGraph / Agents SDK）**：状态被藏进框架，回合回放与预算验收都要看框架内部，与 `M007` D1/D3 直接冲突。

## 后果

- 好：零依赖、零升级面；传输层可以用打桩 `fetch` 单测（200 / 5xx / 空响应 / 超时四条路径）；v2 开流式只换 transport，loop 不动。
- 坏：协议细节自己维护——多 call 的 `delta.index` 累积、错误归一、非 JSON 响应都要自己写；MiMo 的协议行为变更只能靠 T1 能力矩阵与回归用例发现。
- 重新考虑的条件：需要跨供应商路由、需要 SDK 级的重试/追踪/批处理，或流式实现复杂到自写成本明显超过收益时，再开 ADR 推翻本条。
