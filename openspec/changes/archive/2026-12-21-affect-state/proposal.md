# Proposal

## Why

`M011` §6.9 写完了「她自己的状态」：舒服度与精力两个连续量、每回合可选微调、2 小时自然回落、只压温度上限。实现侧一行都还没有——`session_memory` 只有温度档，没有状态；`P14` 不存在；温度估档也拿不到「她这会儿累不累」。结果是温度只会被患者的情绪抬高，不会被她自己的状态压住。

本期把 `M011` 步骤 5 落地：状态表、两维校验、回落、`P14` 注入、状态对温度的上限，以及 A16–A20 / G24 验收。

## What Changes

- 迁移 v5：新表 `affect_state`（`patient_id` 主键、`comfort`、`energy`、`updated_at`、`last_turn_id`、`last_reason`）。
- 新增 `config/affect.json`：`drift_hours=2` 与两维注册表（范围 / 步长 / 中间态 / 基础态）；`runtime/config.mjs` 校验并随 `loadConfig` 返回 `affect`。
- 新增 `runtime/affect.mjs`：0.1 量化、越界夹紧、2 小时半衰回落（读时算、不写库）、增量校验（普通 ±0.3 / 强情绪 ±0.6 / 每回合一次）、状态→温度上限、`P14` 渲染文本。
- `runtime/store.mjs`：`getAffect` / `saveAffect`（写状态 + 一条 `memory_audit(reason='affect_adjust')`）。
- `runtime/loop.mjs`：组装前读状态并按回落值注入 `P14`；回合结束后接收可选 `affect_delta`（`opts.affect_delta` 或 transport 返回的 `message.affect_delta`）并量化落库；`context_manifest` 记 `affect_before` / `drift_hours` / `delta` / `affect_after` / `clamp_reason` / `strong_emotion`。
- `runtime/warmth.mjs`：`estimateWarmth` 接受状态上限（精力 < 0.3 → T2、< 0.15 → T1；舒服度 < -0.3 → T1、< -0.6 → T1 且不用生活素材），风险仍优先 T0。
- `runtime/prompt.mjs`：新增 `P14`（≤40 token，system 最末），不放进 legacy。
- 验收：新增 `tools/affect-acceptance.mjs`（A16–A20 + G24）；`tools/memory-acceptance.mjs` 不动。
- 文档同步：`M011` §6.9 / §7 步骤 5 / §8、`M009` §7.1 / §10.4（G24）、`docs/design/README.md`、`docs/design/CHANGELOG.md`、`AGENTS.md`。

**BREAKING**：无。模型不给 `affect_delta` 时不写库，行为与现状一致；`HARNESS_TOOL_LOOP=off` 的 legacy 路径不加 `P14`。

## Capabilities

### New Capabilities

- `affect`: 她的两个连续状态（舒服度 / 精力）的存储、量化、回落、增量门控、注入与对温度的上限；不改变任何临床内容。

### Modified Capabilities

- `agent-harness`：`PromptPack v2` 增 `P14` 状态槽（≤40 token，system 最末）；`context_manifest` 记状态前后值、回落小时数与夹紧原因。

## Impact

- 代码：`runtime/db.mjs`、`runtime/store.mjs`、`runtime/config.mjs`、`runtime/prompt.mjs`、`runtime/loop.mjs`、`runtime/warmth.mjs`、新增 `runtime/affect.mjs`；新增 `tools/affect-acceptance.mjs`。
- 数据：迁移 v5 建 `affect_state`；`config/affect.json`。
- 明确不做：时段规则（早/晚基线）、睡眠回满、第三维、离散情绪默认增量表（结构预留，v1 不用）、`turn-orchestration`。
