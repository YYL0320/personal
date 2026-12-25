# Tasks

## 1. 存储与迁移

- [x] 1.1 迁移 v4（`runtime/db.mjs`）：重建 `memory_items` 放宽 `kind` CHECK 到九类并加 `half_life_days`；`session_memory` 加 `warmth_tier`；索引按 v2 重建。验证：`node --test runtime/test/*.test.mjs` 迁移用例全绿，`PRAGMA table_info(memory_items)` 含 `half_life_days`，旧行一条不少
- [x] 1.2 `runtime/store.mjs`：`MEMORY_KINDS` / 敏感度 / 重要度补三类；`writeMemoryTx` 落 `half_life_days`；新增 `setHalfLife({patient_id, updates, at, reason})`（写回半衰期、可清 `decay_at`、写审计）；`saveSessionMemory` 支持 `warmth_tier`。验证：单测覆盖三类写入、抖动写回 + 清沉底、审计行

## 2. 人情味记忆与衰减

- [x] 2.1 `runtime/memory.mjs`：`HALF_LIFE_DAYS` 增 `quote` / `feeling` / `emotion` = 14；`halfLifeOf` 优先读列；`decayScore` 同口径。验证：单测断言三类 14 天、临床类不变
- [x] 2.2 召回分乘 `decayed`（只三类）+ 召回后抖动写回（×U(0.5,1.5)、夹 3–90、`random` 可注入、未召回不抖）。验证：单测两次召回看列值变化、注入固定随机数
- [x] 2.3 显式召回路径：`上次我说过 / 我跟你说过 / 你还记得 / 上次提过` 触发；读沉底池 top-3 / ≤120 token，条目带 `explicit_recall`；召回后抖动并可回主动池。验证：单测主动 0 命中 + 显式命中且行数不变
- [x] 2.4 回合末派生写入：`writeHumaneMemories`（quote / feeling / emotion）走 `store.proposeMemory`，同会话幂等、情绪只留最强一条。验证：单测三句原话 → 三条记忆，重复调用不增行

## 3. 温度估档与接入

- [x] 3.1 新增 `runtime/warmth.mjs`：`inferEmotion` / `extractQuote` / `extractFeeling` / `estimateWarmth` / `normalizeWarmthTier` / `ttsPlan`。验证：单测覆盖八标签、否定词、强度档、≤40 字逐字、档位矩阵与滞回
- [x] 3.2 `runtime/loop.mjs`：组装前读 `session_memory.warmth_tier` 与近 12 条 `emotion` 估档，传给 `P1`；`context_manifest` 记 `warmth`（tier / target / prev_tier / inputs / explicit_recall）并保留 `warmth_tier`；闸门短路回 T0；返回值带 `warmth_tier`。验证：`harness-loop.test.mjs` 断言 manifest 字段与 T0 短路
- [x] 3.3 `runtime/prompt.mjs`：`P12` 对 `explicit_recall` 条目渲染「您上次提过」；`P1` 温度片仍按档位选（非法档回 T1）。验证：单测两种 P12 行

## 4. 患者端与 TTS

- [x] 4.1 `app/mount.mjs`：`runTurn` 返回 `warmth_tier`。验证：`tools/mount-acceptance.mjs` 断言字段存在
- [x] 4.2 `app/server.mjs`：`/api/tts` 只收 `warmth_tier`，`instruct` → 400；按 `00-meta.json` 映射 `voice_instruct`，非法档回内置 T1；日志只记档位。验证：`ttsPlan` 单测 + 手工起服务一条 TTS
- [x] 4.3 `app/public/patient.js`：记住回合返回的 `warmth_tier` 并在每句 TTS 传该字段。验证：浏览器跑一回合，Network 里 `/api/tts` 带档位

## 5. 验收与文档

- [x] 5.1 `tools/memory-acceptance.mjs` 增 G19–G23。验证：`node tools/memory-acceptance.mjs` 全 pass
- [x] 5.2 新增 `tools/warmth-acceptance.mjs`：A11–A15（档位矩阵、T0/T2/T4 同一结论、14 天基线、沉底、五档 `voice_instruct`、拒收 `instruct`、缺档 T1）。验证：脚本全 pass，失败项带档位或断言 id
- [x] 5.3 全量回归：`node --test runtime/test/*.test.mjs`、`node tools/acceptance.mjs step3`、`node tools/mount-acceptance.mjs`。验证：无新增失败、D10 仍只 `blocked`
- [x] 5.4 文档同步：`M009` §5.6 / §5.8 / §5.9 / §10.4 / §11、`M011` §6.7 / §7 / §8、`docs/main/v0.4`、`docs/design/README.md`、`docs/design/CHANGELOG.md`、`AGENTS.md`。验证：grep 到 `memory-warmth` 已落地 / 已归档条目，索引无重复

## Workflow follow-up

- 评审通过后 `openspec archive memory-warmth`，delta 先 sync 进 `openspec/specs/`。
- 归档后核对 `context-memory` / `agent-harness` / `persona` / `patient-app` 四个主 spec 的合并结果。
