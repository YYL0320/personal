# Tasks

## 1. 数据与存储

- [x] 1.1 迁移 v3：`memory_items.decay_at` + 索引
- [x] 1.2 `store`：`listPatients`、`archiveMemory`、`markEventDecay`、`linkMemoryEvents`、`listMemoryLinks`

## 2. 召回与巩固

- [x] 2.1 `memory.mjs`：半衰期/归档线/豁免/`decayScore`/`decayAtOf`
- [x] 2.2 召回跳过已归档条目与到期情节（`dropped.reason='decayed'`）
- [x] 2.3 巩固写情节预计归档时间；同题跨会话只写 `supports` 链接

## 3. 批处理与页面

- [x] 3.1 `tools/memory-decay.mjs`：归档 + 情节归档时间回填
- [x] 3.2 治理页显示「已归档」与归档时间

## 4. 验证

- [x] 4.1 单测：衰减公式/豁免、归档后不召回、合并链接、到期情节不召回
- [x] 4.2 `memory-acceptance` 增 G17/G18，13/13；真实库跑一次批处理
- [x] 4.3 全量单测（390）、`mount-acceptance`、`acceptance.mjs step3`（D6 回放全绿）

## 5. 收尾

- [x] 5.1 文档：`M009` §5.6 落地状态 / §11、索引 / CHANGELOG / AGENTS
- [x] 5.2 `openspec validate memory-decay-merge --strict` 后归档
