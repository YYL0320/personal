# Spec Delta

## ADDED Requirements

### Requirement: 滚动摘要

系统 SHALL 从本会话最近 8 轮患者原话生成不超过 120 字的导航摘要，写入 `session_memory.rolling_summary`，并在会话结束时定稿；内容未变化时 MUST NOT 重写。摘要 MUST 只做导航，不得新增原话中没有的事实或结论，精确细节仍以 `turns` / `memory_events` 为准。`P5` MUST 优先渲染滚动摘要，缺失时回退 `sessions.summary_text`；回放 MUST 按 `context_manifest` 中的当回合摘要快照重建。

#### Scenario: 聊到第 9 轮
- **WHEN** 本单元已完成 8 轮对话
- **THEN** 第 9 回合的 `P5` 显示最近 8 轮患者原话生成的 ≤120 字摘要

#### Scenario: 没有对话
- **WHEN** 会话没有任何患者原话
- **THEN** 不写滚动摘要，`P5` 仍显示「本单元刚开头」

#### Scenario: 回放
- **WHEN** 回放第 9 回合
- **THEN** 重算的 `pack_hash` 与当时一致（摘要按快照）
