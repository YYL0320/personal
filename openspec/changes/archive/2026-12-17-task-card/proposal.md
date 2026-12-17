# Proposal

## Why

`M009` §4.3 的任务卡要求把「当前这一步的任务」写进上下文：当前问题、目标、约束、允许动作、成功/停止、剩余额度。`M007` 的 `P11` 现在只有意图、步号、第几问、窗口、工具、额度、ungrounded、未落库——**模型看不到这一问到底问什么**，只能靠 `P2` 的问诊顺序猜，于是出现跳步、重复问、该收尾不收尾。

`ask_sequence` 已经在 `config/conditions/hypertension.json` 里，程序能确证「当前问题」与「总问数」；目标 / 成功 / 停止条件还没有 flow 配置，本期不编。

## What Changes

- `runtime/loop.mjs` 的 `progressOf` 增两个程序可算的字段：
  - `current_question`：`config.condition.ask_sequence[ask_no - 1]`，调用方显式给了就优先用；
  - `ask_total`：`ask_sequence` 的长度，没有配置时为 `null`。
- `runtime/prompt.mjs` 的 `P11` 增一行 `这一问：<当前问题>`，进度行补「（共 N 问）」；字段为空时两处都不渲染（不编）。
- `context_manifest.dropped.progress` 跟着带上这两个字段，`tools/replay.mjs` 按快照重建，`pack_hash` 不变。
- 单测：`promptv2.test.mjs` 增 P11 渲染/缺省；`harness-loop.test.mjs` 增「配置 → P11 与 manifest」的整链断言。

**BREAKING**：无。P11 是回合级槽，不在前缀里；前缀逐字节不变（3.2 单测继续守）。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `agent-harness`: `P11` 增加任务卡的「当前问题 / 总问数」。

## Impact

- 代码：`runtime/loop.mjs`、`runtime/prompt.mjs`、两个单测文件。
- 数据：无新表、无迁移；`context_manifest` 的记录里多两个字段。
- 文档：`docs/design/M009` §4.3 / §11、`docs/design/M007` §6.1 槽表、`docs/design/README.md`、`docs/design/CHANGELOG.md`、`AGENTS.md`。
- 明确不做：目标、约束、成功条件、停止条件（缺 flow 配置，不发明文案）；闸门结论（依赖 `config/triage/*`，见 `M010`）。
