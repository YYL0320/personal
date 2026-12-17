# Spec Delta

## ADDED Requirements

### Requirement: 删除覆盖画像、记忆与情节

系统 SHALL 允许按 `patient_id` 删除画像条目、记忆条目与情节，三类 MUST 各自写一条删除审计（只记 id 与原因，不记内容）。画像与记忆 MUST 是软删除（保留行、置 `deleted` 与失效时间），情节作为派生数据 MAY 物理删除。删除后该条 MUST NOT 再被召回或出现在画像切片里。

#### Scenario: 删除画像条目

- **WHEN** 删除一条 `L2` 画像条目
- **THEN** 画像读取与召回都不再包含它，`profile_items` 的行仍在且 `status='deleted'`，审计留下删除记录

#### Scenario: 删除情节

- **WHEN** 删除一条情节
- **THEN** 该情节从列表与召回候选里消失，审计留下删除记录

#### Scenario: 跨患者不可删

- **WHEN** 用患者 B 的 `patient_id` 删除患者 A 的条目 id
- **THEN** 删除条数为 0，患者 A 的数据不变

### Requirement: 删除传播到派生情节

删除画像或记忆条目时，系统 SHALL 同步删除由这些条目派生的情节（`memory_events.details_json.ref_id` 命中被删 id），并在结果里返回 `derived_events` 计数。未被点名证据派生的情节 MUST NOT 受影响。

#### Scenario: 删掉症状画像后情节也没了

- **WHEN** 一条症状画像条目在会话结束时派生过一条 `symptom` 情节，之后患者删除该画像条目
- **THEN** 派生情节被删除，后续召回不再出现该症状，`derived_events=1`

#### Scenario: 别的情节不受影响

- **WHEN** 删除一条与某条读数情节无关的记忆条目
- **THEN** 该读数情节仍在列表与召回里
