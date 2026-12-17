# Tasks

## 1. 配置

- [x] 1.1 `runtime/config.mjs`：`normalizeAskSequence`（字符串简写、`question` 必填、`stop_after` 正整数、数组字段校验）
- [x] 1.2 `config/conditions/hypertension.json`：四问对象化，补 `id` / `goal` / `constraints` / `allowed` / `success` / `stop_after`

## 2. 渲染

- [x] 2.1 `runtime/loop.mjs`：`progressOf` 输出 `current_goal` / `current_constraints` / `current_allowed` / `current_success` / `stop_after`
- [x] 2.2 `runtime/prompt.mjs`：`P11` 渲染任务卡六行；超 220 token 先删允许动作、再删约束

## 3. 验证

- [x] 3.1 单测：config 归一化与三类错误；P11 全字段渲染与裁剪；循环到 manifest 快照
- [x] 3.2 `acceptance.mjs step3`：10 pass / 0 fail / 1 blocked（D6 回放全绿）
- [x] 3.3 全量单测（387）与 `memory-acceptance` / `mount-acceptance`

## 4. 收尾

- [x] 4.1 文档：`M009` §4.3 落地状态、§11；`M007` §6.1；索引 / CHANGELOG / AGENTS
- [x] 4.2 `openspec validate task-flow --strict` 后归档
