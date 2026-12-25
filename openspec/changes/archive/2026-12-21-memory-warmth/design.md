# Design

## 0. 范围

本变更落 `M009` §5.6（人情味 14 天基线 / 召回抖动 / 沉底）、§5.8（三类记忆）、§5.9（温度估档）与 `M011` §6.7（温度 → 选材与 TTS）、§7 步骤 4。`affect_state`（`M011` §6.9）、生活素材池注入（§5.8）、单回合编排（§6.10）不在本期。

## 1. 迁移 v4

SQLite 不能改 `CHECK`，而 `memory_items.kind` 现只允许六类。本期必须加 `quote` / `feeling` / `emotion`，因此 v4 只能**重建表**：

```sql
CREATE TABLE memory_items_v4 ( ... 列与 v2 完全一致 ...,
  kind TEXT NOT NULL CHECK (kind IN
    ('safety','condition','lifestyle','interaction','relationship','open_loop',
     'quote','feeling','emotion')),
  half_life_days REAL, ... );
INSERT INTO memory_items_v4 (…, half_life_days) SELECT …, NULL FROM memory_items;
DROP TABLE memory_items;
ALTER TABLE memory_items_v4 RENAME TO memory_items;
-- 重建 v2 的三条索引
ALTER TABLE session_memory ADD COLUMN warmth_tier INTEGER;
```

- 只前进、一事务；迁移前照旧 `VACUUM INTO` 快照。
- 列语义一个不改：只放宽 `kind` 枚举、加 `half_life_days`（可空，空表示按 kind 默认）与 `session_memory.warmth_tier`。
- `memory_links` 无外键、只存 id，重建不影响。

## 2. 三类人情味记忆（D2）

**谁写**：程序派生，不新增第 9 个工具（`M007` 工具三分法保持 8 个）。

| 类 | 派生规则（`runtime/warmth.mjs`） | `source_type` | 默认敏感度 |
|---|---|---|---|
| `quote` | 患者原话按句切；取第一句含情绪/感受线索且含「我」的句子，逐字、≤40 字；无则本回合不写 | `patient_said` | S1 |
| `feeling` | 一句主观感受（难受 / 烦 / 怕 / 睡不好 / 不舒服…），≤60 字、只取一个分句；不扩写、不加因果 | `patient_said` | S1 |
| `emotion` | 八标签 + 三档强度 + `modality=text`；按线索词打分，否定词（不 / 没 / 别）跳过；强度靠副词（有点 / 很 / 特别）与重复 | 自述走 `patient_said`，其余 `inferred` | S1 |

- 落库只走 `store.proposeMemory`（唯一写者）；`key` 形如 `quote.<hash>` / `feeling.<hash>` / `emotion.<session>.<label>`，同会话重复写靠既有 `(source_session_id, kind, key)` 幂等键。
- `emotion` 同会话同类只留强度最高一条：新信号更强才写（取代链），更弱或相等直接丢弃。
- 每回合最多 1 条 `quote` + 1 条 `feeling` + 1 条 `emotion`；三句都写不进去就都不写，不报错（记忆写失败不影响回合，`M009` §6.6）。
- 写入时带 `half_life_days = 14`（见 §3），`importance` 默认 0.5。
- 不写诊断、不存音频；涉及自伤/绝望走闸门 1/2，不进情绪记忆（本期闸门规则内容仍未落地，这里只保证情绪记忆不反过来触发闸门）。

## 3. 衰减、抖动与沉底（D3 / D4）

| 项 | 规则 |
|---|---|
| 半衰期 | `half_life_days` 列优先，空则按 kind 默认；`quote` / `feeling` / `emotion` = **14**，其余按 `HALF_LIFE_DAYS` 原表（安全 / 偏好 / 关系 / 未闭环不衰减） |
| 召回分 | **只**这三类把总分乘 `decayed`；其余类型仍只用 `importance`，避免临床事实分数漂移 |
| 抖动 | 每次成功召回后，这三类 `half_life_days × U(0.5, 1.5)`，夹在 `[3, 90]`，写回该条并写 `memory_audit(action='update', reason='recall_jitter')`；未召回不抖 |
| 回放 | 抖动值落库，回放读库、不重算（`pack_hash` 才稳） |
| 沉底 | `decayed < 0.15` 且 `use_count = 0` 时由批次（`tools/memory-decay.mjs`）置 `decay_at`；召回侧命中 `decay_at <= now` 一律不主动取，**不删行** |
| 显式召回 | 患者明确回溯（`上次我说过 / 我跟你说过 / 你还记得 / 上次提过`）时读沉底池：只取这三类、top-3、≤120 token、每个带 `explicit_recall=true` 与「您上次提过」；召回后同样抖动，重算 `decayed ≥ 0.15` 就清 `decay_at` 回主动池 |
| 审计 | 抖动一行（只记 id、新半衰期、原因）；显式召回额外记 `reason='explicit_recall'` |

`random` 可注入（`opts.random`），单测与验收用固定序列，不靠真实随机。

## 4. 温度估档（D5）

`estimateWarmth(input) → {tier, target, inputs, notes}`，程序定档，模型不参与：

```
target = clamp(1 + Δ情绪 + Δ底色 + Δ关系 + Δ场景, 0, 4)
tier   = 风险命中 ? 0 : 向 target 每回合最多移动 1 档
```

| 输入 | 取值 | Δ |
|---|---|---|
| 当前情绪（本回合文本） | 焦虑 / 害怕 / 低落 | +1 |
| | 生气 | −1 |
| | 高兴 | +1 |
| | 平静 / 疲惫 / 说不清 / 无信号 | 0 |
| 情绪底色（近 12 条 `emotion`，按强度加权） | 平均 ≥ 0.6 | +1 |
| 关系（`sessionStats().sessions`） | ≥ 3 次 | +1 |
| 场景 | `chitchat` | +1 |
| | 窗口 `W_CLOSING`（收尾） | target 压到 ≤1 |
| 风险 | 闸门命中 / `intent='risk'` / `S0` 话题 | 强制 T0，跳过滞回 |

- **滞回**：上一档存 `session_memory.warmth_tier`；非风险回合每回合最多动 1 档（`tier = prev ± 1`），避免同一信号来回抖。首回合无上一档时直接取 target。
- 情绪缺失或互相冲突 → 按 0 处理，不猜。
- 温度只进 `P1` 选材与 TTS；不改 `P2` / `P3`、不写进记忆表、不外露档位编号。
- 闸门短路分支（`runToolLoop` 的 `screened.hit`）没有组装，也要把 `warmth_tier=0` 记进 `session_memory` 与返回值。

## 5. TTS 只收档位（D6）

- `/api/tts` 请求体：`{ text, warmth_tier? }`。出现 `instruct` 字段 → `400 { code: 'instruct_forbidden' }`（不静默忽略，避免调用方以为改了有效）。
- 档位归一：非整数或越界 → T1（`A15`「档位缺失回 T1」）。
- 指令来源：`config/persona/00-meta.json` 的 `warmth.tN.voice_instruct`；人设降级（回退 `persona.json` / 内置最小人设）时没有该字段 → 用内置 T1 那句（现硬编码文案），行为不退化。
- 映射与归一放在 `runtime/warmth.mjs` 的纯函数 `ttsPlan(body, persona)`，服务端只做 IO：返回 `{ok:true,tier,instruct}` 或 `{ok:false,code}`，便于 A15 直接断言，不用起 HTTP。
- 日志只记档位，不记患者内容。

## 6. 回放与审计（D7）

- `context_manifest.dropped` 新增 `warmth: {tier, target, prev_tier, inputs, explicit_recall}`；保留 `warmth_tier`（回放与调试台已读它）。
- 回放按 `dropped.warmth_tier` 重建 `P1` 选材，**不按今天的情绪重算**（`M011` §6.7.1）。
- `P12` 的显式召回条目在快照里本就带 `explicit_recall`，回放直接用快照，不重算。

## 7. 降级与回滚

| 故障 | 行为 |
|---|---|
| 迁移失败 | 整条回滚、`schema_version` 停在 v3、`open` 抛错（与 v2/v3 同口径） |
| 估档异常 | `try/catch` → T1，记 `warmth_failed` note，回合照常 |
| 三类写入失败 | 只少一层人情味记忆，回合照常（`M009` §6.6） |
| 抖动写失败 | 召回结果照用，不重试（`touchMemoryUse` 同口径） |
| 人设缺 `voice_instruct` | TTS 回 T1 内置文案 |
| 回滚 | `MEMORY_RECALL=off` 关召回；`HARNESS_TOOL_LOOP=off` 回 legacy；温度估档无独立开关，回滚即回退本变更 |

## 8. 验收映射

| 断言 | 落点 |
|---|---|
| G19 三类写入与门控 | `tools/memory-acceptance.mjs`：三句患者原话 → 三条记忆，`quote` 逐字 ≤40、`feeling` 单句、`emotion` 带标签/强度/来源；临床类半衰期不变 |
| G20 召回抖动 | 两次召回 + `random` 注入：`half_life_days` 按 ×U(0.5,1.5) 写回、夹在 3–90；未召回不抖；回放读库一致 |
| G21 沉底不删 + 显式召回 | 置 `decay_at` 后主动召回 0 命中；显式提及召回且带「您上次提过」，行数不变 |
| G22 温度矩阵 | `tools/warmth-acceptance.mjs`：5 组情绪/关系/风险用例档位一致；闸门命中 T0 |
| G23 语音情绪回退 | 适配器缺失只走文本线索；不写音频字段 |
| A11–A15 | `tools/warmth-acceptance.mjs`：档位矩阵、T0/T2/T4 同一临床结论、14 天基线、沉底、`ttsPlan` 五档映射 + 拒收 `instruct` + 缺档回 T1 |
