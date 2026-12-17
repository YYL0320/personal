# Proposal

## Why

`task-flow` 把任务卡字段渲染出来了，但 `ask_no` 还停在调用方手里：没有证据满足判定、没有 `stop_after` 记 `missing`、四问问完也不会收尾。`M009` §4.3 规则 2/3 要求「推进由程序做」，这条一直没实现。

## What Changes

- 新增 `runtime/flow.mjs`：
  - `askEvidenceKind(ask)`：每一问对应哪类证据——优先 `id`，旧配置按 `question` 文本兜底；
  - `collectFilled`：本会话已确认读数（`readings.confirmed`）与 `facts` 的 kind 决定哪些问已满足；
  - `getFlowState` / `advanceFlow`：证据满足进下一问；没满足累加 `missing`，到 `stop_after`（缺省 2）记 `missing_mark` 并进下一问；四问都过完置 `done`，不再推进。
- 状态落 `session_memory.decisions` 的 `flow_state` 项（带 `filled` / `missing` / `missing_marks`），不新增表列、不写 `facts`、不产生临床情节。
- `runtime/loop.mjs`：回合开始读 `flow_state` 决定 `ask_no` / `ask_done` / `slots_filled`；提交后推进一次，失败不影响回合。
- `runtime/prompt.mjs`：`P11` 在 `ask_done` 时渲染「本单元问完了：进收尾，别再开新问」（不参与裁剪）。
- 单测 `runtime/test/flow.test.mjs`：读数推进、`stop_after` 记 missing、四问 done、facts 判定与旧配置兜底。

**BREAKING**：无。没有 flow_state 时行为与现在一致（第 1 问）。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `agent-harness`: `ask_no` 由程序按证据推进，`stop_after` 记 `missing`，问完置 `done`。

## Impact

- 代码：`runtime/flow.mjs`（新）、`runtime/loop.mjs`、`runtime/prompt.mjs`、`runtime/test/flow.test.mjs`（新）。
- 数据：无迁移；`session_memory.decisions_json` 多一个 `flow_state` 项（每次只留最新一条）。
- 文档：`M009` §4.3 / §11、索引 / CHANGELOG / AGENTS。
- 明确不做：用模型判断 `success`（只用证据）；missing 写 `facts`（不污染临床事实）。
