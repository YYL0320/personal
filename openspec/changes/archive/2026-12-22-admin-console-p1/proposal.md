# Proposal

## Why

`admin-console` 只交付了 P0 骨架：`/admin` 能开、能登录、十个一级页面全是空态，任何 `/admin/api/*` 数据端点都统一回 `404 not_implemented`。运维还是得在 `kb.html` / `memory.html` / `harness.html` 之间来回切，仪表盘、会话记录、审计、健康四块没有可见面。

本期落 **P1 读优先控制台**（`M012` §15）：把患者库、知识库、文件与 env 的只读视图接上，页面按 `M012` §4–§11 的口径展示。写动作、`admin_audit`、评测/人格占位内容仍归 P2 / P3。

## What Changes

- 新增 `runtime/admin.mjs`：患者库只读聚合（仪表盘、患者、会话、回合、记忆、审计源、outbox），仿 `memoryView`；SQL 仍只在 `runtime/store.mjs`。
- `runtime/store.mjs` 追加只读方法（`M012` §13.3）：患者/病种/会话/回合分页、跨患者审计与 outbox、延迟样本、检索轨迹、引用记录、上下文清单、记忆计数。不改任何现有列或语义，不新增表。
- 新增 `kb/admin.mjs`：知识库只读门面（文档、版本链、状态日志、块分页、当前索引代、摄入作业投影、引用回填、缺口 / OOV 尾读）。`kb/index.mjs` 暴露 `admin`，不把裸库句柄交给 `app/admin`。
- 新增 `app/admin/resources/*.mjs` + `app/admin/health.mjs`：按资源分文件的路由处理，统一信封与分页/排序白名单；`app/admin/index.mjs` 改为分发到资源。
- `app/server.mjs` 挂载处把患者库与知识库以**惰性 getter** 传给 `createAdmin`：后台不二次 `openStore`，患者库没建时返回 `not_ready`。
- 前端把 `admin/src/pages/placeholders.jsx` 换成真实只读页：仪表盘六组卡、患者列表/详情、会话列表/详情（回合/工具/检索/上下文/证据/记忆/outbox）、记忆治理复用 `memoryView`、资料中心七个 tab、审计四源、健康九卡、设置只读、评测与人格仍为只读占位。
- 新增 `tools/admin-p1-acceptance.mjs`（A9–A15、A18；依赖 P2 写动作的断言标 `blocked` 并写明原因，不假绿）。
- `data/url-sources.json` 只在已存在时读；不存在回 `not_ready`，不建文件、不造候选。

**BREAKING**：无。`/api/*` 与旧页面行为不变；`/admin/api/*` 由「统一 404 not_implemented」变为「已登录可读的真实数据端点」，未登录仍是 401。

## Capabilities

### Modified Capabilities

- `admin-console`: 从「登录 + 空页面」扩展到「读优先控制台」——只读数据端点、统一信封与分页排序、仪表盘口径、患者/会话/记忆/资料中心/审计/健康/设置的只读视图、状态词与空态、未实现写动作的 501 与 `change` 字段。

## Impact

- 代码：`runtime/store.mjs`（追加只读方法）、`runtime/admin.mjs`（新）、`kb/admin.mjs`（新）、`kb/index.mjs`（暴露 `admin`）、`app/admin/*`（路由与资源）、`app/server.mjs`（惰性注入 store / kb）、`admin/src/*`（真实页面）。
- 数据：**无迁移、无新表**；`admin_audit` 属 P2，`evidence_ledger.chunk_id` 属 P3 引用回指，本期引用记录对历史行显示 `not_resolvable`。
- 依赖：前端仍只有 react-admin + Vite，不引图表库、不引 CDN。
- 不做：上传/摄入/续跑/退役/取代/隔离、记忆删除、回放（P2）；评测触发、URL/anysearch 确认队列、覆盖矩阵（P3）；远程访问、导出、恢复（P4）。
