# Spec Delta

## MODIFIED Requirements

### Requirement: 回合走 harness 并进入持久上下文

患者每一次发言 SHALL 通过服务端会话回合接口交给 `runHarnessTurn`；该回合 MUST 先落 `turn` 行、在一事务内提交 `spoken_text` 与工具审计，且后续回合的上下文 MUST 包含最近 6 轮患者原话与医生回复。回合响应 MUST 带本回合的 `warmth_tier`（0–4；闸门短路为 0），供患者端 TTS 使用；同一回合内该档位 MUST 固定。

#### Scenario: 第二轮能看到第一轮
- **WHEN** 患者先说明一个事实，再在下一轮追问
- **THEN** 第二次模型请求的消息序列里同时包含第一轮的患者原话与医生回复

#### Scenario: 回合落库
- **WHEN** 任一回合完成
- **THEN** `turns` 表存在该 `(session_id, turn_no)` 行且 `committed_at` 非空

#### Scenario: 档位随响应返回
- **WHEN** 一个常规随访回合完成
- **THEN** 响应体 MUST 含 `warmth_tier`，且该回合所有 TTS 请求 MUST 使用同一档位

## ADDED Requirements

### Requirement: TTS 语气只由档位决定

患者端 SHALL 只向 `/api/tts` 传 `text` 与 `warmth_tier`，MUST NOT 传自由文本语气指令。服务端 MUST 按人设元数据的 `warmth.tN.voice_instruct` 取语气；收到 `instruct` 字段 MUST 返回 400 且不调用上游；档位缺失、非整数或越界 MUST 回内置 T1；日志 MUST 只记档位，不记患者内容。

#### Scenario: 拒收自由文本
- **WHEN** 客户端向 `/api/tts` 传 `instruct`
- **THEN** 服务 MUST 返回 400，且 MUST NOT 调用上游 TTS

#### Scenario: 缺档回 T1
- **WHEN** 请求体没有 `warmth_tier`
- **THEN** 服务 MUST 用 T1 的 `voice_instruct`，请求照常成功
