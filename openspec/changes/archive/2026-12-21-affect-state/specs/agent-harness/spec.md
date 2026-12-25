# Spec Delta

## MODIFIED Requirements

### Requirement: `PromptPack` v2 与 legacy 冻结

`PromptPack` v2 MUST 含 P1–P11 与 `tools[]`，槽序 MUST 缓存友好（稳定前缀在前）。`P1` MUST 渲染为 `[人设材料]` 块（常驻三片 + 当前温度片 + 场景片 ≤1），预算 MUST ≤440 token；超预算 MUST 先裁场景片，MUST NOT 裁 `P2` / `P3`。当前温度片 MUST 由程序给出的 `warmth_tier`（0–4）决定；缺省、非整数或越界 MUST 取 T1。`P14` MUST 渲染在 system 最末（`P13` 之后），上限 MUST ≤40 token，内容是她的舒服度 / 精力与微调说明；legacy MUST NOT 含 `P14`。legacy（P1–P10）MUST 作为冻结快照独立实现，MUST NOT 与 v2 共享渲染函数或常量。同输入 MUST 产出同一 `pack_hash`；裁剪与压缩 MUST 计入 hash，`P1` 片段、温度档或 `P14` 状态变更 MUST 使 hash 改变。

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

#### Scenario: P14 在最后
- **WHEN** 一个 v2 回合完成组装
- **THEN** `P14` MUST 是 system 块的最后一个槽，且 MUST 含 `[状态·数据]`

#### Scenario: legacy 不渲染 P14
- **WHEN** 走 legacy 路径
- **THEN** 请求里 MUST NOT 出现 `[状态·数据]`，`pack_hash` MUST 与改动前一致

## ADDED Requirements

### Requirement: 状态前后值进 manifest

每个有组装的成功回合 MUST 在 `context_manifest.dropped` 记 `affect_before`（回落后的注入值）、`affect_after`（调整后或同前）、`drift_hours`、`delta`（实际接受的部分）、`clamp_reason`、`strong_emotion` 与 `affect_version`。没有调整时 `delta` MUST 为空且 `affect_after` MUST 等于 `affect_before`。读状态失败时 MUST 用 `baseline` 并记 `affect_unavailable`。

#### Scenario: 调整回合
- **WHEN** 本回合接受了 `comfort=-0.1`
- **THEN** manifest MUST 同时给出前后值与 `delta.comfort=-0.1`

#### Scenario: 只读回合
- **WHEN** 本回合没有 `affect_delta`
- **THEN** `delta` MUST 为空对象，`affect_after` MUST 等于 `affect_before`
