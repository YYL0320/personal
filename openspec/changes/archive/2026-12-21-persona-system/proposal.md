# Proposal

## Why

`M011` §1 指出现状只有 `config/persona.json` 一个 JSON，`runtime/prompt.mjs` 的 `v2p1` 把它拼成一句话（`role` + 称呼 + `style`）进 `P1`，预算 150 token。结果是「一张脸管多个病种」里的「一张脸」只剩口吻标签：没有说话方式、诊室场景、分寸感的材料，也没有版本与回放口径；换模型或改一句文案就换一个人，无法验收「像同一个人」。

`M011` §3–§4 已经把做法写全（五块材料 + 片段 id + lint + 医学层边界），实现侧只差落地。本变更只做 `M011` §7 的步骤 1–2：人设集、`P1` 渲染与预算、降级、lint、医学层边界核验；温度、状态、生活池、编排不在本期。

## What Changes

- 新增 `config/persona/`：`00-meta.json` + 五块 markdown（`01-identity` / `02-voice` / `03-default-state` / `04-bedside` / `05-warmth`），按 `##` 分段、段首 `<!-- id: … -->` 作稳定片段 id。
- `runtime/config.mjs` 的 `loadPersona` 改双读：`config/persona/` 存在则读人设集，否则回退现 `config/persona.json`；两者都不可用或 lint 级校验失败时回退内置最小人设并记 `persona_degraded`，人设 FAIL **不再让进程起不来**（`guardrails` / `condition` 仍启动即报错）。
- 新增 `runtime/persona.mjs`：片段解析、按「常驻三片 + 温度片 + 场景片 ≤1」选材、渲染 `[人设材料]` 块、产出 `persona_version` / `fragment_ids` / 降级标记。
- `runtime/prompt.mjs`：`P1` 预算 150 → 440，`v2p1` 改渲染五段材料；`P1` 超 440 时先裁场景片；`over_budget` 仍须为空。
- `runtime/loop.mjs`：把 `step` / `intent` / `window` 传给选材；`context_manifest` 记 `persona_version`、`fragment_ids`、`persona_degraded` / `persona_fragment_missing`。
- 新增 `data/persona/versions/<persona_version>/` 只读快照：加载时按内容落一份，`tools/replay.mjs` 按 manifest 的版本取快照重建旧回合（`A8`）。
- 新增 `tools/persona-lint.mjs`（L1–L8）与 `tools/persona-acceptance.mjs`（A1/A2/A3/A4/A8/A9）。
- 设计文档同步：`M007` §6.1 的 `P1` 行（440、场景片裁剪）、`docs/main/v0.4` §3 槽表、`docs/design/README.md`、`docs/design/CHANGELOG.md`、`AGENTS.md`。

**BREAKING**：无。`P1` 不在 legacy 冻结快照里（legacy 用自己的常量）；`HARNESS_TOOL_LOOP=off` 的回退路径不受影响。

## Capabilities

### New Capabilities

- `persona`: 人设集的材料形态、片段选材、`P1` 材料的版本/快照/回放、四级降级与 lint 规则；不承载临床口径，也不管温度何时升降。

### Modified Capabilities

- `agent-harness`: `PromptPack v2` 的 `P1` 由一句人设改为「常驻三片 + 温度片 + 场景片」材料块，预算 150 → 440，超预算先裁场景片；`context_manifest` 增记人设版本与片段 id。

## Impact

- 代码：`runtime/config.mjs`、`runtime/prompt.mjs`、`runtime/loop.mjs`、新增 `runtime/persona.mjs`；`tools/replay.mjs` 取版本快照；新增两个 `tools/` 脚本。
- 数据：新增 `config/persona/` 与 `data/persona/versions/`；**无表、无迁移**（`context_manifest.dropped_json` 本就是 JSON）。
- 文档：`M011` 保持 `DRAFT` 不改正文；`M007` §6.1、`docs/main/v0.4` §3、`docs/design/README.md`、`docs/design/CHANGELOG.md`、`AGENTS.md` 同步。
- 明确不做：`P14` 状态注入、温度 → TTS、`affect_state`、生活素材池与注入、单回合编排（对应 `affect-state` / `memory-warmth` / `persona-life-pool` / `turn-orchestration`）；不改 `P2`–`P13` 槽序与裁剪策略。
