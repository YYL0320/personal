# Tasks

## 1. 读聚合与删除入口

- [x] 1.1 `runtime/store.mjs`：`deleteProfile`（软删除 + 审计）、`deleteMemoryEvents`（物理删除 + 审计）、`deleteMemory` / `deleteProfile` 同步清理 `details.ref_id` 命中的派生情节并返回 `derived_events`
- [x] 1.2 `runtime/memory.mjs`：`memoryView({ store, patient_id, history, limit })` 聚合画像 / 记忆 / 情节 / 审计与计数，只调 store 读方法

## 2. 接口与页面

- [x] 2.1 `app/server.mjs`：`GET /api/memory`（缺 `patient_id` 400、库未建回空）与 `POST /api/memory/delete`（三类 id 至少一条、`reason` 截断、错误码透传）
- [x] 2.2 `app/public/memory.html` + `app/public/memory.js`：患者 id 输入、画像 / 记忆 / 情节 / 审计四块、勾选删除与 `confirm`、删除后刷新

## 3. 验证

- [x] 3.1 单测：`memoryView` 形状与 `history` 开关；`deleteProfile` 后画像读取与召回都不再命中；派生情节随删除清掉；`deleteMemoryEvents` 只删点名行
- [x] 3.2 `tools/memory-acceptance.mjs` 增 `G14`：三类删除 + 派生情节清理 + 审计留痕 + `memoryView` 计数
- [x] 3.3 真实服务：curl `GET /api/memory`、`POST /api/memory/delete` 各一次，记录状态码与返回体
- [x] 3.4 回归：全量单测、`memory-acceptance`、`mount-acceptance`、`acceptance.mjs step3`（D6 回放全绿）

## 4. 收尾

- [x] 4.1 文档：`docs/design/M009` §11 / §13、`docs/design/README.md`、`docs/design/CHANGELOG.md`、`AGENTS.md`
- [x] 4.2 `openspec validate memory-page --strict` 后归档
