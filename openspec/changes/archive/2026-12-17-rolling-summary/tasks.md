# Tasks

## 1. 实现

- [x] 1.1 `runtime/memory.mjs`：`buildRollingSummary` / `updateRollingSummary`（最近 8 轮、≤120 字、内容不变不写）
- [x] 1.2 `runtime/loop.mjs`：每 8 轮更新；`P5` 取 `rolling_summary` 优先、`sessions.summary_text` 兜底
- [x] 1.3 `runtime/memory.mjs` 的 `consolidateSession` 会话结束定稿
- [x] 1.4 `context_manifest.dropped.summary` 落当回合摘要；`tools/replay.mjs` 按快照重建（区分 null 快照与缺失快照）

## 2. 验证

- [x] 2.1 单测：摘要长度 / 内容 / 幂等
- [x] 2.2 回归：全量单测 379、`memory-acceptance` 10/10、`mount-acceptance` 7/7、`acceptance step3` 10 pass / 1 blocked（D6 回放全绿）
- [x] 2.3 文档：`M009` §11、`docs/design/README.md`、`CHANGELOG.md`、`AGENTS.md`

## 3. 收尾

- [x] 3.1 `openspec validate rolling-summary --strict` 后归档
