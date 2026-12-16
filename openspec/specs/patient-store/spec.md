# patient-store Specification

## Purpose
把患者数据从"没有地方放"变成"只有一个写者、每一笔都可幂等、写失败有兜底、会话有明确寿命"的存储层：独立库文件、迁移可重复且失败不半迁移、三层写入门控、双幂等键、outbox 与未落库告知、30 分钟会话语义，以及一次工具调用一行审计。

## Requirements

### Requirement: 患者库独立于知识库

患者数据 MUST 存放在独立文件 `data/patient.sqlite`（`PATIENT_DB_PATH` 可覆盖），MUST NOT 写进 `data/kb.sqlite` 或它的任何表。知识库对存储层是只读依赖。

#### Scenario: 首次运行只创建患者库
- **WHEN** 存储层首次打开且 `data/patient.sqlite` 不存在
- **THEN** 系统 MUST 创建该文件并完成迁移，且 `data/kb.sqlite` 的 mtime 与内容不变

#### Scenario: 不 import 知识库的写接口
- **WHEN** 检查存储层与工具层的 import
- **THEN** 它们 MUST NOT import `kb/db.mjs`，也 MUST NOT 对 `kb.sqlite` 执行任何写语句

### Requirement: 迁移可重复且失败不半迁移

迁移 MUST 由 `schema_version` 表驱动，逐条前进；单条失败 MUST 回滚该条并保持 `schema_version` 不前进。迁移开始前 MUST 做 WAL checkpoint 并 `VACUUM INTO` 一份快照；快照失败 MUST 阻止迁移。

#### Scenario: 重复迁移只前进一次
- **WHEN** 对已迁移到版本 1 的库再执行一次 `migrate()`
- **THEN** `schema_version` 仍为 1，且不重复建表、不报错

#### Scenario: 中途失败不半迁移
- **WHEN** 第 2 条迁移 SQL 人为报错
- **THEN** `schema_version` 停在 1，第 2 条引入的表 MUST NOT 存在，且已生成的快照可被 SQLite 打开

### Requirement: 首次迁移建 13 张表

首次迁移 MUST 建齐 `patient`、`conditions`、`profile_items`、`facts`、`sessions`、`turns`（含 `trace_id`、`usage_json`）、`readings`、`outbox`、`turn_tool_calls`、`schema_version`，以及三张记忆表 `session_memory`、`evidence_ledger`、`context_manifest`。三张记忆表 MUST 只建最小列：`session_memory` 恰 8 列（含 `tool_ledger_json`），`evidence_ledger` MUST 是独立表而不是 JSON 列，`context_manifest` MUST 有字段定义。

#### Scenario: 表清单可核对
- **WHEN** 迁移完成后查询 `sqlite_master`
- **THEN** 上述 13 张表全部存在；`session_memory` 为 8 列；`evidence_ledger` 的 `type` 为 `table`

#### Scenario: 长期记忆四表不在此建
- **WHEN** 检查迁移产物
- **THEN** `memory_items` / `memory_events` / `memory_links` / `memory_audit` MUST NOT 存在（归 C3 新建）；三张已建记忆表 MUST 只允许后续加列，不允许删改既有列

### Requirement: 存储层是患者数据的唯一写者

所有患者数据写操作 MUST 经 `runtime/store.mjs`；业务代码与工具层 MUST NOT 直接拼 SQL 或持有 `db.prepare` 句柄。

#### Scenario: 工具层无 SQL
- **WHEN** 检索 `runtime/tools.mjs` 中的 `INSERT` / `UPDATE` / `SELECT`
- **THEN** 零命中；写操作只能通过 store 暴露的方法

### Requirement: 三层画像写入门控

写入画像 MUST 按层校验：L0 MUST 落 `pending_confirm` 且不带 `value`；L1 MUST 由 store 按 `source_type` 赋值 `confidence` 并在信封回带，模型 MUST NOT 自评分数；L2 MUST 带 `source_session_id`，缺失即拒。

#### Scenario: L0 需要回读确认
- **WHEN** 模型提议一条 L0 事实且未经回读确认
- **THEN** store MUST 落 `pending_confirm` 状态，记录中 MUST NOT 出现 `value`

#### Scenario: L1 置信度由 store 赋值
- **WHEN** 模型提交一条 L1 事实且未传 `confidence`
- **THEN** store MUST 按 `source_type` 赋默认值写入，并在返回信封中回带该值

#### Scenario: L2 缺来源被拒
- **WHEN** 提交 L2 事实但不带 `source_session_id`
- **THEN** store MUST 拒绝写入并返回可判别的原因，MUST NOT 落一条无出处的记录

### Requirement: 双幂等键

回合 MUST 按 `(session_id, turn_no)` 唯一；写类工具 MUST 按 `(source_session_id, kind, key)` 去重。重复写入 MUST 返回既有记录，MUST NOT 产生第二行。

#### Scenario: 同回合提交两次
- **WHEN** 同一 `(session_id, turn_no)` 提交两次
- **THEN** `turns` 只有一行，第二次返回既有行

#### Scenario: 同参数重复写
- **WHEN** 同 `(source_session_id, kind, key)` 写两次
- **THEN** 只存在一行，第二次返回同一 `id`

### Requirement: 回合提交原子

一个回合的 `turns`、`facts`、`readings`、画像变更 MUST 在同一事务内提交；任一失败 MUST 整体回滚。

#### Scenario: facts 写失败时回合不落地
- **WHEN** 提交回合时 `facts` 写入失败
- **THEN** 该回合的 `turns` 行 MUST NOT 存在，`readings` 一并回滚

### Requirement: `step_log` 由审计行派生

`turns.step_log` MUST 由 `turn_tool_calls` 的审计行在提交回合时按 `seq` 派生，MUST NOT 由工具各自再写一份。

#### Scenario: 审计与 step_log 一致
- **WHEN** 一个回合产生 4 条工具审计
- **THEN** 提交后 `step_log` 含 4 条且与 `seq` 一一对应

### Requirement: 写失败入 outbox 并告知患者

写类工具遇到数据库异常 MUST 入 `outbox` 并返回 `ok:true, pending:true, outbox_id`；启动时 MUST 重放，超 3 次 MUST 标 `failed`；`failed` 条目 MUST 在下一回合的 `P11.unlanded_writes[]` 中出现（只放 `kind` 与计数）。

#### Scenario: 写失败不阻塞回合
- **WHEN** 写类工具遇到 `db_error`
- **THEN** 返回的信封含 `outbox_id`，回合并未抛错，`outbox` 多一行 `pending`

#### Scenario: 最终失败要纠正
- **WHEN** 同一条 outbox 重放 4 次仍失败
- **THEN** 该行标 `failed`，下一回合的 `P11.unlanded_writes` 非空，模型话术 MUST 包含"上回有一条没记上"的纠正表达

### Requirement: 会话寿命 30 分钟

`sessions` MUST 记录 `started_at` 与 `expires_at = started_at + 30min`。30 分钟内重连 MUST 复用同一会话；超过 `expires_at` 后重启或重连 MUST 置 `closed`，`close_reason=abandoned`，MUST NOT 续期。

#### Scenario: 29 分钟重连复用
- **WHEN** 断开 29 分钟后重连
- **THEN** 复用原 session，回合号从上次继续

#### Scenario: 31 分钟不续
- **WHEN** 打开时距 `started_at` 已 31 分钟
- **THEN** 原 session 置 `closed(abandoned)`，新回合走新 session

### Requirement: 索引覆盖三条热查询

迁移 MUST 为 `turns(session_id, turn_no)` 建唯一索引，为 `outbox(created_at)`、`readings(patient_id, measured_at)`、`turn_tool_calls(turn_id, seq)` 建索引。

#### Scenario: 查询计划走索引
- **WHEN** 对"取最近 6 轮"与"扫描待重放 outbox"执行 `EXPLAIN QUERY PLAN`
- **THEN** 计划 MUST 命中对应索引，MUST NOT 出现全表扫描

### Requirement: 每日回合写耗时可测

验收脚本 MUST 实测每回合写操作的 p50/p99（模拟 14 次写，跑 200 次），并在 p99 超过 10ms 时显式提示启用第二形状（`worker_threads` 持 DB），MUST NOT 静默通过。

#### Scenario: 超阈值有提示
- **WHEN** p99 大于 10ms
- **THEN** 脚本打印"启用第二形状"的提示并以可判别的方式标记该项为不达标
