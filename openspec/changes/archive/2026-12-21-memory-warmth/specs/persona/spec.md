# Spec Delta

## MODIFIED Requirements

### Requirement: 片段选材
系统 SHALL 按「常驻三片 + 当前温度片 1 段 + 场景片至多 1 段」选材：`identity.core`、`voice.core`、`state.default` 常驻；场景片按当前步与窗口取 `bedside.ask` / `bedside.confirm` / `bedside.close`。`bedside.open` 与 `bedside.badnews` MUST 按材料形态登记，但 MAY 由后续编排或闸门变更接入；未接线时 MUST 回退 `bedside.ask`。选材 MUST 只按程序给定的步、意图、窗口与温度档决定，MUST NOT 由模型或渲染层临时编造片段。温度档 MUST 来自程序（0–4）；缺省、非整数或越界 MUST 取 T1。温度档为 T0 时 MUST NOT 渲染生活素材类内容或添加寒暄材料。

#### Scenario: 常驻片段稳定
- **WHEN** 同一会话连续两个回合的步与温度档都不变
- **THEN** 常驻三片的内容 MUST 逐字节相同

#### Scenario: 窗口映射
- **WHEN** 本回合窗口为 `W_READING` / `W_CLOSING`
- **THEN** 场景片 MUST 分别为 `bedside.confirm` / `bedside.close`

#### Scenario: 缺片段不编
- **WHEN** 当前步对应的场景片未配置
- **THEN** 该回合 MUST 只渲染常驻片与温度片，MUST NOT 补默认场景文案

#### Scenario: 非法温度档
- **WHEN** 程序传入 `warmth_tier=9` 或非整数
- **THEN** 选材 MUST 按 T1 取 `warmth.t1`，MUST NOT 报错或跳过温度片

#### Scenario: T0 不加寒暄
- **WHEN** 温度档为 T0
- **THEN** 渲染 MUST 只含常驻三片与 `warmth.t0`，MUST NOT 加入生活素材或寒暄类片段
