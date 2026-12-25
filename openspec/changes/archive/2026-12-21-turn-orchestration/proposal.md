# Proposal

## Why

`M011` §6.10 写完了单回合编排的目标态：端点后本地取数并行、组装顺序与缓存断点、句缓冲与打断取消、回合后 outbox。实现侧还是串行：`runtime/loop.mjs` 先读会话、再召回记忆、再读状态、再估温度，任一段慢或坏都会拖住后面；组装顺序没有「稳定前缀」的显式记录；回合末的人情味记忆、状态写回、温度档直接同步写在返回路径上；打断只作废客户端 TTS，不会取消服务端尚未提交的写入。

本期把 `M011` 步骤 6 落地：一次快照 + 并行取数、缓存断点标记、outbox、打断取消，以及 A21–A23 验收。生活素材池保持不注入（v1 虚线）。

## What Changes

- 新增 `runtime/orchestrate.mjs`：`takeTurnSnapshot`（回合开始一次读：会话记忆 / 画像 / 近期回合 / 状态行 / 情绪项 / 会话统计 / 证据台账 / 未落库计数 / 滚动摘要）与 `prefetchTurnContext`（记忆召回 + 状态回落 + 情绪线索 + 素材候选并行，汇合后定温度；每路失败只记 note，不阻塞）。
- 新增 `runtime/outbox.mjs`：回合后写入队列（内存队列 + `outbox` 表一条持久记录），handler 按 `kind` 注册，失败重试 ≤3 次后记 `failed`，支持按 `(session_id, turn_no)` 丢弃未提交条目。
- `runtime/store.mjs`：新增 `landOutbox` / `failOutbox` / `dropOutboxTurn`，供 outbox 队列推进与取消；`outbox` 表结构不变（不加迁移）。
- `runtime/loop.mjs`：取数段改走 `orchestrate`（一次快照 + 并行 + `timings.prefetch_ms` + `manifest.orchestration` 记路由与耗时）；回合末的人情味记忆、状态写回、温度档改走 outbox；`aborted` 回合不写 `quote` / `feeling`。
- `runtime/prompt.mjs`：`buildV2Pack` 增 `cache_breakpoint`（`after: 'P13'`、稳定槽清单、`prefix_hash`、`supported: false`），只记录不改消息结构——供应商缓存未验证，退化为「前缀稳定」。
- `app/mount.mjs`：建 outbox 并注册 handler；新增 `cancelTurn` / `flushOutbox`；会话关闭时先 flush 再巩固。
- `app/server.mjs`：新增 `POST /api/session/turn/cancel`。
- `app/public/patient.js`：新按下即清 TTS 句队列、作废本轮、通知服务端取消；记录 `lastTurnNo`。
- 验收：新增 `tools/turn-orchestration-acceptance.mjs`（A21–A23）；`tools/affect-acceptance.mjs` / `memory-acceptance.mjs` / `mount-acceptance.mjs` / `acceptance.mjs step3` 回归。
- 文档同步：`M011` §6.10 / §7 步骤 6 / §8、`docs/design/README.md`、`docs/design/CHANGELOG.md`、`AGENTS.md`。

**BREAKING**：无。返回形状只增字段（`orchestration` / `timings.prefetch_ms`）；`HARNESS_TOOL_LOOP=off` 的 legacy 路径不取快照、不接 outbox；不新增任何模型调用。

## Capabilities

### New Capabilities

- `turn-orchestration`: 单回合四段时序（松手后本地并行取数 → 组装 → 生成 → 回合后写入），含一次快照、故障隔离、缓存断点标记、打断取消与 outbox；不含素材注入、不含空闲巩固。

### Modified Capabilities

- `agent-harness`：取数段计时与降级口径（`recall_failed` / `affect_unavailable` / `warmth_failed`）、`context_manifest.orchestration`、`PromptPack` 的 `cache_breakpoint` 记录、打断时未提交写入的丢弃。
- `patient-app`：打断后清空句队列并调用取消接口；回合返回带 `turn_no` 供客户端取消定位。

## Impact

- 代码：`runtime/orchestrate.mjs`（新）、`runtime/outbox.mjs`（新）、`runtime/loop.mjs`、`runtime/prompt.mjs`、`runtime/store.mjs`、`app/mount.mjs`、`app/server.mjs`、`app/public/patient.js`；新增 `tools/turn-orchestration-acceptance.mjs`。
- 数据：无迁移；`outbox` 表复用（新增 `kind`：`humane_memory` / `affect_state` / `warmth_tier`）。
- 明确不做：素材池注入、换流式 TTS / S2S、空闲巩固、记忆投毒检测、`P6` 流式生成（外部接口仍非流式）。
