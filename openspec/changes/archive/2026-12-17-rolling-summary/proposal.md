# Proposal

## Why

`M009` §4.6 的 C4「会话摘要」与 `P5` 一直名存实亡：`session_memory.rolling_summary` 有列没人写，`P5` 读的是 `sessions.summary_text`，整个单元永远显示「本单元刚开头」。患者聊到第 10 轮，模型仍只能看最近 6 轮逐字，更早的内容没有导航。

## What Changes

- `runtime/memory.mjs` 增加 `buildRollingSummary` / `updateRollingSummary`：从 `transcript` 取最近 8 轮患者原话，截成 ≤120 字导航摘要，写入 `session_memory.rolling_summary` 与 `summary_turn_no`；内容没变不重写。
- `runtime/loop.mjs` 每 8 轮更新一次；`consolidateSession` 在会话结束时定稿。
- `P5` 优先取 `session_memory.rolling_summary`，旧数据回退 `sessions.summary_text`；`context_manifest.dropped.summary` 记下当回合实际使用的摘要，`tools/replay.mjs` 按快照重建，`pack_hash` 仍可回放。

**BREAKING**：无。摘要是程序抽取、不提新事实；没有 transcript 时不写。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `context-memory`: 增加「滚动摘要」——每 8 轮 / 会话结束生成 ≤120 字导航摘要，只做导航不做结论。
- `agent-harness`: `P5` 的数据源改为会话记忆的滚动摘要，并在回放快照里固定。

## Impact

- 代码：`runtime/memory.mjs`、`runtime/loop.mjs`、`tools/replay.mjs`、`runtime/test/memory.test.mjs`。
- 数据：`session_memory.rolling_summary` / `summary_turn_no` 开始有值；不新增表、不改列。
- 文档：`M009` §11、`docs/design/README.md`、`CHANGELOG.md`、`AGENTS.md`。
- 明确不做：模型生成的抽象摘要（`D10`：摘要只做导航）；摘要替代原文。
