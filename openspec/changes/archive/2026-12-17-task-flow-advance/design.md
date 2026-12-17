# Design

## Context

- `ask_sequence` 已是对象数组（`task-flow`），带 `id` / `question` / `stop_after`。
- 读数由 `store.recordReading`（工具）或 `commitTurn` 落 `readings`，带 `confirmed`；`facts` 由 `commitTurn` 落，带 `kind`。
- `session_memory.decisions_json` 是自由 JSON 数组；巩固只认 `type=escalation` 与带 `text` 的决定，`flow_state` 没有文本，不会被误当情节。

## Goals / Non-Goals

**Goals**

- 证据一到就进下一问；答不上来按 `stop_after` 放弃并留痕；问完收尾。
- 模型完全不能改 `ask_no`；回放只看 manifest 快照，不受后续推进影响。

**Non-Goals**

- 不解析配置里的 `success` 文案（那是给人看的）；不判断语义上「算不算回答」。
- 不把 missing 写进 `facts`，也不制造 `decision` 情节。

## Decisions

1. **证据映射固定。**
   - `reading` → 本会话存在 `confirmed` 读数；
   - `medication` / `symptom` / `lifestyle` → 本会话 `facts.kind` 命中；
   - 映射先看 `id`，没有就按 `question` 关键词兜底，兼容旧字符串配置。

2. **成功即推进，失败按次数推进。**
   - 一次回合最多推进一问；证据满足就 `+1` 并清掉该问的 missing 计数。
   - 没满足就 `missing[id]+1`；到 `stop_after` 记一条 `missing_mark`（带 `ask_id` / `question` / `at`）再 `+1`。

3. **问完置 `done`，`ask_no` 停在最后一问。**
   - `done=true` 后不再推进；`P11` 渲染「本单元问完了：进收尾」。

4. **状态只留一条。**
   - 每次推进把旧 `flow_state` 从 `decisions` 里滤掉再追加，数组不会无限增长。

5. **推进失败不炸回合。**
   - 写 `session_memory` 失败只影响下一问的起点，回合已提交的内容不回滚。

## Risks / Trade-offs

- [证据映射偏粗] → 用药/症状/生活只按 `kind`，不校验内容；先跑通再按真实语料细化。
- [一次只推进一问] → 同一回合既量了血压又说了用药，也只进一问；下一回合再进，避免跳问。
- [回放漂移] → 推进在 commit 之后，manifest 已存当回合 `ask_no`；`step3` D6 全绿。

## Migration Plan

- 无迁移。回滚：删掉推进调用即可，`flow_state` 留着无害（旧代码不读）。

## Open Questions

- `success` 文案未来若要参与判定，需要结构化谓词（如 `success_when: {fact_kind:'medication'}`），不在本期。
