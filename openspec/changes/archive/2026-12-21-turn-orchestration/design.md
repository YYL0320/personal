# Design

## 0. 范围

落 `M011` §6.10.1–§6.10.7 的 v1 子集：**本地取数并行 + 一次快照 + 缓存断点标记 + 打断取消 + 回合后 outbox**。§6.10.8 的不做项（换 S2S、空闲巩固、素材注入、记忆投毒模型）一条不碰。

四段在代码里的落点：

| 段 | 落点 | v1 做到什么 |
|---|---|---|
| 松手后取数 | 新增 `runtime/orchestrate.mjs` | 一次快照；记忆 / 状态 / 情绪 / 素材候选并行；汇合后定温度；每路失败只记 note |
| 组装 | `runtime/prompt.mjs` + `runtime/loop.mjs` | 顺序不变；新增 `cache_breakpoint` 记录（不改消息结构） |
| 生成 | `runtime/loop.mjs`（不动） | 流式与工具循环语义不变 |
| 输出 | `app/public/patient.js` + `app/server.mjs` | 句队列可清空；新按下即取消；服务端有取消接口 |
| 回合后 | 新增 `runtime/outbox.mjs` + `app/mount.mjs` | 先落 outbox 再写；失败重试 ≤3；打断丢弃未提交条目 |

## 1. 一次快照（`takeTurnSnapshot`）

```js
takeTurnSnapshot({ store, session, sessionRow, turnNo }) -> {
  taken_at, turn_no,
  transcript, recent, profile, sessionMemory, affectRow,
  emotionItems, sessionStats, evidence, unlandedWrites, rollingSummary,
  reads: { transcript: 1, recent: 1, profile: 1, session_memory: 1, affect: 1,
           emotion_items: 1, session_stats: 1, evidence: 1, unlanded_writes: 1, summary: 1 },
  failures: []
}
```

- **每一路只读一次**（`M011` R11）：本轮后续所有消费方只读快照字段，不再回库；`reads` 计数就是 A22 的「同回合只取一次快照」证据。
- 每路单独 try：某一路抛异常 → 该字段置 `null` / 空，`failures` 记来源名，其余照常。
- 快照在状态机推进（`flow_advance`）之后、组装之前取：与今天「先推进步、再组装」的顺序一致。
- 闸门命中的回合不取快照（`M011` §6.10.2：闸门短路时没有组装）。

## 2. 并行取数（`prefetchTurnContext`）

```js
prefetchTurnContext({
  snapshot, patient_text, intent, window, config, now,
  recall: { enabled, semantic, embedder, excludeIds },
  affect_delta: null,
}) -> {
  memory, affect, emotion, warmth,
  lifePool: { injected: false, candidates: [], reason: 'v1_not_injected' },
  routes: { persona: 'assemble', memory: 'prefetch', affect: 'prefetch',
            emotion: 'prefetch', warmth: 'prefetch_join', life_pool: 'skipped' },
  failures: [], took_ms, route_ms: { memory, affect, emotion }
}
```

- **并行**：记忆召回、状态回落、情绪推断、素材候选四路同时发起（`Promise.all`，各包一层 try/catch）。语义召回本身是异步 IO，真并行；纯本地计算靠总预算。
- **汇合后定温度**：`estimateWarmth` 依赖状态上限与情绪底色，只能等状态与情绪汇合；它仍算在取数段（`routes.warmth = 'prefetch_join'`），不新增模型调用。
- **素材候选**：v1 只建候选口子（恒空）与 `injected: false`，不进 `P*`；A21 断言「素材不进组装」。
- **故障隔离**：记忆失败 → `notes: recall_failed`，召回结果为空对象；状态失败 → `baseline` + 记 `affect_unavailable`，温度上限按中间态；情绪失败 → `emotion: null`（缺失不猜）；温度异常 → T1 + `warmth_failed`。任何一路失败都不抛给上层。
- **路由记录**：`routes` 原样进 `context_manifest.orchestration`，用于 A21 的「四路来源不混」。

## 3. 组装顺序与缓存断点

- 消息结构不动（`renderV2Messages` 仍是 prefix → sessionLevel → 历史 → tail），因为现有回放与单测按「最后一条 system 是 tail」断言。
- `buildV2Pack` 新增：

```js
cache_breakpoint: {
  after: 'P13',
  stable_slots: ['P1','P2','P3','P5','P7','P8','P11','P12','P13'],
  variable_slots: ['P14','P6','P10'],
  prefix_hash: sha256(稳定槽渲染内容 + tools 声明).slice(0,32),
  prefix_chars: <int>,
  supported: false,   // MiMo 未验证显式缓存
}
```

- `supported: false` 时**不向请求体加任何字段**，只把断点与 `prefix_hash` 记进 pack 与 manifest：前缀稳定可观测，供应商不支持也不影响语义与预算。
- `prefix_hash` 只覆盖稳定槽；`P14` / `P6` / `P10` 变化不得影响它（A21/A22 断言）。

## 4. 回合后 outbox

`runtime/outbox.mjs`：

```js
createOutbox({ store, now, log, maxAttempts = 3 })
  .register(kind, handler)                 // handler(payload) 必须幂等
  .enqueue({ session_id, turn_no, kind, payload })   // 先落持久记录，再进内存队列
  .flush()                                 // await 一次 drain（幂等、单飞）
  .cancelTurn({ session_id, turn_no })     // 丢弃未提交条目
  .stats()                                 // { queued, landed, failed, dropped }
```

- **先落再写**：`enqueue` 先写 `outbox` 表（`kind` 区分用途），再进内存队列；drain 成功后 `landed`，失败按次重试，超过 3 次记 `failed`（下一回合 `P11.unlanded_writes` 自然可见）。
- **幂等**：`humane_memory` 走 `writeHumaneMemories`（标题键幂等）、`affect_state` 走 `saveAffect`（upsert）、`warmth_tier` 走 `saveSessionMemory`（upsert）。同 payload 重放不产生第二条记忆。
- **不在返回路径上做决策**：drain 的失败只写 outbox 状态与日志，**不改回复文本、不回滚已提交回合**。
- **v1 的等待口径**：本地 SQLite 写入是毫秒级，`runToolLoop` 在回合末 `await flush()`，保证下一回合召回能看到本回合写入；真正后台异步留 v2 与 sleep-time 巩固一起做。这一点按目标态是收窄，写进 `M011` 落地状态。
- **范围**：走 outbox 的是人情味记忆、状态写回、温度档；流程推进（`advanceFlow`）与滚动摘要仍在回合内同步算——它们读的是本回合刚提交的证据，顺序敏感且要立刻影响下一问。

## 5. 打断与取消

- **服务端**：`POST /api/session/turn/cancel`（`session_id`，可选 `turn_no`）→ `mount.cancelTurn` → `outbox.cancelTurn`（删未提交条目）+ 返回 `{dropped}`。已落库的写入保持幂等、不回滚。
- **回合内**：`is_active()` 已存在；`aborted` 回合不进 `humane_memory` 队列（半句话不入库，`M011` §6.10.4），照旧记 `aborted` 与 `aborted_after_commit`。
- **客户端**：新按下（`startListening` / `sendTyped`）时先 `S.abort.abort()`、清空 `ttsChain` 句队列、`stopSpeaking()`、`POST cancel`；`S.lastTurnNo` 记录上一回合，供精确定位。
- **句缓冲**：仍按句切、首句先出音（现状即如此），本期只补「清队列」与「通知服务端」。

## 6. 预算

| 项 | v1 落点 |
|---|---|
| 新增模型调用 | 0（取数全是本地/既有召回） |
| 本地取数 | `timings.prefetch_ms` 记录；验收跑 200 次取 p95 ≤30ms |
| 上下文 | `P1` ≤440、`P14` ≤40、总包 ≤3.4k 不变；`cache_breakpoint` 不进 token |
| 首包 | 不改 TTS 链路与判定口径 |

## 7. 降级与回滚

| 故障 | 行为 |
|---|---|
| 某一路快照读失败 | 该字段空、`snapshot.failures` 记来源，回合继续 |
| 记忆召回失败 | 无记忆继续，`recall_failed` |
| 状态读写失败 | 中间态 + T1，`affect_unavailable` / `affect_write_failed` |
| 温度估档失败 | T1，`warmth_failed` |
| outbox 写失败 | 重试 ≤3、记 `failed`，回复不回滚；`P11.unlanded_writes` 提示 |
| 供应商不支持缓存断点 | `supported:false`，不加请求字段 |
| 回滚 | `HARNESS_TOOL_LOOP=off` 走 legacy：不取快照、不接 outbox；outbox 表与列保留不用 |

## 8. 验收映射

| 断言 | 落点 |
|---|---|
| A21 编排路由 | `routes` 四路来源与 `lifePool.injected === false`；`P12` 只来自召回、`P14` 只来自状态、`P1` 只来自人设；素材不进任何槽 |
| A22 并行取数 | 200 次取数 p95 ≤30ms；`reads` 每路 =1；注入失败的召回 / 状态，回合仍返回文本 |
| A23 打断与取消 | 取消后该回合 `pending` 条目为 0；已提交写入重放幂等（记忆条数不变） |
