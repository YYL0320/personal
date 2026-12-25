# 详细设计（design）

`docs/` 下详细设计的**唯一索引**。设计文档本体和这份索引都在本目录。

- 文档清单只在这里维护。根 `README.md`、`AGENTS.md` 只链接、不复述，避免多处列表互相打架。
- 新增或改版文档后，**同一次提交里**更新本索引和 `CHANGELOG.md`。索引没登记 = 文档不存在。
- 详细设计只放本目录，不要散到 `docs/` 其它目录。

## 文档清单

| 阅读顺序 | 阶段 | 编号 | 文档名称 | 版本 | 状态 | 最近变更 |
|---|---|---|---|---|---|---|
| 10 | 跨阶段 | M002 | [知识摄入](M002-知识摄入-v0.1.md) | v0.1 | `APPROVED` | 2026-12-12 定稿：评审 `pass with changes`（[2026-12-12-M002-设计评审](../reviews/2026-12-12-M002-设计评审.md)），三条整改全部落地——§15 第 5 条「随机抽 5 篇」改为「每份材料 3 个改动版本」（材料只有 1 份时前者不可执行）、第 7 条写明在合成 base 材料上验、新增 §11.5.4 **指纹去掉登记时刻**（`model_version = sha256(model + probe_set_hash)`，`vectors` 主键含指纹，含时刻会让迁移把同一批向量分成两代）。此前同日两次修订：provider 定**智谱 `embedding-3`**（1024 维 / 单批 64，新增 §11.1.1）；「取 provider 实际版本串」实测做不到，改为**探针**（新增 §11.5，0.9999 阈值）；补 `authority` 五档（§2.2）与 `section_first_sentence`（§14.1）；八标签纠正、孤儿块口径、交付补 `conditions`、20MB 移入「已拍」 |
| 20 | L3 | M003 | [知识检索](M003-知识检索-v0.1.md) | v0.1 | `DRAFT` | 2026-12-17 落地回写（原地）：`gates-selfcheck`——`gates/selfcheck.mjs` 做闸门 4（剂量 / 阈值 / 诊断结论未绑引用 100% 拦，`verified` 引用放行，`broken` 仍拦），§11 九条 9/9。此前：2026-12-17 修订（原地）：§6.1 `degraded:lexical` 与 §12.4 结清——单路命中一律不判 `answer`，取消 margin 数值比较（与 `M009` D5 一致），§13 校准集只跑 `floor`。此前：2026-12-13 修订（原地，第三遍）：**§3.2 补「数字与单位单列一类词」与「血压单位归一掉」**（`150/90` / `150/90mmHg` / `150 / 90` 同 term，裸比值仅当分子 > 分母时认），§12.4 新增一条并当场定案。2026-12-13 修订（原地，第二遍）：按 `grill-with-docs` 对齐 tasks 后补四处——§2.1 加可选 `history.prev_terms`（指代消解原先没有入口）、§2.3 写明四个过滤条件构成「检索池」且两路共用、§5.1 写清 `evidence_grade`（结果级两档）与 `verdict`（查询级三档）是两级、`oov_terms` 从 `gap_log` 拆到独立 `oov_log`（每查询一条）。同日第一遍：**词面路由 FTS5 改为「词典切词 + 精确匹配 + 进程内倒排」**（`ADR 0001` 实测中文分词不成立，且 FTS5 tokenizer 无法用我们的词典切词），补「未登录词计入覆盖率分母」、§6.1 故障表换成本方案的六种（新增「词典覆盖不足」并明确它不进降级阶梯）、§3.6 的 `authority` 依赖与 §12.2 两条修订请求标结清、§13 指向已开的变更单与 `ADR 0003`。2026-12-12 新增：两路检索引擎（词面地板 / 语义天花板）、RRF 合并不比分数、证据门槛三档判决、内容组合并、`no_hit` 需健康证明、四种"空"的话术、引用五态与三级校验（不做 NLI） |
| 30 | L3 | M004 | [RAG评测](M004-RAG评测-v0.1.md) | v0.1 | `DRAFT` | 2026-12-17 修订（原地）：§9「评测集放哪」结清——统一放 `tools/eval/`（记忆集已落位），不新建 `eval/`；§10 第 2 步同步目录口径。此前：2026-12-12 新增：三层分开（链路验收 / 故障注入 / 离线评测）、选材四条覆盖要求、chunk 数判据、15 条抽样查询「先登记期望再跑」、3 个必做故障 + 阳性对照、60 条评测集与八要素穷举、报告六节 + 证据回溯 + 区分度自检；材料路径待填（硬阻塞） |
| 40 | 跨阶段 | M005 | [Agent 运行时](M005-Agent运行时-v0.1.md) | v0.1 | `DRAFT` | 2026-12-16 修订（原地，评审回写）：患者库**分文件** `data/patient.sqlite`（§2.3 / §5.1 / S1 / S12，`ADR 0005`）、§4.3–§4.8 六节加「被 `M007` 取代」标记、§4.6 的 `P4`/`P9` 标注删除、变更单名改为 `patient-store` / `agent-harness`。此前：2026-12-12 新增：把 v0.3 的 22 项功能收敛到一条回合管线上——会话＝30 分钟对话单元（断线可续、到点只收尾）、两层记忆（会话内内存 / 跨会话 `next_agenda` + 画像切片）、程序判门模型只管措辞、每回合最多 2 次模型调用 + 2 轮工具、工具白名单 6 个、`PromptPack` 十个槽位（留给 harness）、先插 `turn` 再开播 + outbox、KB 结果包八条保证与对本层的三项承诺；含对 `v0.3` 三条修订请求（`readings` 表 / 30 分钟会话单元 / `runtime/` 目录）；**2026-12-16 起 §4.3–§4.8 由 `M007` 取代**（增量升级），§3 / §4.1 / §4.2 / §5 继续有效；2026-12-16 `M009` 扩展 D3/D10 为分层记忆（全量转写仍不做），并请求 §5 增加记忆表 |
| 45 | 跨阶段 | M007 | [Agent Harness](M007-Agent-Harness-v0.1.md) | v0.1 | `SUPERSEDED` | 2026-12-16 被 [v0.2](M007-Agent-Harness-v0.2.md) 取代，正文保留作历史。原记录：2026-12-16 新增：在 `M005` 回合管线上做增量升级——**程序管步（S0–S8）、模型只管步内动作**（查不查 / 换不换说法 / 查几次，检索 ≤2 次）；**工具三类调用权**（自主 `search_knowledge` / 窗口 `record_reading`·`write_fact`·`set_next_agenda`·`request_escalation` / 程序 `flow_advance`·`flow_close_session`·`flow_commit_turn`），窗口用 `tools[]` 可见性实现，取消 `read_profile`；统一 ToolResult 信封 + 7 错误码 + 超时/重试归属 + F13–F20 失败路径（工具异常不炸循环）；自写八步循环器（官方 `openai` SDK 只发请求与解析 `tool_calls`，不引框架；v1 非流式，收全响应再执行）；预算 3 次模型调用 / 3 次工具 / S4 墙钟 6s；`PromptPack` v2 删 `P4`/`P9`、加 `P11`；三步落地（工具做实 → 每回合上下文 → 切换派发）各带验收点。**取代 `M005` §4.3–§4.8**（§4.8 只增字段）。2026-12-16 按设计侧推荐拍定 §10.1 六项：`tool_choice` 不改架构走 F18、T1 探针前置门、接受非流式首字代价、预算先拍死后校准、程序工具只读、工具维持 8 个 |
| 45 | 跨阶段 | M007 | [Agent Harness](M007-Agent-Harness-v0.2.md) | v0.2 | `DRAFT` | 2026-12-17 落地回写（原地）：`P11` 按 `ask_sequence` 对象渲染六行任务卡（缺字段不渲染），超 220 token 先裁允许动作再裁约束；`context_manifest` 快照同步，D6 回放全绿。此前：2026-12-17 设计补全（原地）：§6.1 的 `P11` 预算改 ≤220，补「每问 flow 配置落地后追加目标 / 约束 / 允许动作 / 成功 / 放弃，缺则整行不渲染」，合计约 3.0k。此前：§6.1 的 `P11` 行补「第几问（共 N 问）」与「当前问题（`ask_sequence[ask_no-1]`）」（`task-card`）。此前：§6.1 槽表并入 `P12`/`P13`（两项均已落地、空则不渲染，合计约 2.9k）并标注落地变更单。此前：2026-12-16 修订（原地，下游登记）：文档头「下游」补 `openspec/changes/app-mount`（步骤 3 之后单开，把 `runHarnessTurn` 接进 `app/`）与 `M010` 评测集前置（`tools/eval/` + 真实语料；未就绪前 D10 恒 `blocked`）。此前：2026-12-16 修订（原地，T1 实测回写）：§4.6 标题由「错一条就 400」改为「服务端不校验，客户端自校验」并加实测注（双 `tool_calls` 只回一条 `tool` 消息仍 200）；§1.2 / 改动清单第 14 行的 400 论断同步；§7.1 T1 标记 7/7 已跑。此前：2026-12-16 修订（原地，评审回写）：§2.4 改「步骤 0–2 期间与 `M005` 并行生效」；§5.1 预算补「和 ≤3 + 按类重排执行 / 按原序回填」；§5.2 改**零依赖自写 transport**（`ADR 0004`）+ 计时器可注入；§5.5 图补闸门短路两条边；§7 改「四步落地」并新增 §7.0 步骤 0 与缺口；§7.3 D7 双口径、D10 标 `blocked`；§8 影响范围对齐；§9 D3/D6 同步。此前：2026-12-16 改版：修 v0.1 的八处问题——①协议回填（`tool_call.id` / one-result-per-call / assistant 原样回显 / `finish_reason` 七种矩阵）；②transport 与 loop 分层，非流式只是 v1 裁剪（不再写"流式不安全"）；③预算单一账本（3 模型调用 / 3 工具 / S4 墙钟 7s，单次超时 = min(单次上限, 剩余墙钟)，重试不占调用额度）；④多 call 响应超预算逐 id 回填；⑤`strict:true` + MiMo 支持的 JSON Schema 子集；⑥缓存友好槽序 + `cached_tokens` / `reasoning_tokens` 指标；⑦工具结果与画像事实的注入边界（数据不是指令、存储型注入）；⑧OTel GenAI trace、`aborted` 审计态、工具选择质量验收。另按 MiMo 实测文档修正：`thinking` 默认 enabled、`tool_choice` 非 `auto` 被静默丢弃、`finish_reason` 多 `length`/`content_filter`/`repetition_truncation`；2026-12-16 与 `M009` 交叉引用：§2.3 跨会话记忆改为结构化分层召回（仍不做全量转写），§6.1 标注 `P12`/`P13` 槽位提案 | 用户要求按 2026-12 时间节点的 agent 技术栈复核 v0.1，并保留旧版 |
| 46 | 跨阶段 | M008 | [Agent Harness 工具规格书](M008-Agent-Harness工具规格书-v0.2.md) | v0.2 | `DRAFT` | 2026-12-17 修订（原地）：§5.1 补 `search_knowledge` 成功检索写 `evidence_ledger` 的侧记（只 id/判决/快照，不写正文，失败不改信封）。此前：2026-12-16 修订（原地，T1 实测回写）：§4 S1 标注「MiMo 不校验一 id 一结果，只能客户端保证」。此前：2026-12-16 修订（原地，评审回写）：§3.2 补「检索 ≤2、窗口 ≤2、和 ≤3」与 `forbidden`/`not_ready` 分工；§5.1 `partial` 不出 `none`、chitchat 用 `skipped`；§5.3 `write_fact` 不传 `confidence`、返回 `ok/pending/outbox_id`。此前：2026-12-16 改版（由 v0.1 改名，不保留旧文件）：按用户流程重写——①工具清单 8 行，每行动词开头 + 干什么 + 领域 + 调用方；②对照 agentruntime 六个工具做拆合加核对（删 `read_profile`、改名 3 个、加 3 个程序工具；三个拆分候选与三个合并候选逐条否掉）；③分组与上限确认（1 自主 / 4 窗口 / 3 程序；模型工具 ≤3、检索 ≤2、模型调用 ≤3、S4 墙钟 7s、检索 250ms、其余 50ms）；④结果分离四条（一调用一消息 / 结果与判决分离 / 可见结果与审计分离 / 工具结果与最终回答分离）；⑤每个工具一节，固定回答四问：什么时候用、能得到什么、下一步是什么、不能被用来干什么 | 用户要求按「动词清单 + 拆合核对 + 四问 + 分组上限 + 结果分离」的流程重做工具规格书，并在 v0.2 上改、不升 v0.3 |
| 47 | 跨阶段 | M009 | [上下文与记忆管理](M009-上下文与记忆管理-v0.1.md) | v0.1 | `DRAFT` | 2026-12-19 修订（原地）：登记 `affect_state`（迁移 v5，非记忆表，不进召回/衰减）；§5.9 温度输入加「她自己的状态」；G24。此前同日拍板（原地）：14 天半衰期**只用于人情味层**、临床与安全按原口径；温度**接进 TTS**（客户端传 `warmth_tier`，服务端按 `voice_instruct` 映射，见 `M011` §6.7.1）。此前同日修订：**人情味记忆与温度**——新增 `quote` / `feeling` / `emotion` 三类与 §5.8 写入门控；§5.6 半衰期改 14 天基线、召回 ±50% 抖动写回、沉底不删 + 主动/显式两路召回；§5.9 温度 T0–T4 与长期感知派生；§7.1 加 `half_life_days`（迁移 v4）；G19–G23、Phase 5、D15/D16。此前：2026-12-17 落地回写（原地）：`task-flow-advance`——`runtime/flow.mjs` 按证据推进 `ask_no`、`stop_after` 记 `missing`、问完置 `done`；全量 394 单测，`step3` D6 全绿。此前：2026-12-17 落地回写（原地）：`memory-decay-merge`——迁移 v3 加 `memory_items.decay_at`、离线衰减批处理、召回 `decayed` 过滤、情节预计归档时间、`supports` 链接；验收 13/13，全量 390 单测。此前：2026-12-17 落地回写（原地）：`task-flow`——`ask_sequence` 对象化 + `loadConfig` 校验（字符串兼容、`question` 必填、`stop_after` 正整数），`P11` 渲染六行任务卡并按 220 token 裁剪；全量 387 单测，`step3` D6 回放全绿。此前：2026-12-17 设计补全（原地）：§4.3 每问 flow 配置（`question` / `goal` / `constraints` / `allowed` / `success` / `stop_after` + 推进与校验规则 + `P11` ≤220）、§5.6 衰减（公式 / 半衰期 / 归档 / 不衰减项 / 审计）与保守合并（只写 `memory_links`、不重写证据）、§10.1 评测集 JSONL 格式、§10.4 G11–G18；实现待。此前：§11 补记忆治理页（`memoryView` + `/api/memory` 读写 + `memory.html`；三类删除、派生情节清理、审计，验收 11/11）、任务卡当前问题（`P11` + `context_manifest` 快照）、可选语义召回（默认关、可注入、敏感不越权、评估脚本无集即 blocked）；§4.3 / §5.4 / §13 同步。此前：§11 补「落地状态」——Phase 0 三表 + Phase 2 结构化召回已落地（迁移 v2 四表、`runtime/memory.mjs` 意图门/词面/top-8·240/弃权、`P12` 注入、关闭时 `next_agenda`→`open_loop`、软删除+审计、`P7` 带出处、`listProfile` 排除 `superseded`），验收 `tools/memory-acceptance.mjs` 7/7。2026-12-17 三次落地回写（原地）：①`memory-episodes`——会话证据派生情节（症状/用药/生活/读数/决定），幂等、敏感不进；②`memory-relationship`——`relationship.timeline` 按聊过会话数写，开场置顶召回；③`evidence-ledger`——`search_knowledge` 落 `evidence_ledger`，`P13` 注入之前回合台账、回放同口径。验收增至 10/10，全量 378 单测。2026-12-17 再回写 C4：每 8 轮 / 会话结束生成 ≤120 字滚动摘要，`P5` 优先取 `session_memory.rolling_summary`，回放按 manifest 快照；全量 379 单测。此前：2026-12-16 修订（原地，评审回写）：§7.1 定死表归属——三张最小表由 `patient-store` 首迁建、`memory_*` 四表由 C3 新建、已建三表只许加列；删 `evidence_ledger_json`、`evidence_ledger` 定为独立表、补 `context_manifest` 字段表、`session_memory` 明确 8 列；§7.3 改「两库分文件，不做跨库事务」。此前：2026-12-16 新增：把「上下文」与「记忆」分开——上下文是每回合渲染的视图，记忆是带出处的持久证据；分五层（指令 / 任务 / 工作 / 长期 / 知识证据）+ 审计层；补用户清单漏掉的 14 项（任务卡、当前回合原始输入、会话摘要与未闭环、证据台账、动作台账、交互偏好与关系记忆、时间环境、记忆元数据、冲突更正、召回策略、预算压缩、治理、评测、失败降级）；跨会话走「结构化事实 + 情节摘要 + 交互偏好 + 出处/时效/置信」，不做全量转写；v1 召回用意图门 + 结构化过滤 + `config/lexicon` 词典词面，**不上 FTS5（与 `ADR 0001` 冲突，`v0.3` §6.2 需改）**、不上向量库；写入门控（L0 回读确认、模型只提议、程序落库）、冲突用有效期 + 取代链、遗忘含 TTL/删除传播/审计墓碑；上下文包 `C0–C7` 映射到 `M007` 的 `P1–P11`，提出 `P12` 长时记忆召回 / `P13` 证据台账；含 2026-12 技术对照（借模式不引框架）与八类记忆评测集 | 用户要求做上下文管理：人设、最近聊过/查过、当前话、当前任务、跨会话习惯与探讨内容；并补齐常规 agent 上下文管理与 2026-12 技术现状 |
| 50 | L0-B | M006 | [口型同步](M006-口型同步-v0.1.md) | v0.1 | `DRAFT` | 2026-12-17 落地回写（原地）：`lipsync-calibration`——`lipsync-calibrate.mjs --write` 实测回填 8 个模型 `displacementMm`，`calibrated` 仍 `false`（均衡 / 微笑待 L0-B 主观标定）。此前：2026-12-16 修订（原地）：§2.1 补实测结论——three-vrm 3.x 把 VRM 0.x 预设名归一成 VRM 1.0 预设名（8 候选 `metaVersion=0` 但只有 `aa/ih/ou/ee/oh` + `relaxed/happy`），写入前必须按实际可写预设探测并回退。2026-12-15 新增：基于外部《小知口型同步方案》落到本项目（本地渲染 VRM 路径）——**读法归一化 + 拼音声韵 → 5 元音定形，实时声波 + 在线自对齐定节奏**（MiMo 不保证词级时间戳，时间戳只做可选适配器）；声学门控裁边 / 双唇预闭合 / 80ms 前瞻 / 快起慢收 / 保底张度 / 元音均衡按模型标定 / 释放微笑牵制 / 声母起音 / 连读微收 / 顺推预排；打断由 `turnId` 门控；四档降级（自对齐→时间戳→三频段→模拟）；数值均标「初始值」待 L0-B 回填；§7 列出与 v0.3「形象层只吃音频」契约的三处口径待拍板（本地渲染路径成立、`speak` 可选同源文本、读法归一化归属） |
| 60 | 跨阶段 | M010 | [Agent Harness 评测](M010-Agent-Harness评测-v0.1.md) | v0.1 | `DRAFT` | 2026-12-17 修订（原地）：§5.2 P1-M 补评测集文件格式（`tools/eval/memory-set.jsonl`，一行一例）与语义对照复用（`tools/memory-semantic-eval.mjs`，无真实集即 `BLOCKED`）；§12 第 5 条结清——记忆评测集留 P1-M，`M004` 只管检索与引用，格式统一走 `M009` §10.1。此前：2026-12-16 新增：把 harness 评测从「模型能力」拆到「行为题集」——先穷举 A–J 十组考什么（协议循环 / 工具选择 / 工具使用 / 对话临床 / 知识引用 / 上下文记忆 / 安全合规 / 故障降级 / 体验成本 / 泛化回归），再定怎么判（安全账 / 行为账 / 体验账三本账 + `pass^k` 可靠性轴；硬断言 / 统计指标 / 人工 rubric / LLM judge 四种判据；不合成总分）；框架含题集十项字段、患者模拟器、故障注入、证据采集、判分器、六节报告与四张 mermaid 图；边界收在 harness + 语音接口冒烟，端到端延迟另账；题源合成 + 真实脱敏混合，医学侧只标安全与 `must`；落地分 P0 门禁 80 条 → P1 行为 140 → P1-M 记忆 120 → P2 会话安全 100 → P3 体验泛化 80，共约 520 条 | 用户要求把评测内容全部落成设计文档，并给出带 mermaid 的评测体系框架；按「先内容后框架、三本账、硬断言优先」拍定 |
| 70 | 跨阶段 | M011 | [数字人人格系统](M011-数字人人格系统-v0.1.md) | v0.1 | `DRAFT` | 2026-12-19 修订（原地）：**单回合编排**——§6.10 四段时间轴（松手前 / 松手后并行本地取数 / 生成流式 / outbox 异步写）、四路输入路由、组装顺序与缓存断点、打断取消、预算与降级；v1 只并行本地取数、素材池不注入；A21–A23、Q16、R11；Mermaid 时序图。此前同日：情绪状态（舒服度 / 精力、±0.3/±0.6、2 小时半衰）、`P14`、`affect_state`、A16–A20、Q13–Q15。此前同日：温度接 TTS（§6.7.1、A15）、第五块 `05-warmth.md`、`P1` 440、医学层边界、生活素材池、lint L1–L8 |
| 80 | 跨阶段 | M012 | [管理后台](M012-管理后台-v0.1.md) | v0.1 | `DRAFT` | 2026-12-19 新增：统一管理后台——react-admin + Vite 构建产物由同一 BFF 托管在 `/admin`，单用户鉴权（scrypt + HttpOnly Cookie + CSRF + 回环），10 个一级页面（仪表盘 / 患者 / 会话 / 记忆 / 资料中心 / 评测 / 人格 / 审计 / 健康 / 设置）；**资料中心合并 KB 文档、来源、版本/索引代、摄入作业、检索轨迹、引用记录、检索调试，外部资料是来源的 `kind` 子集**；读优先，写动作限于资料中心生命周期、记忆删除、回放；新增 `admin_audit`、`evidence_ledger` 三个可空列、`runtime/admin.mjs`、`kb/admin.mjs`；评测与人格先占位、不造数据；**§4.5 页面流 P01–P16（起始态/空态/终态/失败分支/回退落点、七套状态机与 Mermaid、跨页回退矩阵）；长任务 L01–L10（覆盖全部 10 个一级页面、任务终态 T1–T8、与子页面的冲突消解）**；A1–A23、F1–F22、Q1–Q15、R1–R18 |
| — | 跨阶段 | M001 | [知识库设计方案](M001-知识库设计方案-v0.1.md) | v0.1 | `ABANDONED` | 2026-12-08 作废，由 M002 / M003 取代；正文保留作历史 |

读法：**从阅读顺序最小的一篇顺次读**。序号以 10 递增，留空位给后续插入，不要求连续。

`阶段` 取值：`L0-A` `L0-B` `L1` `L2` `L3` `L4` `跨阶段`，与 `docs/main/v0.2` 的「分阶段」一致。

> **同名不同义，别混**：这里的 L0/L1/L2 指**项目阶段**；画像的三层（L0 安全 / L1 病情 / L2 生活）是另一套 L0/L1/L2；`M009` 的上下文/记忆层用 `CM0–CM5`，不要写成 L0–L5。写文档时该说「阶段 L1」「L1 病情画像」还是「CM3 长期记忆」，要说清楚。

`状态` 沿用 `docs/main` 的四态，不另造词（不要发明 REVIEW、PUBLISHED 之类）：

| 状态 | 含义 | 能不能原地改 |
|---|---|---|
| `DRAFT` | 讨论中，未发布 | 能，每次实质修改记 CHANGELOG |
| `APPROVED` | 已发布，可作为实现依据 | **不能**，改就开 `+0.1` 新版本 |
| `SUPERSEDED` | 已被新版取代，仅留历史 | 不能，也不删 |
| `ABANDONED` | 方向废弃 | 不能，也不删 |

评审通过 → `APPROVED`；评审意见本身写在 `docs/reviews/`，不改状态定义。

## 命名

`M<三位编号>-<主题>-v<主>.<次>.md`

```
M001-会话状态机-v0.1.md
M001-会话状态机-v0.2.md     ← 同编号，版本 +0.1
M002-拒答闸门-v0.1.md
```

- 编号 `M` + 三位数字，从 `M001` 起连续，**永不复用**。废弃、合并掉的编号也算用过。
- 改版沿用原编号，只动版本号：`v0.1 → v0.2 → v0.3`。不用 `v1.0`——那是方案层（`docs/main`）的用法，两套版本号不要串。
- 主题用中文短语，不带空格、斜杠、冒号。

## 冻结规则（最重要的一条）

已发布（`APPROVED`）的文档**不原地修改**：

1. 复制成新文件，版本 `+0.1`，编号不变，状态从 `DRAFT` 起重走评审。
2. 新文件头写 `Supersedes: <旧文件名>`；旧文件状态改 `SUPERSEDED`，**正文一个字都不动**。
3. `CHANGELOG.md` 记一条：改了什么、为什么改、谁触发的。
4. 索引新增新版本行，旧版本行状态改 `SUPERSEDED`。

`DRAFT` 阶段允许原地改，但每次实质修改也要记 CHANGELOG（类型写「修订（原地）」）。不记的话，下次没人知道这版为什么长这样。

## 文档头模板

每篇设计文档开头照抄，字段一个不少：

```markdown
# M001 会话状态机

- 阶段：L1
- 版本：v0.1
- 状态：DRAFT
- 阅读顺序：10
- 日期：2026-12-06
- Supersedes：（无）
- 上游依据：docs/main/v0.2-数字人医生总方案.md §5 状态机
- 下游：openspec/changes/…（如有）、ADR-0004（如有）
```

`上游依据` 必填。设计文档不能凭空长出来，必须能指回方案的具体章节；指不回去说明方案那块有缺口，先回 `docs/main` 补，别在设计里自己拍。

## 目录约定

| 目录 | 放什么 | 命名 | 与 design 的关系 |
|---|---|---|---|
| [`docs/main/`](../main/README.md) | 总体方案，按版本迭代 | 见其 README | 上游：设计依据 |
| `docs/design/` | 详细设计（本目录） | `M###-<主题>-v<x>.<y>.md` | 本体 |
| [`docs/tech-plans/`](../tech-plans/README.md) | 技术方案：组件、接口、时序、选型 | `YYYY-MM-DD-<主题>.md` | 下游：说"技术上怎么做" |
| [`docs/reviews/`](../reviews/README.md) | 评审：结论、反对意见、待办 | `YYYY-MM-DD-M###-<类型>.md` | 旁路：别人对它说的话 |
| [`docs/handoffs/`](../handoffs/README.md) | 交接：范围、现状、未决、下一步 | `YYYY-MM-DD-<主题>.md` | 旁路：把活儿交出去的那一刻 |
| [`docs/adr/`](../adr/README.md) | 关键决策，不易逆转的那种 | `NNNN-<slug>.md` | 另立：决策级分歧进这里 |

一句话分工：**design 说"做成什么样"，tech-plans 说"技术上怎么搭"，reviews 是别人挑的毛病，handoffs 是换人接手时的口供。** 手上有决策级的分歧 → 进 `docs/adr/`，不要塞进 reviews。

## 方案层（`docs/main/`）

设计文档的上游依据。开工前先读，写完设计要能指回具体章节。

| 版本 | 文件 | 状态 |
|---|---|---|
| v0.4 | [v0.4-数字人医生总方案.md](../main/v0.4-数字人医生总方案.md) | `DRAFT` |
| v0.3 | [v0.3-数字人医生总方案.md](../main/v0.3-数字人医生总方案.md) | `SUPERSEDED` |
| v0.2 | [v0.2-数字人医生总方案.md](../main/v0.2-数字人医生总方案.md) | `SUPERSEDED` |
| v0.1 | [v0.1-数字人医生总方案.md](../main/v0.1-数字人医生总方案.md) | `SUPERSEDED` |
| 索引 | [docs/main/README.md](../main/README.md) —— 当前卡点、待决问题、阶段进展都在这里 | — |

> 动手前对一眼 `docs/main/README.md` 的**待决问题**表。命中表里的问题，说明方案还没定，别急着写细节设计——设计悬空的东西等于白写。

## 下游与待开变更

设计与实现之间还挂着的活儿，**统一登记在这里**，免得只在交接文档里口口相传。表里没有的，说明还没到那一步。

| 项 | 类型 | 状态 | 说明 | 依据 |
|---|---|---|---|---|
| `app-mount` | OpenSpec 变更单 | **已归档**（2026-12-17） | 患者端已接 `runHarnessTurn`：`app/mount.mjs` + `/api/session/{open,turn,close}`，30 分钟内刷新续会话、开场白、28/30 分钟收尾与打断；`patient.js` 不再直连 `/api/chat`。`index.html` 仍走 legacy（回滚对照）；`/harness.html` 接真实会话未做 | 归档于 `openspec/changes/archive/2026-12-17-app-mount`；验收 `tools/mount-acceptance.mjs` 7/7 |
| `context-memory` | OpenSpec 变更单 | **已归档**（2026-12-17） | 迁移 v2 建 `memory_items` / `memory_events` / `memory_links` / `memory_audit`；`runtime/memory.mjs` 意图门 + `config/lexicon` 词面召回（top-8 / ≤240 token / 弃权），`P12` 注入、`P7` 带出处；会话关闭时 `next_agenda` → `open_loop`、转诊 → `memory_events`；删除软删除 + 审计。未做：Phase 1 完整任务卡、Phase 3 衰减、语义召回 | 归档于 `openspec/changes/archive/2026-12-17-context-memory`；验收 `tools/memory-acceptance.mjs` 7/7 |
| `memory-episodes` | OpenSpec 变更单 | **已归档**（2026-12-17） | M009 Phase 3 的情节巩固：会话结束时从本会话证据（画像 / `facts` / `readings` / 决定）派生 `memory_events`（症状 / 用药 / 生活 / 读数 / 决定），标题幂等；未确认、低置信、`S2`/`S3` 不进；召回零改动。未做：衰减、保守合并 | 归档于 `openspec/changes/archive/2026-12-17-memory-episodes`；验收 `tools/memory-acceptance.mjs` 8/8（新增 G11） |
| `memory-relationship` | OpenSpec 变更单 | **已归档**（2026-12-17） | 关系时间线：会话结束时按聊过的会话数写 `relationship.timeline`（`聊过 N 次｜第一次｜上次`），开场置顶召回、其他回合不补位；空会话不计次、幂等、取代链 | 归档于 `openspec/changes/archive/2026-12-17-memory-relationship`；验收 `tools/memory-acceptance.mjs` 9/9（新增 G12） |
| `evidence-ledger` | OpenSpec 变更单 | **已归档**（2026-12-17） | M009 C6/P13：`search_knowledge` 落 `evidence_ledger`（id/判决/快照，不写正文）；后续回合以 `P13` 注入之前回合台账，≤6 条/120 token、同 id 留最新；回放同口径重建 | 归档于 `openspec/changes/archive/2026-12-17-evidence-ledger`；验收 `tools/memory-acceptance.mjs` 10/10（新增 G13） |
| `gates-selfcheck` | OpenSpec 变更单 | **已归档**（2026-12-17） | M003 §11 第 7 条：`gates/selfcheck.mjs` 做闸门 4（剂量 / 阈值 / 诊断结论未绑引用 100% 拦，`verified` 引用放行，`broken` 仍拦）；`a9Selfcheck` 改调 `gateAnswer` | 归档于 `openspec/changes/archive/2026-12-17-gates-selfcheck`；`retrieval-acceptance` 九条 9/9，全量 398 单测 |
| `lipsync-calibration` | OpenSpec 变更单 | **已归档**（2026-12-17） | M006：`lipsync-calibrate.mjs --write` 回填 8 个模型的 `displacementMm`；`calibrated` 仍 `false`（均衡 / 微笑待 L0-B 主观标定） | 归档于 `openspec/changes/archive/2026-12-17-lipsync-calibration`；新增 `avatar-lipsync` spec |
| `task-flow-advance` | OpenSpec 变更单 | **已归档**（2026-12-17） | M009 §4.3 规则 2/3：`runtime/flow.mjs` 按已确认读数与 `facts.kind` 推进 `ask_no`，`stop_after` 记 `missing_mark`，问完置 `done`；状态存 `session_memory.decisions` 的 `flow_state`，不写 `facts` | 归档于 `openspec/changes/archive/2026-12-17-task-flow-advance`；全量 394 单测，`step3` D6 全绿 |
| `memory-decay-merge` | OpenSpec 变更单 | **已归档**（2026-12-17） | M009 §5.6：迁移 v3 加 `memory_items.decay_at`；`tools/memory-decay.mjs` 离线归档（0.15 线、安全项豁免）；召回跳过 `decayed`；巩固写情节预计归档时间，同题跨会话只写 `supports` 链接，`contradicts` 不自动推断 | 归档于 `openspec/changes/archive/2026-12-17-memory-decay-merge`；`memory-acceptance` 13/13（G17/G18） |
| `task-flow` | OpenSpec 变更单 | **已归档**（2026-12-17） | M009 §4.3：`ask_sequence` 对象化 + `loadConfig` 校验，`P11` 六行任务卡与 220 token 裁剪（先删允许动作再删约束） | 归档于 `openspec/changes/archive/2026-12-17-task-flow`；全量 387 单测，`step3` D6 回放全绿 |
| `memory-page` | OpenSpec 变更单 | **已归档**（2026-12-17） | M009 Phase 4 治理最小版：`memoryView` + `GET /api/memory` / `POST /api/memory/delete` + `app/public/memory.html`；画像 / 记忆软删除、情节物理删、派生情节随证据清理、三类各写审计。未做：登录、导出、保留期、备份传播 | 归档于 `openspec/changes/archive/2026-12-17-memory-page`；验收 `tools/memory-acceptance.mjs` 11/11（新增 G14） |
| `task-card` | OpenSpec 变更单 | **已归档**（2026-12-17） | M009 C1：`P11` 增「这一问：`ask_sequence[ask_no-1]`」与「共 N 问」，进 `context_manifest` 快照、回放一致；目标 / 约束 / 成功 / 停止因缺 flow 配置不做 | 归档于 `openspec/changes/archive/2026-12-17-task-card`；`step3` D6 回放全绿 |
| `memory-semantic` | OpenSpec 变更单 | **已归档**（2026-12-17） | M009 Phase 4 语义召回：`resolveSemantic` 默认关、`recallMemorySemantic` 可注入 embedder、与词面共用候选/预算、敏感项仍需词面、失败退回词面；`tools/memory-semantic-eval.mjs` 无真实集即 `BLOCKED` | 归档于 `openspec/changes/archive/2026-12-17-memory-semantic`；语义仍默认关，等评测与隐私评审 |
| `M010` 评测集前置 | 设计前置 | **待办** | `tools/eval/` + 真实脱敏语料未就绪；在此之前 D10（工具选择质量）恒为 `blocked`，不许用合成数据凑绿 | `M010` §落地 P0 / P1；`tools/acceptance.mjs step3` 的 D10 |
| `persona-system` | OpenSpec 变更单 | **已归档**（2026-12-21） | `M011` 步骤 1–2：`config/persona/` 五块材料 + `00-meta.json` + lint L1–L8；`loadPersona` 双读与四级降级；`P1` 改 `[人设材料]`、预算 150→440、超预算先裁场景片；`context_manifest` 记 `persona_version` / `fragment_ids`；`data/persona/versions/` 快照供旧回合重放。**未做**：`P14`、温度 TTS、affect、生活池、编排 | 归档于 `openspec/changes/archive/2026-12-21-persona-system`；验收 `tools/persona-acceptance.mjs` 5 pass（A4 人工 rubric），`tools/persona-lint.mjs` 0 错误 |
| `persona-life-pool` | OpenSpec 变更单 | **待开** | `M011` 步骤 3：`anysearch` 采集 100±10 条生活素材落 `data/persona/life-pool.jsonl`，`tools/persona-pool.mjs --list` 只读查看；**不做注入** | `M011` §5 / §7 步骤 3；验收 A5–A7 |
| `memory-warmth` | OpenSpec 变更单 | **已归档**（2026-12-21） | `M009` §5.8 / §5.9 + `M011` §6.7：`quote` / `feeling` / `emotion` 三类；迁移 v4 放宽 `kind` 并加 `half_life_days` / `session_memory.warmth_tier`；14 天基线（只人情味层）+ 召回 ±50% 抖动写回 + 沉底不删/显式召回（带「您上次提过」）；温度 T0–T4 估档（滞回、风险 T0）、`warmth.tN` 选材、`/api/tts` 只收档位。**未做**：生活池注入、编排 | 归档于 `openspec/changes/archive/2026-12-21-memory-warmth`；验收 `tools/memory-acceptance.mjs` 18/18（G19–G23）与 `tools/warmth-acceptance.mjs` 5/5（A11–A15） |
| `affect-state` | OpenSpec 变更单 | **已归档**（2026-12-21） | `M011` §6.9：`config/affect.json` 两维（舒服度 / 精力）；迁移 v5 `affect_state`；程序 0.1 量化、±0.3/±0.6 上限、夹紧、读时 2 小时半衰回落（不写库）；`P14`（≤40 token，system 最末）；状态只压温度上限。**未做**：时段基线、睡眠回满、第三维、`emotion_delta` 表 | 归档于 `openspec/changes/archive/2026-12-21-affect-state`；验收 `tools/affect-acceptance.mjs` 6/6（A16–A20 + G24） |
| `turn-orchestration` | OpenSpec 变更单 | **已归档**（2026-12-21） | `M011` §6.10：`runtime/orchestrate.mjs` 一次快照（十路各读一次）+ 并行取数（记忆 / 状态 / 情绪 / 素材候选，汇合后定温度，失败只降级该路）；`cache_breakpoint`（`after: P13`、稳定槽、`prefix_hash`、`supported:false`）；`runtime/outbox.mjs` 回合后写入队列（先落库再写、重试 3 次记 `failed`、打断丢未提交）；`POST /api/session/turn/cancel` + 客户端清句队列；`aborted` 回合不写 `quote` / `feeling`。**未做**：素材池注入、后台异步 drain（v1 回合末等落完）、流式 TTS | `M011` §6.10 / §7 步骤 6；验收 `tools/turn-orchestration-acceptance.mjs` 3/3（A21–A23） |
| `admin-console` | OpenSpec 变更单 | **已归档**（2026-12-22，P0） | `M012` 的 **P0 骨架**：`admin/`（react-admin + Vite，`base=/admin/`）+ `app/admin/{index,auth,static}.mjs` + `tools/admin-passwd.mjs` + `app/server.mjs` 一行挂载；单用户登录（scrypt / 会话 8 条 / 12h 空闲 / 24h 绝对）、Cookie、CSRF、登录限流、仅回环、SPA fallback（缺资源 404 / dist 缺失 503 + 构建命令）、CSP；十个一级页面空态、不造假数据。验收 `tools/admin-acceptance.mjs` 9/9（A1–A8、A19）。**未做**：数据端点与列表（P1）、写动作与 `admin_audit`（P2）、评测 / 人格占位内容（P3），另开 `admin-console-p1/p2/p3` | `M012` §15 / §16 |
| `admin-console-p1` | OpenSpec 变更单 | **已归档**（2026-12-22，P1） | `runtime/admin.mjs`（患者库只读聚合）+ `runtime/store.mjs` 只读方法（SQL 仍只在 store）+ `kb/admin.mjs`（KB 只读门面）+ `app/admin/resources/*`（十个资源）+ `app/admin/{http,files}.mjs`；前端十个一级页面换成真实只读页；统一信封、分页/排序白名单、`not_ready` / `empty` / `not_implemented` / `unknown` 状态词；未实现写动作 501 + `change`。**无新表无迁移**。偏差：信封扁平 `code`；react-admin hash 路由不传 `basename`。验收 `tools/admin-p1-acceptance.mjs` 4 pass / 4 blocked / 0 fail（A9–A15、A18；A11–A14 的写动作/回放 hash 依赖 P2） | `M012` §15 / §16；P2 写动作与 `admin_audit`、P3 确认队列与 `chunk_id` 回指仍待开 |

## 怎么加第一篇

1. 在 `docs/main` 找到要落到细节的章节，确认它不在待决问题表里。
2. 复制「文档头模板」：编号取下一个没用过的 `M###`，版本 `v0.1`，状态 `DRAFT`。
3. 在「文档清单」加一行：阅读顺序（现有最大值 +10）、阶段、编号、文档名称、版本、状态、日期。
4. 在 [`CHANGELOG.md`](CHANGELOG.md) 追加一条「新增」。

## 变更记录

见 [`CHANGELOG.md`](CHANGELOG.md)。**只追加，不改历史行。**
