# Tasks

## 1. 进度字段

- [x] 1.1 `runtime/loop.mjs`：`progressOf` 增 `current_question`（`ask_sequence[ask_no-1]`，调用方优先）与 `ask_total`
- [x] 1.2 `runtime/prompt.mjs`：`P11` 增「这一问」行与「共 N 问」，字段为空不渲染

## 2. 验证

- [x] 2.1 `runtime/test/promptv2.test.mjs`：P11 带当前问题/总问数，缺省不渲染
- [x] 2.2 `runtime/test/harness-loop.test.mjs`：默认配置下 P11 出现「这一问：读数」，manifest 快照带 `current_question` / `ask_total`
- [x] 2.3 回归：全量单测、`memory-acceptance`、`mount-acceptance`、`acceptance.mjs step3`（D6 回放全绿）

## 3. 收尾

- [x] 3.1 文档：`docs/design/M009` §4.3 落地状态 / §11、`docs/design/M007` §6.1、`docs/design/README.md`、`docs/design/CHANGELOG.md`、`AGENTS.md`
- [x] 3.2 `openspec validate task-card --strict` 后归档
