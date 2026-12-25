# Tasks

## 1. 存储与配置

- [x] 1.1 迁移 v5（`runtime/db.mjs`）建 `affect_state`。验证：单测断言表存在、主键唯一、旧库就地升级不丢数据
- [x] 1.2 `config/affect.json` + `runtime/config.mjs` 校验（两维、`drift_hours>0`、越界拒绝、缺文件回内置并标 `affect_degraded`）。验证：单测好配置 / 坏配置 / 缺文件三条
- [x] 1.3 `runtime/store.mjs`：`getAffect` / `saveAffect`（upsert + `memory_audit(reason='affect_adjust')`）。验证：单测写读一致、审计 1 行、重复写覆盖

## 2. 状态算子与注入

- [x] 2.1 新增 `runtime/affect.mjs`：`driftAffect` / `applyAffectDelta` / `affectCapTier` / `renderAffectLine` / `baselineAffect`。验证：单测覆盖量化、夹紧、强情绪放宽、未知维度丢弃、无变化不写
- [x] 2.2 `runtime/prompt.mjs`：新增 `P14`（≤40 token、system 最末、只进 v2）。验证：单测 `P14` 行格式与 legacy 不含
- [x] 2.3 `runtime/loop.mjs`：组装前读状态并按回落值注入；回合末收 `opts.affect_delta` / `message.affect_delta` 落库；manifest 记六项；读/写失败降级。验证：`harness-loop.test.mjs` 断言 P14 值、manifest 字段、缺省不写
- [x] 2.4 `runtime/warmth.mjs`：`estimateWarmth` 接受状态上限（精力/舒服度阈值），风险仍 T0。验证：单测三组阈值 + 风险优先

## 3. 验收

- [x] 3.1 新增 `tools/affect-acceptance.mjs`：A16–A20 + G24。验证：脚本全 pass，失败项带断言 id
- [x] 3.2 全量回归：`node --test runtime/test/*.test.mjs`、`node tools/memory-acceptance.mjs`、`node tools/warmth-acceptance.mjs`、`node tools/acceptance.mjs step3`、`node tools/mount-acceptance.mjs`。验证：无新增失败、D10 仍 `blocked`
- [x] 3.3 文档同步：`M011` §6.9 / §7 / §8、`M009` §7.1 / §10.4、`docs/design/README.md`、`docs/design/CHANGELOG.md`、`AGENTS.md`。验证：索引状态改为已归档、G24/A16–A20 标记

## Workflow follow-up

- `openspec archive affect-state`，delta 先 sync 进 `openspec/specs/`。
