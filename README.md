# 数字人医生（digital human doctor）

一个会主动找患者说话的数字人，做高血压慢病随访。

三部分：**形象层**（长什么样、怎么说）、**agent harness**（说什么、什么时候说）、**知识库**（懂什么）。

> 当前阶段：POC 已转正为项目地基（`app/` 闭环可跑通）。延迟基线 1.5–2.5s，未达 1200ms 红线，待方案层决定；业务代码可在此基础上生长。
>
> 知识库这条线：**摄入已实现，检索与评测未开工**。`M002` 摄入（仍 `DRAFT`）已按设计写完（`kb/`，71 条单测 + 8 项验收全过），卡在两处实测——智谱 key 未拿到、真实材料未到，向量暂用 mock；`M003` 检索 / `M004` 评测仍未开工，评测卡在"5 份真实材料的路径还没给"。交接见 `docs/handoffs/2026-12-12-知识摄入实现交接.md`。

## 从这里开始读

| 想知道什么 | 看哪里 |
|---|---|
| 这个项目到底要做什么 | [`docs/main/README.md`](docs/main/README.md)（版本索引，v0.3 为现行方案） |
| 当前卡点、待决问题、版本历史 | [`docs/main/README.md`](docs/main/README.md) |
| **详细设计从哪篇读起、按什么顺序读** | [`docs/design/README.md`](docs/design/README.md)（唯一索引） |
| 知识库怎么建、怎么查、怎么验 | [`docs/design/README.md`](docs/design/README.md)，从 `M002` 顺次读（`M001` 已作废，别读） |
| 项目怎么跟 AI 工具协作 | [`AGENTS.md`](AGENTS.md) |
| 术语定义（别造同义词） | [`GLOSSARY.md`](GLOSSARY.md) |
| 已定的架构决策 | [`docs/adr/`](docs/adr/) |

## 目录

```
app/              闭环应用：按住说话 → 她回话，口型跟音频走（node app/server.mjs → :5180）
avatar/           形象层：8 个候选形象、授权清单、本地渲染候选页
tools/probe/      L0-A 探测台：ASR / LLM / TTS 首包与链路合计

docs/main/        总体方案，按版本迭代（v0.1、v0.2、v0.3…），唯一权威位置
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
cd app && node server.mjs        # → http://localhost:5180，按住说话或空格
```

`app/.env` 里写 `MIMO_API_KEY=sk-xxx`。探测台用法见 [`docs/poc/README.md`](docs/poc/README.md)。

## 三条不能破的规矩

1. **延迟红线 1.5 秒。** 首字延迟做不到就别往下写，先换供应商。
2. **病种是配置。** 代码不认识"高血压"，只认识剧本 YAML。
3. **拒答是代码。** 急症、剂量、诊断这三类拦截写在代码里，不写在提示词里。

## 工具链

- [OpenSpec](https://github.com/Fission-AI/OpenSpec) — 变更与规格，`/opsx:propose`
- [Matt Pocock skills](https://github.com/mattpocock/skills) — 从访谈拆到 ticket，`/grill-with-docs` → `/to-tickets` → `/implement`
- [gstack](https://github.com/garrytan/gstack) — 方案讨论、review、QA、上线

三者的分工见 `AGENTS.md` 的「工具分工」表。
