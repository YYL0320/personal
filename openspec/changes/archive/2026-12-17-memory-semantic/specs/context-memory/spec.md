# Spec Delta

## ADDED Requirements

### Requirement: 可选语义召回默认关闭

系统 SHALL 提供可选的语义召回路径，并 MUST 默认关闭（`MEMORY_SEMANTIC` 未设置或为 off 时只走词面）。开启时 MUST 与词面路共用同一份候选、同一套 top-8 / ≤240 token / 同类 ≤3 预算与截断规则；MUST NOT 写入持久向量或向量库，MUST NOT 把余弦分数、向量或内部排序分交给模型。阈值变更 MUST 有真实标注集的离线评估报告支撑。

#### Scenario: 默认只走词面

- **WHEN** 未设置 `MEMORY_SEMANTIC`
- **THEN** 召回结果与不开启语义时逐条一致，上下文里不出现语义相关信息

#### Scenario: 没有评测集不开

- **WHEN** 运行 `tools/memory-semantic-eval.mjs` 但 `tools/eval/memory-set.jsonl` 不存在
- **THEN** 脚本输出 `BLOCKED`，退出码为 0，语义开关保持关闭

### Requirement: 语义召回不越权且可降级

语义召回 MUST 只把「当前话与候选文本」发给嵌入服务，MUST NOT 发送患者标识或内部 id。`S2` / `S3` 敏感记忆 MUST 仍需词面命中才可召回，MUST NOT 因语义相似被补位。嵌入服务缺失或调用失败时 MUST 退回词面结果并记录原因，MUST NOT 阻塞回合。

#### Scenario: 敏感项语义相似也不召回

- **WHEN** 一条 `S2` 记忆与当前话语义相近但没有任何词面命中
- **THEN** 该条不进入召回结果

#### Scenario: 嵌入服务挂了

- **WHEN** 开启语义但 embedder 抛错
- **THEN** 本回合仍返回词面召回结果，`semantic.error` 记录失败原因，回合照常完成
