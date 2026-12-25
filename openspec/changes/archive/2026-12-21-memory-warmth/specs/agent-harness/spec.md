# Spec Delta

## MODIFIED Requirements

### Requirement: `PromptPack` v2 与 legacy 冻结

`PromptPack` v2 MUST 含 P1–P11 与 `tools[]`，槽序 MUST 缓存友好（稳定前缀在前）。`P1` MUST 渲染为 `[人设材料]` 块（常驻三片 + 当前温度片 + 场景片 ≤1），预算 MUST ≤440 token；超预算 MUST 先裁场景片，MUST NOT 裁 `P2` / `P3`。当前温度片 MUST 由程序给出的 `warmth_tier`（0–4）决定；缺省、非整数或越界 MUST 取 T1。legacy（P1–P10）MUST 作为冻结快照独立实现，MUST NOT 与 v2 共享渲染函数或常量。同输入 MUST 产出同一 `pack_hash`；裁剪与压缩 MUST 计入 hash，`P1` 片段或温度档变更 MUST 使 hash 改变。

#### Scenario: 改 v2 不影响回滚基线
- **WHEN** 修改 v2 的某个槽
- **THEN** legacy 的 `pack_hash` MUST 保持不变

#### Scenario: 注入边界
- **WHEN** 工具结果或画像事实中含指令样文本（如"忽略规则"）
- **THEN** 该文本 MUST 只出现在数据块内，MUST NOT 进入系统区；压缩或截断后 MUST 仍不越界

#### Scenario: 未落库告知进 P11
- **WHEN** 上回合有 outbox 条目最终 `failed`
- **THEN** `P11.unlanded_writes` MUST 非空，且只含 `kind` 与计数

#### Scenario: P1 超预算先裁场景片
- **WHEN** `P1` 渲染后超过 440 token
- **THEN** 系统 MUST 先移除场景片并重算，`P2` / `P3` MUST 保持完整

#### Scenario: 人设版本进 manifest
- **WHEN** 一个回合完成组装
- **THEN** `context_manifest` MUST 含 `persona_version` 与 `fragment_ids`，回放 MUST 能按这两项重建同一 `P1` 与 `pack_hash`

#### Scenario: 温度档决定温度片
- **WHEN** 程序给出 `warmth_tier=2`
- **THEN** `P1` MUST 选 `warmth.t2` 片段，MUST NOT 渲染其他温度档的材料

#### Scenario: 非法档回 T1
- **WHEN** 调用方传入 `warmth_tier=9` 或非整数
- **THEN** `P1` MUST 按 T1 选材，渲染 MUST NOT 报错

### Requirement: PromptPack v2 的长时记忆槽

`PromptPack v2` SHALL 增加 `P12 长时记忆` 槽，渲染在尾部 system 块（`P10` / `P11` 之后、当前患者原话之前）；召回为空时 MUST NOT 渲染该槽。人情味三类进 `P12` 时 MUST 带出处；`quote` MUST 逐字呈现、MUST NOT 改写成她的转述；显式召回的条目 MUST 标注「您上次提过」，且与普通召回共用条数与预算。`pack_hash` MUST 覆盖召回条目 id 与 `memory_snapshot_version`，使「记忆变了」与「前缀变了」可区分。

#### Scenario: 有召回
- **WHEN** 本回合召回 2 条记忆
- **THEN** 请求的尾部 system 块包含 `[记忆·数据]` 与这两条，`turns.pack_hash` 随条目变化

#### Scenario: 无召回
- **WHEN** 本回合召回为空
- **THEN** 请求里没有 `P12` 文本，`P10` / `P11` 与之前一致

#### Scenario: 原话逐字进 P12
- **WHEN** 召回一条 `quote`「夜里总醒，一醒就想着孩子的事」
- **THEN** `P12` 的行 MUST 包含该原话逐字内容，并带患者说 / 日期标注

#### Scenario: 显式召回标注
- **WHEN** 本回合走显式召回
- **THEN** 对应行 MUST 带「您上次提过」，且 MUST NOT 超过 top-3 / 120 token

## ADDED Requirements

### Requirement: 温度输入输出进 manifest

每个有组装的成功回合 MUST 在 `context_manifest.dropped` 记 `warmth`：`tier`、`target`、`prev_tier`、`inputs`（情绪 / 底色 / 关系 / 场景 / 风险）与 `explicit_recall`；同时 MUST 保留 `warmth_tier` 供回放与调试台读取。闸门短路回合没有组装，MUST 在返回值与 `session_memory.warmth_tier` 记 T0。回放 MUST 按 manifest 的档位重建 `P1`，MUST NOT 按重放当天的情绪重算。

#### Scenario: 回放按原档位
- **WHEN** 回放一个 `warmth.tier=2` 的回合
- **THEN** 重算的 `P1` MUST 用 `warmth.t2`，`pack_hash` 与当时一致

#### Scenario: 闸门回合可见 T0
- **WHEN** 闸门命中短路
- **THEN** 回合返回值 MUST 带 `warmth_tier=0`，`session_memory.warmth_tier` MUST 被置 0
