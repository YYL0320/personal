# patient-app Specification

## Purpose
定义患者端应用如何把一个「坐下来聊」的会话挂到 agent harness 上：会话打开与续接、开场白、回合接口、收尾与过期、打断，保证刷新页面不等于失忆。

## Requirements

### Requirement: 患者端会话打开与续接

应用 SHALL 以 `patient_id` 为键打开或续接一个 30 分钟对话单元；30 分钟内重复打开 MUST 复用同一 `session_id`，超过 30 分钟 MUST 新开单元且不续期。

#### Scenario: 刷新后仍是同一会话
- **WHEN** 患者在同一浏览器 30 分钟内刷新 `patient.html`
- **THEN** 应用返回的 `session_id` 与刷新前相同，`resumed=true`，且最近回合仍在数据库里

#### Scenario: 超过 30 分钟开新单元
- **WHEN** 距上一次活动超过 30 分钟再次打开
- **THEN** 旧会话状态为 `closed`，应用返回新的 `session_id` 且 `resumed=false`

### Requirement: 开场白带记忆

应用 SHALL 在打开会话时给出一句开场白：续接时必须重述上一轮医生说过的话；新单元优先使用上一单元留下的 `next_agenda`；两者都没有时返回空，由前端用默认问候。

#### Scenario: 续接重述上一句
- **WHEN** 会话内已有已提交回合且 30 分钟内重新打开
- **THEN** 开场白等于最近一回合的 `spoken_text`

#### Scenario: 新单元沿用议程
- **WHEN** 上一单元关闭时留下了 `next_agenda`
- **THEN** 新单元开场白包含该议程，不出现模板寒暄

### Requirement: 回合走 harness 并进入持久上下文

患者每一次发言 SHALL 通过服务端会话回合接口交给 `runHarnessTurn`；该回合 MUST 先落 `turn` 行、在一事务内提交 `spoken_text` 与工具审计，且后续回合的上下文 MUST 包含最近 6 轮患者原话与医生回复。回合响应 MUST 带本回合的 `warmth_tier`（0–4；闸门短路为 0），供患者端 TTS 使用；同一回合内该档位 MUST 固定。

#### Scenario: 第二轮能看到第一轮
- **WHEN** 患者先说明一个事实，再在下一轮追问
- **THEN** 第二次模型请求的消息序列里同时包含第一轮的患者原话与医生回复

#### Scenario: 回合落库
- **WHEN** 任一回合完成
- **THEN** `turns` 表存在该 `(session_id, turn_no)` 行且 `committed_at` 非空

#### Scenario: 档位随响应返回
- **WHEN** 一个常规随访回合完成
- **THEN** 响应体 MUST 含 `warmth_tier`，且该回合所有 TTS 请求 MUST 使用同一档位

### Requirement: 28/30 分钟收尾

会话满 28 分钟后的回合 SHALL 使用收尾窗口（`set_next_agenda` 可见）；满 30 分钟时 MUST 允许当前回合说完，随后关闭会话并在响应里标记结束。

#### Scenario: 28 分钟出现议程工具
- **WHEN** 会话已进行 28 分钟以上但不足 30 分钟
- **THEN** 本回合模型可见的工具包含 `set_next_agenda`

#### Scenario: 30 分钟关闭
- **WHEN** 回合开始时会话已满 30 分钟
- **THEN** 响应 `ended=true`，会话状态变为 `closed`

### Requirement: 打断不出话

客户端中止请求时，该回合 SHALL 标记为 `aborted`，MUST NOT 输出任何文本或写入 `spoken_text`；已提交的写工具结果不回滚。

#### Scenario: 请求中止
- **WHEN** 患者在她生成回复期间打断并中止 HTTP 请求
- **THEN** 回合结果 `aborted=true`、`text` 为空，进程不崩

### Requirement: 记忆可见与删除页面

应用 SHALL 提供本机的记忆治理页面与只读接口：按 `patient_id` 列出画像条目、长期记忆条目、情节时间线与该患者的删除审计，并允许按条目删除。页面 MUST 在删除前让操作者确认，MUST 在删除后刷新列表；MUST NOT 新增登录、导出或对外暴露的端口。

#### Scenario: 患者查看系统里存了什么

- **WHEN** 打开 `/memory.html` 并加载 `patient_id=p_default`
- **THEN** 页面分别列出画像、记忆、情节与删除审计，数量与 `GET /api/memory` 的 `counts` 一致

#### Scenario: 删除一条记忆

- **WHEN** 勾选一条记忆并确认删除
- **THEN** 该条不再出现在列表与召回里，删除审计新增一条记录

#### Scenario: 缺患者 id

- **WHEN** 请求 `GET /api/memory` 不带 `patient_id`
- **THEN** 返回 400，不返回任何患者数据

### Requirement: TTS 语气只由档位决定

患者端 SHALL 只向 `/api/tts` 传 `text` 与 `warmth_tier`，MUST NOT 传自由文本语气指令。服务端 MUST 按人设元数据的 `warmth.tN.voice_instruct` 取语气；收到 `instruct` 字段 MUST 返回 400 且不调用上游；档位缺失、非整数或越界 MUST 回内置 T1；日志 MUST 只记档位，不记患者内容。

#### Scenario: 拒收自由文本
- **WHEN** 客户端向 `/api/tts` 传 `instruct`
- **THEN** 服务 MUST 返回 400，且 MUST NOT 调用上游 TTS

#### Scenario: 缺档回 T1
- **WHEN** 请求体没有 `warmth_tier`
- **THEN** 服务 MUST 用 T1 的 `voice_instruct`，请求照常成功

### Requirement: 打断清队列与服务端取消

患者端 MUST 在新按下（按住说话或发送打字）时：中止在途回合请求、清空尚未开播的句子队列、停止当前播报，并调用 `POST /api/session/turn/cancel` 通知服务端取消该回合。请求体 MUST 至少带 `session_id`，可选 `turn_no`。服务端 MUST 返回被丢弃的未提交条目数，MUST NOT 回滚已提交的写入。回合响应 MUST 带 `turn_no`，供客户端下一次取消定位。

#### Scenario: 说话中途按一下
- **WHEN** 她正在播报时患者按下按钮
- **THEN** 声音 MUST 立即停止，队列中未播的句子 MUST 不再出声，服务端 MUST 收到取消请求

#### Scenario: 取消响应
- **WHEN** 服务端收到取消请求
- **THEN** MUST 返回 200 与 `{ dropped }`，MUST NOT 报错即使该回合已无待写条目
