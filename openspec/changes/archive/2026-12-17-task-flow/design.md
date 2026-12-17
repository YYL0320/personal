# Design

## Context

- `loadConfig` 是唯一配置入口，`loadCondition` 直接透传 JSON；`ask_sequence` 现在是字符串数组。
- `progressOf` 的 `ask_no` 由调用方给（缺省 1），`current_question` 取 `askSeq[ask_no-1]`。
- `v2p11` 只吃 `progress` 字段，不读 config，这样回放（`tools/replay.mjs`）也能用同一函数。
- `context_manifest.dropped.progress` 存落库那次的完整 `progressOf` 结果。

## Goals / Non-Goals

**Goals**

- 配置能表达每问的目标、约束、允许动作、成功、放弃次数，且旧字符串写法不破。
- `P11` 渲染出这些字段；缺字段整行不出现。
- 回放一致（字段进 manifest 快照）。

**Non-Goals**

- 不做 `ask_no` 自动推进、`success` 判定、`stop_after` 到点记 `missing`：这些需要 flow 状态机与 missing 计数落点，本期只解决「任务卡是什么」。
- 不把 `allowed` 当权限：模型可用工具仍以请求体 `tools[]` 为准（F13）。

## Decisions

1. **归一化放在 `loadConfig`，不放在渲染层。**
   - 渲染层（含回放）只吃已归一化的对象；字符串兼容只在一处处理。
   - `ConfigError` 与现有缺字段风格一致：启动就报，不带空槽。

2. **`question` 必填、其余可选。**
   - 「目标 / 成功」是语义内容，程序不能替配置编；缺了就不渲染，不补默认文案。
   - `stop_after` 缺省不渲染；有值必须是正整数。

3. **`P11` 裁剪顺序固定。**
   - 超 220 token：先删「允许动作」，再删「约束」；「这一问」「ungrounded」「未落库」永不裁。
   - 裁剪只在渲染时做，不改 `progress` 快照——回放时按同一 `progress` 重新裁，结果一致。

4. **`id` 只用于稳定标识与 `slots_filled` 对齐，不直接渲染。**

## Risks / Trade-offs

- [配置文案被当成临床建议] → `goal` / `success` 只描述「这一问要拿到什么」，不给剂量与判读；文案待医学评审。
- [P11 涨到 220 token] → `M007` §6.1 已同步预算与总量（约 3.0k），C2 断言继续守 2.4k 的 0 工具回合。
- [回放 hash 变化] → 字段进 `progress` 快照，重算一致；`step3` D6 全绿。

## Migration Plan

- 无迁移。回滚：配置可退回字符串数组，渲染层对缺字段本来就整行不渲染。

## Open Questions

- `ask_no` 推进与 `missing` 落点：等 flow 状态机设计（`M009` §4.3 规则 2/3）再开变更单。
