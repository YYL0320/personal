# Tasks

## 1. 挂载服务

- [x] 1.1 新增 `app/mount.mjs`：`createMount({file, now, transport})` 装配 store / config / transport / retriever，`store.expireStaleSessions()` 在初始化时执行；验证：`node -e "import('./app/mount.mjs')"` 可加载，临时库无异常
- [x] 1.2 实现 `openForPatient(patient_id)`：30 分钟内续接、返回 `{session_id, resumed, opener, recent}`；验证：`tools/mount-acceptance.mjs` M1/M2 通过
- [x] 1.3 实现 `runTurn({session_id, patient_text, is_active})`：调 `runHarnessTurn`、`touchSession`、28/30 分钟窗口与关闭；验证：M3/M4 通过
- [x] 1.4 实现 `closeSession({session_id, reason})`；验证：M5 通过

## 2. 服务端端点

- [x] 2.1 患者库句柄改为惰性单例，`withPatientStore` 复用；验证：启动服务后连续两次 `/api/harness/state` 不报锁库
- [x] 2.2 新增 `POST /api/session/open`、`POST /api/session/turn`、`POST /api/session/close`；验证：curl 未知 session 返回 404 语义、正常请求返回 JSON
- [x] 2.3 回合端点接打断：`res.on('close')` → `is_active=false`；验证：M6 通过

## 3. 患者端接入

- [x] 3.1 `patient.js` 启动时调 `/api/session/open`，续接时显示重述、否则默认问候；验证：浏览器刷新 30 分钟内同一会话（页面显示上一句）
- [x] 3.2 `patient.js` 回合改调 `/api/session/turn`，保留 ASR/TTS 与逐句播放；验证：一次语音对话仍能播报
- [x] 3.3 处理 `ended` / `session_closed`：提示收尾并重新开会话；验证：M7 通过

## 4. 验收与文档

- [x] 4.1 新增 `tools/mount-acceptance.mjs`（M1–M7，临时库 + 假 transport）；验证：`node tools/mount-acceptance.mjs` 全绿
- [x] 4.2 跑 `node --test runtime/test/` 与 `node tools/acceptance.mjs step3`；验证：全绿、D10 仍 `blocked`
- [x] 4.3 更新 `docs/design/README.md` 下游登记与 `docs/design/CHANGELOG.md`；验证：索引行状态为已开/已完成，CHANGELOG 有对应条目

## Workflow follow-up

- 归档前跑 `openspec validate app-mount --strict`。
- 真实语音冒烟（按住说话 → 回复 → 刷新续接）后归档本变更。

