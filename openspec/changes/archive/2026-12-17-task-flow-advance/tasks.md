# Tasks

## 1. 推进模块

- [x] 1.1 `runtime/flow.mjs`：证据映射、`collectFilled`、`getFlowState`、`advanceFlow`（missing / stop_after / done）
- [x] 1.2 状态落 `session_memory.decisions` 的 `flow_state`，只留最新一条

## 2. 接入

- [x] 2.1 `runtime/loop.mjs`：回合开始读 `ask_no` / `ask_done` / `slots_filled`，提交后推进一次
- [x] 2.2 `runtime/prompt.mjs`：`P11` 在 `ask_done` 时渲染收尾提示

## 3. 验证

- [x] 3.1 `runtime/test/flow.test.mjs`：读数推进、`stop_after` 记 missing、四问 done、facts 判定与旧配置兜底
- [x] 3.2 全量单测 394、`memory-acceptance` 13/13、`mount-acceptance` 7/7
- [x] 3.3 `acceptance.mjs step3`：10 pass / 0 fail / 1 blocked（D6 回放全绿）

## 4. 收尾

- [x] 4.1 文档：`M009` §4.3 落地状态 / §11、索引 / CHANGELOG / AGENTS
- [x] 4.2 `openspec validate task-flow-advance --strict` 后归档
