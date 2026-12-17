# Spec Delta

## ADDED Requirements

### Requirement: 衰减与归档

系统 SHALL 支持按 `importance × 0.5^(age_days / half_life_days)` 计算衰减分，并在离线批处理中把 `decayed < 0.15`、`use_count = 0` 且非豁免的 `memory_items` 置 `decay_at`（软归档）。豁免项 MUST 包括 `kind=safety`、`sensitivity=S0`、`status=pending_confirm`、未闭环的 `kind=open_loop`、`kind=interaction`、`kind=relationship`、`kind=preference`。召回 MUST 跳过 `decay_at <= now` 的条目与情节，MUST NOT 物理删除行，归档 MUST 写一条 `memory_audit(action='update', reason='decay')`。批处理重复执行 MUST 幂等。

#### Scenario: 低价值老条目归档

- **WHEN** 一条生活方式记忆 400 天未使用、重要度 0.3，跑衰减批处理
- **THEN** 该条 `decay_at` 被置为当前时刻，召回把它以 `decayed` 丢弃，行与审计仍在

#### Scenario: 安全项不衰减

- **WHEN** 一条 `kind=safety` 的记忆同样久未使用
- **THEN** 它的衰减分视为 1，不会被归档

#### Scenario: 情节到期

- **WHEN** 一条情节的 `decay_at` 已过
- **THEN** 召回不再返回它

### Requirement: 保守合并

巩固情节时，系统 SHALL 对同患者、同 `event_type`、标题词面 Jaccard ≥ 0.8 的情节写一条 `memory_links(relation='supports')`。MUST NOT 合并、改写或删除任何一条证据。MUST NOT 自动推断 `contradicts`；冲突链接只能由证据显式指出。

#### Scenario: 跨会话同题

- **WHEN** 两个会话各产生一条标题相同的 `life_event` 情节
- **THEN** 两条情节都在，新情节有一条指向旧情节的 `supports` 链接

#### Scenario: 不同题不连

- **WHEN** 两条同类型情节标题差异很大
- **THEN** 不产生任何 `memory_links`
