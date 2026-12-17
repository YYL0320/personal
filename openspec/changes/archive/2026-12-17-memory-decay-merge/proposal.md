# Proposal

## Why

`M009` §5.6 的衰减与保守合并设计在 2026-12-17 已写全，但一直没实现：老条目永远不会降权/归档，跨会话重复情节也没有链接，「用过没有」这个字段没人消费。

## What Changes

- 迁移 v3：`memory_items` 加 `decay_at`（`ALTER TABLE ... ADD COLUMN`），召回按它过滤；不动既有行。
- `runtime/memory.mjs`：
  - `HALF_LIFE_DAYS` / `DECAY_ARCHIVE_FLOOR` / `isDecayExempt` / `decayScore` / `decayAtOf`；
  - 召回跳过 `decay_at <= now` 的条目与情节（`dropped.reason='decayed'`）；
  - 巩固时给情节写预计归档时间；同患者同类型、标题词面 Jaccard ≥ 0.8 时只写 `memory_links(relation='supports')`，不改证据。
- `runtime/store.mjs`：`listPatients`、`archiveMemory`（置 `decay_at` + `update` 审计）、`markEventDecay`（只填空值）、`linkMemoryEvents`（校验同患者）、`listMemoryLinks`。
- `tools/memory-decay.mjs`：离线周批处理——归档 `decayed < 0.15 && use_count=0` 的非豁免条目，回填情节归档时间。
- 治理页显示「已归档」与归档时间。
- 验收：`memory-acceptance` 增 `G17`（衰减）/ `G18`（合并），13/13。

**BREAKING**：无。迁移只加列；旧数据 `decay_at` 为 `NULL`，行为与现在一致。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `context-memory`: 增加衰减归档与保守合并的要求。

## Impact

- 代码：`runtime/db.mjs`、`runtime/store.mjs`、`runtime/memory.mjs`、`tools/memory-decay.mjs`、`app/public/memory.js`。
- 数据：迁移 v3 加一列一索引；真实库已跑过一次批处理（0 归档、0 回填）。
- 文档：`M009` §5.6 / §11、索引 / CHANGELOG / AGENTS。
- 明确不做：`contradicts` 自动推断（要证据显式指出）、TTL / 保留期、备份内传播。
