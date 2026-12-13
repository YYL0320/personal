# Spec Delta

## Purpose

把患者的一个问题变成对已发布文档块的两路查询，合成带完整出处的结果集，并按证据资格（而非任何分数）判定"能不能据此回答"；同时把"真的没有""有但不够格""路坏了"三种空分开记录，使下游既不会把故障当结论，也不会把缺口记错地方。

## ADDED Requirements

### Requirement: 查询包四项必填，history 可选

检索 MUST 只接受查询包，MUST NOT 直接接受患者原话字符串。查询包 MUST 含 `raw`（原话）、`terms`（核心词与扩展词，每项带 `source`）、`condition`（病种数组）、`intent`（`risk`/`howto`/`dose`/`symptom`/`chitchat` 之一）。`history.prev_terms` 为可选第五项，只承载上一轮 `terms`，最多一轮。任一必填项缺失时 MUST 按退化路径处理并在结果里标明退化原因，MUST NOT 静默补默认值。

#### Scenario: 缺 terms 时退化而不是报错
- **WHEN** 传入查询包但 `terms` 为空数组
- **THEN** 检索仍执行，`path_status` 标记改写不可用，词面路只用 `raw` 切词，结果条目带该退化标记

#### Scenario: 缺 intent 时不走等满通道
- **WHEN** 查询包缺 `intent`
- **THEN** 检索 MUST NOT 按 `dose`/`risk` 的"等满"策略等待语义批，且结果标记 `intent_missing`

#### Scenario: history 只装上一轮 terms
- **WHEN** 调用方传入超过一轮的对话历史，或传入原话而非 `terms`
- **THEN** 检索 MUST 只取最近一轮的 `terms`，其余丢弃并记该丢弃；MUST NOT 从原话里自行推断指代

#### Scenario: 查询包不含患者标识
- **WHEN** 调用方传入任何患者 id、会话 id 或画像字段
- **THEN** 检索 MUST 拒绝该字段进入查询包，结果集中 MUST NOT 出现任何患者数据

### Requirement: 查询改写只做三件事

改写 MUST 限于术语归一、一跳同义扩展、一轮指代消解。MUST NOT 让模型自由改写成句子。每个 `term` MUST 带 `source ∈ {raw, lexicon, synonym, context}`，使日志可回溯到该词的来路。

#### Scenario: 扩展词不冒充核心词
- **WHEN** "咸菜"经词典扩展出"腌制食品""高盐"
- **THEN** 扩展项 MUST 标 `source=synonym`，且不进入覆盖率分母

#### Scenario: 指代只回看一轮
- **WHEN** 本轮查询含"这个""那个"，且 `history.prev_terms` 非空
- **THEN** 补全所用的词 MUST 标 `source=context`；`history` 缺失时 MUST NOT 凭空补全，该标记一律不产生

#### Scenario: 改写可回溯
- **WHEN** 检查任一条查询日志
- **THEN** 每个 `term` 都能读出它来自原话、词典、同义扩展还是上下文

### Requirement: 过滤先于打分

检索池 MUST 在打分之前构建完成，且为硬过滤：`doc_status=published`、`chunk_status=active`、`condition` 任一命中、只用 `doc_version` 的当前版本。检索 MUST 自己带这些条件，MUST NOT 依赖上游只交付合规块。两条检索路 MUST 都只从这一个池里取候选，MUST NOT 各自另建候选集。

#### Scenario: 被过滤的块不占名额
- **WHEN** 某块命中查询但不满足病种过滤
- **THEN** 该块不进候选集，也不占用任何一路的 top-N 名额

#### Scenario: 不跨版本取块
- **WHEN** 同一材料存在 v2 与 v3 两个版本
- **THEN** 检索池只含当前发布版本，另一版本的块 MUST NOT 出现

#### Scenario: 两路共用同一个池
- **WHEN** 分别检查词面路与语义路的候选来源
- **THEN** 两路候选 MUST 全部来自同一份池快照，池外块 MUST NOT 出现在任一路的结果里

### Requirement: 词面路用覆盖率地板而非分数阈值

词面路 MUST 以加权词覆盖率作为进池判据：`coverage = Σ idf(命中核心词) / Σ idf(全部核心词)`。分母 MUST 只计 `source=raw` 的核心词；停用词、疑问词、单字 MUST NOT 进核心词集。进池 MUST 同时满足 `coverage ≥ 0.5` 与"至少命中一个 IDF 最高的核心词"。

#### Scenario: 扩展词不撑高覆盖率
- **WHEN** 核心词只命中一半，但同义扩展词全部命中
- **THEN** `coverage` 仍按核心词计，不因扩展词命中而升高

#### Scenario: 覆盖率不足不入池
- **WHEN** 某块只命中一个低 IDF 核心词，`coverage` 为 0.3
- **THEN** 该块 MUST NOT 进入候选集

### Requirement: 未登录词计入覆盖率分母

查询里无法被词典切出的连续串（未登录词）MUST 作为一个未命中的核心词计入分母，并逐查询记入 `oov_terms`。MUST NOT 因切不出而把它从分母里去掉——那会让覆盖率虚高。`oov_terms` MUST 写入独立的 `oov_log`，**每次查询一条，无论该次查询是否有命中**；MUST NOT 只依赖 `gap_log` 携带，因为后者只记空结果。

#### Scenario: 未登录词压低覆盖率
- **WHEN** 患者原话含两个词典未收录的词，其余核心词全部命中
- **THEN** `coverage` 因分母含这两个未登录词而下降，结果偏向 `below_floor` 而非 `answer`

#### Scenario: 有命中的查询也留 OOV
- **WHEN** 一次查询命中 3 条结果，但原话里含一个未收录的口语说法
- **THEN** `oov_log` MUST 有这一条记录；MUST NOT 因为"没落空"而丢掉它

#### Scenario: 未登录词可被看见
- **WHEN** 任一查询产生未登录词
- **THEN** `oov_log` MUST 列出这些串，供补词典时使用

### Requirement: 语义路只比较同一模型指纹

语义路 MUST 只使用同一 `model_version` 的向量计算相似度。MUST NOT 跨 `model_version` 比较或拼接相似度。余弦绝对值 MUST NOT 用作判决门槛，只用于把候选筛出 `floor` 之下。

#### Scenario: 指纹不一致时拒绝比较
- **WHEN** 查询向量与块向量的 `model_version` 不同
- **THEN** 该块的语义相似度 MUST 视为不可用，MUST NOT 参与排序

#### Scenario: floor 未校准时降级
- **WHEN** 配置里的 `floor` 未标注为已校准
- **THEN** `verdict_cap` MUST NOT 为 `full`

### Requirement: 查询侧隐私三档

查询向量化 MUST 受配置项约束，三档取值 `off`（不出网，语义路关闭）、`derived`（只发改写后查询）、`raw`（发原话）。切到 `off` 时系统 MUST 仍能运行，仅语义路不可用。`derived` MUST NOT 被描述为脱敏——症状本身仍在查询里。

#### Scenario: off 档不出网
- **WHEN** 隐私档为 `off`
- **THEN** 检索 MUST NOT 发起任何查询向量化请求，`path_status.semantic.status` 为 `off`，词面路照常出结果

#### Scenario: off 档不伪装成没材料
- **WHEN** 隐私档为 `off` 且词面无命中
- **THEN** `verdict` MUST NOT 为 `no_hit`，只能是 `unavailable` 或 `below_floor`，并标明语义路被关闭

### Requirement: 药名剂量阈值不得仅由语义路判定

对药名、剂量、阈值三类内容，若某条结果只被语义路命中（`matched_by=["semantic"]`），该条 MUST NOT 单独构成 `answer`，最高为 `clue`。词面路关闭或降级时这条限制 MUST 依然生效。

#### Scenario: 仅语义命中的剂量不升格
- **WHEN** top-1 只被语义路命中，且内容是剂量表述
- **THEN** 该查询判决 MUST 为 `clue`，即使它是 `tier=base` 且 `quote_ok=true`

#### Scenario: 两路都命中可升格
- **WHEN** 同一条结果同时被词面与语义命中，且为 `tier=base`
- **THEN** 该条可参与 `answer` 判定

### Requirement: 结果集字段完整

每条结果 MUST 含 `result_id`、`chunk_id`/`section_id`/`doc_id`/`doc_version`、`text`（原文）、`title_path`、`char_span`+`basis_hash`、`tier`/`origin`/`authority`、`matched_by`、`ranks`+`fused_rank`、`evidence_grade`、`quote_ok`、`support_count`、`occurrences[]`、`index_snapshot`。缺任一项的条目 MUST NOT 进入结果集。`evidence_grade` MUST 取 `basis` 或 `clue` 二值之一，指的是**单条结果**的资格，不是本次查询的结论。结果 MUST NOT 含原始分数、向量、整节全文、患者数据。

#### Scenario: 缺字段的条目被丢弃
- **WHEN** 某候选缺 `basis_hash`
- **THEN** 该条 MUST 被排除，且排除原因计入 `path_status`

#### Scenario: 不返回向量与分数
- **WHEN** 检查任一次返回的结果集
- **THEN** 其中 MUST NOT 出现向量数组或任何原始相似度/BM25 数值

#### Scenario: 单条资格只有两档
- **WHEN** 检查任一结果的 `evidence_grade`
- **THEN** 取值 MUST 是 `basis` 或 `clue`，MUST NOT 出现 `answer`/`none`——那两个是查询级 `verdict` 的取值

### Requirement: 同一内容并成一条且出处全留

结果按 `content_group`（块文本去全部空白后的哈希）分组，同一组 MUST 并成一条。代表条目按 `tier`→`authority`→`doc_version`→`char_span.start` 选取；组内其余全部进入 `occurrences[]`。`support_count` MUST 计组内不同 `doc_id` 且只计 `tier=base`。合并 MUST NOT 依据标题路径。

#### Scenario: 逐字重复并成一条
- **WHEN** 同一段话出现在两篇 `base` 材料里
- **THEN** 结果中只有一条，`occurrences` 有两条，`support_count` 为 2

#### Scenario: 措辞不同不合并
- **WHEN** 两篇材料讲同一件事但文字不同
- **THEN** 两条结果都保留，各自计入对方的 `support_count`

#### Scenario: 科普不因标题相同洗成指南
- **WHEN** 一篇 `supplement` 解读与一篇 `base` 指南标题路径高度相似
- **THEN** 两者 MUST NOT 被合并，`supplement` 条目的 `tier` 保持 `supplement`

### Requirement: 重叠块合并有明确界线

两个块 `char_span` 有交集且交集长度大于较短块长度的 60% 时 MUST 判为切块重叠并合成一条，`text` 取并集区间并标 `merged_overlap`。不满足该条件的交集 MUST NOT 触发合并。

#### Scenario: 重叠合并生效
- **WHEN** 相邻两块因 overlap 有 55 字重合，较短块 100 字
- **THEN** 两块合为一条，标记 `merged_overlap`

#### Scenario: 轻微相交不合并
- **WHEN** 两块交集为较短块长度的 20%
- **THEN** 两块保持为两条结果

### Requirement: 近似重复只报数量不并正文

存在近似重复（措辞不同、讲同一件事）时，结果 MUST 带 `near_duplicates[]`，其中只给数量与出处标记，MUST NOT 给出对方正文。近似重复 MUST NOT 触发内容组合并（那需要逐字相同），MUST NOT 改变 `support_count` 的逐字计数口径。

#### Scenario: 近似只并展示
- **WHEN** 两篇材料讲同一件事但文字不同
- **THEN** 两条结果都保留，各自的 `near_duplicates` 各指向对方；`support_count` MUST NOT 因近似而增加

#### Scenario: 不给近似正文
- **WHEN** 检查 `near_duplicates[]` 的内容
- **THEN** 其中 MUST NOT 出现对方块文本——给了就会有人把两段拼起来当一条用

### Requirement: 分两批返回且第二批不许撤回

检索入口 MUST 分两批交付结果：第一批只含词面路融合结果并带 `verdict_partial=true`，第二批含语义批增量并带最终 `verdict`。第二批 MUST 只允许追加条目与重排次序，MUST NOT 撤回或修改已交付的条目。等不等第二批 MUST 由调用方决定，检索 MUST NOT 代替调用方等待。

#### Scenario: 第一批不等语义
- **WHEN** 语义路需要一次云端往返
- **THEN** 第一批 MUST 在语义结果到达之前交付，且该批内 `verdict_partial=true`

#### Scenario: 第二批不撤条目
- **WHEN** 第二批到达后重排让某条跌出 top-10
- **THEN** 该条 MUST 继续保留在结果集中，只是次序变化；MUST NOT 从已交付结果里消失

#### Scenario: 首批判决标注为临时
- **WHEN** 下游只读了第一批就结束
- **THEN** 它能从 `verdict_partial=true` 知道这是临时判决，MUST NOT 把它当最终结论

### Requirement: chitchat 不检索

`intent=chitchat` 时检索 MUST 直接返回 `verdict=none` 并标明 `skipped=chitchat`，MUST NOT 发起任何查询向量化请求，MUST NOT 构建候选集。

#### Scenario: 闲聊不花一次云端往返
- **WHEN** 查询包 `intent=chitchat`
- **THEN** 用打桩的 provider 断言零调用，返回 `verdict=none` 且 `skipped=chitchat`

#### Scenario: 闲聊不写缺口日志
- **WHEN** 上述闲聊查询结束
- **THEN** MUST NOT 写 `gap_log` 条目——它不是"没搜到"，是"没去搜"

### Requirement: 判决看证据资格而非分数

查询级 `verdict` MUST 取 `answer`/`clue`/`none` 三档，MUST 由各条结果的 `evidence_grade` 汇总得出，MUST NOT 由任何分数直接决定。`answer` 需同时满足：top-3 中至少一条 `evidence_grade=basis`、`tier=base`、`authority ≥ internal`；该条 `quote_ok=true`；该条 `matched_by` 不是仅语义（药名/剂量/阈值类）。不满足全部条件但有命中时为 `clue`，无候选或全在门槛之下为 `none`。

#### Scenario: 只有科普材料时不出 answer
- **WHEN** 全部命中都是 `tier=supplement`
- **THEN** 判决 MUST 为 `clue`，下游不得据此下结论

#### Scenario: 基底不一致降为 clue
- **WHEN** 唯一 `tier=base` 命中的 `basis_hash` 与当前基底不符
- **THEN** 该条 `quote_ok=false`，判决 MUST 降为 `clue`

#### Scenario: 结果级与查询级不是一回事
- **WHEN** 某条结果 `evidence_grade=basis`，但另有条目因基底不符被判 `clue`
- **THEN** 该条自身 MUST 保持 `basis`；本次 `verdict` 由汇总规则另算，MUST NOT 用查询级结论回写单条 grade


#### Scenario: 下游不重复判定
- **WHEN** 结果已带 `evidence_grade`
- **THEN** 下游 MUST 直接使用该值，MUST NOT 用自身规则重判一次

### Requirement: 权威度只分档不参与加权

`authority` MUST 取 `guideline`/`consensus`/`textbook`/`internal`/`popular` 之一。MUST NOT 以乘数形式参与排序打分。其作用仅限两处：`supplement` 或 `popular` 不得单独作依据；同分时按档位定次序。

#### Scenario: 权威不压相关性
- **WHEN** 一条 `guideline` 只沾边、一条 `internal` 正中靶心
- **THEN** 排序 MUST 以相关性（名次）为准，`guideline` MUST NOT 因权威度高被提前

#### Scenario: 字段缺失时退化
- **WHEN** 某块没有 `authority`
- **THEN** MUST 按 `tier` 退化（`base`→`textbook`，`supplement`→`popular`），并标记该条为退化取值

### Requirement: 判定顺序先可用性后结果

判定 MUST 按固定顺序执行：先判两路可用性，再判结果。`verdict` 的默认值 MUST 为 `unavailable`，MUST NOT 为 `no_hit`；只有确认两路均可用且确实无候选，才可改写为 `no_hit`。

#### Scenario: 路坏了不记成缺口
- **WHEN** 任一路为 `down`
- **THEN** `verdict` MUST 为 `unavailable`，MUST NOT 写 `no_hit`，MUST NOT 落缺口日志

#### Scenario: 三种空可区分
- **WHEN** 返回 `no_hit`、`below_floor` 或 `unavailable` 任一
- **THEN** 该结果 MUST 携带 `path_status`，说明当时哪路 ok、哪路降级及原因

#### Scenario: 有弱候选不算没材料
- **WHEN** 存在候选但全部低于门槛
- **THEN** `verdict` MUST 为 `below_floor`，且 `gap_log` MUST 记下 `weak_candidates[]`

### Requirement: 降级必须同时提高判定门槛

任一路不可用时，判决门槛 MUST 收紧，MUST NOT 放宽。词面路降级时，单路命中 MUST NOT 直接判 `answer`：还需 `tier=base` 且语义 margin 超过校准值。两路皆慢时判决上限 MUST 为 `clue`。

#### Scenario: 词面降级后更保守
- **WHEN** 词面路为 `degraded`，仅语义路有命中
- **THEN** 该查询判 `answer` 的比例 MUST NOT 高于两路正常时的比例

#### Scenario: 两路皆慢只到线索
- **WHEN** 两路都超时但均未报错
- **THEN** 返回已到部分，判决 MUST NOT 高于 `clue`

### Requirement: 词典不可用时词面路必须自报降级

词典缺失、版本为空或索引与已发布块不一致时，词面路 MUST 自报 `degraded`，MUST NOT 以"尽力而为"的方式继续返回结果。此状态 MUST 在 `retrieval_health` 与 `path_status` 中可见。

#### Scenario: 词典空时不出噪声结果
- **WHEN** 词典版本为空
- **THEN** `path_status.lexical.status` MUST 为 `degraded` 且带原因，MUST NOT 报告 `ok`

#### Scenario: 索引与池不一致被检出
- **WHEN** 倒排索引覆盖的块数与 `v_searchable` 行数之比低于 0.99
- **THEN** 启动自检 MUST 判为降级，并给出两侧行数

### Requirement: 健康状态给出判决上限

`retrieval_health` MUST 同时给出 `lexical`、`semantic` 两路状态与 `verdict_cap ∈ {full, limited, none}`。任一路降级、或 `floor` 未校准、或词典异常时 `verdict_cap` MUST NOT 为 `full`。两路皆不可用时 MUST 为 `none`，此时任何知识性回答都不被允许。

#### Scenario: 未校准即受限
- **WHEN** `floor` 未标注已校准，其余均正常
- **THEN** `verdict_cap` MUST 为 `limited`

#### Scenario: 健康状态有快照出口
- **WHEN** 需要人工排查
- **THEN** MUST 能取出同一对象的最新快照与一次真实查询的逐段耗时

### Requirement: 每次空结果留下可消费的记录

`gap_log` MUST 在 `no_hit`、`below_floor`、`unavailable` 三种情形下各写一条，字段含 `query_terms`（脱敏）、`condition`、`intent`、`verdict`、`path_status`、`session_id`。`below_floor` 时 MUST 带 `weak_candidates[]`。MUST NOT 存患者原话，MUST NOT 承载 `oov_terms`（那是 `oov_log` 的职责，口径见未登录词一条）。

#### Scenario: 缺口记录能指导补材料
- **WHEN** 一次查询判为 `below_floor`
- **THEN** 记录里能看到接近命中的候选块 id 与它的覆盖率，供判断是缺材料还是缺切法

#### Scenario: 故障不写缺口
- **WHEN** 一次查询判为 `unavailable`
- **THEN** MUST 写降级/告警记录，MUST NOT 写缺口记录

### Requirement: 引用可解析且引文不由模型生成

检索 MUST 提供解析器，把 `result_id` 解到 `chunk_id` + `section_id` + `char_span` + `basis_hash`，并按块文本截取 `quote_text`。引用 MUST 只允许指向检索给出的 `result_id`；`quote_text` MUST 由系统截取，MUST NOT 接受模型生成的引文。解析器 MUST 能判定 `quote_ok`（`basis_hash` 与当前基底是否一致），并 MUST NOT 为不可解析的 id 编造引用。

#### Scenario: 会话内引用全部可解析
- **WHEN** 任一 `result_id` 被回溯
- **THEN** MUST 能解到 `chunk_id` + `char_span`，解析失败率 MUST 为 0

#### Scenario: 材料换版后引用标 stale
- **WHEN** 引用的 `basis_hash` 与当前基底不一致
- **THEN** 该引用 MUST 判为 `stale`，MUST NOT 判为可用

#### Scenario: 解析不到就报失败
- **WHEN** 传入一个不属于本次结果集的 `result_id`
- **THEN** 解析器 MUST 返回失败，MUST NOT 返回最相近的一条

#### Scenario: 引文由系统截取
- **WHEN** 给定 `result_id` 与 `answer_span`
- **THEN** `quote_text` MUST 是块文本的子串，且去掉空白后仍逐字匹配；MUST NOT 由调用方提供引文正文

### Requirement: 排序确定性

在相同查询、相同 `index_snapshot`、相同 `model_version` 下，两次执行 MUST 产出完全一致的结果集与顺序。同分次序 MUST 逐级回落到 `char_span.start`，MUST NOT 依赖遍历顺序。

#### Scenario: 两次执行顺序一致
- **WHEN** 同一查询在相同快照下连续执行两次
- **THEN** 两次结果的 `result_id` 序列逐位相同

#### Scenario: 同分不飘
- **WHEN** 两条结果 `fused` 值、`authority`、`support_count` 全部相同
- **THEN** 次序由 `char_span.start` 决定，两次执行一致
