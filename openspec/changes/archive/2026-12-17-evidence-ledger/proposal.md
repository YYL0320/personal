# Proposal

## Why

`evidence_ledger` 表在首迁就建好了，但从来没人写：检索一次，结果只活在当轮的 `tool` 消息里；下一轮患者问「上次说的那篇」，模型既没有 `result_id` 也没有判决，只能凭印象说，这正是 `M009` §4.5 要防的「记错引文」。C6 与 `P13` 一直是空档。

## What Changes

- `runtime/tools.mjs` 的 `search_knowledge` 在检索成功后把每条结果的 `result_id` / `verdict` / `index_snapshot` 写进 `evidence_ledger`（只写 id 与元数据，不写正文、不写分数）；写失败不阻塞工具信封。
- `runtime/store.mjs` 的 `listEvidence` 支持 `before_turn_no` 过滤（JOIN `turns`），按时间升序取最近 N 条——这就是「回合开始时台账里已有什么」。
- `PromptPack v2` 新增 `P13 证据台账` 槽（`M009` §6.1 提案槽）：只渲染之前回合查过的 `result_id` / 判决 / 快照，最多 6 条、≤120 token，空则不渲染；`[证据·数据]` 标注，明确「没有正文不要复述」。
- `runToolLoop` 组装上下文时读本会话当前回合之前的台账；`tools/replay.mjs` 用同一口径重建，保证 `pack_hash` 仍可回放。
- `P13` 只放之前回合：当轮检索结果仍在 `tool` 消息里，不重复，也让回合开始与落库两次组装的 hash 一致。

**BREAKING**：无。没有台账时不渲染；`HARNESS_TOOL_LOOP=off` 的 legacy 路径不变。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `agent-harness`: `PromptPack v2` 增加 `P13` 槽与台账读取口径；检索工具负责落台账。

## Impact

- 代码：`runtime/tools.mjs`、`runtime/store.mjs`、`runtime/prompt.mjs`、`runtime/loop.mjs`、`tools/replay.mjs`。
- 数据：`evidence_ledger` 开始有行（每会话每检索结果一行）；不新增表、不改列。
- 文档：`docs/design/M009` §11、`docs/design/README.md`、`docs/design/CHANGELOG.md`、`AGENTS.md`。
- 明确不做：P13 承载正文/引文（只回查 KB）、引用断言拦截（依赖 `gates/`，登记在 `M004` §9）、跨会话证据（台账只活在本会话）。
