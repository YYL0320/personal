# avatar-lipsync Specification

## Purpose

约束口型同步的标定数据来源：幅度参数必须实测，`calibrated` 只能在整个标定流程完成后翻真。

## Requirements

### Requirement: 口型幅度标定值来自实测

系统的口型幅度参数 `displacementMm` MUST 由 `avatar/scripts/lipsync-calibrate.mjs` 从模型文件实测得出，MUST NOT 手填估计值。换模型后 MUST 重跑标定。`calibrated` 字段 MUST 只在元音均衡与微笑牵制也完成主观标定后置 `true`；仅实测位移时 MUST 保持 `false`。

#### Scenario: 重跑标定

- **WHEN** 执行 `node avatar/scripts/lipsync-calibrate.mjs --write`
- **THEN** `calibration.json` 中 8 个模型的 `displacementMm` 更新为实测值，`calibrated` 不变

#### Scenario: 未完成主观标定

- **WHEN** 只实测了位移、没做元音与微笑的主观标定
- **THEN** `meta.calibrated` 与每模型 `calibrated` 均为 `false`
