# Spec Delta

## ADDED Requirements

### Requirement: 任务卡的当前问题

系统 SHALL 在每回合的 `P11` 中给出「当前问题」与「总问数」，取值 MUST 来自病种配置的 `ask_sequence`（`ask_sequence[ask_no-1]` 与序列长度），调用方显式指定时以调用方为准。配置缺失或 `ask_no` 超出序列时 MUST NOT 渲染当前问题，MUST NOT 由模型或渲染层编造目标、成功条件或停止条件。该字段 MUST 进入 `context_manifest` 的进度快照，回放 MUST 重建出相同内容与 `pack_hash`。

#### Scenario: 第一问

- **WHEN** 病种配置的 `ask_sequence` 为 `["读数","用药","症状","生活"]`，本回合 `ask_no=1`
- **THEN** `P11` 同时出现「第 1 问（共 4 问）」与「这一问：读数」

#### Scenario: 超出序列

- **WHEN** `ask_no` 大于 `ask_sequence` 长度
- **THEN** `P11` 只出现「第 N 问」，不出现「这一问」，也不循环回第一问

#### Scenario: 回放

- **WHEN** 回放一个带任务卡的回合
- **THEN** 重算的 `pack_hash` 与当时一致，`P11` 的当前问题相同
