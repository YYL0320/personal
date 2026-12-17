# Tasks

## 1. 读窗口

- [x] 1.1 `runtime/store.mjs` 增加 `listProfileBySession` / `listReadingsBySession` / `listFactsBySession`（只读，按 `source_session_id` 过滤，导出到 store 返回值）；验证：单测断言按会话取、跨会话取不到
- [x] 1.2 保持 `patient-store` 边界：SQL 只在 `store.mjs`，`memory.mjs` 只消费返回值

## 2. 情节巩固

- [x] 2.1 `runtime/memory.mjs` 的 `consolidateSession` 扩展：画像条目 / `facts` → `symptom` `medication` `life_event`；`readings` → `reading`；非转诊 `decisions` → `decision`；保留 `next_agenda` → `open_loop` 与 `escalation`
- [x] 2.2 收录过滤：跳过 `pending_confirm` / `superseded` / `deleted` / 无值 / `S2` / `S3` / `confidence < 0.6`；读数只收 `confirmed=1`；标题按固定格式，幂等靠唯一索引
- [x] 2.3 事件带 `occurred_at`（取证据自身时间）、`importance`、`sensitivity`、`details.ref_id`；巩固失败不抛给会话关闭

## 3. 验证

- [x] 3.1 `runtime/test/memory.test.mjs`：一次会话的画像 + 读数 + 决定 → 五类事件；重复巩固幂等；敏感 / 未确认 / 低置信不进；跨会话召回命中情节
- [x] 3.2 `tools/memory-acceptance.mjs` 增加场景：真实回合写入症状与读数后关闭会话，跨会话「上次说的头晕」召回情节；无敏感内容被写入
- [x] 3.3 回归：`node --test --test-concurrency=1 runtime/test/ kb/test/ retrieval/test/ avatar/lipsync/test/`、`node tools/memory-acceptance.mjs`、`node tools/mount-acceptance.mjs`、`node tools/acceptance.mjs step3`

## 4. 收尾

- [x] 4.1 文档：`docs/design/M009` §11 落地状态、`docs/design/README.md` 下游登记、`docs/design/CHANGELOG.md`、`AGENTS.md`
- [x] 4.2 `openspec validate memory-episodes --strict` 后归档
