# knowledge-retrieval Specification

## Purpose

约束检索结果的引用与断言边界：剂量、阈值、诊断结论类句子必须能指回系统发出的引用，否则在播出前拦下。

## Requirements

### Requirement: 无引用断言拦截

系统 SHALL 在成话后、送 TTS 前对答案做句级自检：剂量、阈值（比较/控制语境）、诊断结论三类断言，若所在句没有被 `verified` / `partial` / `stale` 状态的引用覆盖，MUST 整句替换为兜底话术，MUST NOT 直接播出。`broken` 引用 MUST 视为无来源。复述患者读数 MUST NOT 判为阈值断言。系统 MUST NOT 做语义蕴含判定。

#### Scenario: 自拟剂量

- **WHEN** 答案含「每次吃 5mg」且没有覆盖该句的引用
- **THEN** 该句被替换为剂量兜底话术，`error_code` 记 `selfcheck_dose`

#### Scenario: 阈值断言

- **WHEN** 答案含「超过 140/90 就说明没控制好」且无引用
- **THEN** 被拦下；而「您刚才量的 150/95」不拦

#### Scenario: 引用真实

- **WHEN** 断言句被一条 `verified` 引用覆盖
- **THEN** 放行；若该引用为 `broken`，仍拦下
