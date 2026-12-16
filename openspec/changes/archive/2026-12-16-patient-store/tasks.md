# Tasks

## 1. 库与迁移（`runtime/db.mjs`）

- [x] 1.1 建 `runtime/db.mjs`：`open()` 打开 `data/patient.sqlite`（`PATIENT_DB_PATH` 可覆盖），开 WAL、开外键——验证：`node -e "import('./runtime/db.mjs')"` 能加载；首次打开后文件存在且 `PRAGMA journal_mode` 为 `wal`
- [x] 1.2 建 `schema_version` 表与迁移执行器：迁移 SQL 作常量数组内联，逐个前进、失败即回滚本条——验证：连续跑两次 `migrate()`，`schema_version` 只前进一次；人为让第 2 条 SQL 报错，`schema_version` 仍为 1 且第 2 条的表不存在
- [x] 1.3 迁移前拷贝：WAL checkpoint + `VACUUM INTO data/snapshots/patient-<schema_version>-<ts>.sqlite`——验证：拷贝文件能被 `DatabaseSync` 打开并 `SELECT count(*) FROM sqlite_master`；拷贝失败时迁移不开始
- [x] 1.4 首次迁移 13 张表：`patient` / `conditions` / `profile_items` / `facts` / `sessions` / `turns`（含 `trace_id`、`usage_json`）/ `readings` / `outbox` / `turn_tool_calls` / `schema_version` + `session_memory` / `evidence_ledger` / `context_manifest`；三张记忆表按 R3 最小列，`evidence_ledger` 为独立表、`session_memory` 含 `tool_ledger_json`——验证：`sqlite_master` 里 13 张表齐；`session_memory` 恰 8 列；`evidence_ledger` 是表；`PRAGMA foreign_key_list` 无悬空引用
- [x] 1.5 建索引：`turns(session_id, turn_no)` 唯一、`outbox(created_at)`、`readings(patient_id, measured_at)`、`turn_tool_calls(turn_id, seq)`——验证：`EXPLAIN QUERY PLAN` 对"取最近 6 轮"与"扫 outbox"两查询走索引而不是全表扫

## 2. 存储层与门控（`runtime/store.mjs`）

- [x] 2.1 建 `runtime/store.mjs`：患者表的唯一写者，导出会话/回合/画像/读数/outbox 方法，工具层不出现 SQL——验证：`grep -n "INSERT\|UPDATE\|SELECT" runtime/tools.mjs` 零命中；`store.mjs` 之外无 `db.prepare`
- [x] 2.2 回合提交事务：`turn` + `facts` + `readings` + 画像在同事务；`(session_id, turn_no)` 冲突即返回已有行（幂等）——验证：同回合提交两次只有一行；让 `facts` 写失败，`turns` 一并回滚
- [x] 2.3 画像写入门控：L0 落 `pending_confirm`（无 `value`）、L1 的 `confidence` 由 store 按 `source_type` 赋值并回带、L2 必带 `source_session_id`——验证：三条单测分别断言"L0 无 value 且状态 `pending_confirm`""L1 信封回带 `confidence` 且库里非空""L2 缺来源被拒"
- [x] 2.4 写类幂等：按 `(source_session_id, kind, key)` 去重——验证：同三元组写两次只有一行，第二次返回同一 `id`
- [x] 2.5 `step_log` 由审计行派生：`flow_commit_turn` 内按 `turn_tool_calls.seq` 生成，不单独写——验证：行数与 `seq` 一一对应；只写审计不写 `step_log` 时提交后 `step_log` 仍完整
- [x] 2.6 推最近 6 轮窗口：`turns` 按 `(session_id, turn_no)` 倒序取 6 条 + 其工具审计——验证：造 10 轮数据，返回 6 轮且顺序正确

## 3. outbox 与会话寿命

- [x] 3.1 写失败入队：写类工具 DB 异常 → 写 `outbox` 并返回 `ok:true, pending:true, outbox_id`——验证：注入 `db_error` 后信封含 `outbox_id`，`outbox` 多一行
- [x] 3.2 启动重放：逐条重试，超 3 次标 `failed` 并告警——验证：注入连续失败 4 次，第 4 次后该行 `status=failed`；重放成功则标 `landed`
- [x] 3.3 未落库告知：`failed` 的条目在下一回合汇总进 `P11.unlanded_writes[]`（只放 `kind` 与计数）——验证：注入 4 次失败 → 下回合 `P11.unlanded_writes` 非空，且话术含纠正句
- [x] 3.4 会话寿命：`sessions.expires_at = started_at + 30min`；启动/重连时超时 → `closed(abandoned)`；30 分钟内重连复用同一 session——验证：造 29 分钟与 31 分钟两行，前者复活、后者关闭且 `close_reason=abandoned`

## 4. 验收脚本（`tools/patient-store-acceptance.mjs`）

- [x] 4.1 八项断言脚本化：迁移幂等、快照可打开、门控三条、幂等两条、outbox 重放、会话寿命、索引计划——验证：`node tools/patient-store-acceptance.mjs` 输出 8 项 pass，任一失败非零退出
- [x] 4.2 每回合写 p99 实测：模拟 14 次写（`turn` 插与更新、`facts`、`readings`、`sessions`、7 条审计）跑 200 次——验证：脚本打印 p50/p99；p99 > 10ms 时打出"启用第二形状"提示，不让它静默通过
- [x] 4.3 单测落 `runtime/test/`：`db.test.mjs`（迁移、快照、索引）、`store.test.mjs`（事务、门控、幂等、outbox、寿命）——验证：`node --test runtime/test/` 全绿
- [x] 4.4 更新 `docs/design/CHANGELOG.md` 与索引（若本变更触发文档改动）——验证：CHANGELOG 末尾有对应条目
