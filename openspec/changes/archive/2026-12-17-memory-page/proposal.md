# Proposal

## Why

`M009` §5.6 把遗忘列为一等公民，Phase 4 要求「记忆可见/可删页面」。现在数据都在库里，但患者只能通过对话表达，看不到自己存了什么，也没有任何删除入口；`store.deleteMemory` 只有代码能调。「可见」与「可删」两件事都没落地，治理这条线是空的。

## What Changes

- `runtime/store.mjs` 增两个删除入口，与已有 `deleteMemory` 同口径（软删除 + `memory_audit`，不物理删主表行）：
  - `deleteProfile({ patient_id, ids, reason })`：画像条目置 `status='deleted'`、`valid_to`/`updated_at` 置删除时刻；
  - `deleteMemoryEvents({ patient_id, ids, reason })`：情节是派生数据，按 `M009` §5.6「派生数据要重算或标 stale」物理删除被点名的行；
  - `deleteMemory` / `deleteProfile` 删除成功后，把 `details.ref_id` 指向这些 id 的派生情节一并删除，返回 `derived_events` 计数。
- `runtime/memory.mjs` 增 `memoryView({ store, patient_id, history })`：只读聚合画像、记忆条目、情节、审计与计数，供页面与验收共用；本文件仍不拼 SQL。
- `app/server.mjs` 增两条路由：
  - `GET /api/memory?patient_id=&history=1`：返回 `memoryView` 的结果；无 `patient_id` 回 400；
  - `POST /api/memory/delete`：收 `{ patient_id, profile_ids?, memory_ids?, event_ids?, reason? }`，逐类删除，返回每类删除条数与审计 id。
- 新增 `app/public/memory.html` + `app/public/memory.js`：按患者列出画像 / 记忆 / 情节 / 删除审计，勾选后删除；与现有页面同一套暖色样式。
- 验收：`runtime/test/memory.test.mjs` 增 `memoryView` 与删除传播单测；`tools/memory-acceptance.mjs` 增 `G14`（页面数据形状 + 删除三类 + 派生情节清理 + 审计留痕）。

**BREAKING**：无。删的是新入口；`deleteMemory` 只多了一步派生清理。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `patient-app`: 增加「记忆可见与删除页面」的行为要求。
- `context-memory`: 增加「删除要覆盖画像与情节、并清理派生情节」的要求。

## Impact

- 代码：`runtime/store.mjs`、`runtime/memory.mjs`、`app/server.mjs`、`app/public/memory.html`、`app/public/memory.js`。
- 数据：无新表、无迁移；`profile_items` / `memory_items` 走已有的 `deleted` 状态。
- 文档：`docs/design/M009` §11 / §13、`docs/design/README.md`、`docs/design/CHANGELOG.md`、`AGENTS.md`。
- 明确不做：登录与鉴权（沿用默认 `127.0.0.1` 绑定，页面本身不新增暴露面）、导出、保留期与 TTL、备份内删除传播、滚动摘要的即时重算（下一检查点按逐字记录重写；逐字记录是病历不是记忆）。
