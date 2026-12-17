# 检索层（M003 知识检索）

把一次患者查询（查询包）变成"有依据 / 线索 / 没有 / 路坏了"的结论，并给出可引用的材料块。

两路检索：**词面路**（词典切词 + 进程内倒排 + 加权覆盖率）先到（≤20ms），**语义路**（向量化 + 池内暴力余弦）后到（≤175ms）。入口 `query()` 按 `ADR 0003` 分两批 yield，调用方可以只等第一批。

## 怎么起

```bash
# 依赖：kb.sqlite 已在 data/ 下（M002 摄入产出），词典已内置（config/lexicon/）

# 语义路真调用需要 ZHIPU_API_KEY（在 app/.env，独立跑脚本时先 `set -a; . app/.env; set +a`，否则走 mock）
export RETRIEVAL_SEMANTIC_CLIENT=mock

# 直接跑 demo，看两批结果
node tools/retrieval-demo.mjs
node tools/retrieval-demo.mjs "血压150/90要紧吗"

# 跑健康探测（五段耗时 + 快照）
node tools/probe/retrieval-health.mjs

# 跑九条验收
node tools/retrieval-acceptance.mjs

# 全部单测
node --test "retrieval/test/*.test.mjs"
```

## 怎么调

```js
import { query } from './retrieval/index.mjs';
import { getLexicon } from './retrieval/lexicon.mjs';
import { getConfig } from './retrieval/config.mjs';
import { poolFromDb } from './retrieval/pool.mjs';
import * as kb from './kb/db.mjs';

const lexicon = getLexicon();
const config = getConfig();

// 池必须由上层建好复用（应用级单例）。倒排按池做 WeakMap 缓存，
// 每次查询新建池会让索引每查询重建，20ms 首屏预算作废。
const h = kb.open('data/kb.sqlite');
const pool = poolFromDb(h, { condition: ['高血压'], lexiconVersion: lexicon.version, dataDir: 'data' });
kb.close(h);

const pkg = {
  raw: '我天天吃咸菜，要紧吗',
  terms: [
    { term: '钠盐摄入', source: 'raw' },
    { term: '血压', source: 'raw' },
  ],
  condition: ['高血压'],
  intent: 'risk',
};

for await (const out of query(pkg, { pool, lexicon, config, dataDir: 'data' })) {
  console.log(out.verdict, out.verdict_partial, out.results.length);
}
```

`query()` 是 async generator，最多 yield 两批：

- **第一批**：只有词面结果，`verdict_partial=true`，`path_status.semantic.status='pending'`。
- **第二批**：词面 + 语义增量，最终 `verdict`，`verdict_partial=false`。
- **chitchat 短路**：`intent=chitchat` 时只 yield 一个 `{verdict:'none', skipped:'chitchat'}` 标记批，不建池、不调 provider、不写日志。

第二批只追加与重排，不撤回（以 `chunk_id` 为锚点）。

## 返回形状

每个批次的字段：

| 字段 | 说明 |
|---|---|
| `verdict` | `answer` / `clue` / `no_hit` / `below_floor` / `unavailable`（见下） |
| `reason` | 判决原因码（`basis_in_top3` / `no_basis_in_top3` / `no_candidates` / `candidates_below_floor` / `single_path_down` / `both_paths_down` ...） |
| `verdict_partial` | 是否只是词面批 |
| `index_snapshot` | 本次查询的索引快照（排序确定性的锚点） |
| `results` | 结果条目数组（字段见下） |
| `path_status` | 两路状态 + 覆盖率 / `aboveFloor` / `request` |
| `codes` | 本次查询的降级/异常码 |

**`verdict` 六取值**（`verdict.mjs` 状态机，先判可用性后判结果）：

| 取值 | 含义 | 后续动作 |
|---|---|---|
| `unavailable` | 任一路 down（**默认值**，不是 `no_hit`） | 报警，不算医学结论 |
| `answer` | top-3 有 `basis` 且 `verdict_cap=full` | 可据以回答 |
| `clue` | 有命中但不够格 / 降级封顶 | 只能当线索 |
| `below_floor` | 有弱候选但都在门槛下 | 看切块/改写，不是补材料 |
| `no_hit` | 真没有候选 | 可能是材料缺 |

> `none` 不是独立取值：它是 `no_hit` + `below_floor` 的合并称呼（§3.7），代码里不单独出现。

**结果条目字段**（`fuse.mjs` `buildResults`）：

`result_id`、`chunk_id`、`section_id`、`doc_id`、`doc_version`、`text`、`title_path`、`char_span`、`basis_hash`、`tier`、`origin`、`authority`、`matched_by`、`ranks`、`fused_rank`、`evidence_grade`（`basis`/`clue`）、`quote_ok`、`support_count`、`occurrences`、`index_snapshot`。

**关键约束**：返回项只带 `rank` 不带分数；语义路发出去的文本只以 `{kind, chars}` 形式出现在 `path_status.semantic.request`，原文不进返回体也不进日志。

## 引用解析

结果条目的 `result_id` 只在**本次查询进程内**有效。用 `cite` 模块解引用：

```js
import { createCiter } from './retrieval/cite.mjs';

const citer = createCiter(results, { dataDir: 'data' });
const r = citer.resolve('r1');   // → { ok, chunk_id, section_id, char_span, basis_hash, title_path }
const q = citer.quote('r1', { start: 0, end: 10 });  // → 块文本子串
const c = citer.check('r1');     // → verified / stale / broken
```

三个状态：`verified`（基底 hash 一致）/ `stale`（材料换版，重比基底 hash 不一致）/ `broken`（基底缺失或结构问题）。落库必须换 `chunk_id`，不能拿进程内 `result_id` 落库。

## 哪些是挂起的

1. **`gates/` 已建立**（`gates/selfcheck.mjs`，2026-12-17）→ 验收 #7 已可执行：剂量/阈值/诊断结论未绑引用 100% 拦，带 `verified` 引用放行；九条验收 9/9。
2. **`floor` / `min_coverage` / `semantic_margin` 未校准** → `verdict_cap` 落 `limited`（只能到 `clue`，`answer` 需人工兜）。校准集（50 正例 / 200 负例）还没出。

**无消费方**：`gap_log`（材料缺口）与 `oov_log`（词典缺口）目前只有写入、没有消费方。两者按 `condition` 聚合后每周看一次（§12.4），没人看就别记这么细。

**`ADR 0003` 复核条件**：分批返回的假设是"真实 `intent` 分布里大部分查询不需要等语义路"。这个假设要等接入会话、拿到真实 `intent` 分布后复核——不属本变更。

## 模块地图

```
retrieval/
  index.mjs    入口 query()（async generator，两批 yield）
  pool.mjs     检索池（四个硬过滤 + index_snapshot + pool.only 守门）
  query.mjs    查询包校验 + 三件改写（归一 / 同义 / 指代）
  lexicon.mjs  词典加载（drugs / colloquial / units / stopwords，版本走内容哈希）
  lexical.mjs  词面路（前缀树最长匹配 + 池内倒排 + 加权覆盖率）
  semantic.mjs 语义路（客户端可注入 + 池内余弦 + 隐私三档 + floor 传导）
  fuse.mjs     融合与去重（RRF + 内容组五步 + 重叠/近似分离）
  verdict.mjs  判决（结果级 gradeOf + 查询级 verdictOf 状态机）
  cite.mjs     引用解析（resolve / quote / check）
  health.mjs   健康（verdictCap + selfCheck 启动自检）
  gap.mjs      缺口日志 / OOV 日志（JSONL，两文件分开）
config/lexicon/ 四份词典表
```

## 测试

```bash
node --test "retrieval/test/*.test.mjs"
```

当前 **153 条单测**全绿（lexicon 18 / skeleton 8 / query 16 / pool 11 / lexical 21 / semantic 19 / fuse 18 / verdict 15 / health 11 / cite 11 / entry 5）。条数与模块对应，`MODULES` 十一块各有用例覆盖。

## 五条不许改的

1. 词面路是 lexicon 切词（覆盖率 = 词面召回率上限），不是 bigram。
2. 入口签名分批返回（`ADR 0003`），`query()` 是 async generator。
3. 两路候选只能从池取（`pool.only()` 守卫），不许事后过滤。
4. 返回项只带 `rank` 不带分数，融合不比分数。
5. 语义路只对同一 `model_version` 算余弦。

详见 `AGENTS.md` 检索线段与 `docs/design/M003-知识检索-v0.1.md`。
