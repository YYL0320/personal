# Design

## Context

- `P11` 由 `v2p11(progress, toolNames)` 渲染，`progress` 来自 `runToolLoop` 的 `progressOf()`；`tools[]` 名由请求体反推，保证 `窗口` 与工具集一致。
- `config.condition.ask_sequence` 已是 `["读数","用药","症状","生活"]`（`condition-hypertension-1`）。
- `context_manifest.dropped.progress` 存的是落库那次 `progressOf({ungrounded})` 的快照；`tools/replay.mjs` 用它重建 P11。
- `P11` 在稳定前缀之后，`P9` 已删，改它不会打碎缓存（`M007` §6.4）。

## Goals / Non-Goals

**Goals**

- 模型每回合能看到「这一问问什么」与「一共几问」，不再从 `P2` 的问诊顺序里猜当前进度。
- 只写程序确证的字段；配置缺失时宁可空着，不发明目标/成功/停止文案。
- 回放 hash 不变。

**Non-Goals**

- 不做目标 / 约束 / 成功条件 / 停止条件：这些属于 flow 配置（每问的 `goal` / `stop_after`），现有 `config/` 没有，硬写就是编。
- 不做闸门结论（`config/triage/*` 未建，`M010`）。
- 不改 `P2` 的问诊顺序渲染。

## Decisions

1. **`current_question` 在 `progressOf` 里算，不在 `v2p11` 里算。**
   - 渲染层只吃字段，不读配置（`P11` 也被回放用，回放没有 config 句柄）。
   - `opts.progress.current_question` 优先：调用方（未来的 flow 引擎）可以覆盖，配置只作默认来源。

2. **`ask_total` 与「第 N 问」同源。**
   - 总问数来自 `ask_sequence.length`；没有配置时为 `null`，进度行不出现「共 N 问」。
   - `ask_no` 超出序列长度时 `current_question` 为 `null`，只保留「第 N 问」——不循环回第一问，避免收尾阶段又被拉回读数。

3. **渲染格式最短。**
   - `这一问：<文本>` 单行，不写祈使句、不加解释；P11 预算 150 token 不变。
   - 顺序放在进度行之后、窗口行之前：先「到哪了、问什么」，再「能用什么」。

4. **回放口径不变。**
   - `context_manifest.dropped.progress` 已整包存 `progressOf` 的结果，两个新字段自动进快照；回放按快照渲染，`pack_hash` 与当时一致（D6）。

## Risks / Trade-offs

- [配置改了问诊顺序] → 同一会话内 `ask_no` 不变但文案会变；这是配置版本问题，`pack_hash` 会随内容变化，回放仍按快照，不会漂移。
- [模型把「这一问」当死命令] → 它只是当前任务提示，P3 禁区与工具契约仍然优先；文案不写「必须」。
- [P11 超预算] → 新增一行约 10–20 字；3.5 C2 的单回合 token 断言继续守 2.4k。

## Migration Plan

- 无迁移。回滚回退两个文件；manifest 里多出的字段旧代码忽略。

## Open Questions

- 目标 / 成功 / 停止条件要等 flow 配置（`M009` §4.3 全表）落地；届时按每问一条配置补 `goal` / `stop_after`，不在渲染层硬编码。
