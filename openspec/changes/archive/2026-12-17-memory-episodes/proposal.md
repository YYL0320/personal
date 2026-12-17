# Proposal

## Why

`context-memory` 已把 Phase 2 的结构化召回做完，但会话结束时的巩固只写两样：`next_agenda` → `open_loop`、转诊决策 → `memory_events`。患者在这次会话里说的症状、换的药、生活变化、量到的血压、一起做的决定，都只留在 `profile_items` / `readings` / `session_memory.decisions` 里，没有变成可跨会话回看的情节。结果仍是「上次聊过什么」接不住——`M009` §4.6 的 `key_events` 与 §5.6 的「情节 → 摘要」都还没落地。

## What Changes

- `runtime/store.mjs` 增加三个按会话读的只读窗口：`listProfileBySession` / `listReadingsBySession` / `listFactsBySession`（SQL 仍只在本文件）。
- `runtime/memory.mjs` 的 `consolidateSession` 从会话真实证据派生情节事件：症状 / 用药 / 生活变化（`profile_items` 与 legacy `facts`）、血压读数（`readings`）、一起做的决定（`session_memory.decisions`），带 `occurred_at` / `source_session_id` / `importance` / `sensitivity`。
- 巩固只收**已确认、非敏感**的内容：`pending_confirm` / 无值、`S2` / `S3`、置信度低于 `patient_said` 档、未确认读数一律不进情节；写失败不改变会话关闭结果。
- 幂等：沿用 `memory_events` 的唯一索引 `(patient_id, session_id, event_type, title)`，同一会话反复巩固不产生第二行。
- 召回侧不改结构：`memory_events` 已是候选池的一路，`P12` 照旧渲染；验证情节能按词面命中召回、且不主动冒出来。

**BREAKING**：无。新增事件只在会话结束时写；`MEMORY_RECALL=off` 时仍不召回。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `context-memory`: 增加「会话结束的情节巩固」——从会话证据派生事件、敏感与低置信排除、幂等、召回可命中。

## Impact

- 代码：`runtime/store.mjs`（三个读窗口）、`runtime/memory.mjs`（`consolidateSession` 扩展）、`runtime/test/memory.test.mjs`、`tools/memory-acceptance.mjs`。
- 数据：`data/patient.sqlite` 的 `memory_events` 开始有症状/用药/生活/读数/决定五类行；不新增表、不改列。
- 依赖：零新增；仍不引 FTS5、不引向量库（`M009` D6）。
- 文档：`docs/design/M009` §11 落地状态、`docs/design/README.md`、`docs/design/CHANGELOG.md`、`AGENTS.md` 状态行。
- 明确不做：关系时间线、衰减任务、保守合并、模型抽取摘要（`M009` Phase 3 的其余部分），以及 `P13` 证据台账。
