# Spec Delta

## ADDED Requirements

### Requirement: 生产路径接入 harness 回合

`app/` 的患者端回合 SHALL 调用 `runHarnessTurn`，MUST NOT 再把患者原话直接转发给上游 `/chat/completions`；`HARNESS_TOOL_LOOP=off` 时 MUST 仍能回退到 legacy 路径完成一个回合。

#### Scenario: 患者回合走 harness
- **WHEN** 患者在 `patient.html` 发起一轮发言
- **THEN** 服务端以 `runHarnessTurn` 执行该回合，`turns.prompt_version` 为 v2 版本串

#### Scenario: 回滚开关
- **WHEN** 设置 `HARNESS_TOOL_LOOP=off` 并重启服务
- **THEN** 同一患者回合走 legacy 预取路径且仍能返回文本
