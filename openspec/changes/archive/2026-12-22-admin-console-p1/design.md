# Design

上游设计见 `docs/design/M012-管理后台-v0.1.md`（§2.5 数据来源、§4 信息架构、§5–§11 各页口径、§12 接口契约、§13 数据与迁移）。本文只写本期落地取舍。

## 1. 分层与边界

```text
app/admin/index.mjs        鉴权 / 前置检查 / 行程分发（不碰数据）
app/admin/resources/*.mjs  参数校验、分页、排序白名单、响应组装
runtime/admin.mjs          患者库只读聚合（调 store）
runtime/store.mjs          唯一写入口 + 全部 SQL（追加只读方法）
kb/admin.mjs               知识库只读门面（调 kb/db.mjs 的读函数）
kb/index.mjs               暴露 admin 门面，不外泄裸库句柄
```

- `app/admin/*` 不出现 `DatabaseSync` / 写 SQL（A8 继续守）；也不 import `kb/db.mjs`，只经 `kb.admin`。
- `app/server.mjs` 用惰性 getter 注入：`store: () => getMount().store`、`kb: () => kb`。这样后台请求才会打开患者库，登录页与静态资源不产生副作用。
- 患者库打不开（文件不存在 / 模块没起）时，资源层回 `not_ready`，不是 `error`，也不是 0 条。

## 2. 响应信封

沿用 P0 的扁平形状（A2/A6/A19 的断言依赖顶层 `code`），成功响应按 `M012` §12.1：

```json
{ "ok": true, "data": {}, "total": 0, "page": 1, "per_page": 25, "generated_at": 1766000000000 }
```

失败：

```json
{ "ok": false, "error": "patient_id required", "code": "invalid_args", "detail": { "field": "patient_id" }, "request_id": "req_..." }
```

与 `M012` §12.1 的差异：错误体用扁平 `error` 字符串而不是嵌套 `{code,message}`，因为 P0 的 A2/A6/A19 已按顶层 `code` 断言，改成嵌套会让已归档的验收失效。

- `request_id` 每次请求生成（`req_<8 hex>`），不发 Cookie、不进日志正文。
- 分页：`page` 从 1 开始，`per_page` 默认 25、上限 200；越界夹紧，不报错。
- 排序：每资源白名单，非法字段回 `400 invalid_sort`。
- 时间统一毫秒时间戳。

错误码沿用 `M012` §12.1：`invalid_args` / `invalid_sort` / `not_found` / `conflict` / `not_ready` / `not_implemented` / `internal`。

## 3. 患者库读方法（`runtime/store.mjs`）

只加函数，不改表、不改现有方法语义。所有列表带 `LIMIT/OFFSET`，仪表盘聚合带时间窗，避免全表扫描。

| 方法 | 说明 |
|---|---|
| `getPatient(id)` | 患者基本信息 |
| `listPatientsDetailed({limit,offset,q,sort,order})` / `countPatients({q})` | 列表带最近会话、聊过次数、待确认、未闭环（子查询，无 N+1） |
| `listConditions(patient_id)` | 病种 |
| `listFacts(patient_id,{limit})` / `listReadings(patient_id,{limit})` | 患者维度 |
| `listSessionsFiltered(filter)` / `countSessionsFiltered(filter)` | 会话列表；最近回合的 `verdict` / `error_code` 用子查询取 `MAX(turn_no)` |
| `listTurnsPaged({session_id,limit,offset})` / `countTurnsOf(session_id)` | 回合分页 |
| `listToolCalls(turn_id)` | 单回合工具往返 |
| `getContextManifest(turn_id)` | 上下文清单（取最近一条） |
| `listAllMemoryAudit(filter)` / `countAllMemoryAudit(filter)` | 跨患者删除审计 |
| `listOutboxPaged(filter)` / `countOutbox(filter)` | outbox 列表 |
| `dashboardCounts({from,to})` | 新开会话、有回合会话、回合数、患者数、打断数、失败数 |
| `listTurnLatencies({from,to,limit})` | 延迟样本（只取非空 `latency_ms`），分位数在 JS 算 |
| `listRetrievalTraces(filter)` / `countRetrievalTraces(filter)` | `turns` + `retrieval_json` 摘要 |
| `listCitationRecords(filter)` / `countCitationRecords(filter)` | `evidence_ledger` + 回合号 |
| `memoryCounts(patient_id)` | 活跃/待确认/沉底/情节计数 |

`p50/p95` 用最近 5000 条样本算，样本不足时如实返回样本数，不假装有统计意义。

## 4. 知识库门面（`kb/admin.mjs`）

只读，全部调 `kb/db.mjs` 现有读函数，不新增 SQL 写入：

`listDocs()` / `docDetail(doc_id, version)` / `listDocVersions(doc_id)` / `listStatusLog(...)` / `listChunksPaged(...)` / `currentIndexGeneration()` / `listIngestJobs()` / `listAudit(...)` / `resolveCitation(record)`。

- `currentIndexGeneration()`：池快照、向量代、词典版本、`calibrated`、池大小与可用块；知识库没起时返回 `null`，由资源层转 `not_ready`。
- `resolveCitation(record)`：`evidence_ledger` 没有 `chunk_id` 列（P3 才加），本期一律 `not_resolvable`，**不拿 `result_id` 硬解**。
- 缺口 / OOV 的 JSONL 尾读放在 `app/admin/files.mjs`（`tailJsonl`）：文件不存在回 `empty` 或 `not_ready`，只读尾部 128KB，不做全文件扫描。

## 5. 各页口径

| 页面 | 端点 | 关键口径 |
|---|---|---|
| 仪表盘 | `GET /admin/api/dashboard?window=24h|7d|30d&card=<name>` | 每张卡带 `window` / `denominator` / `sources` / `status`；窗内无回合 → `empty`，不显示 0ms / 0% |
| 患者 | `GET /admin/api/patients`、`/patients/:id` | 列表列按 §6.1；详情分 tab（概况/病种/画像/读数/事实/记忆/会话/未闭环），只读 |
| 会话 | `GET /admin/api/sessions`、`/sessions/:id`、`/sessions/:id/turns`、`/turns/:id` | 列表不带患者原话；对话只在详情 `?tab=dialog` 返回 |
| 记忆 | `GET /admin/api/memory?patient_id=&history=` | 直接复用 `memoryView`；未给 `patient_id` 回 `invalid_args` |
| 资料中心 | `/admin/api/library/{docs,docs/:id,sources,versions,ingest-jobs,traces,citations,gaps,oov}`、`POST /library/search` | 七个 tab 各自独立状态；`url-sources.json` 不存在 → `not_ready` |
| 审计 | `GET /admin/api/audit?source=<memory|kb|session|outbox>` | 四源分页；P1 无 `admin_audit`，`source=admin` 回 `not_implemented` + `change: admin-console-p2` |
| 健康 | `GET /admin/api/health` | 九类卡片，每类 `status` + `evidence`；文件读不到 → `unknown` |
| 设置 | `GET /admin/api/settings` | 账号 / 开关 / 版本 / 数据，只读；密钥只报存在性 |

评测（`GET /admin/api/eval/{datasets,runs}`）与人格（`GET /admin/api/persona`）在 P1 提供只读接口，页面按 `M012` §9 / §10 显示 `not_ready` / `not_implemented`，不造数据（完整占位内容属 P3，本期只做到「不显示 0、不显示假通过」）。

## 6. 未实现写动作

P2/P3 的写端点（上传、摄入、续跑、退役、取代、隔离、记忆删除、回放、URL 确认、评测触发、导出）在 P1 一律回 `501 not_implemented`，正文带 `change` 字段指向对应变更单。前端按钮置灰并显示原因，**不假装成功**。

## 7. 前端

- 页面由 `admin/src/pages/*.jsx` 提供（仪表盘 / 患者 / 会话 / 记忆 / 资料中心 / 评测 / 人格 / 审计 / 健康 / 设置），`admin/src/hooks/useApi.js` 统一取数；`components/ui.jsx` 补了 `Table` / `KeyValues` / `Time` / `Loading`。
- **路由**：react-admin 5 默认 hash 路由；传 `basename="/admin"` 会让 `#/` 与 `/admin` 前缀冲突、整页不渲染（P0 的空白页就是这个原因）。`App.jsx` 不传 `basename`，URL 形如 `/admin/#/sessions`，静态路径仍在 `/admin/` 下。
- 取数统一走 `apiClient.request`，页面自己管 loading / error / empty 三态，统一用状态词与卡片。
- 仪表盘每张卡独立请求，一张失败不拖垮整页。
- 患者原话只在会话详情「对话」tab 渲染，顶部常驻提示；所有长文本按纯文本展示。

## 8. 验收取舍

`tools/admin-p1-acceptance.mjs` 覆盖 A9–A15、A18：

- A9/A10/A18（口径、空态、`unknown`/`not_ready`）与 A15（审计不含内容）本期可直接验。
- A11 的「回放」、A12 的「记忆删除」、A13 的「上传/摄入/续跑/退役」、A14 的「确认动作」依赖 P2 写动作：本期只验只读部分（会话详情可查、记忆读取口径与 `memoryView` 一致、文档/来源列表口径、`sources/verify` 的 sha256 校验、确认动作回 501），写动作部分标 `blocked` 并写明依赖 `admin-console-p2`。**不假绿。**
