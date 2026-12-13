// 判决（design D8）。
//
// 契约：两级。先给每条结果定 evidence_grade ∈ {basis, clue}，
// 再由 grade 汇总出 verdict。两者不许互相回写。
//
// `verdict` 是一台状态机，不是一串 if。取值分两个维度，先可用性后结果（M003 §6.4）：
//
//   可用性：`unavailable`（任一路 down）——默认值，不是 no_hit
//   结果：  `answer` / `clue` / `no_hit` / `below_floor`
//
// §3.7 的 `none` 是 `no_hit` + `below_floor` 的合并称呼，不单独作为取值出现在代码里；
// 单独出现会让"真没有"和"有但不够格"这两本不同日志合流（M003 §6.4）。
//
// 级 1（`gradeOf` / `authorityOf`）已随第 6 组落地：它是 6.5 构造结果条目的必要输入，
// 放在这里而不是 fuse 里，是因为 D8 规定"这一条够不够格"只有一处实现。

/** 两档，字面量写死。出现 `answer`/`none` 一律是 bug：那是查询级 verdict 的取值。 */
export const GRADES = Object.freeze(['basis', 'clue']);

/**
 * 权威度五档，从低到高。顺序就是 `AUTHORITY_RANK` 的数值，别按字母序理解。
 * 取值定义在 M002 §2.2，这里只负责"能不能当依据"的次序（M003 §3.6）。
 */
export const AUTHORITY_ORDER = Object.freeze(['popular', 'internal', 'textbook', 'consensus', 'guideline']);

export const AUTHORITY_RANK = Object.freeze(
  Object.fromEntries(AUTHORITY_ORDER.map((name, i) => [name, i])),
);

/**
 * 缺 `authority` 时按 `tier` 退化（M003 §3.6 的兜底规则）。
 * 退化值只对"历史数据 / 外部摄入没这个字段"生效——它不再承担"字段还没做"的职责，
 * 所以退化发生时必须打标（`degraded: true`），不许悄悄当成真是这个档。
 */
export const AUTHORITY_FALLBACK = Object.freeze({ base: 'textbook', supplement: 'popular' });

/**
 * @param {{ tier?: string, authority?: string }} input
 * @returns {{ value: string, rank: number, degraded: boolean, reason: string|null }}
 */
export function authorityOf({ tier, authority } = {}) {
  if (typeof authority === 'string' && authority in AUTHORITY_RANK) {
    return { value: authority, rank: AUTHORITY_RANK[authority], degraded: false, reason: null };
  }
  const fallback = AUTHORITY_FALLBACK[tier] ?? 'popular';
  return {
    value: fallback,
    rank: AUTHORITY_RANK[fallback],
    degraded: true,
    reason: authority == null ? 'authority_missing' : `authority_unknown:${authority}`,
  };
}

/**
 * 单条结果够不够格当依据（M003 §3.7 表的第一行 / design D8 第一条）。
 *
 * 四个条件全满足才是 `basis`，任何一个不满足就是 `clue`——注意是"降为线索"，
 * 不是"排除"：线索也要给下游，只是不许拿它下结论。
 *
 * `matched_by` 只认"仅语义"这一种失格：两路都命中的药名可以当依据，
 * 只靠语义猜出来的剂量不行（spec「药名剂量阈值不得仅由语义路判定」）。
 *
 * @param {{ tier?: string, authority?: string, quote_ok?: boolean, matched_by?: string[] }} result
 * @returns {'basis' | 'clue'}
 */
export function gradeOf({ tier, authority, quote_ok, matched_by } = {}) {
  const paths = Array.isArray(matched_by) ? matched_by : [];
  const onlySemantic = paths.length === 1 && paths[0] === 'semantic';
  const auth = authorityOf({ tier, authority }).rank;

  if (tier === 'base' && auth >= AUTHORITY_RANK.internal && quote_ok === true && !onlySemantic) {
    return 'basis';
  }
  return 'clue';
}

/** 查询级 verdict 的六个取值。`none` 不在这里：见文件头。 */
export const VERDICTS = Object.freeze(['answer', 'clue', 'no_hit', 'below_floor', 'unavailable']);

/** 两路状态的别名，统一判 down 用。 */
const DOWN = new Set(['unavailable', 'down', 'off']);

/**
 * 查询级判决（M003 §6.4 的状态机，design D8 第二条）。
 *
 * 顺序**不许换**：先判可用性，再判结果。反过来写（先取结果、空了再想为什么）
 * 会把"路坏了"系统性地记成"材料缺"——一条异常就催着人去补一份本来就在库里的材料。
 *
 * 输入是结果的结构属性 + 两路状态，不碰任何分数：
 *   - `lexical` / `semantic`：两路的 `{ status }`，来自 `path_status`
 *   - `results`：融合后的结果条目（已带 `evidence_grade`）
 *   - `gates`：两路门槛是否通过，用来区分 `no_hit`（真没有）与 `below_floor`（有但不够格）
 *   - `verdictCap`：判决上限（`none`/`limited`/`full`，D9），`limited` 时最高只能 `clue`
 *
 * @param {object} input
 * @returns {{ verdict: string, reason: string|null, byGrade: object }}
 */
export function verdictOf({
  lexical = {},
  semantic = {},
  results = [],
  gates = {},
  verdictCap = 'full',
} = {}) {
  const lexDown = DOWN.has(lexical?.status);
  const semDown = DOWN.has(semantic?.status);

  // ① 可用性：任一路 down，连"有没有"都不知道，任何结论都是编的。
  // 注意是"任一路"而非"两路都"（M003 §6.4 第①步：「两路状态里有 down？」）。
  // 写成两路都 down 会把"词面挂了 + 语义正常但结果空"误判成 no_hit——
  // 词面挂的时候，我们连"词面有没有"都不知道，落 no_hit 就是故障伪装成缺口。
  if (lexDown || semDown) {
    return { verdict: 'unavailable', reason: lexDown && semDown ? 'both_paths_down' : 'single_path_down', byGrade: { basis: 0, clue: 0 } };
  }

  // 结果级两档各有多少条，据此汇总——不读任何分数。
  let basis = 0;
  let clue = 0;
  for (const r of results) {
    if (r?.evidence_grade === 'basis') basis += 1;
    else if (r?.evidence_grade === 'clue') clue += 1;
  }
  const byGrade = { basis, clue };

  // ② 结果：有无候选。
  if (results.length === 0) {
    // 有弱候选（两路都跑到了"有东西但没过门槛"）→ below_floor；否则 no_hit。
    const weak =
      (gates?.lexical?.passed === false && (gates.lexical.reason === 'low_coverage' || gates.lexical.reason === 'no_candidate')) ||
      (gates?.semantic?.passed === false && gates.semantic.reason === 'below_floor');
    if (weak) {
      return { verdict: 'below_floor', reason: 'candidates_below_floor', byGrade };
    }
    return { verdict: 'no_hit', reason: 'no_candidates', byGrade };
  }

  // ③ 有候选：单路降级时提高门槛（M003 §6.2）。
  const lexicalDegraded = lexical?.status === 'degraded';
  const semanticDegraded = semantic?.status === 'degraded';

  // 词面降级 → 单路命中（即"仅语义"）不许直接 answer：还需语义 margin 超阈值。
  // 这里只做"单路命中"的结构判定；margin 的数值比较在 7.4 降级阶梯里接（config.semantic_margin）。
  const singlePath = lexicalDegraded && results.every((r) => !(r?.matched_by ?? []).includes('lexical'));

  // 两路皆慢 → 上限 clue。
  if (lexicalDegraded && semanticDegraded) {
    return { verdict: 'clue', reason: 'both_paths_degraded', byGrade };
  }

  // top-3 里有 basis，且该条资格站得住，才 answer。
  const top3 = results.slice(0, 3);
  const hasBasisInTop3 = top3.some((r) => r?.evidence_grade === 'basis');

  if (hasBasisInTop3 && !singlePath) {
    if (verdictCap === 'full') return { verdict: 'answer', reason: 'basis_in_top3', byGrade };
    if (verdictCap === 'limited') return { verdict: 'clue', reason: 'verdict_cap_limited', byGrade };
    return { verdict: 'unavailable', reason: 'verdict_cap_none', byGrade };
  }

  // 有命中但不够格 → clue。
  return { verdict: 'clue', reason: 'no_basis_in_top3', byGrade };
}
