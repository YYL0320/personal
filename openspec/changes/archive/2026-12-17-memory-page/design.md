# Design

## Context

- 相关表：`profile_items`（`status` 含 `deleted`）、`memory_items`（`status` 含 `deleted`）、`memory_events`（派生情节，无状态列）、`memory_audit`（`action` 含 `delete`）。
- 现有唯一删除入口是 `store.deleteMemory`：软删除 + 审计，召回与画像读取都会过滤掉。
- 情节由 `consolidateSession` 从画像 / `facts` / 读数 / 决定派生，`details_json.ref_id` 指回证据行（`memory-episodes` design D4）。
- 页面与接口都没有身份体系：`patient.html` 固定 `patient_id = 'p_default'`，服务默认只听 `127.0.0.1`。

## Goals / Non-Goals

**Goals**

- 患者能按患者 id 看到：画像条目、长期记忆条目、情节时间线、最近的删除审计。
- 能删任意一条画像 / 记忆 / 情节；删除是软删除 + 审计（情节是派生数据，物理删），删除后召回不再命中。
- 删除一条画像或记忆时，由它派生的情节一并清掉——否则「删了记忆、情节还在」等于没删。
- 页面与接口零新依赖、零新表。

**Non-Goals**

- 不做登录 / 鉴权 / 多租户；不把页面暴露到局域网（服务默认回环绑定由 `M007` §8 管）。
- 不做导出、保留期 / TTL、备份内传播（`M009` §13 第 1、8 条仍待拍板）。
- 不即时重算滚动摘要与已经写定的 `facts`：逐字记录是病历，摘要下一次 8 轮检查点会按逐字记录重写。
- 不给模型新增记忆工具（`M009` D12 不变）。

## Decisions

1. **读聚合放在 `runtime/memory.mjs` 的 `memoryView`，不放在路由里。**
   - 路由只做参数校验与 JSON；页面、验收、以后的导出共用一份形状。
   - `memoryView` 只调用 store 的读方法，不拼 SQL，遵守 `memory.mjs` 文件头的「只读不拼 SQL」纪律。

2. **删除按三类分开，各记一条审计。**
   - `deleteMemory` / `deleteProfile` 是软删除：保留行，`valid_to` 与 `updated_at` 记删除时刻；历史查询仍可见「什么时候失效」。
   - `deleteMemoryEvents` 是物理删除：情节没有状态列，且它本身就是派生数据；`M009` §5.6 明确派生数据可以删。
   - 审计只记 id 与原因，不记被删内容。

3. **派生情节跟着走。**
   - 软删除一条画像或记忆后，在同一次事务里删掉 `details.ref_id` 命中这些 id 的 `memory_events`，返回 `derived_events` 计数。
   - 不做全局扫描重算：情节的幂等索引是 `(patient_id, session_id, event_type, title)`，重算成本高且会把别的会话的情节也重写；只清被点名证据派生出来的那几条。

4. **接口形状固定，便于脚本与页面共用。**

   `GET /api/memory?patient_id=p_default[&history=1]`

   ```json
   {
     "ok": true,
     "patient_id": "p_default",
     "history": false,
     "profile": [],
     "memory": [],
     "events": [],
     "audit": [],
     "counts": { "profile": 0, "memory": 0, "events": 0, "audit": 0 }
   }
   ```

   - 默认只给活着的（`active` / `pending_confirm`）；`history=1` 时含 `superseded` / `deleted`，供患者核对历史。
   - 缺 `patient_id` 回 400；库还没建时返回空数组，不建库。

   `POST /api/memory/delete`

   ```json
   { "patient_id": "p_default", "profile_ids": [], "memory_ids": [], "event_ids": [], "reason": "patient_request" }
   ```

   ```json
   { "ok": true, "deleted": { "profile": 0, "memory": 0, "events": 0, "derived_events": 0 }, "audit_ids": [] }
   ```

   - 三类 id 至少给一类，否则 400；`reason` 截断到 200 字。
   - 删除失败回 500 并把 `store.fail` 的错误码带出来，不吞。

5. **页面是独立静态页，不改患者端。**
   - `memory.html` 只做展示与删除，左下角患者 id 输入（默认 `p_default`，记住在 `localStorage`），三个列表各带勾选与「删除选中」，删除前 `confirm`。
   - 视觉沿用 `patient.html` 的暖色变量与卡片样式；不做动画与响应式细节之外的额外工作。
   - 不加导航入口：真实身份接入前，这是本机核对用的治理页，路径写进文档。

## Risks / Trade-offs

- [页面无鉴权] → 服务默认只绑回环；页面不新增监听端口。上真机 / 局域网前必须先做登录，这一条写进 §13 待确认。
- [派生情节物理删除不可恢复] → 审计留 id 与原因；患者主动要求删除时，可恢复性让位于遗忘。
- [滚动摘要仍可能提到已删内容] → 摘要只做导航且每 8 轮重写；在页面与文档里如实说明，不承诺「删完一个字都不剩」。
- [`history=1` 会显示被删内容] → 这是「可见」的一部分：患者要能核对「系统里还留了什么」。页面默认不勾选历史。

## Migration Plan

- 无迁移。回滚只需下线页面与两条路由；已软删除的行保持 `deleted`，旧代码按 `status` 过滤本来就看不到。

## Open Questions

- `M009` §13 第 6 条（页面是否进 v1）按「最小版先做」处理：只做本机、无导出、无保留期。正式评审时若要求鉴权或导出，再开新变更单。
