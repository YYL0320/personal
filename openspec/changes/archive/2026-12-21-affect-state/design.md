# Design

## 0. 范围

落 `M011` §6.9.1–§6.9.8 与 §7 步骤 5。状态是「她自己的」，温度是「这一回合话的」：状态只压温度上限，不改临床内容，不参与记忆召回与衰减。

## 1. 存储（迁移 v5）

```sql
CREATE TABLE affect_state (
  patient_id  TEXT PRIMARY KEY REFERENCES patient (id),
  comfort     REAL NOT NULL,
  energy      REAL NOT NULL,
  updated_at  INTEGER NOT NULL,
  last_turn_id TEXT,
  last_reason TEXT
);
```

- 每患者一行；与记忆同库不同表。
- 回落**不写库**（`M011` §6.9.3：指数回落无记忆性），只有真正发生调整才 `updated_at` 前进。
- 每次调整写一条 `memory_audit(action='update', reason='affect_adjust')`，`memory_ids_json` 放 `[turn_id]`；audit 表结构不动。
- 删除患者时的级联留给后续（当前无患者删除接口）；导出随患者库。

## 2. 配置（`config/affect.json`）

```json
{ "version": "affect-1", "drift_hours": 2,
  "dimensions": [
    { "id": "comfort", "min": -1, "max": 1, "step": 0.1, "neutral": 0.2, "baseline": 0.2 },
    { "id": "energy",  "min": 0,  "max": 1, "step": 0.1, "neutral": 0.5, "baseline": 0.8 }
  ],
  "emotion_delta": {} }
```

- 维度用配置注册：新增第三维只加配置与 `P14` 文本，不改校验与回落公式。
- `loadConfig` 校验：至少一维、`id` 唯一、`min < max`、`0 < step <= 1`、`neutral/baseline` 在范围内；缺文件用内置默认（两维），并记 `affect_degraded`（不阻启动）。
- `emotion_delta` 是 §6.9.7 的口子，v1 留空、不启用。

## 3. 校验与增量（`runtime/affect.mjs`）

`applyAffectDelta({state, delta, cfg, strongEmotion, turnId, now})`：

1. 维度必须在注册表内；未知维度丢弃并记 `unknown_dimension`。
2. 量化到 `step` 网格（`Math.round(x/step)*step`，存两位小数）。
3. 普通回合每维 `|Δ| ≤ 0.3`；`strongEmotion`（本回合 `emotion.intensity='强'`）放宽容到 0.6；超出截断并记 `capped`。
4. 夹紧到 `[min,max]`；夹紧后再量化，记 `clamp_reason`（`min` / `max` / null）。
5. 每回合最多一次调整；同一回合多次模型调用不累计（只在回合末调用一次）。
6. 不给、解析失败、越界维度 → 不调整、不报错，`applied=false`。

`driftAffect(state, cfg, at)`：`x(t)=neutral+(x0-neutral)×0.5^(h/drift_hours)`，`h` 为距 `updated_at` 的小时数；返回回落后的值（展示一位小数），不写库、不量化回库。

## 4. 注入（`P14`）

`P14` 放 system 最末（`P1`–`P13` 之后），≤40 token，渲染：

```
[状态·数据] 舒服度 0.4；精力 0.6。如本回合情绪明显可微调，各维 ±0.1–0.3。
```

- 数值一位小数；`P14` 只进 v2，legacy 不动。
- 没有历史状态时用 `baseline`（舒服度 0.2、精力 0.8），不写库。
- `P14` 在 `pack_hash` 里：状态变了 hash 变，可回放。

## 5. 状态 → 温度（上限，不抬升）

`estimateWarmth` 新增可选 `affect`（回落后的值），在算出 target 后取 `min(target, cap)`：

| 条件 | 上限 |
|---|---|
| 精力 < 0.15 | T1 |
| 精力 < 0.3 | T2 |
| 舒服度 < -0.6 | T1（且不用生活素材） |
| 舒服度 < -0.3 | T1 |
| 其它 | 无上限 |

- 风险仍强制 T0，状态不参与。
- 状态只压上限，不能把档位抬高；滞回仍在压低之后执行。

## 6. 模型提议的入口（v1 的边界）

- 主线：transport 返回的 `message.affect_delta`（字段透传，供应商支持结构化输出时可用）；`runToolLoop` 也接受 `opts.affect_delta`（调试台与验收注入）。
- 当前 MiMo 不返回该字段 → 默认不调整，行为与现状一致；不新增第 9 个工具，也不从自由文本猜增量（`M011` §6.9.7 的离散情绪表留空）。
- 程序只认 `{comfort?, energy?}` 两个键，其余丢弃；`strong_emotion` 由本回合 `inferEmotion` 的强度判断。

## 7. 回放与审计

- `context_manifest.dropped` 新增：`affect_before`、`affect_after`、`drift_hours`、`delta`、`clamp_reason`、`strong_emotion`、`affect_version`。
- 重放按记录值重建 `P14`；没有这些字段的旧回合回退 `baseline`（`P14` 仍渲染，数值固定，hash 可重算）。
- 审计只记「哪一回合计调了谁」，不记患者内容。

## 8. 降级与回滚

| 故障 | 行为 |
|---|---|
| `config/affect.json` 坏 | 回内置两维、记 `affect_degraded`，会话继续 |
| 读状态失败 | 用 baseline，记 `affect_unavailable`，回合继续 |
| 增量非法 / 越界 | 不调，不报错 |
| 写状态失败 | 只少一次调整，回合照常 |
| 回滚 | 删 `P14` 注入即回到「无状态」；表保留不读不写 |

## 9. 验收映射

| 断言 | 落点 |
|---|---|
| A16 维度与夹紧 | `tools/affect-acceptance.mjs`：范围/步长/中间态/基础态；越界夹紧；未知维度丢弃；无历史取 baseline |
| A17 单回合上限 | 普通每维 ≤0.3、强情绪 ≤0.6、同回合多调用不累计、缺省不写 |
| A18 自然回落 | 0/2/4 小时符合每 2 小时减半；无调整不写库；跨会话同公式 |
| A19 状态 → 温度 | 低精力/低舒服上限生效；闸门仍 T0；`P2`/`P3` 不变 |
| A20 状态回放 | manifest 六项齐全；重放 `P14` 与 `pack_hash` 一致 |
| G24 | 表每患者一行、不参与召回/衰减、回落只读不写 |
