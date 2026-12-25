# Spec Delta

## ADDED Requirements

### Requirement: 人情味记忆的三类与写入

系统 SHALL 支持三类人情味记忆：`quote`（患者原话，逐字，≤40 字）、`feeling`（患者对病或生活的一句主观感受）、`emotion`（情绪标签 + 强度 + 来源）。三类 MUST 由程序在回合末派生，MUST NOT 新增模型工具；落库 MUST 走 `store.proposeMemory` 单写者。`quote` MUST 与当轮患者原话逐字一致；`feeling` MUST 只取一个分句、不扩写、不写因果；`emotion` 标签 MUST 属于 `平静 / 焦虑 / 害怕 / 低落 / 生气 / 高兴 / 疲惫 / 说不清`，强度 MUST 为 `轻 / 中 / 强` 之一，并记 `modality=text`。涉及自伤、绝望等安全信号 MUST NOT 写入情绪记忆。

#### Scenario: 三句原话派生三类
- **WHEN** 患者说「夜里总醒，一醒就想着孩子的事」「吃药吃得心里烦」「我最近有点紧张」
- **THEN** 系统 MUST 写出 `quote` / `feeling` / `emotion` 各至多一条，`quote` 与原文逐字一致且 ≤40 字，`emotion` 带标签、强度与来源

#### Scenario: 同会话情绪只留最强
- **WHEN** 同一会话同一标签先后出现「轻」与「强」两条情绪信号
- **THEN** 库里 MUST 只保留强度最高的一条，旧条走取代链

#### Scenario: 敏感内容不进情绪记忆
- **WHEN** 患者的话命中自伤或绝望信号
- **THEN** 系统 MUST NOT 写 `emotion` 条目

### Requirement: 人情味半衰期与召回抖动

`quote` / `feeling` / `emotion` MUST 使用 14 天半衰期基线，且该基线 MUST NOT 用于安全、用药、读数、症状、生活事件、决定、转诊等临床类。人情味三类的召回分 MUST 乘 `decayed = importance × 0.5^(age_days / half_life_days)`；其他类型 MUST 只用 `importance`。每次成功召回后，被召回的人情味条目 MUST 把 `half_life_days` 更新为原值 × `U(0.5, 1.5)` 并夹在 `[3, 90]` 天，写回该条并留审计；未被召回 MUST NOT 抖动。抖动值 MUST 落库，回放 MUST 读库、MUST NOT 重算。

#### Scenario: 召回后写回抖动
- **WHEN** 一条 `quote` 的半衰期为 14 天并被成功召回
- **THEN** 库里的 `half_life_days` MUST 落在 7–21 天之间，且审计有一行 `reason=recall_jitter`

#### Scenario: 未召回不抖
- **WHEN** 一条人情味记忆本回合未被召回
- **THEN** 其 `half_life_days` MUST 保持不变

#### Scenario: 临床类不受影响
- **WHEN** 一条 `condition` 或 `medication` 记忆被召回
- **THEN** 其半衰期 MUST NOT 被 14 天基线或抖动改写

### Requirement: 沉底与显式召回

`decayed < 0.15` 的条目 SHALL 由离线批次置 `decay_at`，行 MUST NOT 被删除或物理清理；主动召回 MUST 跳过已沉底条目。患者明确回溯（如「上次我说过」「我跟你说过」「你还记得」「上次提过」）时，系统 MAY 读沉底池：仅人情味三类、top-3、≤120 token，且每条 MUST 带「您上次提过」的出处标注。显式召回后 MUST 按抖动更新半衰期；重算 `decayed ≥ 0.15` 时 MUST 清 `decay_at` 让其回到主动池。

#### Scenario: 沉底后主动 0 命中
- **WHEN** 一条 `feeling` 已置 `decay_at`
- **THEN** 普通回合的召回 MUST NOT 返回它，且表里行数不变

#### Scenario: 显式提及可召回
- **WHEN** 患者说「上次我说过心里烦」
- **THEN** 系统 MAY 召回该沉底条目，注入文本 MUST 带「您上次提过」

### Requirement: 温度档位估计

系统 SHALL 由程序按 `clamp(1 + Δ情绪 + Δ底色 + Δ关系 + Δ场景, 0, 4)` 选 T0–T4，MUST NOT 交给模型。焦虑 / 害怕 / 低落 / 高兴 MUST +1，生气 MUST −1，平静 / 疲惫 / 无信号 MUST 0；近 12 条情绪底色平均 ≥0.6 MUST +1；聊过 ≥3 次 MUST +1；`chitchat` MUST +1，收尾窗口 target MUST 压到 ≤1。闸门命中、`intent=risk` 或 `S0` 话题 MUST 强制 T0 并跳过滞回；非风险回合每回合 MUST 最多移动 1 档（以 `session_memory.warmth_tier` 为上一档）。温度 MUST 只影响 `P1` 选材与 TTS，MUST NOT 改变任何临床结论、MUST NOT 写进记忆表。估档异常 MUST 回 T1，不阻塞回合。

#### Scenario: 风险强制 T0
- **WHEN** 闸门命中或意图为 `risk`
- **THEN** 本回合档位 MUST 为 T0，且 `context_manifest` 或返回值可见

#### Scenario: 每回合最多一档
- **WHEN** 上一档为 T1 而本回合目标为 T3
- **THEN** 实际档位 MUST 为 T2，下一次才可能到 T3

#### Scenario: 情绪缺失不猜
- **WHEN** 本回合没有情绪信号、底色为空、关系不足 3 次、场景为常规随访
- **THEN** 档位 MUST 为 T1

### Requirement: 温度进入 TTS 只接受档位

`/api/tts` MUST 只接受 `warmth_tier`（0–4），MUST NOT 接受客户端自由文本 `instruct`；收到 `instruct` MUST 返回 400 且不转发上游。语气指令 MUST 按 `config/persona/00-meta.json` 的 `warmth.tN.voice_instruct` 映射；档位缺失、非整数或越界 MUST 回内置 T1 指令；人设降级而缺该字段时 MUST 同样回内置 T1。同一回合内档位 MUST 固定，MUST NOT 在句子之间漂移。日志 MUST 只记档位，不记患者内容。

#### Scenario: 拒收自由文本
- **WHEN** 客户端向 `/api/tts` 传 `instruct`
- **THEN** 服务 MUST 返回 400，且 MUST NOT 调用上游 TTS

#### Scenario: 缺档回 T1
- **WHEN** 请求体没有 `warmth_tier` 或值为 9
- **THEN** 服务 MUST 用 T1 的 `voice_instruct`，请求照常成功
