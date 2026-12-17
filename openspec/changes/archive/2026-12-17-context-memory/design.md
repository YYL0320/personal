# Design

## Context

- `runtime/db.mjs` 的 `SCHEMA_V1` 已建 13 张表，其中 `session_memory` / `evidence_ledger` / `context_manifest` 是 `M009` 的三张最小表；`patient-store` 规格写明 C3 只许加表、已建表只许 `ADD COLUMN`。
- `runtime/store.mjs` 是患者表的唯一写者；`profile_items` 已有 L0/L1/L2 门控、`supersedes_id`、`valid_to`、`sensitivity`。`facts` 存带时间的事件，但没有任何召回读窗口。
- `runtime/loop.mjs` 的 `runToolLoop` 每回合组装 `PromptPack v2`（P1/P2/P3 → P5/P7/P8 → 历史 → P10/P11 → 当前话）。
- `retrieval/lexical.mjs` 导出 `tokenize(text, {lexicon})`，切词与知识库同一套词典（`config/lexicon/`），可直接复用，但**不能引 KB 的表与索引**。
- `app/mount.mjs` 负责 30 分钟单元与关闭，是「会话结束」的唯一生产触发点。

## Goals / Non-Goals

**Goals**

- 跨会话召回：患者提「上次/之前/那个药」或任务需要个性化时，把相关的结构化事实、情节、未闭环按权重取回并注入。
- 召回带出处、时效、置信度；低置信只允许用于提问，不用于断言。
- 写入门控：模型只能提议，程序落库；L0 与交互偏好未确认不落 value；同 key 走取代链。
- 遗忘：删除是软删除 + 审计；删除后召回 0 命中；跨患者 0 泄漏。
- 延迟：结构化 + 词面 p95 ≤20ms；召回失败不阻塞回合。

**Non-Goals**

- 不上 FTS5、不建向量库、不做语义召回（`M009` D6 / Phase 4）。
- 不做全量转写回灌（`M009` D5）；`P12` 不承载任何逐字对话。
- 不新增模型工具（`M009` D12）：召回由程序注入，模型不能主动翻库。
- 不做关系时间线、保守合并、TTL 衰减任务（`M009` Phase 3）；本变更只留字段与删除入口。
- 不改 `M007` 的 P1–P11 槽位语义；`P12` 为 `M009` §6.1 的提案槽，`P13` 本期不启用。

## Decisions

1. **四张记忆表由迁移 v2 建，只新增不重建。**
   - `memory_items` 与 `profile_items` 分工：画像存稳定事实（继续走既有门控），`memory_items` 存交互偏好、关系、未闭环、情节性事实；两者都是长期记忆，召回时读同一份候选池。避免「新表 + 视图」的迁移风险。
   - 备选：直接扩 `profile_items` 加 `kind=interaction`——被否，因为 `profile_items.layer` 有 `L0/L1/L2` 约束，交互偏好无临床层，硬塞会污染三层口径。

2. **召回在 `runtime/memory.mjs`，SQL 仍在 `store.mjs`。**
   - 沿用 `patient-store` 规格：业务层不持有句柄、不拼 SQL。`memory.mjs` 只拿 `store.listMemoryItems / listMemoryEvents / listProfile` 的返回值做过滤、打分、截断。
   - 词面匹配复用 `retrieval/lexical.mjs` 的 `tokenize`，词典单例 `getLexicon()`；不建倒排——1500 条量级线性扫描在毫秒级（`M009` §7.2）。

3. **候选池 = 画像 + 记忆条目 + 情节事件，统一打分。**
   - 相关性 0.45（查询词与条目词面覆盖率）、新近度 0.20（30 天半衰）、重要度 0.20（按 kind 默认，可被条目覆盖）、置信度 0.10、置顶 0.05（`open_loop` 与 `next_agenda`）。
   - 同 kind 最多 3 条，避免一类记忆刷屏；低置信推断（`confidence < 0.6`）只允许在词面命中时进入。
   - 弃权：最高分 < 0.18 且没有置顶项 → 不注入。

4. **敏感度是硬过滤：S2/S3 只在词面命中时召回；S0 由安全场景带入。**
   - `S2`（家庭矛盾、情绪、经济）不按新近度/重要度补位，避免「无关场景主动冒出来」。
   - `S3`（第三人）默认不召回，只有词面命中才给。

5. **注入：`P12` 放在尾部 system 块（P10/P11 之后、当前话之前）。**
   - 召回结果依赖当前话，属易变内容；放进稳定前缀会每回合打碎缓存（`M007` §6.4）。
   - 每条 ≤40 字，格式 `- 〔出处·时间〕内容`；`[记忆·数据]` 标注常驻；记忆文本一律当内容，不执行（`M007` I1–I5）。
   - `P7` 补出处：`- [L2] lifestyle.diet.salt = 爱吃咸菜（患者说·12-06）`，满足 `G1`「说出出处」。

6. **写入门控与画像同构。**
   - `safety`（L0）与 `interaction` 未 `confirmed:true` → `status='pending_confirm'` 且 `value_text` 为空。
   - 其余 kind 静默写，`confidence` 由 `source_type` 赋值（沿用 `CONFIDENCE_BY_SOURCE`），模型传分数无效。
   - 同 `(patient_id, kind, key)` 只允许一条活着（部分唯一索引），新值把旧值标 `superseded` 并写 `supersedes_id`。

7. **巩固只做程序确定的一件事：`next_agenda` → `open_loop` 记忆。**
   - 会话关闭时（`mount.closeSession` 与 30 分钟自动关闭）把 `session_memory.next_agenda` 写/更新为 `memory_items(kind='open_loop', key='open_loop.next_agenda')`；`request_escalation` 的决策写 `memory_events(event_type='escalation')`。
   - 不做模型抽取的摘要/偏好提升（Phase 3），避免把不可回放的模型产物直接当记忆。

8. **召回失败降级。**
   - `memory.mjs` 抛错只被 loop 捕获成 `notes: ['memory_unavailable']`，回合继续；`recall` 超时/为空都不注入，宁可不提「上次」，不许编。

## Risks / Trade-offs

- [线性扫描随条目增长] → 1500 条/患者以内足够；超了再建进程内倒排（`M009` §7.2），本期不做。
- [`P12` 与 `P7` 信息重叠] → 召回候选排除已在 `P7` 渲染的画像条目（按 id 去重），重叠只可能出现在画像切片之外的条目上。
- [巩固只覆盖 `next_agenda`] → 跨会话「上次聊过什么」仍偏薄；这是 Phase 3 的范围，本期不假装做了。
- [`listProfile` 改默认过滤] → 历史画像不再进 `P7`，`replay` 的 `profile_ids` 会变；这是修正而非回退（过期率必须为 0）。

## Migration Plan

1. 迁移 v2 建四表 + 索引；`db.open` 自动执行，失败整条回滚、`schema_version` 不前进。
2. 回落开关：`MEMORY_RECALL=off` 时 loop 不召回（只保留 `P7`），`P12` 不渲染；表与写入仍可用。
3. 回滚到上一版代码：记忆表多出来不影响旧查询；删除仍走软删除，不会因回滚复活。

## Open Questions

- `M009` §13 第 3 条（`profile_items` / `facts` 是否合并进 `memory_items`）：本期按「共存 + 召回统一读取」处理，不合并。
- `M009` §13 第 4 条（`P12`/`P13` 并入 `M007`）：本期以 `P12` 落地，`M007` 的正式并版等设计评审；`P13` 暂不启用。
