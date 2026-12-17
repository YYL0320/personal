# Spec Delta

## ADDED Requirements

### Requirement: PromptPack v2 的长时记忆槽

`PromptPack v2` SHALL 增加 `P12 长时记忆` 槽，渲染在尾部 system 块（`P10` / `P11` 之后、当前患者原话之前）；召回为空时 MUST NOT 渲染该槽。`pack_hash` MUST 覆盖召回条目 id 与 `memory_snapshot_version`，使「记忆变了」与「前缀变了」可区分。

#### Scenario: 有召回
- **WHEN** 本回合召回 2 条记忆
- **THEN** 请求的尾部 system 块包含 `[记忆·数据]` 与这两条，`turns.pack_hash` 随条目变化

#### Scenario: 无召回
- **WHEN** 本回合召回为空
- **THEN** 请求里没有 `P12` 文本，`P10` / `P11` 与之前一致

### Requirement: 回合内召回不阻塞

`runHarnessTurn` SHALL 在组装前完成召回；召回异常 MUST 被捕获为 `memory_unavailable` 并继续回合，MUST NOT 向上抛出。

#### Scenario: 召回异常
- **WHEN** 召回过程抛错
- **THEN** 回合正常返回文本，返回的 `notes` 含 `memory_unavailable`
