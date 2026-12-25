# Spec Delta

## ADDED Requirements

### Requirement: 打断清队列与服务端取消

患者端 MUST 在新按下（按住说话或发送打字）时：中止在途回合请求、清空尚未开播的句子队列、停止当前播报，并调用 `POST /api/session/turn/cancel` 通知服务端取消该回合。请求体 MUST 至少带 `session_id`，可选 `turn_no`。服务端 MUST 返回被丢弃的未提交条目数，MUST NOT 回滚已提交的写入。回合响应 MUST 带 `turn_no`，供客户端下一次取消定位。

#### Scenario: 说话中途按一下
- **WHEN** 她正在播报时患者按下按钮
- **THEN** 声音 MUST 立即停止，队列中未播的句子 MUST 不再出声，服务端 MUST 收到取消请求

#### Scenario: 取消响应
- **WHEN** 服务端收到取消请求
- **THEN** MUST 返回 200 与 `{ dropped }`，MUST NOT 报错即使该回合已无待写条目
