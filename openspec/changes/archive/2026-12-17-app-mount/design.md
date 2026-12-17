# Design

## Context

- `runtime/` 已有完整的 patient-store（`store.mjs` / `db.mjs`）与 harness（`loop.mjs` / `tools.mjs` / `prompt.mjs` / `transport.mjs` / `retrieval.mjs`），验收脚本 `tools/acceptance.mjs step3` 已跑过假模型回合。
- `app/server.mjs` 目前只有三件事：MiMo 代理（`/api/asr` `/api/chat` `/api/tts`）、知识库运维接口、harness 调试台（`/api/harness/*`，只读 + 重放）。患者端页面直连 `/api/chat`，没有会话概念。
- `kb.retrieval()` 暴露 `search` 与一次性建好的 `pool`；`createKnowledgeRetriever` 需要 `poolFactory` 以便按病种缓存池。
- `config/` 有 persona / guardrails / conditions，`loadConfig()` 缺字段即抛错。

## Goals / Non-Goals

**Goals**

- 患者端刷新后 30 分钟内续上同一会话，模型上下文里有最近 6 轮真实对话。
- 回合走 `runHarnessTurn`，落库、判门、检索、预算、失败路径全部复用现有 runtime。
- 28/30 分钟边界有明确行为；打断能中止在途模型调用。
- 服务端只装配一次依赖（store、config、transport、retriever），端点薄。

**Non-Goals**

- 不做 `M009` 的长期记忆四表、召回与巩固（C3 之后）。
- 不做 `W_READING` / `W_FACT` 的窗口选择策略（属 S3/S4 的剧本推进）。
- 不改 `index.html`（调试台仍走 legacy，便于对比延迟与回滚）。
- 不做跨设备身份、登录、多患者管理；`patient_id` 固定为演示账户。

## Decisions

1. **新模块 `app/mount.mjs`，不动 runtime 内部。**
   - 依赖装配放在 mount，端点只做参数校验与序列化。理由：`runtime/` 属于 harness 的稳定面，挂载属于应用层；测试可以注入假 transport 与假时钟。
2. **会话/回合走两个 JSON 端点，不复用 `/api/chat` 的 SSE。**
   - `POST /api/session/open` 与 `POST /api/session/turn`；v1 非流式是 `M007` D4 的既定范围，TTS 仍在前端逐句流。
   - 备选：让 `/api/chat` 内部透明转到 harness——会让调试台也被卷进会话，且破坏回滚开关的清晰边界。
3. **共享一个 process 级 store 句柄。**
   - 现有 `withPatientStore` 每次请求开/关一个连接，调试台可以用；生产回合要长连接，改成惰性单例并暴露 `getStore()`，调试台复用之，避免两个连接同时写 WAL。
4. **开场白由 mount 计算，不新增生成器。**
   - 续接：取最近回合的 `spoken_text`；新单元：取上一关闭会话的 `next_agenda`；否则返回 `null`。真实「由头 + 模板 + 模型润色」留给 `M009` 落地后替换。
5. **打断靠 HTTP 生命周期。**
   - 端点监听 `res.on('close')`，把 `is_active` 传进 `runToolLoop`；abort 后 `runHarnessTurn` 返回 `aborted=true`，不写 `spoken_text`，端点直接返回 200 + `aborted`（客户端已断开，不再写响应体）。
6. **30 分钟边界在 mount 里判。**
   - 回合开始算 `minutes`；≥28 用 `W_CLOSING`，≥30 回合后 `store.closeSession({reason:'timeout'})`；启动时 `expireStaleSessions()` 处理 35 分钟硬断的残留。
7. **回滚开关保持在 `runHarnessTurn` 内部。**
   - `HARNESS_TOOL_LOOP=off` 时 mount 不需要分支，loop 自己退回 legacy；验收脚本覆盖两条路径。

## Risks / Trade-offs

- [非流式首字变慢] → v1 接受（`M007` D4/D7），只记双口径；前端先展示「她在想…」。
- [刷新续会话依赖 30 分钟窗口] → 超过 30 分钟按设计开新单元，只靠 `next_agenda`/画像；这是 `M009` 未落地前的已知上限。
- [W_BASE 不开放 `write_fact`] → 跨会话画像只能靠收尾议程；不提前放开窗口，避免绕过 `M008` 的分组上限。
- [客户端重发同一句] → `commitTurn` 用 `(session_id, turn_no)` 幂等；重复请求会新建 turn_no，不去重患者原话，属于体验问题不是一致性问题。

## Migration Plan

1. 加 `app/mount.mjs` 与三个端点，`patient.js` 切到新端点；`index.html` 不动。
2. 验收脚本 `tools/mount-acceptance.mjs` 用临时库 + 假 transport 跑通：续会话、最近 6 轮、28/30 分钟、打断。
3. 回滚：`patient.js` 把端点换回 `/api/chat` 即可；或 `HARNESS_TOOL_LOOP=off` 退到 legacy 回合。

## Open Questions

（无）
