# Proposal

## Why

`M005` §5 定了"存什么、谁写、什么时候写"的 12 条存储纪律，代码零行；`data/kb.sqlite` 里没有一行患者数据。harness（`M007`）要接的第一个工具就是写患者数据，而患者库还不存在——所以它必须先开。

同时有三处设计洞必须在建表前定死，晚一步就要动含真实患者数据的库、开第二版迁移：

1. `M005` §3.1 原文写"与 KB 同文件不同表"。知识库是离线批处理产物、只读消费，患者库是每秒写的热数据；两者混一个文件，`VACUUM INTO` 快照、备份、权限、损坏面全绑在一起。
2. `M009` §7.1 自己写着"最终 schema 由另一个变更单定"，同一篇里 `evidence_ledger` 一处是表、一处是 `session_memory` 的 JSON 列；`context_manifest` 没有字段表。照这样建，schema 冻在自相矛盾的形状上。
3. `M007` 的 D6/D9/D11 依赖 `turn_tool_calls` 与 `turns.trace_id`/`usage_json`，C1 首迁漏了这三处，等于第一行工具代码落地时审计表不存在。

## What Changes

- **患者库独立成 `data/patient.sqlite`**，与 `data/kb.sqlite` 分文件；对 KB 只读，不写它任何表（`ADR 0005`）。
- **新增 `runtime/db.mjs`**：打开、迁移、`schema_version`、迁移前拷贝（WAL checkpoint）+ `VACUUM INTO` 快照。迁移 SQL 作常量数组内联，不引迁移框架。
- **首次迁移 13 张表**：`patient` / `conditions` / `profile_items` / `facts` / `sessions` / `turns`（含 `trace_id`、`usage_json`）/ `readings` / `outbox` / `turn_tool_calls` / `schema_version` + 三张记忆表的最小列（`session_memory` 8 列含 `tool_ledger_json`、`evidence_ledger` 为独立表、`context_manifest`）。
- **新增 `runtime/store.mjs`**：患者表的唯一写者；工具层不写 SQL。门控、幂等、outbox、会话寿命都在这里，不在各工具里各写一套。
- **写入门控进 store**：L0 只能落 `pending_confirm`（不带 `value`）；L1 的 `confidence` 由 store 按 `source_type` 赋值并在信封回带（模型不自评分数）；L2 必带 `source_session_id`。
- **幂等**：`turns` 按 `(session_id, turn_no)` 唯一；写类工具按 `(source_session_id, kind, key)` 去重；`step_log` 由审计行在 `flow_commit_turn` 内派生，不双写。
- **outbox**：写失败入队、启动重放、超 3 次标 `failed`，并在下一个回合的 `P11.unlanded_writes` 里告知患者（`M007` 决策 8 的必要配套）。
- **30 分钟语义落列**：`expires_at`；重启时发现超时 → `closed(abandoned)`。
- **新增 `tools/patient-store-acceptance.mjs`**：迁移幂等、快照可打开、门控、幂等、outbox、寿命、索引计划、每回合写 p99 八项验收。

**明确不在本变更内**：

- C3 的写入侧（记忆四表 `memory_items`/`memory_events`/`memory_links`/`memory_audit` 由 C3 新建；本变更只建三张最小表并定死口径"C3 只许加列"）。
- harness 的工具实现与循环（`agent-harness`）。
- 患者数据合规留存期（设计方案未定）。
- 跨库 JOIN、迁移工具链、多患者并发。

## Capabilities

### New Capabilities

- `patient-store`: 患者数据从哪来、写到哪、谁能写、重复写怎么办、写失败怎么补、会话什么时候算结束。覆盖独立库文件、迁移与快照、唯一写者、三层写入门控、双幂等键、outbox 与未落库告知、30 分钟会话寿命、审计行与 `step_log` 派生、记忆三表最小列与"只加列"规则。

### Modified Capabilities

（无。`knowledge-ingestion` / `knowledge-retrieval` 的行为不变，本变更对 `data/kb.sqlite` 只读。）

## Impact

**新增代码**

- `runtime/db.mjs`、`runtime/store.mjs`、`tools/patient-store-acceptance.mjs`，测试在 `runtime/test/`。
- 新增数据文件 `data/patient.sqlite`（首次运行创建，不入库）。

**依赖与配置**

- 零 npm 依赖；`node:sqlite` 的 `DatabaseSync` / `VACUUM INTO` 已实测可用（Node 26.13.1）。
- 新增环境变量 `PATIENT_DB_PATH`（默认 `data/patient.sqlite`）。

**对外契约**

- 对 harness：只经 `runtime/store.mjs` 的进程内方法，签名见 `M005` §5 与 `M009` §7.4；不暴露 SQL。
- 对 KB：不 import `kb/db.mjs`，不写任何表。

**风险**

- 同步 SQLite 与音频同事件循环（`M007` 审查 §4.2）：每回合 10–14 次写，量化未知。验收加"每回合写 p99"实测；若 p99 > 10ms 或出现播放抖动，启用第二形状（`worker_threads` 持 DB）。
- 迁移不可回退：只保证迁移前快照可打开、失败不半迁移，不做降级迁移。
