// 判决验收：tasks 7.1–7.5

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AUTHORITY_FALLBACK,
  AUTHORITY_ORDER,
  GRADES,
  VERDICTS,
  authorityOf,
  gradeOf,
  verdictOf,
} from '../verdict.mjs';
import { verdictCap } from '../health.mjs';
import { loadConfig } from '../config.mjs';

const CONFIG = loadConfig();

const result = (over = {}) => ({
  evidence_grade: 'clue',
  tier: 'base',
  authority: 'guideline',
  quote_ok: true,
  matched_by: ['lexical', 'semantic'],
  ...over,
});

const paths = (lexStatus = 'ok', semStatus = 'ok') => ({
  lexical: { status: lexStatus },
  semantic: { status: semStatus },
});

// ------------------------------------------------------------------ 7.1 结果级两档

test('7.1 四个失格条件各降为 clue，四个都满足才是 basis', () => {
  // 全满足 → basis
  assert.equal(gradeOf({ tier: 'base', authority: 'guideline', quote_ok: true, matched_by: ['lexical'] }), 'basis');

  // ① 非 base → clue
  assert.equal(gradeOf({ tier: 'supplement', authority: 'guideline', quote_ok: true, matched_by: ['lexical'] }), 'clue');

  // ② 权威不够 → clue
  assert.equal(gradeOf({ tier: 'base', authority: 'popular', quote_ok: true, matched_by: ['lexical'] }), 'clue');

  // ③ quote_ok 不为 true → clue
  assert.equal(gradeOf({ tier: 'base', authority: 'guideline', quote_ok: false, matched_by: ['lexical'] }), 'clue');

  // ④ 仅语义命中 → clue（药名/剂量/阈值类）
  assert.equal(gradeOf({ tier: 'base', authority: 'guideline', quote_ok: true, matched_by: ['semantic'] }), 'clue');

  // 两路都命中 → 不因"含语义"失格
  assert.equal(gradeOf({ tier: 'base', authority: 'guideline', quote_ok: true, matched_by: ['lexical', 'semantic'] }), 'basis');
});

test('7.1 evidence_grade 只可能是两档，字面量清单不含 answer/none', () => {
  assert.deepEqual(GRADES, ['basis', 'clue']);
});

// ------------------------------------------------------------------ 7.2 查询级汇总

test('7.2 top-3 有 basis → answer；全 supplement → clue；全低于门槛 → below_floor', () => {
  // top-3 有 basis
  const ans = verdictOf({
    ...paths('ok', 'ok'),
    results: [result({ evidence_grade: 'clue' }), result({ evidence_grade: 'basis' }), result()],
    verdictCap: 'full',
  });
  assert.equal(ans.verdict, 'answer');

  // 全 supplement（全 clue）
  const clue = verdictOf({
    ...paths('ok', 'ok'),
    results: [result({ tier: 'supplement', authority: 'popular' }), result({ tier: 'supplement' })],
    verdictCap: 'full',
  });
  assert.equal(clue.verdict, 'clue');

  // 全低于门槛：无候选 + 有弱候选 → below_floor
  const below = verdictOf({
    ...paths('ok', 'ok'),
    results: [],
    gates: { lexical: { passed: false, reason: 'low_coverage' } },
    verdictCap: 'full',
  });
  assert.equal(below.verdict, 'below_floor');
});

test('7.2 单条 basis 不因查询级结论被改写', () => {
  const mixed = [
    result({ evidence_grade: 'basis' }),
    result({ evidence_grade: 'clue', quote_ok: false }), // 基底不一致
  ];
  const out = verdictOf({ ...paths('ok', 'ok'), results: mixed, verdictCap: 'full' });
  assert.equal(out.verdict, 'answer');
  // 单条 grade 不许被回写
  assert.equal(mixed[0].evidence_grade, 'basis');
  assert.equal(mixed[1].evidence_grade, 'clue');
});

// ------------------------------------------------------------------ 7.3 authority 分档

test('7.3 authority 五档有序，缺字段按 tier 退化并标记', () => {
  assert.deepEqual(AUTHORITY_ORDER, ['popular', 'internal', 'textbook', 'consensus', 'guideline']);

  // 正常值不退化
  assert.deepEqual(authorityOf({ tier: 'base', authority: 'guideline' }), {
    value: 'guideline',
    rank: 4,
    degraded: false,
    reason: null,
  });

  // 缺字段 → 退化 + 标记
  assert.equal(authorityOf({ tier: 'base' }).value, 'textbook');
  assert.equal(authorityOf({ tier: 'base' }).degraded, true);
  assert.equal(authorityOf({ tier: 'base' }).reason, 'authority_missing');
  assert.equal(authorityOf({ tier: 'supplement' }).value, 'popular');

  // 未知值也退化
  assert.equal(authorityOf({ tier: 'base', authority: 'whatever' }).value, 'textbook');
  assert.equal(authorityOf({ tier: 'base', authority: 'whatever' }).degraded, true);

  // 退化表兜底
  assert.deepEqual(AUTHORITY_FALLBACK, { base: 'textbook', supplement: 'popular' });
});

test('7.3 权威不压相关性：guideline 只沾边不越过正中靶心的 internal', () => {
  // gradeOf 只看"能不能当依据"，不看"谁在前"。排序的次序在 fuse.compareFused 里，
  // 权威只做同分 tie-break，不做乘数。这里验证 authority 值本身不改变相关性判断：
  // 一条 internal 的 base 与一条 guideline 的 base，同样满足资格条件时都是 basis，
  // 权威度不参与"是不是依据"的加权。
  assert.equal(gradeOf({ tier: 'base', authority: 'internal', quote_ok: true, matched_by: ['lexical'] }), 'basis');
  assert.equal(gradeOf({ tier: 'base', authority: 'guideline', quote_ok: true, matched_by: ['lexical'] }), 'basis');
  // 但 popular 不行（权威门槛是 ≥ internal）
  assert.equal(gradeOf({ tier: 'base', authority: 'popular', quote_ok: true, matched_by: ['lexical'] }), 'clue');
});

// ------------------------------------------------------------------ 7.4 降级阶梯

test('7.4 词面降级后单路命中（仅语义）不判 answer', () => {
  const onlySemantic = [result({ matched_by: ['semantic'], evidence_grade: 'clue' })];
  // 词面降级，语义正常：单路命中，即使有 basis 也不许 answer
  const out = verdictOf({
    lexical: { status: 'degraded' },
    semantic: { status: 'ok' },
    results: onlySemantic,
    verdictCap: 'limited',
  });
  assert.equal(out.verdict, 'clue');

  // 对照：两路都正常时，仅语义命中的结果 grade 本来就是 clue，也不会 answer
  const normal = verdictOf({
    ...paths('ok', 'ok'),
    results: [result({ matched_by: ['semantic'] })],
    verdictCap: 'full',
  });
  assert.equal(normal.verdict, 'clue');
});

test('7.4 降级时判 answer 的数量不高于正常态（同一批查询）', () => {
  // 用同一批结果跑：正常态 vs 词面降级态
  const batch = [
    result({ evidence_grade: 'basis', matched_by: ['lexical', 'semantic'] }),
    result({ evidence_grade: 'basis', matched_by: ['semantic'] }), // 仅语义
    result({ evidence_grade: 'clue', tier: 'supplement' }),
  ];

  const normal = verdictOf({ ...paths('ok', 'ok'), results: batch, verdictCap: 'full' });
  const degraded = verdictOf({
    lexical: { status: 'degraded' },
    semantic: { status: 'ok' },
    results: batch,
    verdictCap: 'limited',
  });

  const normalAnswers = normal.verdict === 'answer' ? 1 : 0;
  const degradedAnswers = degraded.verdict === 'answer' ? 1 : 0;
  assert.ok(degradedAnswers <= normalAnswers, `降级后 answer 数（${degradedAnswers}）不许高于正常态（${normalAnswers}）`);
});

test('7.4 两路皆慢：上限 clue', () => {
  const out = verdictOf({
    lexical: { status: 'degraded' },
    semantic: { status: 'degraded' },
    results: [result({ evidence_grade: 'basis' })],
    verdictCap: 'limited',
  });
  assert.equal(out.verdict, 'clue');
});

// ------------------------------------------------------------------ 7.5 默认值 unavailable

test('7.5 两路都 down → unavailable，不是 no_hit', () => {
  const out = verdictOf({
    lexical: { status: 'unavailable' },
    semantic: { status: 'unavailable' },
    results: [],
    verdictCap: 'none',
  });
  assert.equal(out.verdict, 'unavailable');
  assert.equal(out.reason, 'both_paths_down');
});

test('7.5 两路正常但无候选 → no_hit（真没有）', () => {
  const out = verdictOf({
    ...paths('ok', 'ok'),
    results: [],
    gates: {},
    verdictCap: 'full',
  });
  assert.equal(out.verdict, 'no_hit');
});

test('7.5 单路 down → unavailable，不是 no_hit（§6.4 第①步：任一路 down）', () => {
  // 词面挂了 + 语义正常但结果空：不能落 no_hit，否则就是"故障伪装成缺口"。
  const out = verdictOf({
    lexical: { status: 'unavailable' },
    semantic: { status: 'ok' },
    results: [],
    gates: { semantic: { passed: false } },
    verdictCap: 'full',
  });
  assert.equal(out.verdict, 'unavailable');
  assert.equal(out.reason, 'single_path_down');
});

test('7.5 verdict 取值清单：none 不是独立取值', () => {
  assert.deepEqual(VERDICTS, ['answer', 'clue', 'no_hit', 'below_floor', 'unavailable']);
  assert.ok(!VERDICTS.includes('none'), 'none 是 no_hit+below_floor 的合并称呼，不单独出现');
});

// ------------------------------------------------------------------ 与 verdictCap 的衔接

test('7.x verdict_cap 限制判决上限', () => {
  const batch = [result({ evidence_grade: 'basis' })];

  // full → 能 answer
  assert.equal(verdictOf({ ...paths('ok', 'ok'), results: batch, verdictCap: 'full' }).verdict, 'answer');

  // limited → 只能到 clue
  assert.equal(verdictOf({ ...paths('ok', 'ok'), results: batch, verdictCap: 'limited' }).verdict, 'clue');

  // none → unavailable（不许给知识性回答）
  assert.equal(verdictOf({ ...paths('ok', 'ok'), results: batch, verdictCap: 'none' }).verdict, 'unavailable');
});

test('7.x verdictCap 三值合成与 floor 未校准传导', () => {
  // 全绿 + floor 已校准 → full
  const calibratedConfig = {
    entry: (key) => (key === 'floor' ? { calibrated: true, value: 0.62 } : CONFIG.entry(key)),
  };
  assert.equal(
    verdictCap({ lexical: { status: 'ok' }, semantic: { status: 'ok' }, lexiconOk: true, config: calibratedConfig }),
    'full',
  );

  // floor 未校准 → limited（真实 config 里 floor 就是 false）
  assert.equal(verdictCap({ lexical: { status: 'ok' }, semantic: { status: 'ok' }, lexiconOk: true, config: CONFIG }), 'limited');

  // 两路 down → none
  assert.equal(
    verdictCap({ lexical: { status: 'unavailable' }, semantic: { status: 'unavailable' }, config: calibratedConfig }),
    'none',
  );
});
