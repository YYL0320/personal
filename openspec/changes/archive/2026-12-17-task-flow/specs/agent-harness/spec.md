# Spec Delta

## ADDED Requirements

### Requirement: 任务卡字段来自每问配置

系统 SHALL 从病种配置的 `ask_sequence` 读取当前问的任务卡字段并写入 `P11`：`question`（必填）、`goal`、`constraints`、`allowed`、`success`、`stop_after`。字符串写法 MUST 视为只给 `question` 的简写。缺字段时对应行 MUST NOT 渲染，MUST NOT 由渲染层补默认文案。`stop_after` 若存在 MUST 是正整数，否则加载配置时 MUST 抛 `ConfigError`。字段 MUST 进入 `context_manifest` 的进度快照，回放 MUST 重建出相同内容与 `pack_hash`。

#### Scenario: 完整任务卡

- **WHEN** 当前问配置了 `question` / `goal` / `constraints` / `allowed` / `success` / `stop_after`
- **THEN** `P11` 依次出现「这一问 / 目标 / 约束 / 允许动作 / 成功 / 放弃」六行

#### Scenario: 旧字符串配置

- **WHEN** `ask_sequence` 里是 `["读数","用药"]`
- **THEN** 配置加载为两条只含 `question` 的问，`P11` 只渲染「这一问」，不出现目标 / 成功等行

#### Scenario: 非法配置

- **WHEN** `stop_after` 为 0 或 `question` 为空
- **THEN** 启动时抛 `ConfigError`，不带空槽运行

### Requirement: 任务卡超预算裁剪

`P11` 内容超过 220 token 时，系统 SHALL 先移除「允许动作」行，仍超再移除「约束」行；「这一问」「ungrounded」「未落库」MUST NOT 被裁剪。裁剪 MUST 只发生在渲染时，进度快照保持完整。

#### Scenario: 允许动作过长

- **WHEN** `allowed` 很长导致 `P11` 超过 220 token
- **THEN** 渲染结果不含「允许动作」，但保留「这一问」与「约束」
