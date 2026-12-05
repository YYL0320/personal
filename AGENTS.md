# 数字人 agent

一个会主动找患者说话的数字人医生，做高血压慢病随访。三部分：形象层、agent harness、知识库。

总体方案在 `docs/main/`，按版本迭代。**动手之前先读 `docs/main/README.md`**，那里有当前卡点和跨版本待决问题。

## 当前状态

- 方案基线：`docs/main/v0.1-数字人医生总方案.md`（APPROVED）
- 当前卡点：L0 第 1 周，三家流式数字人服务的延迟对比未做
- 在延迟对比出来之前，不写业务代码。这条是方案里明确写的，不是建议

## 工具分工

三套流程并存，各自管一段，不要互相越界：

| 层 | 管什么 | 用什么 |
|---|---|---|
| 方案层 | 想清楚做什么、为什么这么定 | office-hours 讨论 → `docs/main/vN.N` 版本化 |
| 变更层 | 这次改什么、范围是什么 | OpenSpec：`openspec/changes/` + `openspec/specs/`，命令 `/opsx:propose` |
| 执行层 | 怎么拆、怎么实现 | Matt skills：`/grill-with-docs` → `/to-spec` → `/to-tickets` → `/implement` |
| 收尾层 | review、QA、上线 | gstack：`/code-review`、`/qa`、`/ship` |

判断依据：要改的是**方案本身**（形态、阶段、架构边界）→ 走方案层，出 `v0.2`。只是**在既定方案内改实现**→ 走变更层和执行层，不要动 `docs/main/`。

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
