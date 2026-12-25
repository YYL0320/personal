# turn-orchestration Specification

## Purpose

单回合编排：端点之后一次快照 + 并行本地取数（记忆召回 / 状态回落 / 情绪线索 / 素材候选，汇合后定温度），组装阶段的缓存断点标记，以及回合后的 outbox 写入与打断取消。它只管「一个回合怎么把四路输入拼起来、写在哪一步落」，不管提示词文案、临床口径与模型选型（见 `agent-harness` / `persona` / `affect` / `context-memory`）。v1 不注入生活素材池、不做空闲巩固。

## Requirements

### Requirement: 一次快照与并行取数

端点之后、组装之前，系统 MUST 取一次回合快照，并只读一次：会话记忆、画像、近期回合与转写、状态行、近期情绪项、会话统计、证据台账、未落库计数、滚动摘要。快照 MUST 记录每路的读取次数与失败来源；某一路读失败 MUST 只影响该字段，MUST NOT 中止回合。取数 MUST 并行发起记忆召回、状态回落、情绪线索与素材候选四路；温度 MUST 在四路汇合后由程序定档，MUST NOT 另起一次模型调用。取数总耗时应记入 `timings.prefetch_ms`，本地取数 p95 目标 ≤30ms。

#### Scenario: 每路只读一次
- **WHEN** 一个常规回合完成取数
- **THEN** 快照记的每路读取次数 MUST 全为 1，后续组装 MUST 只用快照字段回读

#### Scenario: 单路失败不阻塞
- **WHEN** 记忆召回或状态读取抛错
- **THEN** 回合 MUST 仍然返回文本，失败来源 MUST 记进快照 `failures` 与该回合 notes

#### Scenario: 不新增模型调用
- **WHEN** 编排取数完成
- **THEN** 本回合模型调用次数 MUST 与未启用并行时相同

### Requirement: 四路来源不混

编排 MUST 记录每路的来源与去向：人设只进组装、记忆只进取数与 `P12`、状态只进取数与 `P14`、情绪只进取数（仅文本线索）、生活素材池 v1 MUST NOT 注入任何槽。素材候选失败或为空 MUST NOT 影响组装。

#### Scenario: 素材不注入
- **WHEN** 一个回合完成组装
- **THEN** `P1`–`P14` 中 MUST NOT 出现生活素材池内容，且编排记录 MUST 标记素材路为未启用

#### Scenario: 来源可核对
- **WHEN** 检查回合的编排记录
- **THEN** MUST 能区分记忆、状态、情绪、人设四路各自的去向，MUST NOT 出现同一路既进取数又进组装而无法区分的情况

### Requirement: 缓存断点标记

`PromptPack` v2 MUST 记录缓存断点：断点 MUST 落在 `P13` 之后，MUST 给出稳定槽与变量槽清单、稳定前缀的 `prefix_hash` 与字符数。供应商未验证显式缓存时 MUST 标 `supported:false`，且 MUST NOT 向请求体新增未验证字段；此时期望退化为「前缀稳定」。`P14` / `P6` / `P10` 的变化 MUST NOT 改变 `prefix_hash`；`P1` / `P2` / `P3` / `P11` / `P12` / `P13` 或工具声明的变化 MUST 改变它。断点 MUST 不进 token 预算。

#### Scenario: 断点后变化不影响前缀
- **WHEN** 同一会话相邻两回合只有状态、历史与时钟变化
- **THEN** 两回合的 `prefix_hash` MUST 相同

#### Scenario: 人设变化打碎前缀
- **WHEN** 人设版本或工具声明变化
- **THEN** `prefix_hash` MUST 改变，且 MUST 记为可接受的代价

### Requirement: 回合后写入走 outbox

回合提交后的人情味记忆、状态写回与温度档 MUST 先落 outbox（持久记录 + 内存队列）再写入；写入失败 MUST 重试，超过 3 次 MUST 记 `write_failed`（落在 outbox 状态），MUST NOT 回滚已提交回合、MUST NOT 改变已发出的回复。handler MUST 幂等：同一 payload 重放 MUST NOT 产生第二条记忆。流程推进与滚动摘要 MAY 保持回合内同步。

#### Scenario: 重放幂等
- **WHEN** 同一回合的写入 payload 被重放一次
- **THEN** 记忆条数 MUST 不变，outbox 条目 MUST 为已落库

#### Scenario: 写失败不影响回复
- **WHEN** 写入 handler 连续失败超过 3 次
- **THEN** 回合 MUST 已提交并返回文本，条目 MUST 标为失败并在下一回合 `P11.unlanded_writes` 可见

### Requirement: 打断取消未提交写入

打断一个回合 MUST 丢弃该回合尚未提交的 outbox 条目；已提交的写入 MUST 保持、且 MUST 幂等，MUST NOT 回滚。被打断的回合 MUST NOT 写原话（`quote`）与感受（`feeling`）记忆。客户端 MUST 能在新按下时通知服务端取消该回合。

#### Scenario: 打断后不写半句话
- **WHEN** 回合在生成中被判定打断
- **THEN** 该回合 MUST NOT 产生 `quote` / `feeling` 记忆条目

#### Scenario: 取消只丢未提交
- **WHEN** 对某回合调用取消
- **THEN** 该回合 `pending` 条目 MUST 变为 0，已 `landed` 条目 MUST 保持
