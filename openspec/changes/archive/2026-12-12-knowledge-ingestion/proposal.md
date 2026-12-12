# Proposal

## Why

`M002-知识摄入` 已经把「一份材料从进来到能被检索」的全部规则定完了（三层内容模型、七段数据流、三层去重、内容哈希定身份、fail-closed 发布、幂等四元组），但仓库里**零实现**：没有数据库、没有材料、没有流水线。而 `M003`（检索）和 `M004`（评测）都以"摄入能产出 `published` 块"为前提——没有这一层，那两份设计是空转的。

现在开工的理由不是"设计写完了"，是**卡点已经清掉**：provider 已定为智谱 `embedding-3`（1024 维 / 单批 64），"版本串拿不到"这个洞也补成了探针机制（M002 §11.5）。再往后拖不会有新信息。

## What Changes

- **新增 `kb/` 目录**：知识摄入流水线的实现。七段（收到 / 归一 / 拆结构 / 切块 / 去重 / 向量 / 发布）各自一个模块，`②③④ 是纯函数`（M002 §4.1 的纪律），不调网络、不看时间、不依赖遍历顺序。
- **新增 SQLite 库 `data/kb.sqlite`**：Document / Section / Chunk / Vector / ProbeBaseline / StatusLog 六组表 + 一个 `v_searchable` 视图，三层唯一约束（原件 sha256、内容哈希、`chunk_id`）与两组状态枚举都由**数据库约束**保证，不由代码判断（M002 §12.4、§8）。用 Node 内置 `node:sqlite`，不引 npm 依赖。
- **`app/server.mjs` 增加摄入入口**：HTTP 接口，浏览器与脚本都能调。接口只做"收文件 + 触发流水线 + 回状态"，**不放业务逻辑**——业务在 `kb/`，`app/` 只做路由和静态资源（沿用现有零依赖风格）。
- **接入智谱 `embedding-3`**：显式指定 1024 维，单批 64 条，记 `model` / `model_version` / `dim` 三件套（`model_version` 是基线指纹，不是 provider 字段）。
- **新增 §11.5 探针机制**：固定探针集 + 基线向量 + 余弦 0.9999 阈值；漂移即停摄入、标 `failed(permanent)`，等人走"并存比对"。
- **新增材料登记信息**：`tier` / `origin` / `authority` 三维一起登记（`authority` 五档，`tier` 与 `authority` 不许互相推导），落 M002 §2.2。
- **不改**：对话链路（`app/public/`）、形象层（`avatar/`）、探测台（`tools/probe/`）。摄入不写话术、不碰患者数据（M002 §16）。

## Capabilities

### New Capabilities
- `knowledge-ingestion`: 一份材料从落盘到进入可检索池的全过程行为——归一必确定性、结构树与字符区间、块的身份由内容决定、三层去重、七态状态机与 fail-closed、幂等与差量重跑、三类失败与重试、向量契约与版本漂移检测、对检索侧的十条交付。

### Modified Capabilities
（无。项目当前 `openspec/specs/` 为空，本变更建立第一个能力。）

## Impact

**新增代码**

- `kb/`：`normalize` / `structure` / `chunk` / `dedupe` / `embed` / `publish` / `probe` / `db` 等模块 + 一个任务编排入口。
- `app/server.mjs`：加摄入相关路由（现状 197 行，只做静态资源与 MiMo 三接口代理）。
- `data/kb.sqlite`：首次运行自动建库建表。

**新增依赖与配置**

- **无 npm 包依赖**（沿用 `app/` 的零依赖风格；SQLite 用 `node:sqlite`，HTTP 用 `fetch`）。
- 新增环境变量 `ZHIPU_API_KEY`（走 `app/.env`，不进 git、不进日志，报错信息要过滤 key）。
- 运行环境要求 Node ≥ 22（`node:sqlite` 在 22 标记为 experimental，会有 ExperimentalWarning；这是已知取舍，不引入原生编译的 `better-sqlite3`）。

**对外契约**

- 对 `M003`：交付 `published` 块 + 11 个字段（含 `authority` 与 `conditions`），且只通过一个只读模块交付——检索不走 HTTP，也不直接读库。**摄入不保证**查询侧怎么用。
- 对 `M004`：可被验收的七条断言（M002 §15）+ §11.5 的三条探针断言。

**风险**

- 智谱 `embedding-3` 单条 token 上限两处官方文档口径不一（3072 vs 8K），须接入时实测；块最长 800 字，预计安全但**没验过**。
- 真材料尚未提供（M004 §3.1 列为硬阻塞）。本变更的流水线可以先在合成 fixture 上跑通，但**"能不能用"必须等真材料**——合成数据造不出目录行污染、表格合并单元格这类真问题。
