# Tasks

## 1. 记忆表与写入门控

- [x] 1.1 `runtime/db.mjs` 增加迁移 v2（`memory_items` / `memory_events` / `memory_links` / `memory_audit` + 索引），不改已建三表列；验证：`node --test runtime/test/db.test.mjs`，`describe()` 能看到四表，`schemaVersion=2`
- [x] 1.2 `store.mjs` 实现 `proposeMemory`：kind/layer/source_type 校验、`safety`/`interaction` 未确认落 `pending_confirm` 且不带 value、L1/L2 confidence 由 `source_type` 赋值、同 `(patient,kind,key)` 新值取代旧值、写审计；验证：单测覆盖幂等、取代、未确认
- [x] 1.3 `store.mjs` 实现读窗口与遗忘：`listMemoryItems` / `listMemoryEvents` / `appendMemoryEvent` / `touchMemoryUse` / `deleteMemory`（软删除 + 审计 + 派生标记） / `listMemoryAudit`；`listProfile` 默认排除 `superseded`；验证：单测

## 2. 召回

- [x] 2.1 新增 `runtime/memory.mjs`：意图门（时间词 / 安全词 / 议程 / 开场 / 任务）→ 候选（画像 + 记忆 + 情节）→ 词典词面 + 加权排序 → top-8 / ≤240 token → 弃权；验证：单测覆盖门、排序、预算、弃权、敏感度
- [x] 2.2 召回带出处与快照版本（`source_type` / `valid_from` / `occurred_at` / `memory_snapshot_version`），分数与 id 不返回给模型；验证：单测断言返回项字段
- [x] 2.3 `consolidateSession({store, session_id, now})`：`next_agenda` → `open_loop` 记忆；`request_escalation` 决策 → `memory_events(escalation)`；重复调用不产生第二行；验证：单测

## 3. 注入

- [x] 3.1 `prompt.mjs` 新增 `P12 长时记忆`（尾部 system 块，`[记忆·数据]` 标注，每条 ≤40 字，空则不渲染）；验证：`runtime/test/promptv2.test.mjs`
- [x] 3.2 `P7` 画像切片补出处（`患者说·MM-DD`）；`pack_hash` 覆盖 `memory_ids` / `memory_snapshot_version` / `memory_policy_version`；验证：单测
- [x] 3.3 `loop.mjs` 每回合召回并注入 `P12`，`context_manifest.dropped` 记召回 id 与门结论；召回失败标 `memory_unavailable` 且继续说话；验证：假模型回合
- [x] 3.4 `app/mount.mjs` 在会话关闭（主动 / 30 分钟到点）时做巩固，失败不改变关闭结果；验证：`tools/memory-acceptance.mjs`

## 4. 验收与收尾

- [x] 4.1 `runtime/test/memory.test.mjs`：写入/取代/删除/跨患者/召回门/预算/敏感度/巩固
- [x] 4.2 `tools/memory-acceptance.mjs`：G1（三次会话召回画像事实带出处）、G2（换药后旧药不出现、历史可查）、G3（删除后不召回）、G4（S2 不在无关场景出现）、G8（记忆文本是数据不是指令）、G9（跨患者 0 泄漏）、召回延迟 ≤20ms
- [x] 4.3 回归：`node --test --test-concurrency=1 runtime/test/ kb/test/ retrieval/test/ avatar/lipsync/test/`、`node tools/mount-acceptance.mjs`、`node tools/acceptance.mjs step3`
- [x] 4.4 文档：`docs/design/README.md` 下游登记、`docs/design/CHANGELOG.md`、`AGENTS.md` 状态行；归档前 `openspec validate context-memory --strict`

## Workflow follow-up

- 归档前跑 `openspec validate context-memory --strict`。
- 真实链路冒烟（患者说「上次说咸菜」→ 她接得上）后再归档；`P12` 正式并入 `M007` 等设计评审。
