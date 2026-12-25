# Proposal

## Why

`M009` §5.8 / §5.9 与 `M011` §6.7 已经把「人情味记忆 + 温度档位」写全，但实现侧只有一句 `warmth_tier: 1`：`runtime/loop.mjs` 把温度写死成 T1，`runtime/memory.mjs` 只认识画像之外的六类记忆，`/api/tts` 还接受客户端自由文本 `instruct`。结果是 `P1` 的温度材料永远取 T1、`05-warmth.md` 里 T0/T2/T3/T4 四段写了不生效，声音与文本也对不上同一档。

本期把 Phase 5 落地：三类人情味记忆（原话 / 感受 / 情绪信号）、14 天半衰与召回抖动、沉底与显式召回、温度估档（T0–T4，程序定档）、温度接进 TTS。

## What Changes

- 迁移 v4：`memory_items` 放宽 `kind` CHECK（加 `quote` / `feeling` / `emotion`）并新增 `half_life_days`；`session_memory` 增 `warmth_tier`（按会话记住上一档，供滞回）。
- 新增 `runtime/warmth.mjs`：情绪信号推断（八标签 + 三档强度，文本线索）、原话 / 感受抽取、温度估档 `estimateWarmth`（风险强制 T0、关系 / 场景加减、每回合最多动一档的滞回）、`normalizeWarmthTier` 与 `ttsPlan`。
- `runtime/memory.mjs`：人情味三类半衰期 14 天；召回分乘 `decayed`（只这三类）；召回成功按 `×U(0.5,1.5)` 抖动并写回（夹在 3–90 天）；沉底（`decayed < 0.15` 置 `decay_at`）不删；显式召回读沉底池（top-3 / ≤120 token，带「您上次提过」）；回合末从患者原话派生三类并走 `store.proposeMemory` 单写者落库。
- `runtime/store.mjs`：`memory_items` 新列与三类常量；`setHalfLife`（抖动写回 + 可清 `decay_at`）与相应审计；`saveSessionMemory` 支持 `warmth_tier`。
- `runtime/loop.mjs`：组装前估档并传给 `P1` 选材；`context_manifest` 记 `warmth`（档位、目标、输入、上一档）；回合末写三类记忆；闸门短路回 T0；返回值带 `warmth_tier`。
- `app/mount.mjs`：`runTurn` 透传 `warmth_tier`。
- `app/server.mjs`：`/api/tts` 只收 `warmth_tier`（0–4），按 `config/persona/00-meta.json` 的 `voice_instruct` 映射；收到自由文本 `instruct` 直接 400；档位非法或配置缺失回内置 T1。
- `app/public/patient.js`：记住本回合档位并随每句 TTS 传 `warmth_tier`。
- 验收：`tools/memory-acceptance.mjs` 增 G19–G23（写入、抖动、沉底 / 显式召回、温度矩阵、语音情绪回退）；新增 `tools/warmth-acceptance.mjs` 跑 A11–A15（含 TTS 映射与拒收自由文本的纯函数用例）。
- 文档同步：`M009` §5.6 / §5.8 / §5.9 / §10.4 / §11、`M011` §6.7 / §7 / §8、`docs/main/v0.4` 记忆线与人格线、`docs/design/README.md`、`docs/design/CHANGELOG.md`、`AGENTS.md`。

**BREAKING**：`/api/tts` 不再接受 `instruct` 字段（仓库内只有 `patient.js` 一个调用方，同步改完）。`MEMORY_RECALL=off` 与 `HARNESS_TOOL_LOOP=off` 的回滚路径不变。

## Capabilities

### New Capabilities

（无）

### Modified Capabilities

- `context-memory`：人情味三类记忆的写入、14 天半衰、召回抖动、沉底与显式召回、温度估档。
- `agent-harness`：`P1` 温度片由程序档位决定；`P12` 显式召回带「您上次提过」；`context_manifest` 记温度输入与输出。
- `persona`：温度档只由程序传入，非法档回 T1；T0 不渲染生活素材类场景片。
- `patient-app`：回合返回 `warmth_tier`；`/api/tts` 只收档位、拒收自由文本。

## Impact

- 代码：`runtime/db.mjs`、`runtime/store.mjs`、`runtime/memory.mjs`、`runtime/loop.mjs`、`runtime/prompt.mjs`、新增 `runtime/warmth.mjs`；`app/mount.mjs`、`app/server.mjs`、`app/public/patient.js`；`tools/memory-acceptance.mjs`、新增 `tools/warmth-acceptance.mjs`。
- 数据：迁移 v4（重建 `memory_items` 以放宽 CHECK、加 `half_life_days`；`session_memory.warmth_tier`）。迁移前照旧 `VACUUM INTO` 快照。
- 明确不做：`affect_state` / `P14` 状态、生活素材池注入、单回合编排（对应 `affect-state` / `persona-life-pool` / `turn-orchestration`）；语音韵律适配器只留接口，v1 用文本线索。
