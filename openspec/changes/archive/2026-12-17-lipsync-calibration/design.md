# Design

## Context

`avatar/scripts/lipsync-calibrate.mjs` 解析 VRM 0.x 的 `blendShapeMaster`，按 accessor 读顶点，算 100% 权重下的最大位移（mm）。8 个候选都在 `avatar/models/`。

## Decisions

1. **只写 `displacementMm`。** 均衡系数 / 微笑系数是主观量，脚本不碰（README 步骤 3–4）。
2. **`calibrated` 不翻 true。** 位移实测不等于整套标定完成，翻了会误导降级路径。
3. **数值保留两位小数**，与脚本输出一致，避免每次重跑产生 diff。

## Risks / Trade-offs

- [模型换版后数值过期] → README 已写"换模型重跑标定，不改代码"；`calibration.json` 的 `meta.note` 保留来源说明。

## Migration Plan

- 回滚：`git checkout avatar/lipsync/calibration.json`（无数据结构变化）。

## Open Questions

- 无。
