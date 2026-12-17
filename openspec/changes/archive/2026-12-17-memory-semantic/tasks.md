# Tasks

## 1. 语义候选

- [x] 1.1 `runtime/memory.mjs`：抽 `prepareRecall` / `runRecall`，词面与语义共用候选、预算、截断
- [x] 1.2 `runtime/memory.mjs`：`resolveSemantic`（默认关）、`SEMANTIC_FLOOR`、`recallMemorySemantic`（可注入 embedder；敏感项仍需词面；失败退回词面）
- [x] 1.3 `runtime/loop.mjs`：`MEMORY_SEMANTIC=1` 时走语义路，懒加载 kb 客户端；拿不到就 `memory_semantic_unavailable`

## 2. 离线评估

- [x] 2.1 `tools/memory-semantic-eval.mjs`：读 `tools/eval/memory-set.jsonl`，词面 vs 语义 recall@8；缺集/缺 key 一律 blocked

## 3. 验证

- [x] 3.1 单测：`resolveSemantic` 默认值；语义命中；敏感项不许语义补位；无 embedder / embedder 抛错退回词面
- [x] 3.2 `node tools/memory-semantic-eval.mjs` 输出 BLOCKED（无真实集）
- [x] 3.3 回归：全量单测、`memory-acceptance`、`mount-acceptance`、`acceptance.mjs step3`（D6 回放全绿）

## 4. 收尾

- [x] 4.1 文档：`docs/design/M009` §5.4 / §11 / §13、`docs/design/README.md`、`docs/design/CHANGELOG.md`、`AGENTS.md`
- [x] 4.2 `openspec validate memory-semantic --strict` 后归档
