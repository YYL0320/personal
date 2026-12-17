# 数字人医生（digital human doctor）

一个会主动找患者说话的数字人，做高血压慢病随访。

三部分：**形象层**（长什么样、怎么说）、**agent harness**（说什么、什么时候说）、**知识库**（懂什么）。

> 当前阶段：地基已转正、知识库两路检索已跑通，患者端业务回合已接 harness；跨会话记忆（画像召回 / 情节巩固 / 关系时间线）、证据台账与记忆治理页已落地（`app-mount` / `context-memory` / `memory-episodes` / `memory-relationship` / `evidence-ledger` / `memory-page` 均已归档）。
>
> - **链路**：`app/` 三页可跑——患者视角 `patient.html`、语音链路调试 `index.html`、知识库状态与检索调试 `kb.html`。`node app/server.mjs` → :5180，或双击 `start.bat`。
> - **延迟**：L0-A 实测「松手到开口」1787ms（真实浏览器 2285ms），四条红线 0/4。红线是否放宽到 2000ms + 思考态视觉补偿，仍挂在 `docs/main` v0.4 待定第 1 条，**不阻塞业务代码**。
> - **记忆**：`M009` 的 Phase 2 结构化召回、Phase 3 情节巩固 / 关系时间线、C6 证据台账（`P12` / `P13`）、Phase 4 记忆治理页（`/memory.html` 可看可删）已落地；任务卡补了「这一问 / 共 N 问」，语义召回实现但默认关。设计层已补全每问 flow 配置、衰减 / 保守合并与评测集格式；`task-flow`、`task-flow-advance` 与 `memory-decay-merge` 已落地（`P11` 六行任务卡与按证据推进、迁移 v3 离线归档、`supports` 链接）。`tools/memory-acceptance.mjs` 13/13，`mount-acceptance` 7/7，`acceptance step3` 10 pass / 1 blocked（D10 等评测集）。衰减只做归档，不改保留期；TTL 仍待拍板。
> - **知识库**：摄入（`M002`，`APPROVED` + 实现完）与检索（`M003`，实现完、文档仍 `DRAFT`）都已落地——`kb/` 71 条单测、`retrieval/` 153 条单测全绿，检索验收 9/9（第 7 条引用断言拦截已由 `gates/selfcheck.mjs` 落地：剂量 / 阈值 / 诊断结论未绑引用 100% 拦）。库里现有 1 份真材料（19 块，真实 `embedding-3` 向量）。评测（`M004`）仍 `DRAFT`，卡在「5 份真实材料的路径还没给」。

## 从这里开始读

| 想知道什么 | 看哪里 |
|---|---|
| 这个项目到底要做什么 | [`docs/main/README.md`](docs/main/README.md)（版本索引，v0.4 为现行方案） |
| 当前卡点、待决问题、版本历史 | [`docs/main/README.md`](docs/main/README.md) |
| **详细设计从哪篇读起、按什么顺序读** | [`docs/design/README.md`](docs/design/README.md)（唯一索引） |
| 知识库怎么建、怎么切块、怎么发布 | [`docs/design/M002-知识摄入-v0.1.md`](docs/design/M002-知识摄入-v0.1.md)（`M001` 已作废，别读） |
| 知识库怎么查（两路检索 / 判决 / 拒答） | [`docs/design/M003-知识检索-v0.1.md`](docs/design/M003-知识检索-v0.1.md)，代码约定看 [`retrieval/README.md`](retrieval/README.md) |
| 知识库怎么验（验收 / 故障注入 / 评测集） | [`docs/design/M004-RAG评测-v0.1.md`](docs/design/M004-RAG评测-v0.1.md) |
| 项目怎么跟 AI 工具协作 | [`AGENTS.md`](AGENTS.md) |
| 术语定义（别造同义词） | [`GLOSSARY.md`](GLOSSARY.md) |
| 已定的架构决策 | [`docs/adr/`](docs/adr/) |

## 目录

```
app/              闭环应用（三个页面 + 一个 Node 服务，无前端构建）
  public/patient.html   患者视角：打开即问候、慢病随访对话（亮色、大字号）
  public/index.html     语音链路调试：按住说话 → 口型跟音频走（暗色）
  public/kb.html        知识库：摄入状态、检索调试区
  server.mjs            /api/asr /api/chat /api/tts，/api/kb/* 运维接口
avatar/           形象层：8 个候选形象、授权清单、本地渲染候选页
tools/probe/      L0-A 探测台：ASR / LLM / TTS 首包与链路合计
tools/retrieval-*.mjs  检索验收（九条）与本地演示

kb/                知识摄入（M002）：材料 → 块 → 向量 → 发布，71 条单测
retrieval/         知识检索（M003）：词面路 + 语义路 + 融合 + 判决，153 条单测
config/lexicon/    词典：药名 / 口语 / 单位 / 停用词（词面路切词用，版本走内容哈希）
data/              知识库落盘：kb.sqlite、材料原件（data/sources/）、缺口与 OOV 日志

docs/main/        总体方案，按版本迭代（v0.1、v0.2、v0.3、v0.4…），唯一权威位置
docs/design/      详细设计：M### 编号文档 + 唯一索引 + 变更记录
docs/tech-plans/  技术方案：组件、接口、时序、选型
docs/reviews/     评审：结论、反对意见、待办
docs/handoffs/    交接：范围、现状、未决、下一步
docs/adr/         架构决策记录
docs/poc/         L0-A 验证结论与踩坑记录（代码已转正到上面三块）
docs/agents/      工程 skill 的本地契约（issue 放哪、标签怎么叫、领域文档怎么读）

eval/             评测集与评测原始产物（M004 起建，还没建）
openspec/         变更层：这次改什么、范围与验收标准
.scratch/         执行层：ticket（按需创建，不进版本库以外的结构）
.claude/          OpenSpec 命令与 gstack 强制钩子
```

## 先跑起来

```bash
bash avatar/download-models.sh   # 首次：拉 148MB 形象模型（不进 git）
start.bat                        # Windows：起服务并同时打开 patient + kb
# 只开一页：start.bat patient / start.bat kb
cd app && node server.mjs        # 手动方式 → http://localhost:5180
```

`app/.env` 里写两个 key：`MIMO_API_KEY=sk-xxx`（对话 / ASR / TTS）、`ZHIPU_API_KEY=...`（embedding）。缺 `ZHIPU_API_KEY` 时语义路自动退回 mock（向量无语义、查询必然落到 `no_hit`），**这是缺环境变量造成的假象，不是库坏了**。

跑知识库相关的东西要 **Node ≥ 22.5**（用了内置 `node:sqlite`，不需要 `npm install`、不需要编译）。探测台用法见 [`docs/poc/README.md`](docs/poc/README.md)。

## 三条不能破的规矩

1. **延迟是红线。** 首字延迟做不到就别往下堆功能，先谈供应商。现行 1200ms 实测未达，放宽与否看 `docs/main` v0.4 待定第 1 条。
2. **病种是配置。** 代码不认识「高血压」，只认识剧本 YAML。
3. **拒答是代码。** 急症、剂量、诊断这三类拦截写在代码里，不写在提示词里。

## 工具链

- [OpenSpec](https://github.com/Fission-AI/OpenSpec) — 变更与规格，`/opsx:propose`
- [Matt Pocock skills](https://github.com/mattpocock/skills) — 从访谈拆到 ticket，`/grill-with-docs` → `/to-tickets` → `/implement`
- [gstack](https://github.com/garrytan/gstack) — 方案讨论、review、QA、上线

三者的分工见 `AGENTS.md` 的「工具分工」表。
