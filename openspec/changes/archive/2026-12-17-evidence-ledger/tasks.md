# Tasks

## 1. 台账写入与读取

- [x] 1.1 `runtime/tools.mjs` 的 `search_knowledge` 成功后逐条 `store.appendEvidence`（result_id / verdict / index_snapshot，用 `ctx.turn_id`），写失败只记日志
- [x] 1.2 `runtime/store.mjs` 的 `listEvidence(session_id, { before_turn_no, limit })`：JOIN `turns` 过滤、按 `at, id` 升序取最近 N 条

## 2. P13 注入

- [x] 2.1 `runtime/prompt.mjs` 增加 `P13 证据台账` 槽（预算 120）：`[证据·数据]`、最多 6 条、同 `result_id` 只留最新、空则不渲染；加入尾部 system 块
- [x] 2.2 `runtime/loop.mjs` 回合组装时读 `before_turn_no = 当前回合` 的台账并传给 `buildV2Pack`（开始与落库两次组装一致）
- [x] 2.3 `tools/replay.mjs` 用同一口径重建 P13

## 3. 验证

- [x] 3.1 单测：`search_knowledge` 落台账（含缓存不重复写）；`buildV2Pack` 的 P13 渲染/去重/空槽；hash 随台账变化
- [x] 3.2 `tools/memory-acceptance.mjs` 增加 G13：回合 1 落一条台账，回合 2 的上下文带 `result_id` 与 `[证据·数据]`
- [x] 3.3 回归：全量单测、`memory-acceptance`、`mount-acceptance`、`acceptance.mjs step3`（D6 回放必须仍全绿）

## 4. 收尾

- [x] 4.1 文档：`docs/design/M009` §11、`docs/design/README.md`、`docs/design/CHANGELOG.md`、`AGENTS.md`
- [x] 4.2 `openspec validate evidence-ledger --strict` 后归档
