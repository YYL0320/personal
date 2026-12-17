# Spec Delta

## ADDED Requirements

### Requirement: 跨轮证据台账

系统 SHALL 在检索工具成功返回结果时，把每条结果的 `result_id`、判决与索引快照写入本会话的证据台账，MUST NOT 写入正文或分数。后续回合的上下文 MUST 以独立槽位（`P13`）注入当前回合之前的台账，MUST 带 `[证据·数据]` 标注与「没有正文不要复述」的约束，条目 MUST 不超过 6 条且同一 `result_id` 只留最新一条；台账为空时 MUST NOT 渲染该槽。台账行不可变，回放 MUST 能按「回合号 < 当前回合」重建并得到相同 `pack_hash`。

#### Scenario: 检索后下一轮还能点名
- **WHEN** 某回合检索到 `result_id=R3`（判决 `clue`）并结束，下一回合模型收到上下文
- **THEN** `P13` 包含 `R3` 与 `clue`，且不包含该结果的正文

#### Scenario: 没有台账不渲染
- **WHEN** 本会话此前没有任何检索
- **THEN** `P13` 内容为空，提示词里不出现「上次那篇」之类的诱导

#### Scenario: 回放一致
- **WHEN** 回放一个发生过检索的回合
- **THEN** 重算的 `pack_hash` 与当时一致
