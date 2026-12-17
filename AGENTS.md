# 数字人 agent

屏幕上一个固定形象的医生，一张脸管多个病种，做慢病随访。患者打开应用她就开口，不做主动推送。三部分：形象层（渲染器）、agent harness、知识库。

总体方案在 `docs/main/`，按版本迭代。**动手之前先读 `docs/main/README.md`**，那里有当前卡点和跨版本待决问题。

## 当前状态

- 方案基线：看 `docs/main/README.md` 的版本索引（**v0.4 DRAFT 为现行**，v0.3 / v0.2 / v0.1 已 SUPERSEDED）
- **地基已就位（2026-12-06 转正）**：`app/`（闭环应用，`node app/server.mjs` 即可跑）、`avatar/`（形象层：8 个候选 + 模型）、`tools/probe/`（L0-A 探测台）。业务代码在这三块之上生长，**不要再新建 `poc/`**
- 当前卡点：L0-A 已实测，四条红线 0/4（松手到开口 1787ms / 真实浏览器 2285ms）。等 `docs/main` 决定「红线放宽到 2000ms + 思考态视觉补偿」还是「换供应商」（v0.4 待定第 1 条）。**这不妨碍继续在地基上写业务代码**；harness 的开工硬门（L0-C T1 能力矩阵）已于 2026-12-16 跑通 7/7，见下条
- 口型线（`M006`，`DRAFT`）：`avatar/lipsync/` 已落地并接入 `app/public/app.js`、`patient.js`（`player.mjs` 统一 4 档时间源、打断 turnId、内存排程 + VRM 写入）；调试台 `/lipsync/debug.html`（走 `app/server.mjs`）；`avatar/scripts/lipsync-calibrate.mjs` 量各模型位移；57 条单测全绿。8 个模型的 `displacementMm` 已实测回填（`lipsync-calibration`），`calibrated` 仍 `false` 待均衡 / 微笑主观标定；§7 三条口径待拍板。见 `avatar/lipsync/README.md`
- Agent harness 线（`M007` v0.2 / `M008` v0.2 / `M009` v0.1，均 `DRAFT`）：v0.4 已把「程序管步 S0–S8、模型只管步内三个自由度、工具三分法 8 个、预算一本账 3/3/7s、`PromptPack` v2、F13–F24」收敛进总体方案；上下文与记忆分 `CM0–CM5`，跨会话走「结构化事实 + 情节摘要 + 交互偏好」，v1 召回用意图门 + 词典词面，不上 FTS5 / 向量库。**T1 能力矩阵 2026-12-16 已跑 7/7**（`docs/handoffs/2026-12-16-T1-能力矩阵.md`：`thinking` 必须显式关、`tool_choice` 只写 `auto`、`length` 当失败、回填完整性只能客户端断言）。**步骤 0–3 已全部落地**：`runtime/budget.mjs`（单一账本）、`runtime/loop.mjs` 的 `runHarnessTurn`/`runToolLoop`（多 call 重排执行 + 原序回填、`finish_reason` 六分支、F13–F24、计时器注入、`HARNESS_TOOL_LOOP=off` 回滚）、`runtime/tools.mjs` 的 `giveUp`/本地 schema 校验、`tools/acceptance.mjs step3`（D1–D11：**10 pass / 1 blocked / 0 fail**，D7 实测绝对首字 518ms vs legacy 1166ms）、`app/public/harness.html` + `/api/harness/*`（默认只绑 `127.0.0.1`，重放需 `HARNESS_DEV=1` 且本机）。**变更单 `agent-harness` 已归档**（`openspec/changes/archive/2026-12-16-agent-harness`），主 spec 落在 `openspec/specs/agent-harness`。**还挂着的两条**：① `app-mount` **已归档**（2026-12-17：`app/mount.mjs` + `/api/session/{open,turn,close}`，患者端走 `runHarnessTurn`，30 分钟内刷新续会话 / 开场白 / 28–30 分钟收尾 / 打断；`tools/mount-acceptance.mjs` 7/7，`index.html` 仍走 legacy 作回滚对照，`/harness.html` 接真实会话未做）；② D10 工具选择质量恒 `blocked`，等 `M010` 的 `tools/eval/` + 真实语料，不许合成数据凑绿。闸门目前只有执行点（`runToolLoop` 的 `opts.screen`）与 D5 机制验收，规则内容仍待 `config/triage/*`。见 `M007` / `M008` / `M009` / `M010`
- 记忆线（`M009`，`DRAFT`）：变更单 `context-memory` **已归档**（2026-12-17）——迁移 v2 建 `memory_items` / `memory_events` / `memory_links` / `memory_audit` 四表；`runtime/memory.mjs` 做意图门 + `config/lexicon` 词面 + top-8 / ≤240 token / 弃权；`P12` 尾部注入（`[记忆·数据]`）、`P7` 带出处、`pack_hash` 覆盖记忆快照；会话关闭时 `next_agenda` → `open_loop`、转诊 → `memory_events`；删除是软删除 + `memory_audit`；`MEMORY_RECALL=off` 可关召回（`P7`/`P8` 照旧）。验收 `tools/memory-acceptance.mjs` 7/7（G1–G4 / G8 / G9 / 召回 p95 8.6ms），全量 373 单测。情节巩固变更单 `memory-episodes` **已归档**（2026-12-17）：会话结束时从本会话证据（画像 / `facts` / `readings` / 决定）派生 `memory_events`（症状 / 用药 / 生活 / 读数 / 决定），标题幂等、`occurred_at` 取证据自身时间；未确认、已取代、`S2`/`S3`、低于患者自述置信度不进；召回零改动。验收增至 8/8（新增 G11 情节巩固 + 跨会话召回），全量 375 单测。关系时间线变更单 `memory-relationship` **已归档**（2026-12-17）：按 `turn_count > 0` 的会话数写 `relationship.timeline`（`聊过 N 次｜第一次｜上次`），只在开场置顶召回；空会话不计次、幂等、取代链。验收 9/9（新增 G12），全量 376 单测。证据台账变更单 `evidence-ledger` **已归档**（2026-12-17）：`search_knowledge` 成功检索后写 `evidence_ledger`（`result_id` / 判决 / 快照，不写正文与分数）；后续回合以 `P13`（`[证据·数据]`、≤6 条 / 120 token、同 id 留最新）注入「当前回合之前」的台账；回放同口径重建，`pack_hash` 一致。验收 10/10（新增 G13），全量 378 单测。滚动摘要变更单 `rolling-summary` **已归档**（2026-12-17）：每 8 轮与会话结束从最近 8 轮患者原话抽取 ≤120 字摘要写 `session_memory.rolling_summary`，`P5` 优先取它，回放按 manifest 快照。全量 379 单测。记忆治理页变更单 `memory-page` **已归档**（2026-12-17）：`runtime/memory.mjs` 的 `memoryView` + `GET /api/memory` / `POST /api/memory/delete` + `app/public/memory.html` / `memory.js`；画像与记忆软删除、情节物理删、派生情节随证据清理、三类各写 `memory_audit`；验收 11/11（新增 G14）。任务卡变更单 `task-card` **已归档**（2026-12-17）：`P11` 增「这一问：`ask_sequence[ask_no-1]`」与「共 N 问」，进 `context_manifest.dropped.progress`，`step3` D6 回放全绿。语义召回变更单 `memory-semantic` **已归档**（2026-12-17）：`MEMORY_SEMANTIC` 默认关，`recallMemorySemantic` 可注入 embedder、与词面共用候选与预算、敏感项仍需词面、失败退回词面；`tools/memory-semantic-eval.mjs` 无真实标注集即 `BLOCKED`。全量 385 单测。**设计补全（2026-12-17）**：`M009` §4.3 每问 flow 配置（`question` / `goal` / `constraints` / `allowed` / `success` / `stop_after`、`P11` ≤220）、§5.6 衰减与保守合并、§10.1 评测集 JSONL 格式、§10.4 G11–G18 已写全；`M007` 的 `P11` 预算与槽表、`M010` 的 P1-M 评测集格式同步。**任务卡字段已落地**（`task-flow`）：`ask_sequence` 对象化 + `loadConfig` 校验，`P11` 六行渲染与 220 token 裁剪，全量 387 单测。**衰减与保守合并已落地**（`memory-decay-merge`）：迁移 v3 加 `memory_items.decay_at`、`tools/memory-decay.mjs` 离线归档、召回 `decayed` 过滤、情节 `supports` 链接，验收 13/13。**任务卡推进已落地**（`task-flow-advance`）：`runtime/flow.mjs` 按已确认读数与 `facts.kind` 推进 `ask_no`，`stop_after` 记 `missing_mark`，问完置 `done`；状态存 `session_memory.decisions` 的 `flow_state`，全量 398 单测。**未做**：语义召回的评测与开启决定、治理页登录 / 导出；`listProfile` 默认只给 `active`/`pending_confirm`（历史要显式 `statuses:null`）
- 知识库线：`M002` 摄入**已 `APPROVED`**且实现完（`kb/`，71 条单测 + 8 项验收全过，见 `docs/handoffs/2026-12-12-知识摄入实现交接.md`）；`M003` 检索、`M004` 评测仍 `DRAFT`。**摄入卡在一处实测**：真实材料未到（智谱 `ZHIPU_API_KEY` 已在 `app/.env`，批大小 64 / token 上限已实测，见 `kb/embed/config.json` 的 `measured`）；库内向量是 mock 灌的（`sha256(model+salt+text)` 派生，无语义）
- 检索线（`M003`）：变更单 `openspec/changes/archive/2026-12-13-knowledge-retrieval` **59/59（第 1–11 组已勾，全部落地，已归档）**。已落地：`config/lexicon/`（drugs 99 / colloquial 47 / units 28 / stopwords 253，656 个写法，版本走内容哈希）、`retrieval/` 十一块、`pool.mjs`（四个硬过滤 + `index_snapshot`）、`query.mjs`（查询包校验 + 三件改写）、`config.mjs`（每项强制 `calibrated`）、`lexicon.mjs`、`lexical.mjs`（词面路：前缀树最长匹配 + 池内倒排 + 加权覆盖率）、`semantic.mjs`（语义路：客户端可注入 + 池内余弦 + 隐私三档 + `floor` 传导）、`fuse.mjs`（融合与去重）、`verdict.mjs`（结果级 `gradeOf` + 查询级 `verdictOf` 状态机）、`health.mjs`（`verdictCap` + `selfCheck`）、`gap.mjs`（`gap_log`/`oov_log`，两文件分开）、`index.query()`（入口两批 yield + chitchat 短路）、`cite.mjs`（引用解析器三方法 + `createCiter`）、`tools/retrieval-acceptance.mjs`（§11 九条，9 pass / 0 pending）、`tools/retrieval-demo.mjs`、`retrieval/README.md`。**153 条单测全绿**。**收尾已办**：`/qa` 已跑（153 单测全绿 + 验收 9/9 + 真实库端到端，报告在 `.gstack/qa-reports/`）；变更单已归档。**第 7 条已落地**：`gates/selfcheck.mjs` 做闸门 4（剂量 / 阈值 / 诊断结论未绑引用 100% 拦，`verified` 引用放行，`broken` 仍拦），`retrieval-acceptance` 九条 9/9。**一个待决点**：7.4 的"语义 margin 数值比较"与 D5（不许比分数）冲突，降级阶梯先按"单路命中一律不 answer"落地，margin 数值比较等 `docs/main` 或 ADR 定夺。五条不许改的：词面路是 lexicon 切词（覆盖率=词面召回率上限）、入口签名分批返回（`ADR 0003`）、两路候选只能从池取（`pool.only()` 守卫）、返回项只带 `rank` 不带分数、语义路只对同一 `model_version` 算余弦。**池必须由上层建好复用（`opts.pool`）**：倒排按池 WeakMap 缓存，每查询新建池会让索引每查询重建、20ms 首屏预算作废。**verdict 状态机第①步是"任一路 down → unavailable"，不是"两路都 down"**（`single_path_down` vs `both_paths_down`）——写错会把词面故障伪装成 no_hit 缺口。**引用解析器不做**：answer_span 语义匹配、落库、NLI——检索侧 `STATUSES` 只有三态。**语义路发出去的文本不许进返回体或日志**（返回体只留 `{kind, chars}`）；**gap_log 不承载 oov_terms**（写日志层主动剥掉）。加词只从 `data/oov-log.jsonl` 反哺，不拍脑袋
- 语义路的两个现状：① `ZHIPU_API_KEY` **一直在 `app/.env`（且有效）**，真实服务里由 `app/server.mjs` 启动时解析进 `process.env`，语义路可直接真调用；**库里的 19 个向量也是真实 `embedding-3` 灌的**（`model_version=f0b9285ef50f83b1`，实测真实重算与库内向量余弦 = 1.0000），语义路真调用能命中（加载 `.env` 跑 demo 实测 `aboveFloor=6`）。② 只有**独立跑脚本/单测**时没加载 `.env`，`process.env` 里没有 key，`resolveClient` 才退回 mock（`RETRIEVAL_SEMANTIC_CLIENT=mock`），此时 mock 向量无语义、余弦 max 0.033、floor 全挡住——**这是试跑环境缺 `.env` 造成的假象，不是库是 mock**。测试继续用 mock 客户端，**必须复用 `kb/embed/client.mjs` 的 mock**：换一套派生算法两边不在同一空间且不报错。
- 词面路的边界（不是 bug，动之前先读 `retrieval/lexical.mjs` 的文件头）：① 血压值按"数字+单位"处理且**单位归一掉**（`150/90` / `150/90mmHg` / `150 / 90` 同 term，裸比值仅当分子 > 分母时认，`M003 §12.4` 已定）；② 时长的量纲（`3个月`）整段按填充丢掉，不进词也不进 OOV；③ 单字停用词会切断生词，`血管内皮功能` 截成 `血管内皮功`。②③ 是刻意取舍；血压范围写法（`140～159/90～99 mmHg`）会切出错配词，语料里只有 1 处，暂不修
- 一次性探测 / 验证脚本放 `tools/`，不算业务代码
- 语音和语言已定 MiMo 全家桶（`mimo-v2.6-pro-ultraspeed` 对话——`flash` 实测不可用，v0.3 起已写入；`mimo-v2.5` ASR+TTS）；形象层选型延后，但只接受音频驱动

## 文档管理办法

详细设计的入口是 [`docs/design/README.md`](docs/design/README.md)（唯一索引），细则也在那里。四条硬规矩：

1. **详细设计只放 `docs/design/`**，文件名 `M###-<主题>-v<x>.<y>.md`，编号从 `M001` 起连续、永不复用。
2. **索引只有一份**：`docs/design/README.md` 管阶段 / 文档名称 / 状态 / 阅读顺序。新增或改版时，改文档、改索引、改 `CHANGELOG.md` 必须同一次做完。索引没登记 = 文档不存在。
3. **已发布（`APPROVED`）的文档不原地改**：开 `+0.1` 新版本文件，旧版状态改 `SUPERSEDED` 但正文不动，新文件头写 `Supersedes`，变更记进 `CHANGELOG.md`。
4. **状态词只用四个**：`DRAFT` / `APPROVED` / `SUPERSEDED` / `ABANDONED`，与 `docs/main` 一致，别发明 REVIEW、PUBLISHED。

技术方案、评审、交接分别进 `docs/tech-plans/`、`docs/reviews/`、`docs/handoffs/`（与 `design` 平级），决策级分歧进 `docs/adr/`。四者的分工见 design 索引的「目录约定」。

## 工具分工

三套流程并存，各自管一段，不要互相越界：

| 层 | 管什么 | 用什么 |
|---|---|---|
| 方案层 | 想清楚做什么、为什么这么定 | office-hours 讨论 → `docs/main/vN.N` 版本化 |
| 设计层 | 每块具体做成什么样（行为、边界、验收） | `docs/design/`：`M###` 编号 + 唯一索引 + 冻结规则 |
| 变更层 | 这次改什么、范围是什么 | OpenSpec：`openspec/changes/` + `openspec/specs/`，命令 `/opsx:propose` |
| 执行层 | 怎么拆、怎么实现 | Matt skills：`/grill-with-docs` → `/to-spec` → `/to-tickets` → `/implement` |
| 收尾层 | review、QA、上线 | gstack：`/code-review`、`/qa`、`/ship` |

判断依据：要改的是**方案本身**（形态、阶段、架构边界）→ 走方案层，出新版本（`docs/main` 按版本号迭代；现行 v0.4 为 DRAFT）。只是**在既定方案内把某块设计清楚**→ 走设计层，出 `M###`。只是**在既定设计内改实现**→ 走变更层和执行层，不要动 `docs/main/` 和已 `APPROVED` 的设计文档。

## Agent skills

### Issue tracker

issues 和 specs 以 markdown 存在 `.scratch/` 下，每 feature 一个目录。See `docs/agents/issue-tracker.md`.

### Triage labels

五个 canonical triage role，label 字符串与 role 同名（`needs-triage` / `needs-info` / `ready-for-agent` / `ready-for-human` / `wontfix`）。See `docs/agents/triage-labels.md`.

### Domain docs

single-context：根目录 `GLOSSARY.md` + `docs/adr/`。See `docs/agents/domain.md`.

## gstack (REQUIRED — global install)

**Before doing ANY work, verify gstack is installed:**

```bash
_GS=""
for _D in "${GSTACK_ROOT:-}" "$HOME/.claude/skills/gstack" "$HOME/.codex/skills/gstack" "$HOME/.factory/skills/gstack" "$HOME/.kiro/skills/gstack" "$HOME/.config/opencode/skills/gstack" "$HOME/.slate/skills/gstack" "$HOME/.cursor/skills/gstack" "$HOME/.openclaw/skills/gstack" "$HOME/.hermes/skills/gstack" "$HOME/.gbrain/skills/gstack" "$HOME/.copilot/skills/gstack" "$HOME/.gemini/antigravity-cli/skills/gstack" "$HOME/.gemini/skills/gstack" "$HOME/.gstack/repos/gstack"; do
  [ -z "$_GS" ] && [ -n "$_D" ] && [ -d "$_D/bin" ] && _GS="$_D"
done
[ -n "$_GS" ] && echo "GSTACK_OK: $_GS" || echo "GSTACK_MISSING"
```

If GSTACK_MISSING: STOP. Do not proceed. Tell the user:

> gstack is required for all AI-assisted work in this repo.
> Install it:
> ```bash
> git clone --depth 1 https://github.com/garrytan/gstack.git ~/.claude/skills/gstack
> cd ~/.claude/skills/gstack && ./setup --team
> ```
> Then restart your AI coding tool.

Do not skip skills, ignore gstack errors, or work around missing gstack.

Using gstack skills: After install, skills like /qa, /ship, /review
and /browse are available. Use /browse for all web browsing (Aside first, the bundled gstack browser as fallback).
Use the resolved install path above for gstack file paths
(default: ~/.claude/skills/gstack).

The Skill gate in .claude/settings.json runs .claude/hooks/check-gstack.cjs with
Node.js and blocks when it cannot run. If a skill is blocked with "node: not
found", tell the user to install Node.js (https://nodejs.org); if it is blocked
with "Cannot find module ... check-gstack.cjs", the hook file is missing from
this checkout. Do not work around either block.
