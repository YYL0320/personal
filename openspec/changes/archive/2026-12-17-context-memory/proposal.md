# Proposal

## Why

`M009` 的 Phase 2（结构化跨会话记忆）还没有落地：跨会话只能靠 `next_agenda` 与整张画像切片，召回没有意图门、没有词面匹配、没有出处与时效；`memory_*` 四张表在 `patient-store` 首迁里只登记了归属，从未建过。结果是「上次说咸菜减量」这类事实只能靠模型猜，或者整张画像每回合硬塞。

## What Changes

- 新增迁移 v2：`memory_items` / `memory_events` / `memory_links` / `memory_audit` 四表（`M009` §7.1 定死由 C3 新建；已建三表不动）。
- `runtime/store.mjs` 增加记忆写入门控与读窗口：模型只提议、程序落库；L0/交互偏好未确认只落 `pending_confirm`；同 key 新值走取代链，不物理覆盖；删除是软删除 + 审计。
- 新增 `runtime/memory.mjs`：意图门 → 结构化过滤 → `config/lexicon` 词典词面 → 加权排序 → top-8 / ≤240 token → 召回不足就弃权；会话结束时把 `next_agenda` 巩固成 `open_loop` 记忆。
- `PromptPack v2` 新增 `P12` 长时记忆召回槽（`M009` §6.1 提案），渲染为 `[记忆·数据]`；`P7` 画像切片补出处；`pack_hash` 覆盖记忆条目 id 与 `memory_snapshot_version`。
- `runHarnessTurn` 每回合召回并注入；召回失败只标 `memory_unavailable`、不阻塞说话；`app/mount.mjs` 在会话关闭时做巩固。
- `listProfile` 默认只返回 `active` / `pending_confirm`，过期与已取代的画像不再进 `P7`（`M009` §10.2「过期率 0」）。

**BREAKING**：无。`HARNESS_TOOL_LOOP=off` 的 legacy 路径不接召回；`P12` 召回为空时不渲染，旧行为不变。

## Capabilities

### New Capabilities

- `context-memory`: 跨会话结构化记忆——写入提议与门控、取代链、召回意图门与词面排序、预算与弃权、注入边界、巩固与删除。

### Modified Capabilities

- `agent-harness`: `PromptPack v2` 增加 `P12` 槽，`pack_hash` 覆盖记忆快照；召回失败不得阻塞回合。

## Impact

- 代码：`runtime/db.mjs`（迁移 v2）、`runtime/store.mjs`（记忆方法）、新增 `runtime/memory.mjs`、`runtime/prompt.mjs`（P7/P12/hash）、`runtime/loop.mjs`（召回注入）、`app/mount.mjs`（巩固）。
- 数据：`data/patient.sqlite` 新增四张记忆表；只新增，不改已建三表列。
- 依赖：零新增；不引 FTS5、不引向量库（`M009` D6）。
- 文档：`docs/design/README.md`「下游与待开变更」登记；`docs/design/CHANGELOG.md` 追加一条。
