# Tasks

> 两条前置说明，都不阻塞写代码：
> 1. **`config/lexicon/` 是第 0 号交付物**。词面路召回率等于词典覆盖率，词典没攒出来之前，词面路的单测只能靠手写 fixture，不能靠真查询。
> 2. **库里没有 `base` 材料**（只有 1 篇 `supplement`）。`answer` 档在真实数据上恒不可达；第 7 组的 `answer` 用例一律用合成 `base` 块，验收第 8 条同样如此。

## 1. 补 `M003`（先改设计，再照它写代码）

`ADR 0001` 把词面方案推给 `M003`，`M003` §3.2 却还写着 FTS5。这一组不完成，第 4 组就是在实现一个已被实测否掉的方案。

- [x] 1.1 把 `M003` §3.2 的"SQLite FTS5 索引"改成 lexicon 切词 + 精确匹配 + 进程内倒排（`design.md` D1），并写清代价"词面召回率 = 词典覆盖率"——验证：§3.2 的机制描述里 FTS5 只剩下"为什么不用"的两条理由，不再作为方案出现；代价那一句在文中
- [x] 1.2 补 §3.2 未登录词规则（`design.md` D2：计入分母、逐查询记 `oov_terms`、必然未命中）——验证：覆盖率公式列表里出现该条规则，且 §6.1 故障 4 与 §7.3 两处相互引用
- [x] 1.3 改 §6.1 六种故障的判据：第 1 种由"FTS5 索引不存在"改为"倒排未建/为空"，第 3 种"词典空"保留并明确"词面路整条不可用"——验证：六行故障表逐行成立，且第 3 种与第 4 种的区别有单独一段写死
- [x] 1.4 改 §6.2 降级阶梯的 `degraded:lexical` 触发条件——验证：触发行指明是 §6.1 的 1/2/3/5 四种，并补一句"故障 4 不进降级阶梯"
- [x] 1.5 标结清两处已过期的依赖：§3.6 的 `authority` ⚠️ 依赖（`M002` §14.1 第 7 项已交付）、§12.2 的两条修订请求——验证：两处都出现"已结清/已落实"字样与对应章节号，且 §12.2 表格新增状态列
- [x] 1.6 `§12.4 待确认` 追加两条：未登录词计入分母（本版已定，留改口）、词典最小集的上线门槛（改类别门槛）——验证：两条都在表里，且都标了当前取向
- [x] 1.7 更新 `docs/design/README.md` 索引行的"最近变更"列与 `docs/design/CHANGELOG.md`（类型写`修订（原地）`，版本仍 `v0.1`）——验证：`CHANGELOG` 末尾新增一行，索引行能看出这次改了什么
- [x] 1.8 按 `grill-with-docs` 对齐结果做第二遍原地修订，四处：① §2.1 查询包补 `history.prev_terms`（可选，最多一轮）；② §2.3 明确"检索池只构建一次、两路只从池取"；③ §5.1 写清 `evidence_grade` 是**结果级两档** `basis`/`clue`、与 §3.7 的查询级三档 `verdict` 不是一回事；④ §3.2 的 `oov_terms` 去处改为 `oov_log`（每查询一条），§7.3 的 `gap_log` 明确不含 OOV——验证：四处都能在前文找到对应改动，且 `CHANGELOG` 追加第二行
- [x] 1.9 文档头"下游"补 `ADR 0003`——验证：头部有一行指向 `docs/adr/0003`，且 ADR 索引里有该条

## 2. 词典最小集（`config/lexicon/`）

- [x] 2.1 定词典文件格式（JSON：`terms` / `synonyms` / `units` / `meta.version`），一份文件一类，版本号随内容哈希走——验证：加载器能读出 `version`，且格式说明写在 `config/lexicon/README.md`
- [x] 2.2 填药名与别名（五大类降压药通用名 + 常见商品名 + `ARB`/`ACEI`/`CCB` 缩写），不少于 60 条——验证：单测覆盖"缩写 → 通用名"与"商品名 → 通用名"各 ≥3 例
- [x] 2.3 填单位与写法归一（`g`/`克`/`mg`/`毫克`/`mmHg`/`毫米汞柱`/`次`/`片`/`ml`），并保证 `5g` 与 `5mg` 不同组——验证：单测断言 `5g` 与 `5mg` 归一到不同 term，且 `5 克` 与 `5g` 归一相同
- [x] 2.4 填高血压 + T2DM 常见口语（口重/吃咸了/心里发慌/头晕/二甲双瓜 → 二甲双胍 等），不少于 40 条——验证：单测覆盖 §3.1 表里的五个例子，每个都能归一或扩展出正确 term
- [x] 2.5 写"最少需要哪些类别"的补充说明，并留出从 `oov_log` 反哺的入口——验证：说明里点明三类必填（药名/单位/口语），且反哺来源写的是 `oov_log` 而非 `gap_log`

## 3. 地基、检索池与查询构造

- [x] 3.1 建 `retrieval/` 模块骨架（`index` / `pool` / `query` / `lexicon` / `lexical` / `semantic` / `fuse` / `verdict` / `cite` / `health` / `gap`）与 `test/`——验证：`node -e "import('./retrieval/index.mjs')"` 能加载不抛错，十一个模块文件都在（`lexicon` 已在第 2 组建好，只等接进 `index`）
- [x] 3.2 写 `retrieval/config.json` 与加载器，每项带 `calibrated` 标记（`design.md` D10）——验证：删掉某项的 `calibrated` 字段时加载器报错而不是取默认值
- [x] 3.3 实现查询包校验：四项必填缺失时走退化路径并标原因、`history` 只取最近一轮、患者字段一律拒收——验证：四条单测（缺 `terms` / 缺 `intent` / `history` 传两轮只留一轮 / 带 `patient_id` 被拒）
- [x] 3.4 实现查询改写：术语归一、一跳同义、一轮指代（`context` 只来自 `history`），每个 term 带 `source`——验证：四条单测；`history` 为空时断言不产生任何 `source=context`，扩展词标 `synonym` 且不进分母
- [x] 3.5 实现 `index_snapshot` 计算（词典版本 + 池内块数 + 排序后 `(chunk_id, text_hash)` 的 sha256）——验证：同输入两次算出同一值；改一个字或换词典版本后值变化；不含时间戳（grep 不到 `Date.now`）
- [x] 3.6 实现 `pool.mjs`：从 `kb/query.mjs` 一次取全量块，套四个硬过滤（`published` / `active` / `condition` 任一命中 / 当前 `doc_version`），产出不可变快照——验证：造一份含"另一病种""旧版本""已退役"块的内存池，三者在池里都查不到；且过滤发生在构建期而非查询期（构造时打印被丢弃条数）
- [x] 3.7 断言两路只从池取候选——验证：单测把池替换成一个只含 1 块的假池，词面与语义的候选项数都不超过 1。**守卫与单测已就位**（`pool.only()` 遇池外块直接抛错，见 `retrieval/test/pool.test.mjs`）；**词面半边已补**（`lexical.test.mjs` 的 3.7：单块池里词面候选 ≤1 且不出现池外块，`lexicalSearch` 交出前调 `pool.only()`）；**语义半边已补**（单块池语义候选恰 1 条且全在池内；池外块混入时抛错）

## 4. 词面路

- [x] 4.1 实现词典最长匹配切词，输出 `terms[{term, source}]` 与 `oov[{text, len}]`——验证：给定 §3.1 的"口重"与两个未登录词，切词结果与 `oov` 各符合预期
- [x] 4.2 实现池内倒排构建（`term → chunk_id[]`）与加载耗时测量——验证：对现有 19 块库构建一次，打印 posting 总数与耗时；1500 块规模用合成数据测一次并记录耗时。**实测**：19 块库 3.8~6.3ms；1500 块合成池 37~81ms（键 29 / posting 7286）。这是**启动成本**，不占单次 20ms 首屏——所以 `getIndex` 按池缓存，冷启动要在接入时预热（`tools/probe/retrieval-health.mjs` 打这个数）
- [x] 4.3 实现覆盖率计算：分母只计 `source=raw` 核心词、OOV 计入分母、停用词/疑问词/单字不进核心词集——验证：三条单测分别断言"扩展词不撑高覆盖率""OOV 压低覆盖率""单字不进分母"
- [x] 4.4 实现进池判据 `coverage ≥ 0.5` 且命中最高 IDF 核心词，输出 top-50 且只带 `rank`——验证：单测断言覆盖率 0.3 的块不入池；返回项里 grep 不到分数字段
- [x] 4.5 实现词典空/缺失时的 `degraded` 自报——验证：把词典版本置空跑一次，`path_status.lexical.status` 为 `degraded` 且结果不返回任何词面命中
- [x] 4.6 测词面路 top-50 的 p95 是否在 10ms 内——验证：对 1500 块合成池跑 100 次查询，打印 p50/p95；p95 超 50ms 时断言 `degraded:lexical` 被置位。**实测**：1500 块 top-50 的 p50 0.15ms / p95 0.56ms（目标 10ms）。降级机制另用 `lexical_slow_ms=0` 打桩验，不依赖机器快慢

## 5. 语义路

- [x] 5.1 实现查询向量化客户端（复用 `ZHIPU_API_KEY`，显式 1024 维，按改写后查询缓存，缓存 key 含 `model_version`）——验证：同一改写查询连续两次只发起一次网络调用；换 `model_version` 后缓存不命中。**实测**：两次→1 次请求（第二次 `cached=true`）；换版本必再发；空文本报 `empty_text` 且零调用。**真调用已验**：`ZHIPU_API_KEY` 一直在 `app/.env`（有效），加载 `.env` 后真调用返回 1024 维、库内向量余弦 = 1.0（库是真实 `embedding-3` 灌的，`model_version=f0b9285ef50f83b1`），demo 实测 `aboveFloor=6`。单测/未加载 `.env` 的试跑仍走 `kb/embed/client.mjs` 的 mock（`RETRIEVAL_SEMANTIC_CLIENT=mock`）——必须复用它而不是另写派生：换一套算法两边不在同一空间且不报错
- [x] 5.2 实现池内暴力余弦，只对同一 `model_version` 的向量计算——验证：混入一条不同指纹的向量时该条被跳过，且 `path_status` 记明原因。**实测**：1500 块 × 1024 维 p50 3.6ms / p95 5.3ms（M003 §3.3 的「≤3ms」判断成立）。真实 19 块库 mock 余弦 max 0.033——mock 向量没有语义，floor 0.62 全挡住，这是 mock 的性质不是 bug；真实 embedding 才会有 0.6~0.9 的相关度
- [x] 5.3 实现隐私三档（`off` / `derived` / `raw`），`off` 时不发起任何请求——验证：`off` 档下用打桩的 fetch 跑一次，断言零调用，且 `verdict` 不为 `no_hit`。**已验**：`off` 零调用、状态 `degraded`（不是 `unavailable`，M003 §6.2 的分类）；`derived` 只发规范词、人称与 synonym 原始写法都不出去；构造不出词时**零调用**并报 `derived_empty`（不许偷偷回退成原话）；返回体只留 `{kind, chars}`。**「`verdict` 不为 `no_hit`」这半句等第 7 组判决落地才验**
- [x] 5.4 实现 `floor` 过滤与"未校准"标记传导——验证：`calibrated=false` 时 `verdict_cap` 为 `limited`，且配置里没有任何路径能把未校准值静默当成已校准。**已落** `health.verdictCap()` 三值（8.2 再补逐查询接线与启动自检）；单测覆盖 none / limited / full 三条分支；env 覆盖只能改值、改不动 `calibrated`（`source=env` + `calibrated=false`）

## 6. 融合与去重

- [x] 6.1 实现 `fuse(lexicalHits, semanticHits)`，入参只有 `rank`，签名与实现里不出现 score——验证：grep 融合模块与两路返回结构，无 `score`/`bm25`/`cos` 字段；`M003` 验收第 3 条脚本化
- [x] 6.2 实现 RRF（`k=60`，可配）+ 强命中保护（任一路 `rank ≤ 3` 置顶）+ 同分三级次序（`authority` → `support_count` → `char_span.start`）——验证：构造"两路平庸"与"一路 `rank=1`"两组，断言后者在前；同分用例两次执行顺序一致
- [x] 6.3 实现内容组五步：分组 → 选代表 → 收出处 → 合重叠 → 算 `support_count`——验证：三组用例（逐字重复 / 措辞不同 / 标题相似但 tier 不同）各一条，断言合并条数与 `support_count`
- [x] 6.4 实现重叠合并 60% 界线——验证：交集 55% 合并、交集 20% 不合并各一条单测
- [x] 6.5 实现结果条目构造与必填字段校验（缺字段即丢弃并记原因），`evidence_grade` 只产出 `basis`/`clue`——验证：去掉一条的 `basis_hash` 断言被丢弃且 `path_status` 有记录；断言任何条目都不出现 `answer`/`none`；断言返回体里没有 `vec`
- [x] 6.6 实现 `near_duplicates[]`：同 `section_id` 相邻块、去空白后重合度 ≥0.6 判近似，只出数量与 `doc_id`/`title_path`，不出正文——验证：两条近似用例断言各指对方、`support_count` 不增、返回体里 grep 不到对方 `text`（`M003` 验收第 4 条的近似子项）

> **第 6 组落地记录（2026-12-13，18 条单测，见 `retrieval/test/fuse.test.mjs`）**
>
> - 6.1 已落：`fuse.mjs` 里 grep 不到 `score`/`bm25`/`cos`；实测两路交出形状（词面 `{chunk_id, rank, matched}`、语义 `{chunk_id, rank}`），融合候选只有 `{chunk_id, ranks, strong_hit, rrf}`。**`rrf` 是层内排序键，不进结果集**——结果只带 `fused_rank`（`M003` §5.1）。缺 `rank` 直接抛错，不给"补算一个名次"的路。
> - 6.2 已落：一路 `rank=1` 排在两路 `rank=10` 之前，且用例里先断言 `1/70+1/70 > 1/61`——**纯 RRF 会选错，保护先置顶不是装饰**。同分三级次序各一条 + 两次执行同序。
> - 6.3 已落：逐字重复并 1 条（2 出处、`support_count=2`、代表取 `guideline`）、措辞不同留 2 条（各 1）、标题相同但 `supplement` 不并进 `base`（tier 原样保留）。内容组只按去空白文本算，标点不同不同组。
> - 6.4 已落：**任务原文"交集 55% 合并"与"交集 > 60%"算术上冲突**（55 < 60）。用例按"重合 55 字、较短块 90 字 = 61%"取，既守住 60% 界线，也保住 `M003` §4.1 举的 55 字场景；20% 不合并。另加一条：**span 说重合但两段文本对不上时不许合并**，留 `overlap_text_mismatch`——宁可两条重复，也不许拼出一段不存在的原文。
> - 6.5 已落：缺 `basis_hash` 丢弃并记 `missing[]`；单条资格只有两档；返回体 grep 不到 `vec`/`vector`/`score`；仅语义命中的剂量降到 `clue`；`quote_ok` 直接取 `basis_ok`（D7）。**`gradeOf` 随本组落进 `verdict.mjs`**（D8 规定单条资格只有一处实现，不许在 `fuse` 里再写一份），所以 7.1 只剩四条失格单测与接线。
> - 6.6 已落：近似两条各指对方、`support_count` 不增、`near_duplicates` 里 grep 不到对方正文、不同节不算近似。相似度用去空白后的字符二元组 Dice（≥ 配置值），阈值与重叠合并同值**仍无实测依据**。

## 7. 判决

- [x] 7.1 实现结果级 `evidence_grade`（两档 `basis`/`clue`：`tier=base` + `authority ≥ internal` + `quote_ok` + 非仅语义命中）——验证：四条单测对应四个失格条件各降为 `clue`，四个都满足时为 `basis`。**`gradeOf` / `authorityOf` 已随 6.5 落进 `verdict.mjs`**（D8：单条资格只有一处实现），本条只剩四条失格单测与接线
- [x] 7.2 实现查询级 `verdict` 汇总（三档，由 `evidence_grade` 汇总，不碰分数）——验证：top-3 有 `basis` → `answer`；全 `supplement` → `clue`；全低于门槛 → `below_floor`；并断言单条 `basis` 不因查询级结论被改写
- [x] 7.3 实现 `authority` 分档、退化取值与"不参与加权"——验证：缺 `authority` 的块按 `tier` 退化并标记；排序用例中断言 `guideline` 不因权威度高越过相关性更高的 `internal`
- [x] 7.4 实现降级阶梯与"降级即提高门槛"——验证：`degraded:lexical` 下同一批查询判 `answer` 的数量不高于正常态（`M003` 验收第 8 条，合成 `base` 块即验收依据）
- [x] 7.5 实现 `verdict` 状态机的默认值 `unavailable`（`design.md` D8）——验证：让两路都抛错，断言 `verdict` 为 `unavailable` 而非 `no_hit`；再让两路都正常但无候选，断言为 `no_hit`

> **第 7 组落地记录（2026-12-13，14 条单测，见 `retrieval/test/verdict.test.mjs`）**
>
> - **`verdict` 是六个取值、两个维度，不是三个**。spec §3.7 写 `answer`/`clue`/`none`，§6.4 写 `unavailable`/`no_hit`/`below_floor`。实现把 `none` 拆掉——它是 `no_hit`+`below_floor` 的合并称呼，单独取值会让"真没有"和"有但不够格"两本日志合流。`VERDICTS = ['answer','clue','no_hit','below_floor','unavailable']`，`none` 不出现（文件头写死了理由）。
> - **顺序是状态机，不是 if 串**：①先判可用性（两路 down → `unavailable`，默认值）②再判结果（无候选 → `no_hit`/`below_floor` 按是否有弱候选分）③有候选按 top-3 的 `basis` 汇总。这条顺序不许换（M003 §6.4）。
> - **7.4 的语义 margin 数值比较未接**：`degraded:lexical` 时"单路命中不许 answer"已做（结构判定：`matched_by` 不含 lexical），但 M003 §6.2 要求的"语义 margin（top1-top5 分差）> 校准值"的**数值比较**依赖 `config.semantic_margin`（未校准，值 0.08），且 top-5 的分数在两路交出时已被丢掉（D5 不许比分数）。这条要在语义路保留 top-5 分数——**与 D5 冲突**，需在 `docs/main` 或 ADR 里再定，暂不接，降级阶梯先按"单路命中一律不 answer"这个保守方向落地（比"margin 超阈值才 answer"更严格）。
> - 7.x 补了两条衔接：`verdictOf` 接受 `verdictCap`（D9），`full`→能 answer、`limited`→封顶 clue、`none`→`unavailable`；`verdictCap` 三值合成与 `floor` 未校准传导各一条。

## 8. 健康状态、缺口日志与 OOV 记录

- [x] 8.1 实现 `retrieval_health` 与启动自检（池内块数 / 视图行数 ≥ 0.99、抽样 5 条能查到、词典版本非空）——验证：手工删掉倒排里一条，自检判降级并打印两侧行数
- [x] 8.2 实现 `verdict_cap` 三值合成（`design.md` D9）——验证：三种输入组合各一条单测（两路 down → `none`；未校准 → `limited`；全绿 → `full`）
- [x] 8.3 实现 `gap_log`（JSONL），三档各写一条、`below_floor` 必带 `weak_candidates[]`、`unavailable` 只写降级记录、**不含 OOV**——验证：三条单测；断言日志里不出现患者原话或患者 id，也不出现 `oov_terms` 字段
- [x] 8.4 实现 `oov_log`（JSONL），每次查询一条（有无命中都写，`chitchat` 除外）——验证：两条单测——有命中的查询也落一条；`chitchat` 不落条（`design.md` D13）
- [x] 8.5 写 `tools/probe/retrieval-health.mjs`：打印健康对象 + 一次真实查询的逐段耗时，并把快照落 `data/retrieval-health.json`——验证：跑一次能打印池/词面/语义/融合/判决五段耗时，且 `data/` 下出现快照文件（该目录已在 `.gitignore`）

> **第 8 组落地记录（2026-12-13，11 条单测，见 `retrieval/test/health.test.mjs`）**
>
> - 8.1 已落：`health.selfCheck()` 三件事（行数比 ≥0.99 / 抽样 5 条能查 / 词典版本非空），产出 `retrieval_health` 对象并合成 `verdict_cap`。手工删倒排一条 → `sample_miss` + 两侧行数都在对象里（`index_rows`/`published_chunks`）。**`lookup` 用倒排真实查**（`index.chunksFor(key).has(id)`），不是桩。
> - 8.2 已落：`verdictCap` 三值各一条单测（`none`/`limited`/`full`），floor 未校准 → `limited` 的传导在 7.x 已验，这里再补一条真实 config 的。
> - 8.3 已落：`gap.writeGap` 只收三种空（`no_hit`/`below_floor`/`unavailable`，其余直接抛错）；`below_floor` 不带 `weak_candidates` 抛错；`scrub` 兜底剥掉 `raw`/`text`/患者字段/**`oov_terms`**（OOV 是 `oov_log` 的职责，gap_log 一律不承载，D13）。`oov_terms` 的剥离是**写日志层主动挡**，不是靠调用方自觉。
> - 8.4 已落：`gap.writeOov` 有 OOV 才写（空 `oov_terms` 抛错），`chitchat` 由调用方不调（第 9 组接线时验证）。两个文件确实分开（`gap-log.jsonl`/`oov-log.jsonl`）。
> - 8.5 已落：`tools/probe/retrieval-health.mjs` 跑通——真实库 19 块，五段耗时池 20ms/词面 3.2ms/语义 19.5ms/融合 1.8ms/判决 0.2ms，快照落 `data/retrieval-health.json`。`verdict_cap=limited`（floor 未校准，正确）。**踩坑：ESM import 不支持模板字符串路径，probe 脚本用 `../../retrieval/` 相对路径**。

## 9. 入口：分批返回与短路

- [x] 9.1 实现 `query()` 为 async generator，分两批 yield：第一批只含词面结果 + `verdict_partial=true`，第二批含语义增量 + 最终 `verdict`（`ADR 0003`）——验证：用可人为延迟的假语义 provider，断言第一批在语义完成前就已 yield，且两批 `verdict_partial` 取值正确
- [x] 9.2 断言第二批只追加与重排、不撤回——验证：构造一个"第二批把某条挤出 top-10"的用例，断言该条仍在结果集里、只是 `fused_rank` 变大
- [x] 9.3 实现 `intent=chitchat` 短路：不建池、不调 provider、返回 `verdict=none` + `skipped=chitchat`、不写 `gap_log`——验证：打桩 provider 断言零调用，且 `gap_log` 无新增行
- [x] 9.4 测首屏与完整两个预算——验证：1500 块合成池 + 打桩 provider，首批 ≤20ms、完整 ≤175ms；超出时打印是哪一段超的，而不是只报一个总数

> **第 9 组落地记录（2026-12-13，5 条单测，见 `retrieval/test/entry.test.mjs`）**
>
> - 9.1 已落：`query()` 是 async generator，第一批只含词面 `assemble` 结果 + `verdict_partial=true`（`semantic.status='pending'`），第二批 `await semanticSearch` 后重 `assemble` + 最终 `verdict`。两批同 `index_snapshot`。**第一批在 `await` 语义路之前 yield，结构上就成立**，不靠计时。
> - 9.2 已落：第二批重跑 `assemble({lexicalHits, semanticHits})`，条目集合以 `chunk_id` 为锚只增不减，测试断言第一批每个 chunk_id 都在第二批里。
> - 9.3 已落：`intent=chitchat` 在 `normalizeQuery` 后、建池前短路，yield 一个 `{verdict:'none', skipped:'chitchat'}` 标记批，零 provider 调用、不写两个日志。`none` 是 GLOSSARY §3.7 的三档合并称呼（`no_hit`+`below_floor`），chitchat 场景用它而非六取值之一——它根本不是检索结论而是"跳过"。
> - 9.4 已落：1500 块合成池，**预热 `getIndex` 后**首批 ~3ms、完整批（语义 30ms 延迟）~40ms。**关键发现**：`getIndex` 按池做 WeakMap 缓存，但入口每次新建池会让缓存永不命中、倒排每查询重建。所以池必须由上层建好复用（应用级单例），这正是"过滤发生在打分之前是一次性动作"（M003 §2.3）的架构含义。入口缺 pool 又缺 db 时报明确错误，不让 `poolFromDb` 对 undefined handle 抛 `TypeError: reading 'stmt'`。
> - 附带：skeleton.test.mjs 的 3.1"query() 报尚未实现"断言改成"缺 pool/db 报明确错误"（query 已实现）。

## 10. 引用解析器

- [x] 10.1 实现 `cite.mjs` 三个方法：`resolve` / `quote` / `check`（`design.md` D12）——验证：三条单测——正常解析、不存在的 `result_id` 返回失败而非"最相近的一条"、`quote_text` 是块文本子串
- [x] 10.2 跑 `M003` 验收第 5 条（引用可解析率 100%）——验证：对一次真实查询的全部 `result_id` 逐个解析，失败数为 0
- [x] 10.3 跑 `M003` 验收第 6 条（`stale` 检出）——验证：改一份材料的 `basis_hash` 后重解旧引用，100% 判 `stale`、0 次误判 `verified`

> **第 10 组落地记录（2026-12-13，11 条单测，见 `retrieval/test/cite.test.mjs`）**
>
> - 10.1 已落：`cite.mjs` 三个方法 + `createCiter` 工厂。`resolve(result_id)` 解到 `chunk_id`/`section_id`/`char_span`/`basis_hash`/`title_path`，找不到返回 `{ok:false}` 且**不带 chunk_id**（带就是"就近取一条"= 编引用）；`quote(result_id, span)` 从块文本截引文并验"去空白后仍是子串"（三级校验的逐字级前置到检索侧）；`check(result_id)` 用 `kb/basis.mjs` 的 `verifyBasis` 重比基底，出 `verified`/`stale`/`broken` 三态。
> - **关键决定：两类入口并存**。纯函数 `resolve`/`quote`/`check` 显式收 `ctx`（`results`+`dataDir`），无状态可测；工厂 `createCiter(results, {dataDir})` 闭包锁死一批结果，harness 侧只调 `citer.resolve(id)` 单参形态。理由：`result_id` 只在本次查询进程内有效（§8.4「落库必须换 chunk_id」），换批结果就得换 citer，不存在"拿上一批解这一批"。
> - 10.2 已落：真实库跑一次词面查询，全部 `result_id` 逐个 `resolve`，失败数 0；并附带验证每条的 `quote` 是子串、`check` 能重比基底（三态之一）。
> - 10.3 已落：用 `writeBase` 写基底 + 结果条目指向旧 hash → `check` 判 `stale`；基底缺失 → `broken`；缺 `dataDir` 明确报错不假装比过。
> - **范围边界**（D12 明写不做）：不做 `answer_span` 语义匹配（闸门 4 弱规则）、不落库（`citation_id` 属会话层）、不做 NLI（§8.5）。检索侧 `STATUSES` 只有三态，`bound`/`partial` 是会话层校验才有的，检索侧不产出。

## 11. 验收与文档

- [x] 11.1 写 `tools/retrieval-acceptance.mjs` 跑 `M003` §11 九条，并**逐条标出状态**：#1–#6、#8、#9 共 8 条真跑；#7 挂起（闸门 4 未建）——验证：脚本对每条打印 `pass` / `pending` 两种状态之一，没有"跳过但不说明"的条目
- [x] 11.2 把第 1、2、9 条做成带数字的断言：空结果归因完整率 100%、故障注入 100 次被记成 `no_hit` 的次数为 0、同快照两次结果序列逐位相同——验证：脚本输出三个数字，不是"通过"两个字
- [x] 11.3 写 `retrieval/README.md`：怎么起、怎么调、返回形状（两批）、哪些是挂起的——验证：照文档跑一遍 demo 能出结果；文档里写明"无消费方"与"`ADR 0003` 的复核条件"
- [x] 11.4 写 `tools/retrieval-demo.mjs`：一个问题文本 → 查询包 → 两批结果 → 判决，逐段打印——验证：用真实库跑"我天天吃咸菜，要紧吗"，能看到两批、`evidence_grade=clue`（只有 `supplement`）、`verdict=clue`、以及 `path_status`
- [x] 11.5 单测总数与覆盖率口径写进 `retrieval/README.md`——验证：`node --test "retrieval/test/*.test.mjs"` 全绿，条数与文档一致

> **第 11 组落地记录（2026-12-13，验收 9 条 + demo + README）**
>
> - **11.1/11.2 已落**：`tools/retrieval-acceptance.mjs` 跑九条，逐条标 `pass`/`fail`/`pending`，输出三个带数字的断言。#1 归因完整率 2/2=100%；#2 故障注入 100 次判 no_hit 0 次；#3 分数比较分支 0 处；#4 逐字并 1 条；#5 引用可解析率 1/1=100%；#6 stale 1/1、误判 0；#7 pending；#8 降级不降门槛成立（合成 base 块）；#9 两次序列逐位相同。**汇总 8 pass / 1 pending / 0 fail**。
> - **修了一个真 bug**：`verdictOf` 第①步原来写的是 `lexDown && semDown`（两路都 down 才 unavailable），与 M003 §6.4 的「两路状态里**有** down？」（任一路）不符。结果"词面 down + 语义 ok 但结果空"被误判成 `no_hit`——正是验收 #2 要抓的"故障伪装成缺口"。改成 `lexDown || semDown`，`reason` 拆成 `single_path_down` / `both_paths_down`。补一条单路 down 的单测锁住（verdict 测试 15 条）。
> - **11.4 已落**：`tools/retrieval-demo.mjs` 真实库跑通，两批、`evidence_grade=clue`（只有 supplement，answer 恒不可达）、`verdict=clue`、`path_status` 带语义路 `request={kind:'derived',chars:7}`（隐私脱敏）。
> - **11.3/11.5 已落**：`retrieval/README.md` 写明起/调/返回形状/挂起项/"无消费方"/"ADR 0003 复核条件"，单测 153 条与文档一致。

## Workflow follow-up

- 变更完成后按项目流程跑 `/code-review` 与 `/qa`，再归档。
- 归档后把挂起的一条登记到 `M004` 的下一轮：第 7 条依赖 `gates/` 建立。
- `ADR 0003` 的复核（真实 `intent` 分布是否真的省下了等待）在接入会话后做，不属本变更。
- **词面路的边界**（细节在 `retrieval/lexical.mjs` 文件头与 `AGENTS.md`）：
  - **已解**：无单位血压值 `150/90` 曾切成两个生词。按 `M003 §3.2` / `§12.4` 已定为"数字+单位、单位归一掉"：`150/90` / `150/90mmHg` / `150 / 90` 同 term `150/90`，裸比值仅当分子 > 分母时认（`1/2` 片不受影响）。
  - **刻意取舍，不改**：时长量纲（`3个月`）整段按填充丢掉（病程描述进分母就是无端扣覆盖率）；单字停用词会切断生词（`血管内皮功能` → `血管内皮功`，不切断的话 `我的`/`吃了` 会变成高频伪生词）。
  - **新记的边界，不阻塞**：血压范围写法 `140～159/90～99 mmHg` 会切出 `159/90`、`99mmHg` 两个词，后者是"舒张压上界 + 单位"的错误配对。语料里目前只有 1 处，且查询侧不会这么说，所以不修；真材料铺开后若范围写法常见，再单独处理（`～` 两侧的数字要能合成一个范围词）。
  - **词面路的固有限制，记在这里免得当 bug 查**：血压值是精确匹配，患者说 `145/92` 不会命中材料里的 `140/90`。这是语义路存在的理由，不是词面路该修的。
  - **重叠合并两处数字对不齐，按 60% 走**：`M003` §4.3 写"交集 > 较短块 60%"，6.4 的验证语写"交集 55% 合并"，55 < 60 二者算术冲突。实现按配置 `overlap_merge=0.6`，用例取"重合 55 字 / 较短块 90 字 = 61%"。真材料铺开后若常见 50~60% 区间，再回头定这条线（那时会有实测依据）。