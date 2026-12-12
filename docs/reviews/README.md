# 评审（reviews）

放别人对设计/技术方案说的话：结论、反对意见、待办、遗留风险。

- 命名：`YYYY-MM-DD-M###-<评审类型>.md`，评审类型取 `设计评审` / `技术评审` / `代码评审`，例 `2026-12-12-M001-设计评审.md`。
- 每篇必须给出结论，三选一：`pass` / `pass with changes` / `reject`。没有结论的评审记录不算评审。
- **不要在这里修改设计文档正文**。评审要求改设计，走 `docs/design/README.md` 的冻结规则：`APPROVED` 之后开 `+0.1` 新版本，旧版标 `SUPERSEDED`。
- 评审里冒出的、不易逆转的决策分歧 → 转成 `docs/adr/` 的 `NNNN` 条目，不要只躺在评审记录里。
- 清单不在这里维护，统一登记在 [`docs/design/README.md`](../design/README.md)。
