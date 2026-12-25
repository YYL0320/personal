# Spec Delta

## MODIFIED Requirements

### Requirement: `PromptPack` v2 与 legacy 冻结

`PromptPack` v2 MUST 含 P1–P11 与 `tools[]`，槽序 MUST 缓存友好（稳定前缀在前）。`P1` MUST 渲染为 `[人设材料]` 块（常驻三片 + 温度片 + 场景片 ≤1），预算 MUST ≤440 token；超预算 MUST 先裁场景片，MUST NOT 裁 `P2` / `P3`。legacy（P1–P10）MUST 作为冻结快照独立实现，MUST NOT 与 v2 共享渲染函数或常量。同输入 MUST 产出同一 `pack_hash`；裁剪与压缩 MUST 计入 hash，`P1` 片段变更 MUST 使 hash 改变。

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
