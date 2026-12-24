# 数字人医生

面向高血压慢病随访的数字人系统。患者打开应用即自动发起随访对话，不依赖主动推送。

系统由三个模块组成：

- **形象层（avatar）**：数字人的外观渲染、口型同步与语音驱动。
- **Agent Harness**：对话编排与决策，控制「说什么、何时说、如何完成一轮随访」。
- **知识库（knowledge base）**：医学知识摄入与检索，为回答提供可溯源的依据。

## 当前进度

基础能力已就位，业务功能在此基础上迭代：

- **可运行闭环**：患者端、语音链路调试、知识库调试三个页面可运行，一条命令启动服务。
- **知识摄入与检索**：支持材料切块、向量化、发布；检索采用「词面 + 语义」双路融合并给出判决。急症、剂量、诊断结论三类高风险内容由代码强制拦截（引用未绑定即拦截）。
- **Agent Harness**：由程序控制流程，模型仅负责单步内的自由度；内置预算控制与工具循环，患者端业务回合已接入。
- **跨会话记忆**：支持用户画像、情节、关系时间线、证据台账、滚动摘要等结构化记忆的写入与召回。
- **情感与温度调节**：对话温度随上下文调节，情感状态（舒适度、精力）被持续记录。
- **管理后台**：提供登录与只读数据查看，写操作尚未实现。

各模块的详细进度、当前卡点与待决问题见总体方案索引 [`docs/main/README.md`](docs/main/README.md)。

## 快速开始

```bash
bash avatar/download-models.sh   # 首次：拉取 148MB 形象模型（不进 git）
start.bat                        # Windows：启动服务，同时打开患者页 + 知识库页
cd app && node server.mjs        # 手动启动 → http://localhost:5180
```

运行前需配置：

- 两个 API Key：对话 / 语音（`MIMO_API_KEY`）与向量（`ZHIPU_API_KEY`），写入服务目录下的环境配置文件。
- 知识库相关功能要求 **Node ≥ 22.5**（使用 Node 内置 SQLite，无需 `npm install`、无需编译）。

> 注意：缺少向量 Key 时，语义检索会退化为 mock 模式，查询无法命中。这是环境配置缺失所致，并非知识库故障。

## 三条不可违背的原则

1. **延迟是红线。** 首字延迟未达标前，不应继续堆叠功能，应优先解决供应商问题。
2. **病种是配置。** 代码不感知「高血压」这一具体病种，仅读取可替换的剧本配置。
3. **拒答是代码。** 急症、剂量、诊断三类拦截逻辑硬编码于代码中，而非写入提示词。

## 文档导航

| 目标 | 入口 |
|---|---|
| 项目目标与当前卡点 | [`docs/main/README.md`](docs/main/README.md) |
| 详细设计索引与阅读顺序 | [`docs/design/README.md`](docs/design/README.md) |
| 知识摄入设计 | [`docs/design/M002-知识摄入-v0.1.md`](docs/design/M002-知识摄入-v0.1.md) |
| 知识检索设计 | [`docs/design/M003-知识检索-v0.1.md`](docs/design/M003-知识检索-v0.1.md) |
| RAG 评测设计 | [`docs/design/M004-RAG评测-v0.1.md`](docs/design/M004-RAG评测-v0.1.md) |
| AI 工具协作约定 | [`AGENTS.md`](AGENTS.md) |
| 术语定义 | [`GLOSSARY.md`](GLOSSARY.md) |
| 架构决策记录 | [`docs/adr/`](docs/adr/) |

## 目录结构

```
app/        可运行应用：页面 + Node 服务，无前端构建
avatar/     形象层：候选形象、授权清单、口型同步与调试
kb/         知识摄入：材料 → 切块 → 向量 → 发布
retrieval/  知识检索：词面路 + 语义路融合与判决
runtime/    运行时核心逻辑：记忆、编排、预算、温度、情感
config/     词典、人设、情感等配置
data/       知识库落盘数据
docs/       总体方案、详细设计、技术方案、评审、交接、架构决策
openspec/   变更层：变更范围与验收标准
tools/      验收脚本与探测工具
admin/      管理后台（前端）
```

## 技术栈

| 层 | 选型 |
|---|---|
| 后端 | Node.js（≥ 22.5，内置 SQLite，无依赖无编译） |
| 前端 | 原生页面（无构建）；管理后台使用 React + Vite |
| 大模型 | MiMo 系列（对话 / ASR / TTS） |
| 向量 | 智谱 Embedding |

## 工具链

- [OpenSpec](https://github.com/Fission-AI/OpenSpec) — 变更与规格管理
- [Matt Pocock skills](https://github.com/mattpocock/skills) — 从访谈拆解到 ticket
- [gstack](https://github.com/garrytan/gstack) — 方案讨论、Review、QA、上线

三者分工见 [`AGENTS.md`](AGENTS.md) 的「工具分工」。
