# Design

## Context

- `evidence_ledger` 列：`session_id` / `turn_id` / `result_id` / `verdict` / `index_snapshot` / `at`，无唯一约束（同样的结果可以在不同回合再被查到，保留多次）。
- `search_knowledge` 的返回信封已带 `verdict` / `health` / `index_snapshot` / `results[].result_id`；`ctx.turn_id` 在 `ToolRunner.call` 里已传入。
- `runToolLoop` 在回合开始时把 `recent` / `profile` / `memory` 读出来组装 `pack`，落库时再组装一次；两次的差异只允许是 `ungrounded` 与压缩标记。
- `tools/replay.mjs` 用同一套 `buildV2Pack` 重算，`P12` 靠 `context_manifest.dropped.memory` 固定当时召回；证据台账是只增不改的历史行，可直接从库里按 `turn_no < 当前` 重建，不需要快照。

## Goals / Non-Goals

**Goals**

- 检索过什么、判决是什么、索引快照是什么，跨轮可见；患者问「上次那篇」时模型能点名 `result_id`，不知道就说不记得。
- 台账只存 id 与元数据，不把正文或分数带进上下文。
- 回放 hash 不变。

**Non-Goals**

- 不做正文回查工具（模型不能按 id 取全文；要正文重新检索）。
- 不做引用断言拦截（`gates/` 未建，`M004` §9 登记）。
- 不跨会话保留台账（`M009` §4.5：默认只活在本会话）。

## Decisions

1. **台账写入放在工具里，不放在循环里。**
   - `search_knowledge` 是唯一检索入口，成功拿到结果后逐条 `appendEvidence`；缓存命中不重复写（第一次已经写过）。
   - 写台账失败只记日志，不改变工具信封（证据是附加物，`M009` §5「不阻塞说话」同理）。

2. **P13 只放「当前回合之前」的台账。**
   - 当轮结果已在 `tool` 消息里；`P13` 再放一遍是重复，还会让回合开始与落库两次组装的 hash 不一致。
   - `listEvidence(session_id, { before_turn_no })` 用 JOIN `turns` 过滤并按 `at, id` 升序，取最近 6 条；同一 `result_id` 只留最新一条（判决可能从 `clue` 变 `answer`）。

3. **渲染格式固定、短。**
   - `[证据·数据]` + 一句「只有 id 与判决，没有正文不要复述」；每行 `- <result_id> 判决=<verdict> 快照=<snapshot>（第N轮）`。
   - 最多 6 条，`P13` 预算 120 token；空则不渲染（空槽会诱导模型编「上次那篇」）。

4. **回放口径与实时一致。**
   - 实时：回合开始 `before_turn_no = 当前 turn_no`。
   - 回放：`before_turn_no = 被回放回合的 turn_no`；台账行不可变，结果必然相同。

## Risks / Trade-offs

- [同一结果在不同回合多次出现] → P13 去重只留最新判决；台账原始行保留（审计需要）。
- [模型把 result_id 当正文] → 提示词明说没有正文；真正引用仍走检索结果信封。
- [台账膨胀] → 每会话通常个位数检索，行数可忽略；查询限定本会话 + 最近 6 条。

## Migration Plan

- 无需迁移；回滚只回退代码，已写台账保留，旧代码不读它。

## Open Questions

- `M009` §13 第 4 条（`P12`/`P13` 正式并入 `M007`）仍待设计评审；本期先按提案槽落地。
