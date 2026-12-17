# Design

## Context

- `memory_items` 没有归档字段；`memory_events` 已有 `decay_at`，但一直没人写。
- 召回候选由 `candidateOfMemory` / `candidateOfEvent` 产生，`runRecall` 统一打分与截断——衰减过滤放这一层，两条路（词面 / 语义）自动同口径。
- 巩固 `consolidateSession` 是情节的唯一写入口，合并链接放这里，不需要模型参与。

## Goals / Non-Goals

**Goals**

- 老、低价值、没被用过的条目能软归档，召回不再取，但行、审计、历史视图都在。
- 跨会话重复情节留下 `supports` 链接，不合并、不改写、不删。
- 安全项与未闭环等永不衰减。

**Non-Goals**

- 不做 `contradicts` 自动推断：语义矛盾靠词面 Jaccard 判不出来，硬判会制造假冲突；要冲突就由证据显式带 `contradicts_event_id`（预留，不在本期）。
- 不做 TTL / 物理删除 / 备份传播（合规待定）。
- 不在回合路径跑衰减：批处理离线跑。

## Decisions

1. **归档 = 只置 `decay_at`，不动 `status`。**
   - 软删除（`status='deleted'`）与衰减归档是两件事：前者是患者要求，后者是时间。
   - 召回过滤 `decay_at IS NULL OR decay_at > now`；治理页 `history=1` 照样能看到。

2. **分数公式与阈值同设计。**
   - `importance × 0.5^(age_days / half_life)`，归档线 `0.15`，半衰期按 kind / event_type 查表；安全 ∞。
   - `use_count > 0` 不归档：用过一次就说明还有价值，等它再久也不动。

3. **豁免清单写死在 `isDecayExempt`。**
   - 安全项、`S0`、待确认、未闭环、交互偏好、关系。
   - 与召回侧「敏感项不补位」同一套保守口径。

4. **合并只写 `supports`。**
   - 同患者、同 `event_type`、标题词面 Jaccard ≥ 0.8 → 连一条 `memory_links`；两条证据都在。
   - 词面用 `retrieval/lexicon.mjs` 的切词，与召回同一套；0.8 未校准。

5. **批处理幂等。**
   - 只处理 `decay_at IS NULL` 的行；重复跑不会重复审计。
   - 情节 `decay_at` 只填空值，巩固时已写的不覆盖。

## Risks / Trade-offs

- [归档后患者问「以前那个」] → 归档只挡召回，治理页能看到；「上次」类问题仍可由患者主动提及后重新落库。
- [0.8 阈值误连] → 只写链接、不改证据，误连的代价只是多一句「另一次也提过」。
- [批处理与回合并发] → SQLite 单写者，事务内完成；跑之前会先做快照（`open` 的 snapshot）。

## Migration Plan

- 迁移 v3：加列 + 索引；旧数据 `decay_at = NULL`。
- 回滚：代码回退即可，`decay_at` 列留着不影响旧代码（`SELECT *` 多一列）。

## Open Questions

- 半衰期与 0.8 阈值都需要真实分布校准；本期只拍初值。
