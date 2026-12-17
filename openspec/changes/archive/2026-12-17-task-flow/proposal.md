# Proposal

## Why

`M009` §4.3 把任务卡定成「进度 + 目标 + 约束 + 允许动作 + 成功 / 放弃」，但 `config/conditions/*.json` 的 `ask_sequence` 还是字符串数组，`P11` 只能渲染「这一问」。设计已写全（2026-12-17），实现没跟上，模型仍然不知道这一问要拿到什么、什么算完成。

## What Changes

- `runtime/config.mjs`：`ask_sequence` 对象化——字符串视为只给 `question` 的简写；`question` 必填、`stop_after` 必须是正整数；`constraints` / `allowed` 必须是字符串数组；类型不对抛 `ConfigError`。
- `config/conditions/hypertension.json`：四问升级为对象，补 `id` / `goal` / `constraints` / `allowed` / `success` / `stop_after`（文案是操作性描述，待医学评审）。
- `runtime/loop.mjs`：`progressOf` 从当前问的对象取字段，写进 `current_goal` / `current_constraints` / `current_allowed` / `current_success` / `stop_after`，进 `context_manifest` 快照。
- `runtime/prompt.mjs`：`P11` 渲染任务卡六行；超 220 token 先删「允许动作」、再删「约束」，「这一问」与 `ungrounded` 永不裁。
- 单测：config 归一化与校验、P11 渲染与裁剪、循环到 manifest 的整链。

**BREAKING**：无。字符串配置仍兼容。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `agent-harness`: `P11` 的任务卡字段由 `ask_sequence` 对象提供，缺字段不渲染。

## Impact

- 代码：`runtime/config.mjs`、`runtime/loop.mjs`、`runtime/prompt.mjs`、`config/conditions/hypertension.json`。
- 数据：无迁移；`context_manifest` 快照多几个字段。
- 文档：`M009` §4.3 落地状态、§11；`M007` §6.1；索引 / CHANGELOG / AGENTS。
- 明确不做：`ask_no` 自动推进与 `stop_after` 到点记 `missing`——那需要 flow 状态（谁算 success、missing 计数放哪），本期只把「任务卡是什么」渲染对；推进仍由调用方给 `ask_no`。
