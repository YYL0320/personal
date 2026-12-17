# Design

## Context

- `session_memory` 有 `rolling_summary` / `summary_turn_no` 两列，`saveSessionMemory` 已支持整行写；`sessions.summary_text` 是 legacy 字段。
- `store.getTranscript(session_id)` 返回 `{turn_no, patient_text, at}` 数组；`turns.spoken_text` 只存她说的（`M005` S4）。
- `P5` 渲染在稳定前缀块里；`pack_hash` 覆盖槽内容，所以摘要必须随回合固定，否则回放漂移。
- `M009` D10：摘要只做导航，不能替代原文；`M009` §6.3：每 8 轮重写为 ≤120 字。

## Goals / Non-Goals

**Goals**

- 8 轮之后 `P5` 能告诉模型「这个单元谈过什么」，不靠模型自己翻历史。
- 摘要确定、可回放、可回查原文。

**Non-Goals**

- 不做模型摘要（要额外模型调用与预算，且不可回放）。
- 不改 `turns` / `P6` 的最近 6 轮口径。
- 不改 legacy 路径的 `summary_text` 语义。

## Decisions

1. **抽取式摘要，规则固定。**
   - 取最近 8 轮患者原话，每句截 24 字，用「；」连接，总长 ≤120 字；超出截断加「…」。
   - 不提新事实、不下结论；精确细节仍从 `turns` / `memory_events` 回查。

2. **触发点：每 8 轮 + 会话结束。**
   - 回合落库后 `turnNo % 8 === 0` 更新；`consolidateSession` 收尾再定稿一次。
   - 内容没变不写（`duplicate`），避免每回合刷 `updated_at`。

3. **`P5` 数据源：会话记忆优先，legacy 字段兜底。**
   - `summary = session_memory.rolling_summary ?? sessions.summary_text`。

4. **回放按快照。**
   - `context_manifest.dropped.summary` 记录当回合实际使用的值（可为 `null`）；回放用 `'summary' in dropped` 判断，避免把「快照为 null」误当成「没有快照」而回退到最终摘要。

## Risks / Trade-offs

- [抽取式摘要读起来像拼接] → 只做导航，模型可以用它决定「要不要展开问」，不影响临床结论。
- [每回合都写摘要] → 只在 8 的倍数与会话结束时写，且内容相同不写。
- [旧会话没有快照] → 回放回退当前摘要，只影响历史 legacy 数据的严格回放口径。

## Migration Plan

- 无需迁移；回滚只回退代码，已写摘要留在 `session_memory` 里不被旧代码读取。

## Open Questions

无。
