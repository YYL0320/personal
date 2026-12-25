# Design

## Context

见 `proposal.md` 的 Why。当前实现的三条约束决定了做法：

- `runtime/config.mjs` 的约定是「缺文件、缺字段 → 启动即 `ConfigError`」。人设是唯一允许降级的配置块，必须在加载器里显式开一个口子，不能顺手放宽 `guardrails` / `condition`。
- `runtime/prompt.mjs` 里 legacy 与 v2 故意不共享渲染代码；`P1` 只属于 v2，改它不影响 `HARNESS_TOOL_LOOP=off` 的回滚基线。
- `pack_hash` 覆盖槽内容，`context_manifest.dropped_json` 是自由 JSON，回放从 `dropped_json` 取「库里没有的东西」——人设版本与片段 id 天然适合放这里，**不需要迁移**。

## Goals / Non-Goals

**Goals:**

- 人设集可加载、可 lint、可按步选材，`P1` 从一句标签变成材料块且预算 ≤440。
- 人设变更可被 hash 识别，旧回合按旧版本重放。
- 人设故障不阻塞会话，且降级有痕迹。

**Non-Goals:**

- 不做温度估计与 `warmth.tN` 的自动升降（`memory-warmth`），本期只读取程序传入的档位；缺省 T1。
- 不做 `P14`、`affect_state` 与状态对温度的上限（`affect-state`）。
- 不做生活素材池、注入与页面（`persona-life-pool`）。
- 不实现「总包超 3.4k 裁 `P5`」的通用裁剪；本期只做 `P1` 自裁与总包断言，理由见决策 4。

## Decisions

### 1. 材料用 markdown + `00-meta.json`，不用一个大 JSON

长句叙事放 JSON 要转义、没法读、diff 全是整行替换。`00-meta.json` 只放机器读的字段：`version`、canonical、片段清单（id / 块 / 标签 / 预算）、`warmth.tN.voice_instruct`。片段以 `##` 分段、段首 `<!-- id: … -->` 标识。

考虑过的替代：单文件 `persona.json` 加 `fragments` 数组——被否，材料可读性差且 lint 难以按片段报告。

### 2. 加载器双读 + 人设专属降级口子

`loadPersona(dir)` 的判定顺序：

```
config/persona/00-meta.json 可读且 lint 无错误
  → 人设集（persona_version / fragments / canonical）
否则 config/persona.json 合法
  → 旧单文件（kind='legacy'，P1 仍渲染五段？否，走旧一句）
否则
  → 内置最小人设（kind='builtin'，记 persona_degraded）
```

- 只有 `loadPersona` 允许回退；`loadGuardrails` / `loadCondition` 保持抛 `ConfigError`。
- lint 核心（L1–L8）放 `runtime/persona.mjs`，`tools/persona-lint.mjs` 只是 CLI 包装——加载时要复用同一套规则，不能两套口径。
- 单片段读取失败 → 跳过该片段并记 `persona_fragment_missing`，不整块回退。

### 3. 选材与渲染独立成 `runtime/persona.mjs`

`prompt.mjs` 继续管槽序与预算，`persona.mjs` 只管「给什么材料、怎么拼」。

```
selectFragments({ meta, step, intent, window, warmthTier })
  → { ids: [...], blocks: [...] }
renderPersonaBlock(fragments) → "[人设材料]\n…"
```

v1 的窗口映射：`W_READING → bedside.confirm`、`W_CLOSING → bedside.close`、其余 → `bedside.ask`。`bedside.open` / `bedside.badnews` 只登记材料，接线留到 `turn-orchestration`。

`P1` 形状按 `M011` §6.2：头 + 五段标题。**缓存边界**要写准：逐字节稳定的是常驻三片，场景片之后断，`P2` / `P3` 会随场景片变化失效；`M007` §6.3 原句"`P1`–`P13` 前缀稳定"需同步修正。

### 4. 预算：`P1` 自裁，总包只断言

`P1` 从 150 提到 440；装配时若 `P1` 超 440，先去掉场景片重算，仍超则保持常驻 + 温度并记 `over_budget`。`P2` / `P3` 永不裁。

总包 3.4k 本期只做断言（`tools/persona-acceptance.mjs` 读 `pack.tokens`），不实现「超了裁 `P5`」：现有 `prompt.mjs` 没有总预算机制，`P5` 也被回放快照依赖，贸然加截断会改变既有 `pack_hash`。真实材料预计总包 2.4–3.3k，先以断言暴露问题。

### 5. manifest 与人设快照

- `buildV2Pack` 的 hash basis 增 `persona_version` 与 `fragment_ids`（P1 内容变化本身也会变 hash；版本号让「只改了 `voice_instruct`」也能区分）。
- `context_manifest.dropped_json` 增 `persona_version`、`fragment_ids`、`persona_degraded`、`persona_fragment_missing`。
- 加载成功时把当前版本落一份只读快照到 `data/persona/versions/<persona_version>/`（`00-meta.json` + 五块 md）。
- 快照幂等：目录已存在且内容哈希一致 → 跳过；内容不一致 → **不覆盖**，记 `persona_snapshot_conflict`，因为覆盖会让旧回合重放漂移。
- `tools/replay.mjs` 优先按 `dropped.persona_version` 读快照；快照缺失时用当前配置并在结果里标 `persona_snapshot_missing`，不静默当作一致。

### 6. lint 与验收

- L1–L8 分错误 / 警告两级；错误使该版本不可用（回退 L2），警告逐条记日志。
- 验收脚本按 `M011` §8：A1 lint、A2 预算、A3 冲突用例（3 组）、A4 两种语气（输出人工 rubric 清单，不自动判分）、A8 回放、A9 三种故障。
- A4 不自动化：脚本只打印同一临床结论在两种材料下的输出对，交人工勾 rubric。

## Risks / Trade-offs

- [场景片打断 `P2`/`P3` 前缀缓存] → 场景片只在步进时变；验收里看 `cached_tokens` 指标，若退化明显再把场景片挪到尾部槽（需另开设计修订）。
- [快照目录随版本增长] → 每版约 5 个小文件，体积可忽略；暂不做清理，等版本数上来再加保留策略。
- [版本号只靠人记得升] → 快照冲突检测兜底（同版本不同内容会报 `persona_snapshot_conflict`），lint 不负责判版本。
- [材料被模型当指令] → `[人设材料]` 头 + 第三人称写法 + lint L1；A3 用冲突用例守。
- [总包断言在材料写长后变红] → 先裁场景片；仍红说明材料超设计，改材料而不是放宽预算。

## Migration Plan

1. 先落 `config/persona/` 与加载器，保持 `P1` 渲染不变——此时行为与现在等价，可单独部署。
2. 再切 `P1` 渲染与预算、manifest 字段、快照；跑 `tools/persona-acceptance.mjs`。
3. 最后补 lint CLI 与文档同步（`M007` §6.1、`v0.4` §3、design README / CHANGELOG、`AGENTS.md`）。
4. 回滚：删除 `config/persona/` 即回 L1（`persona.json`）；legacy 路径不经过人设集，`HARNESS_TOOL_LOOP=off` 不受影响。

## Open Questions

- `config/persona.json` 的 `boundaries` 三条各自进 `guardrails`、改写成材料还是丢弃（`M011` Q1）——本期不渲染，留待内容定稿。
- identity 的家庭设定（`M011` Q5）——只影响素材池，不阻塞本期。
- 材料文案由谁定稿（`M011` Q9）——先用 `M011` §3.7 样例，lint 与盲评过关后再冻结。
