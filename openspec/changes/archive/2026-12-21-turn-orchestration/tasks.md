# Tasks

## 1. 快照与并行取数

- [x] 1.1 新增 `runtime/orchestrate.mjs`：`takeTurnSnapshot`（十路各读一次、逐路 try、`reads` 计数、`failures`）。验证：单测断言每路只调一次 store、单路抛错不影响其他字段
- [x] 1.2 `prefetchTurnContext`：记忆 / 状态 / 情绪 / 素材候选并行，汇合后定温度；`routes` / `failures` / `took_ms` / `route_ms`。验证：单测断言失败隔离（记忆坏、状态坏、温度坏各一例）与素材 `injected:false`
- [x] 1.3 `runtime/loop.mjs` 接入：取数段改走 `orchestrate`，`timings.prefetch_ms`，`context_manifest.orchestration`（routes / failures / took_ms / life_pool）。验证：`harness-loop.test.mjs` 断言 manifest 字段与模板顺序不变

## 2. 组装与缓存断点

- [x] 2.1 `runtime/prompt.mjs`：`buildV2Pack` 增 `cache_breakpoint`（`after` / 稳定槽 / 变量槽 / `prefix_hash` / `prefix_chars` / `supported:false`），消息结构不动。验证：单测断言 `P14` / `P6` / `P10` 变化不改 `prefix_hash`，`P1` 变化必改
- [x] 2.2 manifest 记 `cache_breakpoint`，回放可据此判断前缀是否一致。验证：`context_manifest.dropped.cache_breakpoint` 存在且与 pack 一致

## 3. 回合后 outbox

- [x] 3.1 `runtime/store.mjs`：`landOutbox` / `failOutbox` / `dropOutboxTurn`（表结构不动）。验证：单测覆盖 landed / 重试 / 超 3 次 failed / 按回合丢弃
- [x] 3.2 新增 `runtime/outbox.mjs`：`enqueue` 先落库再入队、`flush` 单飞、handler 失败重试 ≤3、`cancelTurn`、`stats`。验证：单测覆盖幂等重放、重试上限、取消后不再写
- [x] 3.3 `runtime/loop.mjs`：人情味记忆 / 状态写回 / 温度档改走 outbox；`aborted` 回合不写 `quote` / `feeling`。验证：单测断言打断回合记忆条数不变、正常回合 flush 后可召回
- [x] 3.4 `app/mount.mjs`：建 outbox 并注册 handler；`runTurn` 后 flush；`closeSession` 先 flush 再巩固；暴露 `cancelTurn` / `flushOutbox`。验证：`mount-acceptance.mjs` 7/7 不回退

## 4. 打断与取消

- [x] 4.1 `app/server.mjs`：`POST /api/session/turn/cancel`（`session_id` + 可选 `turn_no`）→ `mount.cancelTurn`。验证：验收脚本断言取消后 `pending` 为 0
- [x] 4.2 `app/public/patient.js`：新按下清 `ttsChain`、abort、`stopSpeaking`、调取消接口；记录 `lastTurnNo`。验证：人工按一次打断，语音立即停、下一回合正常

## 5. 验收与文档

- [x] 5.1 新增 `tools/turn-orchestration-acceptance.mjs`：A21–A23。验证：脚本全 pass，失败项带断言 id
- [x] 5.2 全量回归：`node --test runtime/test/*.test.mjs`、`tools/memory-acceptance.mjs`、`tools/warmth-acceptance.mjs`、`tools/affect-acceptance.mjs`、`tools/mount-acceptance.mjs`、`tools/acceptance.mjs step3`。验证：无新增失败、D10 仍 `blocked`
- [x] 5.3 文档同步：`M011` §6.10 / §7 步骤 6 / §8、`docs/design/README.md`、`docs/design/CHANGELOG.md`、`AGENTS.md`。验证：索引状态改为已归档、A21–A23 标记

## Workflow follow-up

- `openspec archive turn-orchestration`，delta 先 sync 进 `openspec/specs/`。

