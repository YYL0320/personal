# Proposal

## Why

`M009` Phase 4 留了一个坑：词面召回在真实语料上如果明显不足，才允许开可选语义召回；在此之前默认关。现在既没有语义路的实现，也没有「词面到底够不够」的离线证据，Phase 4 无从谈起。

本期只做两件事：把语义候选做成**默认关、可注入 embedder** 的一条路；给一个**无真实标注集就 blocked** 的离线评估脚本，用数据决定开不开。

## What Changes

- `runtime/memory.mjs`：
  - 抽出 `prepareRecall` / `runRecall`，语义路与词面路共用同一份候选、同一套预算与截断（不复制召回逻辑）；
  - 新增 `recallMemorySemantic(opts)`：`opts.embedder.embed({ texts })` 可注入，按余弦与 `SEMANTIC_FLOOR` 合成相关性；敏感项仍要求词面命中；embedder 缺失/失败退回词面并把原因记进 `semantic.error`；
  - 新增 `resolveSemantic`（`MEMORY_SEMANTIC`，默认关）与 `SEMANTIC_FLOOR`（初始 0.62，未校准）。
- `runtime/loop.mjs`：`MEMORY_SEMANTIC=1` 时走语义路；没注入 embedder 就懒加载 `kb/embed/client.mjs` 的智谱客户端（`ZHIPU_API_KEY` + `kb/embed/config.json`），拿不到就不开并记 `memory_semantic_unavailable`。
- 新增 `tools/memory-semantic-eval.mjs`：读 `tools/eval/memory-set.jsonl`，对每例跑词面与语义 recall@8；文件不存在或缺 key 一律 `BLOCKED`，不造合成数据。
- 单测：`resolveSemantic` 默认值；语义命中；敏感项不许语义补位；无 embedder / embedder 抛错退回词面。

**BREAKING**：无。默认开关是关，行为与现在一致。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `context-memory`: 增加「可选语义召回默认关闭、可注入、不越权、可降级」的要求。

## Impact

- 代码：`runtime/memory.mjs`、`runtime/loop.mjs`、`tools/memory-semantic-eval.mjs`、`runtime/test/memory.test.mjs`。
- 数据：无新表、无迁移；不写向量库。
- 文档：`docs/design/M009` §5.4 / §11 / §13、`docs/design/README.md`、`docs/design/CHANGELOG.md`、`AGENTS.md`。
- 明确不做：默认开启、向量持久化（`M009` D6）、把分数或 id 交给模型、没有真实标注集就调阈值。
