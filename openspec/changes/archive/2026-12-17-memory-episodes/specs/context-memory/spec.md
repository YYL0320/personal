# Spec Delta

## ADDED Requirements

### Requirement: 会话结束的情节巩固

系统 SHALL 在会话结束时从会话内的已确认证据派生情节事件写入 `memory_events`，至少覆盖症状、用药、生活变化、读数、决定五类。每条事件 MUST 能指向一条已落库的证据行；`pending_confirm` / 已取代 / 无值的画像条目、未确认读数、`S2` / `S3` 敏感内容与低于患者自述档的置信度 MUST NOT 进入情节。同一会话重复巩固 MUST NOT 产生重复事件；巩固失败 MUST NOT 改变会话关闭结果。

#### Scenario: 一次会话后的情节
- **WHEN** 患者在一次会话里说了「最近早上头晕」、量了 150/95 的血压，然后会话关闭
- **THEN** `memory_events` 里有 `symptom` 与 `reading` 两类事件，各带发生时间与来源会话

#### Scenario: 重复巩固
- **WHEN** 同一会话因用户关闭与 30 分钟到点被巩固两次
- **THEN** 事件条数不变，第二次全部命中幂等

#### Scenario: 未确认与敏感内容不进情节
- **WHEN** 会话里有一条 `pending_confirm` 的用药记录、一条 `S2` 的家庭矛盾、一条未确认的读数
- **THEN** 这三条都不产生情节事件

### Requirement: 情节参与跨会话召回

已写入的情节 MUST 与画像、记忆条目共用同一召回路径：满足意图门时按词面匹配召回，返回带出处与发生时间；被删除或敏感的情节 MUST NOT 被召回。

#### Scenario: 患者提起上次的症状
- **WHEN** 上次会话记录了「头晕」，这次患者说「上次说的头晕还犯吗」
- **THEN** 召回结果包含该 `symptom` 情节，注入 `P12` 时带 `[记忆·数据]` 标注
