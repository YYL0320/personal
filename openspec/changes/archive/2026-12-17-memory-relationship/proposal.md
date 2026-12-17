# Proposal

## Why

`M009` Phase 3 的情节巩固已把「这次发生了什么」写成 `memory_events`，但「我们认识多久了、聊过几次」仍没有落点：开场白无法自然地接「咱们上次聊到……」，`P12` 里也没有关系线索。`M009` §4.7 的「关系时间线」在 v1 只有表结构，没有写入与召回。

## What Changes

- `runtime/store.mjs` 增加 `sessionStats(patient_id)`：按 `turn_count > 0` 数真正聊过的会话，返回次数、首次与最近一次的开始时间（SQL 仍只在本文件）。
- `runtime/memory.mjs` 的 `consolidateSession` 在会话结束时写 `memory_items(kind='relationship', key='relationship.timeline')`，值形如 `聊过 2 次｜第一次 12-16｜上次 12-17`；同会话重复巩固幂等，新会话自动取代旧值。
- 召回侧只加一条门控：关系时间线只在**开场**（`turn_no === 1`）被置顶参与召回，其他回合必须词面命中才可能出现，避免每回合都提「我们聊过几次」。
- 空开空关（`turn_count = 0`）不计一次见面。

**BREAKING**：无。关系时间线是新增的 `memory_items` 行；`MEMORY_RECALL=off` 时照旧不召回。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `context-memory`: 增加「关系时间线的写入与开场召回」——按聊过的会话计数、值格式稳定、开场置顶、其他回合不补位。

## Impact

- 代码：`runtime/store.mjs`（`sessionStats`）、`runtime/memory.mjs`（巩固写入 + 开场置顶）、`runtime/test/memory.test.mjs`、`tools/memory-acceptance.mjs`。
- 数据：`memory_items` 增加一条 `kind=relationship` 的行，随会话推进走取代链；不新增表、不改列。
- 文档：`docs/design/M009` §11、`docs/design/README.md`、`docs/design/CHANGELOG.md`、`AGENTS.md`。
- 明确不做：衰减 / TTL（保留期待合规确认，`M009` §13 第 1 条）、保守合并、关系「信任标记」。
