# Tasks

## 1. 患者库只读方法（`runtime/store.mjs`）

- [x] 1.1 患者：`getPatient` / `listPatientsDetailed` / `countPatients` / `listConditions`
- [x] 1.2 患者维度：`listFacts` / `listReadings` / `memoryCounts`
- [x] 1.3 会话与回合：`listSessionsFiltered` / `countSessionsFiltered` / `listTurnsPaged` / `countTurnsOf` / `listToolCalls` / `getContextManifest`
- [x] 1.4 审计与 outbox：`listAllMemoryAudit` / `countAllMemoryAudit` / `listOutboxPaged` / `countOutbox`
- [x] 1.5 仪表盘：`dashboardCounts` / `listTurnLatencies`
- [x] 1.6 轨迹与引用：`listRetrievalTraces` / `countRetrievalTraces` / `listCitationRecords` / `countCitationRecords`

## 2. 聚合层

- [x] 2.1 `runtime/admin.mjs`：仪表盘六张卡（窗口 / 分母 / 来源 / 状态）、患者列表与详情、会话列表与详情、回合与单回合详情、检索轨迹、引用记录、审计四源
- [x] 2.2 `kb/admin.mjs`：文档列表 / 详情 / 版本链 / 状态日志 / 块分页 / 当前索引代 / 摄入作业投影 / 引用回填 / 缺口与 OOV 尾读
- [x] 2.3 `kb/index.mjs` 暴露 `admin` 门面（不返回裸句柄）

## 3. BFF 路由

- [x] 3.1 `app/admin/index.mjs`：统一信封、`request_id`、分页与排序白名单、`store` / `kb` 惰性注入
- [x] 3.2 `app/admin/resources/{dashboard,patients,sessions,memory,library,eval,persona,audit,health,settings}.mjs`
- [x] 3.3 `app/server.mjs`：挂载处传 `store` / `kb` getter
- [x] 3.4 未实现写动作统一 501 `not_implemented` + `change`

## 4. 前端只读页

- [x] 4.1 仪表盘：六组卡片 + 窗口切换 + 逐卡状态
- [x] 4.2 患者：列表 + 详情八 tab（只读）
- [x] 4.3 会话：列表 + 详情九 tab（对话懒加载）+ 回合/工具/检索/上下文/证据
- [x] 4.4 记忆：患者选择 + 四块（画像 / 长期 / 情节 / 审计）
- [x] 4.5 资料中心：七个 tab；`not_ready` / `empty` / `not_implemented` 分开展示
- [x] 4.6 审计（四源）、健康（九卡）、设置（只读）、评测 / 人格（只读占位）

## 5. 验收与回归

- [x] 5.1 `tools/admin-p1-acceptance.mjs`（A9–A15、A18；依赖 P2 的断言标 `blocked`）
- [x] 5.2 `node --test runtime/test/*.test.mjs` 全绿
- [x] 5.3 `tools/admin-acceptance.mjs` 9/9 不回退
- [x] 5.4 `tools/memory-acceptance.mjs` / `tools/mount-acceptance.mjs` / `tools/turn-orchestration-acceptance.mjs` 回归
- [x] 5.5 `npm --prefix admin run build` 成功

## 6. 文档与归档

- [x] 6.1 `M012` §15 P1 行与交付说明、§16 A9–A15 / A18 勾选
- [x] 6.2 `docs/design/README.md`、`CHANGELOG.md`、`AGENTS.md`
- [x] 6.3 `openspec archive admin-console-p1 --yes`，补 `## Purpose`
