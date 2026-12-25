# affect Specification

## Purpose

管「她自己这会儿什么状态」：舒服度与精力两个连续量怎么存、怎么校验、怎么按 2 小时回落、怎么进 `P14`、怎么只压温度上限而不改临床内容。不是患者情绪，不是温度档，不是记忆（`M011` §6.9 / `M009` §7.1）。

## Requirements

### Requirement: 她的状态：两维、量化与范围

系统 SHALL 为每位患者保存两个连续状态：`comfort`（舒服度，`[-1, 1]`，中间态 0.2）与 `energy`（精力，`[0, 1]`，中间态 0.5，基础态 0.8），每患者一行。状态 MUST 只表达她自己的状态，MUST NOT 表示患者情绪、临床判断或温度档位。数值 MUST 量化到 0.1 网格（存两位小数），MUST 夹紧在各维范围内。没有历史状态时 MUST 取 `baseline`，且 MUST NOT 因此写库。维度 MUST 由 `config/affect.json` 注册；新增维度时 MUST 只加配置与 `P14` 文本，MUST NOT 改校验与回落公式。

#### Scenario: 无历史取基础态
- **WHEN** 患者第一次打开会话
- **THEN** 注入用的舒服度 MUST 为 0.2、精力 MUST 为 0.8，且 `affect_state` MUST 仍为空

#### Scenario: 越界夹紧
- **WHEN** 某维增量把值推到范围外
- **THEN** 落库值 MUST 等于该维边界，且 manifest MUST 记 `clamp_reason=min|max`

#### Scenario: 未知维度丢弃
- **WHEN** 模型提议里带未注册的维度
- **THEN** 该键 MUST 被丢弃，MUST NOT 写库、MUST NOT 报错

### Requirement: 每回合增量与强情绪放宽

状态调整 MUST 由模型可选提议（`affect_delta: {comfort?, energy?}`），程序 MUST 校验后落库；模型不给、解析失败或全为 0 时 MUST NOT 写库。普通回合每维绝对增量 MUST ≤0.3；本回合情绪强度为「强」时 MUST 放宽到 ≤0.6，超出部分 MUST 截断。每回合 MUST 最多调整一次，同一回合多次模型调用 MUST NOT 累计。MUST NOT 用自由文本猜增量，MUST NOT 新增模型工具。

#### Scenario: 普通回合上限
- **WHEN** 模型在同一回合提议 `comfort=-0.2` 与 `energy=-0.1`
- **THEN** 两维都按提议落库，单维绝对增量均 ≤0.3

#### Scenario: 强情绪放宽
- **WHEN** 患者本回合情绪强度为「强」，模型提议 `energy=-0.5`
- **THEN** 该值 MUST 被接受（≤0.6），且 manifest MUST 记 `strong_emotion=true`

#### Scenario: 不给就不写
- **WHEN** 回合结束没有 `affect_delta`
- **THEN** `affect_state` MUST 保持原值与原 `updated_at`，MUST NOT 写审计

### Requirement: 2 小时自然回落

状态 MUST 按 `x(t) = neutral + (x0 − neutral) × 0.5^(h / 2)` 向中间态回落，`h` 为距 `updated_at` 的小时数；回落 MUST 在读时计算，MUST NOT 写库。回落 MUST 与「本回合是否调整」解耦：4 小时后再回来，早先的值 MUST 已减半两次。

#### Scenario: 两小时减半
- **WHEN** 舒服度存 0.8（中间态 0.2），2 小时后读取
- **THEN** 回落值 MUST 为 0.5（0.2 + 0.6×0.5）

#### Scenario: 回落不写库
- **WHEN** 只读回合并跨过 4 小时
- **THEN** `affect_state.updated_at` MUST 不变，MUST NOT 产生审计行

### Requirement: 状态只压温度上限

状态 MUST 只压低表达温度上限，MUST NOT 抬高温度：精力 < 0.3 → 上限 T2，< 0.15 → T1；舒服度 < −0.3 → T1，< −0.6 → T1 且 MUST NOT 使用生活素材。风险命中 MUST 仍强制 T0，状态 MUST NOT 改变这一结论。状态 MUST NOT 改变 `P2` / `P3` 或任何临床内容。

#### Scenario: 低精力压温度
- **WHEN** 精力回落后为 0.2，情绪与关系本会把目标推到 T3
- **THEN** 实际档位 MUST ≤T2

#### Scenario: 风险优先
- **WHEN** 精力 0.1 且闸门命中
- **THEN** 档位 MUST 为 T0

#### Scenario: 临床槽不变
- **WHEN** 同一回合分别用状态上限前后两种档位组装
- **THEN** `P2` 与 `P3` MUST 逐字节一致

### Requirement: 状态注入与回放

`PromptPack v2` MUST 在 system 最末渲染 `P14`：`[状态·数据] 舒服度 x.x；精力 x.x。如本回合情绪明显可微调，各维 ±0.1–0.3。`，预算 MUST ≤40 token；legacy MUST NOT 渲染 `P14`。`context_manifest` MUST 记 `affect_before`、`affect_after`、`drift_hours`、`delta`、`clamp_reason`、`strong_emotion` 与 `affect_version`。回放 MUST 按记录值重建 `P14`，MUST NOT 按重放当天时钟重算；旧回合缺字段时 MUST 回 `baseline` 且 hash 可重算。

#### Scenario: P14 行格式
- **WHEN** 状态为舒服度 0.4、精力 0.6
- **THEN** `P14` MUST 含 `舒服度 0.4；精力 0.6`，且总长 ≤40 token

#### Scenario: 回放一致
- **WHEN** 回放一个记录了 `affect_before` 的回合
- **THEN** 重建的 `P14` 与 `pack_hash` MUST 与当时一致

#### Scenario: legacy 不含 P14
- **WHEN** `HARNESS_TOOL_LOOP=off` 走 legacy
- **THEN** 请求里 MUST NOT 出现 `[状态·数据]`
