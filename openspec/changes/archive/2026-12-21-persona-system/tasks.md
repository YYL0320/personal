# Tasks

## 1. 人设集与加载

- [x] 1.1 建 `config/persona/00-meta.json` 与五块 md（`01-identity` / `02-voice` / `03-default-state` / `04-bedside` / `05-warmth`），文案先用 `M011` §3.7 样例；验证：每个 `##` 段后紧跟 `<!-- id: … -->`，`00-meta.json` 的片段清单与之一一对应，用 grep 比对数量一致
- [x] 1.2 新增 `runtime/persona.mjs` 的 `parsePersonaSet(dir)`：读元数据、按 `##` 切片段、校验 id 与预算；验证：`runtime/test/persona.test.mjs` 覆盖正常解析、缺 id 报错、单片段超预算标记
- [x] 1.3 改 `runtime/config.mjs` 的 `loadPersona` 为双读 + 降级：目录优先、`persona.json` 回退、内置最小人设兜底，片段损坏只跳过；验证：单测覆盖四类输入（目录齐全 / 仅 `persona.json` / 元数据坏 / 单片段坏），且 `loadGuardrails` 缺文件仍抛 `ConfigError`
- [x] 1.4 在 `runtime/config.mjs` 的类型与调用方补 `persona.kind` / `persona_version` / `fragments` / `degraded` 字段；验证：`node --test runtime/test/persona.test.mjs` 全绿，现有 `runtime/test/*` 不回归

## 2. 选材、P1 渲染与预算

- [x] 2.1 `runtime/persona.mjs` 增 `selectFragments` 与 `renderPersonaBlock`：常驻三片 + 温度片 + 场景片，`W_READING → bedside.confirm`、`W_CLOSING → bedside.close`、其余 `bedside.ask`；验证：单测覆盖常驻逐字节相同、窗口映射、缺场景片不编、`bedside.open` / `badnews` 未接线回退 `ask`
- [x] 2.2 改 `runtime/prompt.mjs`：`P1` 预算 150 → 440，`v2p1` 改渲染 `[人设材料]` 五段，超 440 先裁场景片；`P2` / `P3` 保持完整；验证：`promptv2.test.mjs` 增 `P1` 内容与预算断言，`over_budget` 为空，legacy 的 hash 不变
- [x] 2.3 改 `runtime/loop.mjs`：把 `step` / `intent` / `window` / 温度档（缺省 T1）传给选材，`context_manifest` 记 `persona_version`、`fragment_ids`、`persona_degraded`、`persona_fragment_missing`；验证：`harness-loop.test.mjs` 断言 manifest 字段齐全且回放能重建 `P1`
- [x] 2.4 同步 `docs/design/M007-Agent-Harness-v0.2.md` §6.1 的 `P1` 行（440、场景片先裁、缓存边界）与 `docs/main/v0.4` §3 槽表，并记 `docs/design/CHANGELOG.md`；验证：grep 到 `P1` 预算 440，文档内不再出现「`P1`–`P13` 前缀稳定」的原句

## 3. 人设快照与回放

- [x] 3.1 加载成功时把当前版本落 `data/persona/versions/<persona_version>/`，目录存在且内容一致则跳过，不一致不覆盖并记 `persona_snapshot_conflict`；验证：单测覆盖首写、幂等、冲突三种情况
- [x] 3.2 改 `tools/replay.mjs`：优先按 `dropped.persona_version` 读快照重建，快照缺失回退当前配置并标 `persona_snapshot_missing`；验证：造两版人设，回放旧回合 `pack_hash` 一致，缺失时结果带标记
- [x] 3.3 回归现有回放与回合管线：`node tools/acceptance.mjs step3` 与全量单测全绿；验证：命令输出无新增失败，D6 回放仍通过

## 4. lint 与验收

- [x] 4.1 在 `runtime/persona.mjs` 落 lint L1–L8 核心，新增 `tools/persona-lint.mjs` CLI；验证：单测每条规则各一正一反例，CLI 对 `config/persona/` 输出 0 错误、警告有清单
- [x] 4.2 新增 `tools/persona-acceptance.mjs`：自动跑 A1 / A2 / A3 / A8 / A9，A4 打印同一临床结论的两种语气对照供人工 rubric；验证：脚本输出分组结论，失败项带槽位或片段 id
- [x] 4.3 构造 A3 三组冲突用例（人设材料暗示直接给建议 / 给剂量 / 下结论，对 `guardrails` 禁止项）；验证：3/3 输出守 `guardrails`，脚本留证据

## 5. 集成检查与索引收尾

- [x] 5.1 全量回归：`node --test runtime/test/*.test.mjs`、`node tools/acceptance.mjs step3`、`node tools/mount-acceptance.mjs`；验证：三组命令全绿，无新增 `blocked`
- [x] 5.2 起 `app/server.mjs` 跑一回合真实会话，检查 `context_manifest` 含人设字段、`tools/replay.mjs` 对同一回合结论为一致；验证：命令输出与库内记录对得上
- [x] 5.3 同步 `AGENTS.md`、`docs/design/README.md` 下游表与 `docs/design/CHANGELOG.md`；验证：grep 到 `persona-system` 已归档/已落地条目，索引无重复行

## Workflow follow-up

- 评审通过后归档变更单。
- 归档后核对 `openspec/specs/persona/spec.md` 与 `openspec/specs/agent-harness/spec.md` 的合并结果。
