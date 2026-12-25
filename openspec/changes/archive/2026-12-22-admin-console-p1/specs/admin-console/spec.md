# Delta: admin-console（P1 读优先控制台）

## ADDED Requirements

### Requirement: 只读数据端点与统一信封

已登录的 `/admin/api/*` MUST 提供 `M012` §12.3 的只读端点。成功响应 MUST 为 `{ok:true,data,total,page,per_page,generated_at}`；失败 MUST 为 `{ok:false,error,code,request_id}`。分页 MUST 从 1 开始、默认 25、上限 200；排序 MUST 只接受每个资源的白名单字段，其余 MUST 返回 400 `invalid_sort`。所有响应 MUST `Cache-Control: no-store`。

#### Scenario: 分页与排序
- **WHEN** 请求 `/admin/api/sessions?page=2&per_page=50&sort=started_at&order=desc`
- **THEN** MUST 返回 `{ok:true,data,total,page:2,per_page:50}`
- **WHEN** 请求 `sort=transcript_json`
- **THEN** MUST 返回 400 `invalid_sort`

### Requirement: 仪表盘口径

仪表盘每张卡 MUST 带时间窗、分母与来源；窗内没有数据 MUST 返回 `empty` 并附窗口，MUST NOT 用 0ms / 0% 冒充指标。患者库未建 MUST 返回 `not_ready`；知识库未起 MUST 返回 `not_ready`；评测索引不存在 MUST 返回 `not_implemented`。每张卡 MUST 独立请求，一张失败 MUST NOT 影响其他卡。

#### Scenario: 空窗口
- **WHEN** 7 天窗口内没有回合
- **THEN** 延迟卡 MUST 返回 `empty`，MUST NOT 返回 p50=0

#### Scenario: 库未建
- **WHEN** 患者库文件不存在时请求仪表盘会话卡
- **THEN** MUST 返回 `not_ready` 与修复提示

### Requirement: 患者与会话只读视图

患者列表 MUST 给 `patient_id`、称呼、出生年、病种、最近会话、聊过次数、待确认数、未闭环数；患者详情 MUST 按概况 / 病种 / 画像 / 读数 / 事实 / 记忆 / 会话 / 未闭环分块，且 MUST 只读。会话列表 MUST NOT 返回患者原话；患者原话 MUST 只在会话详情「对话」tab 返回。会话详情 MUST 可查回合、工具往返、检索摘要、上下文清单、证据台账与 outbox。回放 MUST 在 `HARNESS_DEV=1` 且本机时可用，否则 MUST 返回 `not_implemented` 或 `conflict` 并说明。

#### Scenario: 列表不含原话
- **WHEN** 请求 `/admin/api/sessions`
- **THEN** 响应 MUST NOT 含 `transcript_json` 或 `spoken_text`

#### Scenario: 回合与证据可查
- **WHEN** 请求 `/admin/api/sessions/:id?tab=turns` 与 `?tab=evidence`
- **THEN** MUST 返回该会话的回合列表与证据台账（只含 id 与判决）

### Requirement: 记忆治理只读

`GET /admin/api/memory?patient_id=&history=` MUST 复用 `runtime/memory.mjs` 的 `memoryView`，返回画像 / 长期记忆 / 情节 / 审计与计数；缺 `patient_id` MUST 400 `invalid_args`。P1 MUST NOT 提供删除入口（P2），删除端点 MUST 返回 501 `not_implemented`。

#### Scenario: 读取口径一致
- **WHEN** 同一患者分别请求 `/api/memory` 与 `/admin/api/memory`
- **THEN** `profile` / `memory` / `events` / `audit` 的条数 MUST 一致

### Requirement: 资料中心只读七 tab

资料中心 MUST 在一个一级页面提供七个 tab：文档、来源、版本与索引代、摄入作业、检索轨迹、引用记录、检索调试。每个 tab MUST 有独立状态，`not_ready` / `empty` / `not_implemented` MUST 分开显示。来源 MUST 合并 `local_file` / `url` / `anysearch` 三种 `kind`；`data/url-sources.json` 不存在 MUST 返回 `not_ready`，MUST NOT 返回 0 条。`sources/verify` MUST 重算 sha256 并只显示一致 / 不一致，不写回。URL/anysearch 确认动作与全部写动作 MUST 返回 501 `not_implemented` 并带 `change`。

#### Scenario: 登记文件缺失
- **WHEN** `data/url-sources.json` 不存在时请求 `/admin/api/library/sources`
- **THEN** 响应 MUST 标 `not_ready`，MUST NOT 显示 0 条候选

#### Scenario: 确认动作
- **WHEN** POST `/admin/api/library/sources/confirm`
- **THEN** MUST 返回 501 `not_implemented`，MUST NOT 写任何文件

### Requirement: 审计、健康与设置只读

审计 MUST 分源查询：`memory_audit`、`kb.status_log`、`sessions.ended_reason`、`outbox`；`admin_audit` 在 P1 不存在，`source=admin` MUST 返回 `not_implemented` 并带 `change: admin-console-p2`。审计响应 MUST NOT 含患者原话、材料正文、口令、Cookie 或密钥。健康 MUST 给九类卡片，每类带 `status` 与 `evidence`；拿不到证据 MUST 返回 `unknown`，MUST NOT 返回 `ok`。设置 MUST 只读，密钥 MUST 只报存在性。

#### Scenario: 审计不含内容
- **WHEN** 请求 `/admin/api/audit?source=memory`
- **THEN** 响应 MUST NOT 含患者原话文本

#### Scenario: 健康拿不到证据
- **WHEN** `data/retrieval-health.json` 不存在或超过 24 小时
- **THEN** 检索卡 MUST 为 `unknown`，MUST 附原因

### Requirement: 单写者与不造数据

`app/admin/*` MUST NOT 使用数据库句柄、MUST NOT 出现写 SQL；读 MUST 经 `runtime/admin.mjs` / `kb/admin.mjs`。任一页面拿不到数据 MUST 显示 `not_ready` / `unknown` / `not_implemented`，MUST NOT 用 0 或样例数据填充。P1 MUST NOT 新增表、MUST NOT 修改现有列语义。

#### Scenario: 不新增写入口
- **WHEN** 检查 `app/admin/*.mjs`
- **THEN** MUST 不含 `DatabaseSync`、`INSERT`、`UPDATE`、`DELETE`
