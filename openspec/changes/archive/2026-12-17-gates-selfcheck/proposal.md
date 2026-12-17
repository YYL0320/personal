# Proposal

## Why

`M003` §11 第 7 条（无引用断言拦截）一直挂起，因为 `gates/` 没建；现有 A9 只拦剂量和诊断结论两类，阈值断言和"有没有绑定引用"没检查。`M007` 要求闸门 4 走在 TTS 前，模型不能绕过。

## What Changes

- 新增 `gates/selfcheck.mjs`：
  - `ASSERTION_RULES`：剂量、阈值（仅比较/控制语境）、诊断结论三类；
  - `splitSentences` / `findAssertions`：切句带偏移，断言可定位；
  - `gateAnswer({text, citations})`：断言句未被 `verified` / `partial` / `stale` 引用覆盖即 `blocked`（`broken` 等于没来源，仍拦）。
- `runtime/loop.mjs` 的 `a9Selfcheck` 改为调用 `gateAnswer`，签名多一个 `citations`（缺省空数组，行为与原来一致并新增阈值类）。
- `tools/retrieval-acceptance.mjs` 第 7 条从 `pending` 改为实跑（三类断言 100% 拦 + `verified` 引用放行）。
- 单测 `runtime/test/selfcheck.test.mjs`。

**BREAKING**：无。阈值规则只在"超过/高于/低于…+数字+单位"时命中，复述患者读数不误杀。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `knowledge-retrieval`: 闸门 4 对三类断言做引用绑定检查。

## Impact

- 代码：`gates/selfcheck.mjs`（新）、`runtime/loop.mjs`、`tools/retrieval-acceptance.mjs`、`runtime/test/selfcheck.test.mjs`（新）。
- 行为：答案含未绑引用的剂量 / 阈值 / 诊断结论时，整句替换为 `guardrails.fallback` 对应话术。
- 明确不做：语义蕴含（NLI）、自动改写断言句（只换兜底话术）。
