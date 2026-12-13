# Design

## Context

见 `proposal.md — Why`。这里只补设计需要的现状与约束。

**已就位的原料**（`kb/`，`M002` `APPROVED`）：

- `kb/query.mjs` 是唯一入口，三个出口 `listBlocks` / `getBlock` / `countBlocks`，全部落在 `v_searchable` 视图上（`documents.status='published' AND chunks.status='active'`）。
- 每块已带 `text` / `span` / `basis_hash` / `tier` / `origin` / `authority` / `conditions` / `vec` / `model_version` / `dim` / `section_first_sentence` / `adjacent_*` / `dup_of`，以及基底校验结果 `basis_ok`（对应 `M003` 的 `quote_ok`）。
- 库里现有：1 篇材料、19 块、`tier=supplement` / `authority=consensus`、`model_version=f0b9285ef50f83b1`、1024 维。**没有 `base` 材料。**

**硬约束**：

- `ADR 0001`：摄入不建全文索引；FTS5 的中文分词不成立（`trigram` 双字词查不到）。
- 零 npm 依赖，Node ≥ 22.5（`node:sqlite`）。
- 延迟：词面批 ≤20ms，完整 ≤175ms（`M003` §10）。
- `gates/`、`dialog/` 不存在，检索暂时没有真实调用方。

## Goals / Non-Goals

**Goals**

- 六块可分别单测：检索池、查询构造、词面路、语义路、融合去重、判决。②③④ 的关键部分是纯函数（同 `kb/` 的纪律：不调网络、不看时间、不依赖遍历顺序）。
- 入口形状按 `ADR 0003` 固定成两批返回，使 `M003` §10 的"首屏 ≤20ms"在结构上成立。
- `M003` §11 九条验收中七条做成脚本可跑（第 1–6、9 条；第 4 条含近似子项、第 5/6 条做到检索侧为止）。
- 降级路径**预先存在**：任一路关掉，系统仍能出一条带 `path_status` 的结论。

**Non-Goals**

- 不写话术、不判急症、不做闸门 4（`gates/` 未建）。
- 不把引用落进会话（`citation_id`/`answer_span`/五态落库属会话层）——但**解析器在检索侧**（D12），否则一级校验无处可做。
- 不做 `floor` 正式校准（校准集不存在）。
- 不改 `kb/` 的任何表结构，不加正交索引到 `kb.sqlite`。
- 不做近似重复的跨材料语义聚类——`near_duplicates` 只覆盖同节相邻块与逐字外的中度重合，做不做 ② 类判定的阈值等真实材料到位再定。

## Decisions

### D1｜词面索引：进程内 bigram 倒排，词典只做切词与归一

`ADR 0001` 把词面方案推给本文。选定 **lexicon 分词 + 精确词匹配 + 自建倒排表**（用户拍板），实现上分两层：

1. **切词层**：`config/lexicon/` 词典按最长匹配切词，切不出的连续串整体作为一个未登录词（见 D2）。
2. **索引层**：进程启动时把全部可检索块切词，建 `term → chunk_id[]` 倒排，**只放内存**。不做持久化索引表——1500 块、每块约 300 字，倒排规模在几十万 posting，重建耗时在百毫秒级，一次性付掉比维护增量一致便宜得多。

**为什么不用 FTS5**：`ADR 0001` 已实测中文分词不成立。另一个更硬的理由：FTS5 的 tokenizer 在 SQLite 内部，我们无法让它用我们的词典切词；而覆盖率算法要求"核心词"与索引 token 是同一套切分，否则分子分母对不上。

**代价（必须认）**：词面召回率 = 词典覆盖率。词典没有的说法一律召回不到。所以 `config/lexicon/` 是第 0 号交付物，排在检索代码之前。

**备选（未选）**：bigram 倒排（不依赖词典，双字词天然命中）。技术上更稳，但用户明确选了 lexicon 路线，且 lexicon 与"查询改写必须术语归一"本来就共用一份词典。代价是词典空时词面路整条不可用——由 `M003` §6.1 故障 3 的 `degraded` 自报兜住，不是静默降级。

### D2｜未登录词计入分母，且逐查询留痕

未登录词（OOV）处理是这个方案最容易被实现偷掉的一处。三种写法里取最保守的：

| 写法 | 后果 |
|---|---|
| 从分母里去掉 | 分母缩水 → 覆盖率虚高 → **假阳性**，说"有依据"但其实没命中 |
| 计入分母、必然未命中 | 覆盖率被压低 → 偏 `below_floor` → 记缺口，**安全侧** |
| 单独开一条判定 | 规则膨胀，且没有数据集能验 |

选第二种。`oov_terms` 逐查询记录，既是词典的补词清单，也是"这个词面路为什么没召回到"的唯一解释。

### D3｜索引快照：`index_snapshot` 是内容指纹，不是时间戳

`index_snapshot = sha256(lexicon_version + 块数 + 块 (chunk_id, text_hash) 的排序后拼接)`。它一变，说明检索池或词典换了，`M003` 验收第 9 条（排序确定性）的比对前提才有意义。MUST NOT 用时间戳——时间戳会让"同样的输入出不同的输出"（`M002` §12.2 同一条纪律）。

### D4｜两路并发、分批返回，等待策略在检索外

`query()` 返回 async generator，分两批 yield：词面批（`≤20ms`，带 `verdict_partial=true`）、语义批（`≤175ms`，带最终 `verdict`）。**等不等由调用方按 `intent` 决定**——检索不替 harness 决定"要不要等"。

理由：`M003` §3.4 的等待表是 harness 的决策（它知道这句话能不能先说一半），塞进检索会让检索开始关心"话说出去没"。检索只保证"第二批到了"。

第二批 MUST NOT 撤回已 yield 的条目，只允许追加与重排。早期草稿里这个字段叫 `supersedes_first_batch`，**改名是有意的**：`supersedes` 暗示"替换掉第一批"，而契约要的是"第一批仍然有效，只是次序可能变"。名字叫错了，实现就会照着撤回写。

决策另有独立记录：`ADR 0003`（不再赘述替代方案与重新考虑的条件）。

### D5｜融合签名里没有 score，用类型强制

```js
fuse(lexicalHits, semanticHits)   // 每项形如 { chunk, rank }
```

两路各自的 top-50 **只按名次传入**。实现上让词面/语义模块在返回时就把分数丢掉（只留 `rank`），这样"比分数"在类型上就写不出来，而不是靠 code review 抓。

`k=60` 写进配置但不做调参实验（`M003` §3.5 的理由：库只有 800~1500 块，`k` 取 20 或 60 对 top-10 影响很小）。

### D6｜"一条结果"的构造顺序固化为五步纯函数

`groupByContent → pickRepresentative → collectOccurrences → mergeOverlaps → countSupport`，每步输入输出都是普通对象数组。顺序不能换（`M003` §4.3）：先选代表再合重叠会把代表选错，先合重叠再收出处会丢 `occurrences`。

`content_group` 检索时重算，不信 `dup_of`。`dup_of` 只当快路径：两者不一致时以重算为准（摄入标记可能滞后于新入库材料）。

### D7｜`quote_ok` 取自 `kb/` 的 `basis_ok`，不重算

`kb/query.mjs` 已经逐块做了基底校验并给出 `basis_ok` / `basis_reason`。检索直接把 `basis_ok` 映射成 `quote_ok`，MUST NOT 自己读 `data/base/` 重算一次——两处校验逻辑必然漂移，而漂移之后的"基底对不对"没人说得清。

### D8｜两级判定：先给每条结果定资格，再汇总成结论

`M003` 里两个词长得像，其实是两级，必须分开写，否则实现会二选一：

```js
// 第一条：这条结果够不够格当依据（两档）
grade = basis   if tier === 'base' && authority >= 'internal' && quote_ok && matched_by 不是仅语义
      = clue    otherwise

// 第二条：这次查询能不能据此回答（三档，由上面汇总）
let verdict = 'unavailable';        // 默认值，不是 no_hit
if (bothPathsUsable) {
  if (!candidates.length)          verdict = 'no_hit';
  else if (top3.some(r => r.grade === 'basis')) verdict = 'answer';
  else                             verdict = 'below_floor' | 'clue';
}
```

`evidence_grade` 是**结果级两档**（`basis`/`clue`），`verdict` 是**查询级三档**（`answer`/`clue`/`none`）。`M003` §5.1 与 §3.7 用的是这两套，`GLOSSARY` 已补区分。

为什么必须两级：单条 `basis` 不代表这次能答（可能没有一条进 top-3，可能其余条目全是 `clue`）；查询级 `answer` 也不能回写单条——一回写，"这条够不够格"就变成了"这次够不够格"的附属品，而下游（闸门 4）是按条判的。

`verdict` 的默认值写成 `unavailable` 是结构性的：先算结果、空了再想为什么，默认值一定会被顺手改成 `no_hit`。

### D11｜检索池是一个独立对象，两路共用

`pool.mjs` 从 `kb/query.mjs` 取一次全量块，套四个硬过滤（`published` / `active` / `condition` 命中 / 当前 `doc_version`），产出一个不可变快照；词面索引和语义余弦都**只在这个快照上算**。

为什么单独立一个模块而不是在两路里各过滤一遍：

- `M003` §2.3 的错法是"先取 top-50 再过滤"——被过滤掉的块占名额，最后返回 3 条还说"就这些"。两路各写一遍过滤，迟早有一路写成"后过滤"。
- 池同时是 `index_snapshot` 的计算对象：快照一变，索引和向量都得跟着换，两件事绑在同一个对象上才不会不同步。
- 池是纯数据（数组 + 索引），单测可以直接造池，不必起库。

### D12｜引用解析器放在检索侧，只有三个方法

`cite.mjs` 只做三件事：`resolve(result_id)` → `{chunk_id, section_id, char_span, basis_hash, title_path}`；`quote(result_id, answer_span)` → 从块文本里按句子边界截出 `quote_text`；`check(result_id)` → 重新比一次基底，出 `verified` / `stale` / `broken`。

**不做**的：不做 `answer_span` 的语义匹配（那是闸门 4 的弱规则），不落库（`citation_id` 属会话），不做 NLI（`M003` §8.5 明确不做）。

为什么放检索侧：三级校验里的"一级结构"和"二级基底"要读 `result_id` 与 `chunk_id` 的对应关系，而这份对应关系**只在检索进程内有效**（`result_id` 是本次查询的局部 id）。放 harness 侧就得把整份结果集复制过去，或者在 harness 里重建一次索引。

### D13｜`oov_log` 与 `gap_log` 分开写

`data/oov-log.jsonl` 每次查询一条（有无命中都写），`data/gap-log.jsonl` 只在三种空时写。两个文件、两种用途：

- `oov-log` 回答"词典缺什么"——最需要的样本恰恰是"有命中但含生词"的那些，而它们永远不会进 `gap_log`。
- `gap-log` 回答"材料缺什么"——`weak_candidates` 是罗盘。

写在一个文件里，补词的人和补材料的人会看到同一堆记录，然后互相顶替（`M003` §6.1 故障 4 说的就是这个）。

### D9｜健康状态与判决上限合并成一个对象，快照落文件

`retrieval_health` 由 `health.mjs` 维护，启动自检写一次，每次查询更新 `path_status`，`verdict_cap` 由三条输入合成：

```
verdict_cap = none    if 两路皆 down
            = limited if 任一路降级 ∥ floor 未校准 ∥ 词典异常
            = full    otherwise
```

`tools/probe/retrieval-health.mjs` 打印这个对象 + 一次真实查询的逐段耗时。快照落 `data/retrieval-health.json`（`data/` 已在 `.gitignore`），不落库——它是运行时观测，不是知识。

### D10｜配置走文件 + 环境变量覆盖，全部带"是否已校准"标记

`retrieval/config.json` 存 `floor` / `semantic_margin` / `k` / `topN` / `min_coverage` / `privacy`，每项带 `calibrated: true|false`。未校准项直接导致 `verdict_cap=limited`。

理由：`M003` §3.7 明确"先跑通可以，但必须标未校准"。把"未校准"做成机器可读的字段，`verdict_cap` 才有输入；写进注释等于没写。

## Risks / Trade-offs

- **词典覆盖率决定词面路生死** → 最小集先覆盖三块：药名与别名、单位写法、高血压常见口语（口重/吃咸了/心里发慌）。用真实查询日志的 `oov_terms` 迭代，不靠拍脑袋补词。
- **只有一份 `supplement` 材料，`answer` 恒不可达** → 本变更只验"门槛算得对"，用合成 `base` 块做单测；真实数据的 `answer` 能力等第二份材料进库后再验，明确记为挂起。
- **无消费方导致"设计得好但接不上"** → `retrieval/index.mjs` 的返回形状按 `M003` §5 逐字段对齐，并写一个 `tools/retrieval-demo.mjs` 走完整链路（问题 → 结果集 → 判决），让下一个人一眼能接。
- **进程内索引与库不同步** → 启动自检比 `索引块数 / v_searchable 行数 ≥ 0.99`，低于即 `degraded:lexical` 并拒绝判 `answer`；不静默漏块。
- **19 块的库把召回问题掩盖成"没材料"** → 缺口日志区分 `no_hit` / `below_floor`，`weak_candidates` 必带，避免把"词典没收录"记成"材料里没有"。

## Migration Plan

无数据迁移。`kb.sqlite` 表结构不动，检索层不写库（只读 + 写 `gap_log` 到 `data/`）。

回滚：删 `retrieval/` 与 `config/lexicon/` 即可，`kb/` 与 `app/` 不受影响。

## Open Questions

- `semantic_margin`（`degraded:lexical` 时 top1-top5 分差门槛）初值取 0.08，未校准。等 54 条病种问题到位再定，现在不阻塞实现。
- `gap_log` / `oov_log` 都先落 JSONL（`data/gap-log.jsonl`、`data/oov-log.jsonl`），因为当前没有查询需求而人要读原文；等运营真的按 `condition` 聚合时再换库。两个文件分开这件事由 D13 定死，不随介质变。
- `near_duplicates` 的判定阈值（同一 `section_id` 内相邻块、去空白后的字符重合度）先取 0.6，与重叠合并的 0.6 同值仅为省一个配置项，**没有实测依据**。真实材料只有 1 份时这条判不出效果，等第二份进来再调。
- `ADR 0003` 的复核条件：接入会话后看真实 `intent` 分布，若所有 intent 最终都等满，退回一次性返回。这是**接入后**才能做的判断，不在本变更内。
