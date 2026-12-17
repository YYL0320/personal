# Design

## Context

- 召回目前是纯词面：`recallMemory` 用 `config/lexicon` 切词、加权覆盖率算相关性，再按 `0.45 rel + 0.2 新近度 + 0.2 重要度 + 0.1 置信度 + 0.05 置顶` 排序，top-8 / ≤240 token / 同类 ≤3。
- 语义能力的现成件在 `kb/embed/client.mjs`：`resolveClient()` 默认智谱 `embedding-3`（`kb/embed/config.json`：`dim=1024`），`app/.env` 里有 `ZHIPU_API_KEY`。
- `M009` D6 明确 v1 不上向量库；Phase 4 的语义召回只能是**每回合现算**，不能落持久向量。

## Goals / Non-Goals

**Goals**

- 语义路与词面路共用候选、预算、截断与注入口径——两条路不许各写一套。
- 默认关；开关打开也必须能在没有 key / 服务不可用时退回词面，不阻塞回合。
- 隐私边界：只发「当前话 + 候选的 key/text」，不发 id、患者 id 或任何画像元数据。
- 给一个诚实的离线评估入口：没有真实标注集就 blocked。

**Non-Goals**

- 不做向量持久化、不做 ANN 索引、不引向量库（D6）。
- 不默认开启、不按「看起来更好」调 `SEMANTIC_FLOOR`；阈值等评测数据。
- 不把余弦分数、内部 id 交给模型或写进 `P12`。

## Decisions

1. **相关性合成：`rel = max(词面覆盖率映射, 余弦)`，余弦低于 `floor` 当 0。**
   - 词面映射沿用现有 `0.5 + 0.5 × 覆盖率`；余弦直接与它取大，避免两套分数相加后互相稀释。
   - `SEMANTIC_FLOOR = 0.62` 是初始值，未经校准；改它必须有 `tools/memory-semantic-eval.mjs` 的报告。

2. **敏感项（`S2`/`S3`）仍需词面命中。**
   - 语义相似更像「主动联想」，正是 `M009` §5.5「敏感内容不主动提」要防的。
   - 实现上判断 `lexicalRel === 0` 就丢进 `sensitive_no_match`，与现在的词面口径完全一致。

3. **embedder 是注入点，不写死 provider。**
   - 验收与单测传假 embedder（同步返回定长向量），不打网络。
   - 线上由 `loop.mjs` 懒加载 kb 的智谱客户端；加载失败或没有 `ZHIPU_API_KEY` 就 `memory_semantic_unavailable`，退回词面。

4. **失败即降级，不重试、不阻塞。**
   - embedder 抛错只写 `semantic.error`（消息截断到字符串），召回结果仍由词面给出。
   - 语义延迟计入 `took_ms`；`M009` §5.4 的 ≤80ms 是目标，是否达标由评测/实测决定，本期不承诺。

5. **评估脚本 blocked 优先。**
   - `tools/eval/memory-set.jsonl` 不存在、为空、缺 key 三种情况都 `BLOCKED` 且退出码 0。
   - 只有「每个用例都语义失败」才退出码 1，避免把「没数据」伪装成「失败」。

## Risks / Trade-offs

- [每回合现算]**延迟与成本**翻倍：候选项最多几十条，一次批量 embedding；Phase 4 退出条件里要量。→ 默认关，评测通过才开。
- [语义补位会「过度提及」] → 敏感项词面门槛 + 现有 top-8 / 240 token / 弃权阈值不变。
- [embedding 版本漂移] → 只比较同一 `model` 的向量；`kb/embed/config.json` 固定 `embedding-3`，换模型必须重跑评测。
- [分数泄漏] → `recallMemorySemantic` 的返回体只多一个 `semantic` 摘要（`enabled/floor/above_floor/error`），不含分数与向量。

## Migration Plan

- 无迁移。回滚：`MEMORY_SEMANTIC` 保持 off 即可，代码路径与现在等价；要彻底移除再回退提交。

## Open Questions

- `M009` §13 第 5 条（v1 是否完全不开语义召回）仍待评审；本期按「默认关 + 有评测才谈开」落地。
- 真实标注集从哪来（`M009` §13 第 10 条）仍需 `M004` 与合规一起定；脚本只定义格式，不生产数据。
