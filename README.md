# 数字人医生（digital human doctor）

一个会主动找患者说话的数字人，做高血压慢病随访。

三部分：**形象层**（长什么样、怎么说）、**agent harness**（说什么、什么时候说）、**知识库**（懂什么）。

> 当前阶段：方案已定稿，卡在供应商延迟验证。**还没开始写业务代码。**

## 从这里开始读

| 想知道什么 | 看哪里 |
|---|---|
| 这个项目到底要做什么 | [`docs/main/v0.1-数字人医生总方案.md`](docs/main/v0.1-数字人医生总方案.md) |
| 当前卡点、待决问题、版本历史 | [`docs/main/README.md`](docs/main/README.md) |
| 项目怎么跟 AI 工具协作 | [`AGENTS.md`](AGENTS.md) |
| 术语定义（别造同义词） | [`GLOSSARY.md`](GLOSSARY.md) |
| 已定的架构决策 | [`docs/adr/`](docs/adr/) |

## 目录

```
docs/main/        总体方案，按版本迭代（v0.1、v0.2…），唯一权威位置
docs/adr/         架构决策记录
docs/agents/      工程 skill 的本地契约（issue 放哪、标签怎么叫、领域文档怎么读）
openspec/         变更层：这次改什么、范围与验收标准
.scratch/         执行层：ticket（按需创建，不进版本库以外的结构）
.claude/          OpenSpec 命令与 gstack 强制钩子
```

## 三条不能破的规矩

1. **延迟红线 1.5 秒。** 首字延迟做不到就别往下写，先换供应商。
2. **病种是配置。** 代码不认识"高血压"，只认识剧本 YAML。
3. **拒答是代码。** 急症、剂量、诊断这三类拦截写在代码里，不写在提示词里。

## 工具链

- [OpenSpec](https://github.com/Fission-AI/OpenSpec) — 变更与规格，`/opsx:propose`
- [Matt Pocock skills](https://github.com/mattpocock/skills) — 从访谈拆到 ticket，`/grill-with-docs` → `/to-tickets` → `/implement`
- [gstack](https://github.com/garrytan/gstack) — 方案讨论、review、QA、上线

三者的分工见 `AGENTS.md` 的「工具分工」表。
