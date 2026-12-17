# Tasks

## 1. 读窗口与巩固

- [x] 1.1 `runtime/store.mjs` 增加 `sessionStats(patient_id)`：`COUNT(*)` / `MIN(started_at)` / `MAX(started_at)`，条件 `turn_count > 0`；导出到 store
- [x] 1.2 `runtime/memory.mjs` 的 `consolidateSession` 写 `relationship.timeline`：值格式 `聊过 N 次｜第一次 MM-DD〔｜上次 MM-DD〕`，`source_type='system'`、重要度 0.4；同会话重复巩固幂等

## 2. 召回

- [x] 2.1 `recallMemory` 的候选：`relationship.timeline` 仅在 `gate.reasons` 含 `opening` 时置顶；其他回合不置顶
- [x] 2.2 验证注入仍走 `P12`，不改渲染结构

## 3. 验证

- [x] 3.1 单测：两次会话 → 时间线 `聊过 2 次`；重复巩固不增行；空会话不计次；开场召回、第三回合不召回
- [x] 3.2 `tools/memory-acceptance.mjs` 增加 G12：两个真实回合会话后，第三次开场上下文带「聊过 2 次」，同会话中途回合不带
- [x] 3.3 回归：`node --test --test-concurrency=1 runtime/test/ kb/test/ retrieval/test/ avatar/lipsync/test/`、`node tools/memory-acceptance.mjs`、`node tools/mount-acceptance.mjs`、`node tools/acceptance.mjs step3`

## 4. 收尾

- [x] 4.1 文档：`docs/design/M009` §11、`docs/design/README.md`、`docs/design/CHANGELOG.md`、`AGENTS.md`
- [x] 4.2 `openspec validate memory-relationship --strict` 后归档
