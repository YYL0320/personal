# Design

## Context

- `memory_events` 已由迁移 v2 建好，`appendMemoryEvent` 用 `ON CONFLICT DO NOTHING` + 唯一索引 `(patient_id, session_id, event_type, title)` 保证幂等；`recallMemory` 已把 `listMemoryEvents` 的一路当候选。
- 真实患者端（`app/mount.mjs` → `runHarnessTurn`）写证据的路径有三条：`write_fact` 工具 → `proposeProfileItem`（`profile_items`，带 `source_session_id`）；`record_reading` 工具 → `recordReading`（`readings`，带 `source_session_id`、`confirmed`）；`request_escalation` → `session_memory.decisions`。legacy `facts` 表也可能有行，但 harness 不再写。
- `consolidateSession` 目前只处理 `next_agenda` 与 `decisions` 里的 `escalation`；`app/mount.mjs` 在用户关闭、30 分钟到点、35 分钟硬断三处调用，失败只记日志。

## Goals / Non-Goals

**Goals**

- 会话结束时把「这次发生了什么」写成情节，跨会话能被「上次/之前/那个药」召回。
- 只收程序能确证的内容：已确认、有值、非敏感、置信度不低于患者自述档。
- 重复巩固不产生重复事件；写事件失败不影响会话关闭。

**Non-Goals**

- 不做关系时间线、TTL 衰减、保守合并与冲突链（`M009` Phase 3 其余部分）。
- 不做模型抽取的摘要与偏好提升（`D10`：摘要只做导航，情节做证据）。
- 不改 `P12` 渲染结构、不加记忆工具、不动 `evidence_ledger` / `P13`。

## Decisions

1. **情节从会话证据派生，不让模型生成。**
   - 每条事件必须能指向一条已落库的证据行（`profile_items` / `facts` / `readings` / `decisions`），`details` 里带 `ref_id` 与来源类型；模型没有直接写事件的入口（沿用 `D4`：模型提议、程序落库）。

2. **kind → event_type 固定映射。**
   - `profile_items.kind=symptom` → `symptom`；`medication` → `medication`；`lifestyle` → `life_event`；`facts` 同理；`readings` → `reading`；非 `escalation` 的 `decisions` → `decision`；`escalation` 维持现有 `escalation`。
   - 备选：按文本再分类——被否，规则不可解释，且模型不可回放。

3. **保守收录：已确认、有值、非敏感、置信度达标。**
   - 跳过 `status=pending_confirm` / `superseded` / `deleted`、`value` 为空、`sensitivity` 为 `S2` / `S3`、`confidence < 0.6`；`readings` 只收 `confirmed=1`。
   - 理由：情节会被主动召回；把未确认或敏感内容写进情节，等于绕过 `M009` §5.5 的「S2 不主动提」。

4. **标题是幂等键，格式稳定且人类可读。**
   - `症状：<text>` / `用药：<text>` / `生活：<text>` / `血压：<收缩>/<舒张>` / `一起决定：<text>` / `转诊：<level>`。
   - 同一会话两次量到完全相同的血压视为同一情节（读数本身仍在 `readings` 里，证据不丢）。

5. **发生时间取证据自己的时间。**
   - `readings.measured_at`、`profile_items.valid_from`（缺省 `created_at`）、`facts.valid_from`、`decisions.at`；缺失才用巩固时刻。`source_turn_ids` 保持空——现有证据行不带回合 id，不假装有。

6. **召回侧零改动。**
   - `candidateOfEvent` 已把 `title：summary` 当文本、`occurred_at` 当时效、`importance`/`sensitivity` 当权重与硬过滤；`source_type` 记 `patient_said`（证据来自患者自述）。敏感事件本来就不会被写入。

## Risks / Trade-offs

- [事件量增长] → 每会话条数受实际写入限制；召回仍 top-8 / 240 token，`listMemoryEvents` 只取 30 条。
- [标题去重会合并同值的重复事件] → 接受；被合并的只是导航层，原始证据在 `profile_items` / `readings` 里仍在。
- [legacy `facts` 路径与 `profile_items` 重复] → 两者都映射成同一 `event_type` 与标题格式，若文本相同自然被唯一索引去重。
- [只收已确认] → 会话里未确认的读数不进情节，跨会话可能少一条「上次量了血压」；这是刻意取舍，宁缺毋滥。

## Migration Plan

- 无需迁移：表与索引已在 v2。回滚只需回退代码；已写的事件留表，`MEMORY_RECALL=off` 即不召回。

## Open Questions

- `M009` §13 第 1 条（情节 24 个月保留期）未拍板；本期不设 `decay_at`，字段留空。
