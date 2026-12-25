# Spec Delta

## ADDED Requirements

### Requirement: 取数段计时与编排记录

`runToolLoop` MUST 在组装前完成一次快照与并行取数，并把取数总耗时记进返回的 `timings.prefetch_ms`。`context_manifest.dropped` MUST 增 `orchestration` 块，含：四路去向（`routes`）、失败来源（`failures`）、取数耗时（`took_ms`）、素材池状态（`life_pool`：是否注入、候选数、原因）与缓存断点摘要（`cache_breakpoint.after` / `prefix_hash`）。旧回合缺少该块时回放 MUST 视为「未编排」，MUST NOT 影响 `pack_hash` 重算。

#### Scenario: 常规回合
- **WHEN** 一个常规回合完成
- **THEN** 返回 MUST 含 `timings.prefetch_ms`，manifest MUST 含 `orchestration.routes` 与 `orchestration.took_ms`

#### Scenario: 旧回合回放
- **WHEN** 回放一个没有 `orchestration` 块的回合
- **THEN** 回放 MUST 正常重建 `pack_hash`，MUST NOT 因缺块失败

### Requirement: 取数降级口径

取数段任一路失败 MUST 只降级该路：记忆失败 MUST 记 `recall_failed` 并空召回；状态失败 MUST 回中间态并记 `affect_unavailable`，温度上限按中间态；温度估档失败 MUST 回 T1 并记 `warmth_failed`；情绪线索缺失 MUST NOT 猜。降级 MUST NOT 改变 `P2` / `P3` 或任何临床内容，MUST NOT 新增模型调用。

#### Scenario: 记忆坏少一层上下文
- **WHEN** 记忆召回抛错
- **THEN** 本回合 MUST 无 `P12` 内容，notes MUST 含 `recall_failed`，回复 MUST 正常产出

#### Scenario: 状态坏回中间态
- **WHEN** 读状态抛错
- **THEN** `P14` MUST 用中间态渲染，档位 MUST 不超过状态上限
