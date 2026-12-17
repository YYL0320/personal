# Spec Delta

## ADDED Requirements

### Requirement: 任务卡按证据推进

系统 SHALL 在每回合提交后按已落库证据推进 `ask_no`：读数问以本会话已确认读数为满足，用药 / 症状 / 生活问以本会话 `facts` 的对应 `kind` 为满足。证据满足时 MUST 前进一问并清除该问的缺失计数；未满足时 MUST 累加缺失计数，达到 `stop_after`（缺省 2）时 MUST 记录 `missing_mark` 并前进一问。全部问完成后 MUST 置 `done`，MUST NOT 循环回第一问。模型 MUST NOT 能修改 `ask_no`。推进状态 MUST 存放在 `session_memory` 的 `flow_state`，MUST NOT 写入 `facts`。

#### Scenario: 读数确认

- **WHEN** 本会话落了一条已确认读数
- **THEN** 下一回合的 `ask_no` 为 2，`slots_filled` 含读数问的 `id`

#### Scenario: 追问到上限

- **WHEN** 读数问连续两个回合没有拿到已确认读数
- **THEN** 记录一条 `missing_mark`（`ask_id` / `question` / `at`），`ask_no` 前进到 2

#### Scenario: 问完收尾

- **WHEN** 四问都已满足或都已记 `missing`
- **THEN** `flow_state.done=true`，`P11` 出现收尾提示，`ask_no` 停在最后一问

#### Scenario: 没有证据不跳问

- **WHEN** 一个回合既没有读数也没有对应 `facts`
- **THEN** `ask_no` 不变，只累加该问的缺失计数
