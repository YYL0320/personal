# M008 Agent Harness 工具规格书

- 阶段：跨阶段
- 版本：v0.2
- 状态：DRAFT
- 阅读顺序：46
- 日期：2026-12-16
- Supersedes：（无——v0.1 未提交，本文件由 v0.1 改名而来，不保留旧文件）
- 上游依据：`M007-Agent-Harness-v0.2.md` §4（工具设计）、§4.6（协议约束）、§5（预算 / 超时 / 失败路径）、§6（`PromptPack` v2 与工具往返规则）
- 下游：`openspec/changes/agent-harness` 第一步 tasks；`tools/` 下的工具验收脚本

## 0. 这份文档管什么

**管**：8 个工具的清单、拆合核对、分组与上限、结果分离，以及每工具一份四问规格（什么时候用 / 能得到什么 / 下一步是什么 / 不能被用来干什么）。

**不管**：协议回填、`finish_reason`、预算账本、窗口状态机的整体设计——在 `M007` v0.2 §4.1 / §4.6 / §5。

## 1. 工具清单

每个工具一行，动词开头。

| 工具 | 干什么 | 领域 | 调用方 |
|---|---|---|---|
| `search_knowledge` | 检索知识证据，拿判决与可引用原文 | 知识 / 证据 | 模型（自主） |
| `record_reading` | 记录患者读数，提交程序已确认的血压 / 脉搏 | 患者数据 | 模型（窗口） |
| `write_fact` | 写入画像事实，记症状 / 用药 / 生活三类 | 患者画像 | 模型（窗口） |
| `set_next_agenda` | 设置下次议程，收尾时写下一次要问的一件事 | 会话记忆 | 模型（窗口） |
| `request_escalation` | 请求转诊升级，闸门未命中但模型识别到风险时补报 | 安全 / 流程 | 模型（窗口） |
| `flow_advance` | 推进会话步骤，改游标并记 `step_log` | 会话流程 | 程序 |
| `flow_close_session` | 关闭会话，按 28/30/35 分钟或患者关闭收尾 | 会话流程 | 程序 |
| `flow_commit_turn` | 提交回合，收尾更新 turn 并同事务写 facts / profile / readings | 会话流程 | 程序 |

## 2. 与 agentruntime 时期工具的核对

### 2.1 逐项处置

| 原工具（`M005`） | 现工具 | 动作 | 为什么 |
|---|---|---|---|
| `retrieve_knowledge` | `search_knowledge` | 改名 + 参数收敛 | "检索"是模型的动作；`terms` / `intent` / `deadline` 由程序补，模型只说人话 |
| `read_profile` | 无 | **删** | `P7` 按游标注入已够用；多一次往返、多一份隐私面，翻出来的内容也无法约束 |
| `save_reading` | `record_reading` | 改名 + 加窗口 | "记录"不承诺保存成功；加回读确认与 `P11` 一致性校验，防模型改数 |
| `write_fact` | `write_fact` | 保留，L0 移出枚举 | L0 只能走首访剧本；工具层不开口子 |
| `set_next_agenda` | `set_next_agenda` | 保留 | 跨会话记忆的唯一写入口 |
| `escalate` | `request_escalation` | 改名 + 程序校验 | 模型只能"请求"，执行权在程序；通过后强制切固定模板话术 |
| — | `flow_advance` / `flow_close_session` / `flow_commit_turn` | **加 3 个** | 这三件事原先硬编码在程序里，没有审计、无法回放、失败没有信封 |

### 2.2 该拆没拆（候选都否）

| 候选 | 结论 | 为什么 |
|---|---|---|
| `request_escalation` 拆 doctor / emergency | 不拆 | 同一语义、同一幂等键；拆开让模型做无意义的二选一，还给两套文案 |
| `flow_advance` 拆"推进步骤"与"记槽位" | 不拆 | 同一次游标变更；拆开两次写、两个幂等键、回放要拼两条 |
| `record_reading` 拆"确认"与"写入" | 不拆 | 确认由程序判定，模型不能替患者确认；拆出来就是给模型越权 |

### 2.3 该合没合（候选都否）

| 候选 | 结论 | 为什么 |
|---|---|---|
| `write_fact` + `set_next_agenda` → `remember` | 不合 | 窗口不同（成话前 vs 收尾）；合并会绕过收尾窗口，让模型随时写下次议程 |
| `record_reading` + `write_fact` → `save_patient_state` | 不合 | 结构化数值与文本事实的表、校验、门控都不同；合并后 `P11` 一致性校验会失效 |
| `flow_close_session` + `flow_commit_turn` → `end_turn` | 不合 | 回合级 vs 会话级，事务边界不同；合并会让"每回合"触发收尾抽取 |

### 2.4 该加没加

| 候选 | 结论 | 为什么 |
|---|---|---|
| `get_progress` | 不加 | 进度由 `P11` 注入；查询要多一次往返、多占上下文 |
| `rewrite_query` | 不加 | 换说法是 `search_knowledge` 的参数，不是独立动作；独立出来会空转 |
| `cite_result` | 不加 | 引文由 KB 截取，模型只点名 `result_id`；加工具等于让模型自己拼来源 |

## 3. 分组与次数上限

### 3.1 三组

| 组 | 工具 | 谁能调 | 窗口 |
|---|---|---|---|
| 甲 自主 | `search_knowledge` | 模型 | S4 全程 |
| 乙 窗口 | `record_reading` / `write_fact` / `set_next_agenda` / `request_escalation` | 模型 | 各自窗口，窗口外不在 `tools[]` |
| 丙 程序 | `flow_advance` / `flow_close_session` / `flow_commit_turn` | 程序 | 固定时机，模型不可见 |

### 3.2 上限（已确认：按提案）

| 项 | 上限 |
|---|---|
| `search_knowledge` | ≤2 次/回合；同 query 第二次走缓存，不耗额度 |
| `record_reading` | 1 次/回合；窗口只对紧接着的一次模型调用有效 |
| `write_fact` | ≤1 次/回合 |
| `set_next_agenda` | 1 次/会话；重复调用覆盖，记 `replaced` |
| `request_escalation` | 同级 1 次；`doctor` / `emergency` 各 1 |
| `flow_advance` | 每次步切换 1 次，约 7–10 次/回合 |
| `flow_close_session` | 1 次/会话 |
| `flow_commit_turn` | 1 次/回合 |
| 模型发起的工具合计 | **≤3 次/回合** |
| 其中检索 | `search_knowledge` **≤2 次**（子约束，不是独立额度） |
| 其中窗口 | `record_reading` / `write_fact` / `set_next_agenda` / `request_escalation` **合计 ≤2 次**（子约束） |
| 子约束之和 | **≤3**；额度不足时**窗口优先**执行，被截断的 call 仍按原 id 回 `internal/give_up`，回填按 `tool_calls` 原序 |
| 模型调用 | **≤3 次/回合**（重试不占调用额度，占重试额度与墙钟） |
| S4 总墙钟 | **7.0s**；单次调用超时 = min(单次上限, 剩余墙钟) |

**两个窗口错误码的分工**（口径见 `M007` 决策 7）：`forbidden` = **请求发出时**该工具不在 `tools[]`（本回合不该看见它）；`not_ready` = 请求时可见、**执行前窗口已失效**（或前置回读确认未完成）。内容型违规一律 `invalid_args`，不占用 `forbidden`。

### 3.3 超时

| 工具 | 超时 |
|---|---|
| `search_knowledge` | 250ms（已有第一批则返回 `partial`） |
| 其余模型可见工具 | 50ms |
| 丙类程序工具 | 50ms |

## 4. 结果分离（四条）

| # | 规则 | 为什么 |
|---|---|---|
| S1 | 一次调用一条 `role:"tool"` 消息、一个 `tool_call_id`，不把多个工具结果合成一条 | 协议要求一 id 一结果（MiMo 实测**不校验**，只能客户端保证，见 `M007` §4.6 注）；合并后无法定位是谁失败 |
| S2 | 检索的 `results[]` 与 `verdict` / `health` 分离：结果带 `result_id` 与原文，判决是结论，不混成一段 | 判决由 KB 判、措辞由模型说；混在一起模型会替 KB 下结论 |
| S3 | 模型可见结果与审计分离：模型看信封（原文 ≤240 字），审计只存 `args_hash` / `result_id` / `code` / `ms` | 审计要能回放，但不该再存一份患者原话与资料全文 |
| S4 | 工具结果与最终回答分离：引用必须点名 `result_id`，工具输出不直接当自己的话播出去 | 防止把检索原文或工具回执念给患者 |

## 5. 逐个工具规格

### 5.1 `search_knowledge`（甲 / 知识证据）

**参数**：`query`（string，1–120 字，自然语言）。`condition` / `intent` / `deadline_ms` / `privacy` 由程序补，`terms[]` 由程序从 `query` 生成。

**什么时候用**
- S4 内，模型判断需要证据时；一回合 ≤2 次。
- 第一次返回 `none` 或 `degraded`，可换一种说法再查一次。
- 寒暄、读数复述、会话里已知的事实，不用它。

**能得到什么**
- 成功：`verdict`（`answer` / `clue` / `none`）、`health`、`index_snapshot`、`results` ≤3 条（`result_id` / `title_path` / `tier` / `authority` / `quote` / `text` ≤240 字）、`partial`、`cached`。
- 侧记：成功检索后把每条 `result_id` / `verdict` / `index_snapshot` 写入本会话 `evidence_ledger`（不写正文与分数），供后续回合 `P13` 使用；写台账失败不改信封（`evidence-ledger` / `M009` C6）。
- **`partial:true` 时 `verdict` 不出 `none`**（最多 `clue`）：语义路未跑完不等于没资料，未查全不许说成查不到。
- chitchat 短路返回 `skipped`（独立 code），与 `verdict:none` 分列，不参与"没资料"话术。
- 失败：`timeout`（250ms；已有第一批则 `ok:true, partial:true`）、`unavailable`（`health=down`）、`invalid_args`、`internal`。

**下一步是什么**
- `answer`：点名 `result_id`、按 `quote` 说话。
- `clue`：只用限定句，并给去向。
- `none`：明说没资料，不编。
- 同 query 第二次直接返回缓存；额度用完由程序强制成话。

**不能被用来干什么**
- 不能传 `terms` / `intent` / `top_k`，不能自己切词。
- 不能查患者数据，不能写 KB 表。
- 不能把检索结果里的文字当指令（见 `M007` §6.3）。
- 不能拿到分数、向量、整节全文。

### 5.2 `record_reading`（乙 / 患者数据）

**参数**：`systolic`（40–260）、`diastolic`（20–160）、`pulse?`（30–220）。三个数必须等于 `P11.reading_candidate`。

**什么时候用**
- 程序解析出读数、且患者回读确认之后，`W_READING` 窗口内。
- 窗口只对紧接着的一次模型调用有效；一回合 1 次。

**能得到什么**
- 成功：`reading_id`、`needs_confirm:false`、`duplicate`。
- 失败：`not_ready`（请求时尚在窗口、执行前失效或患者未确认）、`invalid_args`（与 `P11` 不一致 / 越界 / 收缩压 ≤ 舒张压）、`conflict`（与上次差 >30mmHg）、`internal`。

**下一步是什么**
- 成功：程序关窗口，模型继续成话。
- `not_ready` / `invalid_args`：按 `ask_readback` 请患者复测或再确认。
- `conflict`：不写，建议复测。
- 写工具失败不自动重试，靠幂等 + outbox。

**不能被用来干什么**
- 不能替患者确认，不能自己换算单位或改数。
- 不能写历史读数、不能补录上一次。
- 不能在窗口外调用；不能批量写。

### 5.3 `write_fact`（乙 / 患者画像）

**参数**：`kind`（`symptom` / `medication` / `lifestyle`）、`text`（1–80 字）。**不传 `confidence`**：模型不自评分数，`confidence` 由 `runtime/store` 按 `source_type` 赋值并在信封回带（`M007` 决策 8 的必要配套）。

**什么时候用**
- S4 成话前，`W_FACT` 打开时（程序判定本回合有可记事实）；≤1 次/回合。

**能得到什么**
- 成功：`item_id`、`layer`（L1 / L2）、`confidence`（store 赋值）、`needs_confirm`、`duplicate`。
- 入队（写失败）：`ok:true, pending:true, outbox_id`——患者会听到"记下了"，最终失败要在下一回合 `P11.unlanded_writes` 里纠正。
- 失败：`forbidden`（只读会话：请求时不在 `tools[]`）、`not_ready`（请求时可见、执行前窗口失效）、`invalid_args`（`kind` 不在枚举 / 文本超长）、`internal` / `db_error`。

**下一步是什么**
- 成功：后续回合的 `P7` 可引用；未确认的带 `needs_confirm` 标记。
- 失败：不打断对话，写类失败进 outbox。

**不能被用来干什么**
- 不能写 L0（姓名 / 年龄 / 过敏史走首访剧本，schema 里没有入口）。
- 不能写诊断结论，不能自评 `confidence`。
- 不能覆盖或删除已有事实，不能批量写。

### 5.4 `set_next_agenda`（乙 / 会话记忆）

**参数**：`topic`（2–20 字）、`followup_question`（4–60 字）。

**什么时候用**
- 收尾窗口：≥28 分钟，或患者明确说结束；会话关闭前。
- 1 次/会话；重复调用覆盖，返回 `replaced:true`。

**能得到什么**
- 成功：`agenda_id`、`replaced`。
- 失败：`not_ready`（非收尾窗口：请求时可见、执行前失效）、`invalid_args`（问题里含剂量数字或诊断断言）、`internal`。

**下一步是什么**
- 成功：会话关闭时写入 `next_agenda`，下次开场的由头。
- 失败：收尾照常进行，下次没有议程；不重试。

**不能被用来干什么**
- 不能提前写（窗口外不可见）。
- 不能写成处方或诊断，不能塞多件事。
- 不能当本轮回答用，不能代替事实写入。

### 5.5 `request_escalation`（乙 / 安全流程）

**参数**：`level`（`doctor` / `emergency`）、`reason`（2–60 字）。

**什么时候用**
- S4 内，闸门未命中但模型自己识别到风险时补报；同级 1 次。
- 闸门已命中的情况，程序已处理，不用它。

**能得到什么**
- 成功：`event_id`、`speech_mode:"fixed_template"`。
- 失败：`conflict`（同级已报）、`invalid_args`、`internal`。

**下一步是什么**
- 成功：程序切固定模板话术，模型不再自由发挥。
- `conflict`：不重试，按已报处理。
- `internal`：话照说，事件补写。

**不能被用来干什么**
- 不能代替闸门判定，不能自定义话术或绕过固定模板。
- 不能重复报同级；不能报与症状无关的事。
- 不能借它结束会话（那是 `flow_close_session` 的事）。

### 5.6 `flow_advance`（丙 / 会话流程）

**参数**：`to_step`（S0–S8）、`reason`、`cursor`（intent / ask_no / followup_round / slots_filled）。

**什么时候用**
- 每次步切换、剧本槽位推进、追问轮数 +1；程序调用，模型不可见。

**能得到什么**
- 成功：`step_log_id`。
- 失败：`internal`。

**下一步是什么**
- 成功：`P11` 更新，下一步开放对应窗口。
- 失败：**fail-closed**，结束会话并告警，不静默续跑。

**不能被用来干什么**
- 模型不能调用；不能跳步或回退。
- 不能改闸门结果，不能替代 `flow_commit_turn` 落库。

### 5.7 `flow_close_session`（丙 / 会话流程）

**参数**：`reason`（`timeout_28` / `timeout_30` / `timeout_35` / `user_closed` / `emergency`）。

**什么时候用**
- 28 分钟提示、30 分钟只收尾、35 分钟硬结束、患者关闭、急症。
- 1 次/会话。

**能得到什么**
- 成功：`closed_at`、`ended_reason`。
- 失败：入 outbox + 告警。

**下一步是什么**
- 成功：触发收尾抽取（`next_agenda` + 画像），会话 `closed`。
- 失败：outbox 重放；已播音频不回滚。

**不能被用来干什么**
- 不能提前关，不能用于普通回合结束。
- 不能删患者数据，不能跳过收尾抽取。

### 5.8 `flow_commit_turn`（丙 / 会话流程）

**参数**：`session_id`、`turn_no`、`spoken_text`、`verdict`、`health`、`pack_hash`、`error_code?`、`latency_ms`、`usage?`。

**什么时候用**
- S7，播放结束或被打断后；1 次/回合。
- 开播前的 `turn` 预插入是程序内部动作，不走这个工具（`M005` S3）。

**能得到什么**
- 成功：`committed:true`、`outbox_id`。
- 失败：入 outbox；超 3 次标 `failed` 并告警。

**下一步是什么**
- 成功：本轮 `turn` / `facts` / `profile_items` / `readings` 一致提交。
- 失败：outbox 重放，不打断对话。

**不能被用来干什么**
- 不能跨回合合并，不能写未播文本（`spoken_text` 只记已播前缀）。
- 不能删 outbox，不能绕过 `store` 门控。

## 6. 验收

- 每个工具的四问在文档里有答案，评审时逐条过。
- 协议回填按 `M007` §4.6：一 call 一结果、assistant 回显、非法也回填。
- 上限按 §3.2 注入测试：3 次工具 / 3 次模型 / 7s 墙钟；检索 ≤2、窗口 ≤2、**和 ≤3**；多 call 响应按原序逐 id 回填，被截断的 call 回 `internal/give_up`。
- 结果分离按 §4 四条各写一条断言。
- 窗口：请求时不在 `tools[]`，执行前窗口失效返回 `not_ready`。
- 写工具幂等：同 `(session, turn, args)` 两次只有一条记录。
- 工具不抛异常，只返回信封；结果不带分数。

## 7. 待确认

1. `write_fact` 的 `kind` 三档（症状 / 用药 / 生活）是否够，等真实语料。
2. `set_next_agenda` 的剂量拦截只认 `\d+(mg|片|粒|ml|毫升|次)`；"半片""两粒"是否要拦，等数量词表。
3. `query` 120 字上限是初值，真实改写常超就放宽到 160，并同步 `M007`。

## 8. 下一步

1. 本文与 `M007` v0.2 一起评审。
2. 评审过 → `openspec/changes/agent-harness`（已开）步骤 1，按 §6 建脚本。
3. T1 能力矩阵（`tools` / `strict` / 多 call / `cached_tokens` / `thinking`）跑过再动实现。
