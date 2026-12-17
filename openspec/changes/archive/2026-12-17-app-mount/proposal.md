# Proposal

## Why

患者端 `patient.html` 仍直连 `/api/chat`：对话只存在页面内存里，刷新即失忆；模型拿不到任何持久事实时还会顺着「你上次说……」编造记忆。`runtime/store.mjs` 的会话/回合/画像与 `runtime/loop.mjs` 的 `runHarnessTurn` 都已就绪，但没有任何生产路径在用它们（`M007` §7 登记为 `app-mount` 待开）。

## What Changes

- 新增 `app/mount.mjs`：装配 patient-store、`loadConfig`、`createTransport`、知识检索与 `createToolRunner`，对外提供 `openForPatient` / `runTurn` / `closeSession`。
- 患者端回合改走 `runHarnessTurn`：先插 `turn`、程序判门、模型决定查不查、一事务落库；**BREAKING**：`patient.js` 不再调用 `/api/chat`，改调服务端会话/回合接口。
- 会话连续性：30 分钟内刷新或重开页面复用同一 session，最近 6 轮与滚动摘要进 `PromptPack v2`；超过 30 分钟按 `M005` D2 开新单元，不续期。
- 开场白：续接时重述上一句；新单元优先用上一次会话留下的 `next_agenda`，没有就交给前端默认问候。
- 28 分钟开收尾窗口（`W_CLOSING`，`set_next_agenda` 可见），30 分钟本回合说完即关闭会话，35 分钟由启动清扫标 `abandoned`。
- 打断：客户端 abort → 本轮标 `aborted`，不出话、不写 `spoken_text`，已提交的写不回滚。
- `index.html`（语音链路调试台）保持 legacy 路径不动，回滚开关仍是 `HARNESS_TOOL_LOOP=off`。

## Capabilities

### New Capabilities

- `patient-app`: 患者端应用接口与会话连续性——会话打开/续接、开场白、harness 回合、收尾与过期、打断语义。

### Modified Capabilities

- `agent-harness`: 新增「app/ 生产路径调用 `runHarnessTurn`」的行为要求（此前只在验收脚本与调试台调用）。

## Impact

- 代码：新增 `app/mount.mjs`；修改 `app/server.mjs`（新增 `/api/session/open`、`/api/session/turn`、`/api/session/close`，共享患者库句柄）、`app/public/patient.js`（改端点、续会话、收尾提示）；新增 `tools/mount-acceptance.mjs`。
- 数据：`data/patient.sqlite`（会话 / 回合 / 画像 / 记忆表）开始承接真实对话；不新增表、不改列。
- 依赖：零新增；仍走 `ADR 0004` 的零依赖 transport。
- 文档：`docs/design/README.md` 的 `app-mount` 登记行改为已开；`docs/design/CHANGELOG.md` 追加一条。
