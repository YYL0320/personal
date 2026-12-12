# 数字人 agent

屏幕上一个固定形象的医生，一张脸管多个病种，做慢病随访。患者打开应用她就开口，不做主动推送。三部分：形象层（渲染器）、agent harness、知识库。

总体方案在 `docs/main/`，按版本迭代。**动手之前先读 `docs/main/README.md`**，那里有当前卡点和跨版本待决问题。

## 当前状态

- 方案基线：看 `docs/main/README.md` 的版本索引（**v0.3 DRAFT 为现行**，v0.2 / v0.1 已 SUPERSEDED）
- **地基已就位（2026-12-06 转正）**：`app/`（闭环应用，`node app/server.mjs` 即可跑）、`avatar/`（形象层：8 个候选 + 模型）、`tools/probe/`（L0-A 探测台）。业务代码在这三块之上生长，**不要再新建 `poc/`**
- 当前卡点：L0-A 已实测，四条红线 0/4（松手到开口 1787ms / 真实浏览器 2285ms）。等 `docs/main` 决定「红线放宽到 2000ms + 思考态视觉补偿」还是「换供应商」（v0.3 待定第 1 条）。**这不妨碍继续在地基上写业务代码**
- 知识库线：设计三篇（`M002` 摄入 / `M003` 检索 / `M004` 评测，均 `DRAFT`）。**摄入流水线已按 `M002` 实现完**（`kb/`，71 条单测 + 8 项验收全过，见 `docs/handoffs/2026-12-12-知识摄入实现交接.md`），**卡在两处实测**：智谱 `ZHIPU_API_KEY` 未拿到（批大小 / token 上限还没测）、真实材料未到；向量当前是 mock 的。检索（`M003`）未开工
- 一次性探测 / 验证脚本放 `tools/`，不算业务代码
- 语音和语言已定 MiMo 全家桶（`mimo-v2.6-pro-ultraspeed` 对话——`flash` 实测不可用，v0.3 已写入；`mimo-v2.5` ASR+TTS）；形象层选型延后，但只接受音频驱动

## 文档管理办法

详细设计的入口是 [`docs/design/README.md`](docs/design/README.md)（唯一索引），细则也在那里。四条硬规矩：

1. **详细设计只放 `docs/design/`**，文件名 `M###-<主题>-v<x>.<y>.md`，编号从 `M001` 起连续、永不复用。
2. **索引只有一份**：`docs/design/README.md` 管阶段 / 文档名称 / 状态 / 阅读顺序。新增或改版时，改文档、改索引、改 `CHANGELOG.md` 必须同一次做完。索引没登记 = 文档不存在。
3. **已发布（`APPROVED`）的文档不原地改**：开 `+0.1` 新版本文件，旧版状态改 `SUPERSEDED` 但正文不动，新文件头写 `Supersedes`，变更记进 `CHANGELOG.md`。
4. **状态词只用四个**：`DRAFT` / `APPROVED` / `SUPERSEDED` / `ABANDONED`，与 `docs/main` 一致，别发明 REVIEW、PUBLISHED。

技术方案、评审、交接分别进 `docs/tech-plans/`、`docs/reviews/`、`docs/handoffs/`（与 `design` 平级），决策级分歧进 `docs/adr/`。四者的分工见 design 索引的「目录约定」。

## 工具分工

三套流程并存，各自管一段，不要互相越界：

| 层 | 管什么 | 用什么 |
|---|---|---|
| 方案层 | 想清楚做什么、为什么这么定 | office-hours 讨论 → `docs/main/vN.N` 版本化 |
| 设计层 | 每块具体做成什么样（行为、边界、验收） | `docs/design/`：`M###` 编号 + 唯一索引 + 冻结规则 |
| 变更层 | 这次改什么、范围是什么 | OpenSpec：`openspec/changes/` + `openspec/specs/`，命令 `/opsx:propose` |
| 执行层 | 怎么拆、怎么实现 | Matt skills：`/grill-with-docs` → `/to-spec` → `/to-tickets` → `/implement` |
| 收尾层 | review、QA、上线 | gstack：`/code-review`、`/qa`、`/ship` |

判断依据：要改的是**方案本身**（形态、阶段、架构边界）→ 走方案层，出新版本（`docs/main` 按版本号迭代；现行 v0.3 为 DRAFT）。只是**在既定方案内把某块设计清楚**→ 走设计层，出 `M###`。只是**在既定设计内改实现**→ 走变更层和执行层，不要动 `docs/main/` 和已 `APPROVED` 的设计文档。

## Agent skills

### Issue tracker

issues 和 specs 以 markdown 存在 `.scratch/` 下，每 feature 一个目录。See `docs/agents/issue-tracker.md`.

### Triage labels

五个 canonical triage role，label 字符串与 role 同名（`needs-triage` / `needs-info` / `ready-for-agent` / `ready-for-human` / `wontfix`）。See `docs/agents/triage-labels.md`.

### Domain docs

single-context：根目录 `GLOSSARY.md` + `docs/adr/`。See `docs/agents/domain.md`.

## gstack (REQUIRED — global install)

**Before doing ANY work, verify gstack is installed:**

```bash
_GS=""
for _D in "${GSTACK_ROOT:-}" "$HOME/.claude/skills/gstack" "$HOME/.codex/skills/gstack" "$HOME/.factory/skills/gstack" "$HOME/.kiro/skills/gstack" "$HOME/.config/opencode/skills/gstack" "$HOME/.slate/skills/gstack" "$HOME/.cursor/skills/gstack" "$HOME/.openclaw/skills/gstack" "$HOME/.hermes/skills/gstack" "$HOME/.gbrain/skills/gstack" "$HOME/.copilot/skills/gstack" "$HOME/.gemini/antigravity-cli/skills/gstack" "$HOME/.gemini/skills/gstack" "$HOME/.gstack/repos/gstack"; do
  [ -z "$_GS" ] && [ -n "$_D" ] && [ -d "$_D/bin" ] && _GS="$_D"
done
[ -n "$_GS" ] && echo "GSTACK_OK: $_GS" || echo "GSTACK_MISSING"
```

If GSTACK_MISSING: STOP. Do not proceed. Tell the user:

> gstack is required for all AI-assisted work in this repo.
> Install it:
> ```bash
> git clone --depth 1 https://github.com/garrytan/gstack.git ~/.claude/skills/gstack
> cd ~/.claude/skills/gstack && ./setup --team
> ```
> Then restart your AI coding tool.

Do not skip skills, ignore gstack errors, or work around missing gstack.

Using gstack skills: After install, skills like /qa, /ship, /review
and /browse are available. Use /browse for all web browsing (Aside first, the bundled gstack browser as fallback).
Use the resolved install path above for gstack file paths
(default: ~/.claude/skills/gstack).

The Skill gate in .claude/settings.json runs .claude/hooks/check-gstack.cjs with
Node.js and blocks when it cannot run. If a skill is blocked with "node: not
found", tell the user to install Node.js (https://nodejs.org); if it is blocked
with "Cannot find module ... check-gstack.cjs", the hook file is missing from
this checkout. Do not work around either block.
