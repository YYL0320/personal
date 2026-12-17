# Design

## Context

- `memory_items` 已有 `kind='relationship'`（`MEMORY_KINDS`）与默认敏感度 `S1`、重要度 `0.4`；`proposeMemory` 支持同 `(patient, kind, key)` 取代链与同来源会话幂等。
- `sessions` 表带 `started_at`、`status`、`turn_count`；`turn_count` 由 `commitTurn` 的 `MAX(turn_count, turn_no)` 维护。
- `recallMemory` 的候选池已包含 `memory_items`；`pinned` 目前只给 `kind='open_loop'`，用于「未闭环」在任意相关回合都能进候选。
- `shouldRecall` 在 `turn_no === 1` 时给出 `opening` 理由，是现成的「开场」信号。

## Goals / Non-Goals

**Goals**

- 开场时能说「咱们聊过 N 次」「第一次是什么时候」；跨会话累积，不靠模型编。
- 计数只认真正发生对话的会话；空开空关不算。
- 只占一条记忆，随会话推进取代，不随会话数线性增长。

**Non-Goals**

- 不做衰减 / TTL 任务（保留期待合规确认）。
- 不做「信任标记」「重要节点」等需要模型判断的关系维度（`M009` §5.6 的模型抽取部分仍不做）。
- 不改 `P12` 渲染结构，不加记忆工具。

## Decisions

1. **关系时间线是一条 `memory_items`，不是新表。**
   - `kind='relationship'`、`key='relationship.timeline'`；`source_type='system'`（程序派生，置信度 1）；新值走取代链，历史保留在表里可查。

2. **计数口径：`turn_count > 0` 的会话。**
   - 刚打开就关掉、或只挂着的空会话不算一次见面；`turn_count` 由回合提交维护，不需要额外状态。
   - 备选：数 `status='closed'` 的会话——被否，`abandoned` 也可能聊过，状态不等于有没有对话。

3. **值格式固定，便于词面召回与回放。**
   - 1 次：`聊过 1 次｜第一次 MM-DD`；多次：`聊过 N 次｜第一次 MM-DD｜上次 MM-DD`。
   - 「上次」取最近一次会话的 `started_at`，即患者视角的「上一次见面」；巩固发生在会话结束时，本次自然成为「上次」。

4. **只在开场置顶。**
   - `candidateOfMemory` 的 `pinned` 增加 `opening && key === 'relationship.timeline'`；`opening` 来自 `gate.reasons.includes('opening')`。
   - 其他回合不置顶，靠词面命中（如患者问「咱们聊过几次」）；避免每回合都冒出一句关系陈述（`M009` §5.5「不过度提及」）。

5. **写失败不影响关闭，重复巩固幂等。**
   - 沿用 `proposeMemory` 的 outbox 与同会话幂等；巩固里作为 `written` 的一项返回。

## Risks / Trade-offs

- [首次会话开场没有时间线] → 第一次交谈本来就没有「上次」；第二次开场即可用，符合预期。
- [时区] → 日期用进程本地时区格式化为 `MM-DD`；跨时区部署时由 `P10` 的时间口径统一，本期不引入时区库。
- [关系时间线被 top-8 截断] → 开场时置顶加分（0.05）且额度通常充足；若同回合有其他高优召回，时间线可能排在后面，接受。

## Migration Plan

- 无需迁移；回滚只回退代码，已写入的 `relationship.timeline` 留在表里，`MEMORY_RECALL=off` 即不召回。

## Open Questions

- `M009` §13 第 1 条保留期未拍板；本期不设 `decay_at` / TTL。
