# Proposal

## Why

`avatar/lipsync/calibration.json` 的 `displacementMm` 一直是空/占位，口型幅度只能按猜测算。`lipsync-calibrate.mjs` 已经能读 GLB 的 morph target 量出真实位移，只需跑一次并写回。

## What Changes

- 跑 `node avatar/scripts/lipsync-calibrate.mjs --write`，把 8 个候选模型的 `A I U E O fun joy` 顶点最大位移写进 `calibration.json` 的 `displacementMm`。
- 实测值：`Tsukuyomi 12.75 / AvatarSample_A 7.59 / AvatarSample_B 10.26 / BaseFemale 12.75 / DarknessShibu 12.75 / Shino 12.81 / Victoria 15.10 / Vivi 13.52`（A 通道，mm）。
- `meta.calibrated` 与每模型 `calibrated` **保持 `false`**：位移是客观量，元音均衡系数与微笑牵制系数仍要 L0-B 主观标定（`M006` §2.3 步骤 3–4）。

**BREAKING**：无。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无（只回填测量数据，不改行为契约）。

## Impact

- 文件：`avatar/lipsync/calibration.json`、`avatar/lipsync/README.md`。
- 运行时：写入器按 `displacementMm` 换算幅度，数值变准；`calibrated` 仍为 `false`，不影响降级路径。
