// 词面路验收：tasks 4.1–4.6（含 3.7 的词面半边）
//
// 这一组测的是"词面路能不能当前面的地板"：切词准不准、倒排对不对、覆盖率会不会被
// 扩展词或生词糊弄、门槛过不去时是不是真的不给结果、慢的时候会不会自报。
// 依据：docs/design/M003-知识检索-v0.1.md §3.2、§6.1、§6.2；openspec design D1/D2/D5。

import test from 'node:test';
import assert from 'node:assert/strict';

import { getLexicon, buildPool, normalizeQuery, lexical } from '../index.mjs';

const lx = getLexicon();

/** 每个块用独立 doc_id，免得被"只留最新版本"这条过滤掉。 */
let seq = 0;
function block(text, over = {}) {
  seq += 1;
  return {
    chunk_id: `b${seq}`,
    doc_id: `d${seq}`,
    doc_version: 1,
    section_id: `s${seq}`,
    text,
    conditions: ['高血压'],
    tier: 'base',
    authority: 'guideline',
    span: { start: 0, end: text.length },
    basis_hash: `h${seq}`,
    usable: true,
    title_path: '["测试"]',
    ...over,
  };
}

function mkPool(texts) {
  return buildPool({
    blocks: texts.map((t) => (typeof t === 'string' ? block(t) : block(t.text, t))),
    condition: ['高血压'],
    lexiconVersion: lx.version,
  });
}

/** 配置桩：只提供词面路用到的三项，其余一律抛错（防止实现偷偷加依赖）。 */
function cfg(over = {}) {
  const values = { per_path_top_k: 50, min_coverage: 0.5, lexical_slow_ms: 50, ...over };
  return {
    get(key) {
      if (!(key in values)) throw new Error(`配置桩里没有 ${key}`);
      return values[key];
    },
    has: (key) => key in values,
  };
}

const findChunk = (pool, needle) => pool.blocks.find((b) => b.text.includes(needle)).chunk_id;

// ── 4.1 切词 ─────────────────────────────────────────────────────────────────

test('4.1 停用词切断未登录词：两个生词各成一条，不并成一段', () => {
  const r = lexical.tokenize('血管内皮，同型半胱氨酸', { lexicon: lx });
  assert.deepEqual(r.terms, [], '这两个词都不在词典里，不该出任何词');
  assert.deepEqual(
    r.oov.map((o) => o.text),
    ['血管内皮', '同型半胱氨酸'],
    '标点是断点，两段生词必须分开——并成一段就没法当两个补词项',
  );
  assert.equal(r.oov[1].len, 6);
});

test('4.1 单字停用词会切断生词，这是有意的取舍', () => {
  const r = lexical.tokenize('血管内皮功能', { lexicon: lx });
  assert.deepEqual(r.oov.map((o) => o.text), ['血管内皮功'], '"能"是情态停用词，会在它前面断');

  // 为什么不改成"单字停用词不切断"：那样"我的""吃了"这类片段会变成高频伪生词，
  // 每次提问都往分母里塞一个必然不命中的成员，比"复合词被截短"严重得多。
  // 截短的代价只是补词时多看一眼，噪声的代价是词面路整体不可用。
  const filler = lexical.tokenize('我的血压高', { lexicon: lx });
  assert.deepEqual(filler.terms.map((t) => t.term), ['高血压']);
  assert.deepEqual(filler.oov, [], '"我""的"若不切断，会留下"我的"这种两字伪生词');
});

test('4.1 停用词不断词时会被吞掉：我/天天/吃/要紧/吗 都不是词', () => {
  const r = lexical.tokenize('我天天吃咸菜，要紧吗', { lexicon: lx });
  assert.deepEqual(r.terms.map((t) => t.term), ['钠盐摄入']);
  assert.equal(r.terms[0].surface, '咸菜', 'surface 要留原写法，索引侧靠它接同义扩展');
  assert.deepEqual(r.oov, [], '停用词全被认出来了，一个生词都不该有');
});

test('4.1 词优先于停用词：吃的比"吃"长、心慌出冷汗比"心慌"长', () => {
  assert.deepEqual(
    lexical.tokenize('吃咸了', { lexicon: lx }).terms.map((t) => t.term),
    ['钠盐摄入'],
    '"吃咸了"整串是别名，"吃"是停用词——长的那条必须赢，否则整句只剩填充词',
  );
  assert.deepEqual(
    lexical.tokenize('心慌出冷汗', { lexicon: lx }).terms.map((t) => t.term),
    ['低血糖'],
    '"心慌"是心悸、"心慌出冷汗"是低血糖，切错就是把低血糖读成心悸',
  );
});

test('4.1 数字+单位成整词：5 克 与 5mg 分开，时间不是词', () => {
  assert.equal(lexical.tokenize('5 克', { lexicon: lx }).terms[0].term, '5g');
  assert.equal(lexical.tokenize('5mg', { lexicon: lx }).terms[0].term, '5mg');
  assert.notEqual(
    lexical.tokenize('5g', { lexicon: lx }).terms[0].term,
    lexical.tokenize('5mg', { lexicon: lx }).terms[0].term,
  );

  const duration = lexical.tokenize('吃了3个月', { lexicon: lx });
  assert.deepEqual(duration.terms, [], '3个月 是病程描述，不是剂量也不是阈值');
  assert.deepEqual(duration.oov, [], '它也不该进 OOV：进了就等于给每次"吃了多久"扣覆盖率');
});

test('4.1 血压值是一个词：150/90 与 150/90mmHg 切出同一个 term，且不留生词', () => {
  // 患者最常说的就是裸数字。以前切成 `150`、`90` 两个生词，覆盖率被无端扣两次，
  // 而材料里写的是 `140/90mmHg`——同一个概念在索引里两套写法，词面路永远不命中。
  const forms = ['血压150/90要紧吗', '血压150/90mmHg高吗', '我最近血压 150 / 90 了'];
  for (const raw of forms) {
    const r = lexical.tokenize(raw, { lexicon: lx });
    const dose = r.terms.find((t) => t.kind === 'dose');
    assert.ok(dose, `"${raw}" 应该切出一个剂量整词`);
    assert.equal(dose.term, '150/90', `"${raw}" 的血压值应归一到 150/90，实际 ${dose.term}`);
    assert.deepEqual(r.oov, [], `"${raw}" 不该留生词，实际 ${r.oov.map((o) => o.text).join(',')}`);
  }

  // 半片不能被当成血压：分子小于分母就不是血压的形状
  assert.equal(lexical.tokenize('吃了1/2片', { lexicon: lx }).terms[0].term, '1/2片');
});

// ── 4.2 倒排 ─────────────────────────────────────────────────────────────────

test('4.2 池内倒排：df 数的是"有几块提到这个概念"，不是提到几次', () => {
  const pool = mkPool(['高血压患者', '高血压，咸菜', '胸闷']);
  const idx = lexical.getIndex(pool, lx);

  assert.equal(idx.dfOf('高血压'), 2);
  assert.equal(idx.dfOf('钠盐摄入'), 1, '块里写的是"咸菜"，规范词也要有 posting');
  assert.equal(idx.dfOf('咸菜'), 1, '原始写法单独一条，同义扩展靠它命中');
  assert.equal(idx.dfOf('胸闷'), 1);
  assert.equal(idx.dfOf('二甲双胍'), 0, '材料里没有的词 df 必须是 0');
  assert.ok(idx.postingCount >= 4);
});

test('4.2 索引按池缓存：同一个池第二次取回来是同一个对象，快照跟着池走', () => {
  const pool = mkPool(['高血压']);
  const idx = lexical.getIndex(pool, lx);
  assert.equal(lexical.getIndex(pool, lx), idx, '池不可变，索引不该重建');
  assert.equal(idx.snapshot, pool.snapshot, '索引与池必须是同一个快照，否则两者会不同步');
  assert.equal(idx.lexiconVersion, lx.version);
});

// 1500 块的合成池只建一次，4.2 与 4.6 共用（建索引是这组最贵的动作）
let bigPool = null;
const TERMS = [
  '高血压', '降压药', '硝苯地平', '氢氯噻嗪', '缬沙坦', '美托洛尔', '糖尿病', '二甲双胍',
  '低血糖', '胸闷', '胸痛', '头晕', '心悸', '随访', '运动', '吸烟', '饮酒', '肥胖',
  '减重', '干咳', '下肢水肿', '夜尿增多', '蛋白尿', '糖化血红蛋白', '空腹血糖', '餐后血糖',
  '钠盐摄入', '家庭自测血压',
];

function buildBigPool() {
  if (bigPool) return bigPool;
  const blocks = [];
  for (let i = 0; i < 1500; i += 1) {
    const picks = [TERMS[i % TERMS.length], TERMS[(i * 7 + 3) % TERMS.length], TERMS[(i * 13 + 5) % TERMS.length]];
    blocks.push({
      chunk_id: `c${i}`,
      doc_id: `d${i % 50}`,
      doc_version: 1,
      section_id: `s${i}`,
      text: `第${i}段：患者${picks[0]}，同时存在${picks[1]}与${picks[2]}，建议规范治疗并定期复诊。`,
      conditions: ['高血压'],
      tier: 'base',
      authority: 'guideline',
      span: { start: i, end: i + 40 },
      basis_hash: `h${i}`,
      usable: true,
      title_path: '["合成"]',
    });
  }
  bigPool = buildPool({ blocks, condition: ['高血压'], lexiconVersion: lx.version });
  return bigPool;
}

test('4.2 1500 块建索引是一次性成本，打印实测值', () => {
  const pool = buildBigPool();
  const startedAt = performance.now();
  const idx = lexical.buildInvertedIndex(pool, { lexicon: lx });
  const ms = performance.now() - startedAt;

  console.log(`    [4.2] 1500 块：键 ${idx.terms} / posting ${idx.postingCount} / 建索引 ${ms.toFixed(1)}ms`);
  assert.ok(idx.terms > 20, '合成语料覆盖了 28 个概念，索引键不该只有几个');
  // 这一步是启动成本，不占 20ms 首屏预算；给一个宽松上限只防"退化成平方复杂度"
  assert.ok(ms < 3000, `1500 块建索引 ${ms.toFixed(0)}ms，已经不像一次性成本了`);
});

// ── 4.3 覆盖率 ───────────────────────────────────────────────────────────────

test('4.3 分母只算核心词：同义扩展一条都不进', () => {
  const pool = mkPool(['高血压，爱吃咸菜']);
  const q = normalizeQuery({ raw: '口重', terms: [{ term: '口重', source: 'raw' }], condition: ['高血压'], intent: 'risk' });
  const r = lexical.lexicalSearch(q, pool, { lexicon: lx, config: cfg() });

  assert.deepEqual(r.coverage.terms, ['钠盐摄入'], '"口重"归一成"钠盐摄入"，扩展出来的写法不许进分母');
  const expansions = lx.expand('钠盐摄入').filter((s) => s !== '钠盐摄入');
  for (const surface of expansions) {
    assert.ok(!r.coverage.terms.includes(surface), `扩展词 "${surface}" 混进分母了，覆盖率会被堆高`);
  }
  assert.equal(r.coverage.ratio, 1, '核心词命中就是全覆盖，扩展词多少条都不影响');
});

test('4.3 未登录词进分母且必然未命中，把比值压下去', () => {
  const pool = mkPool(['高血压患者应限盐']);
  const q = normalizeQuery({
    raw: '高血压和同型半胱氨酸',
    terms: [{ term: '高血压', source: 'raw' }],
    condition: ['高血压'],
    intent: 'risk',
  });
  const r = lexical.lexicalSearch(q, pool, { lexicon: lx, config: cfg() });

  assert.ok(r.oov.some((o) => o.text === '同型半胱氨酸'), '生词要出现在 oov 里，它是补词清单');
  assert.ok(r.coverage.ratio < 1, '生词如果被从分母里去掉，比值就会虚高到 1');
  assert.ok(r.coverage.unmatched.includes('同型半胱氨酸'));
});

test('4.3 单字不进分母', () => {
  const r = lexical.tokenize('痛呀', { lexicon: lx });
  assert.deepEqual(r.oov, [], '单字"痛"不是词，也不是值得记的生词');
  assert.deepEqual(r.terms, []);
});

// ── 4.4 进池门槛 ─────────────────────────────────────────────────────────────

test('4.4 覆盖率不足：hits 为空、weak 有候选（后者只给缺口日志）', () => {
  const pool = mkPool(['高血压患者', '高血压，规范治疗']);
  const q = normalizeQuery({
    raw: '高血压和二甲双胍',
    terms: [
      { term: '高血压', source: 'raw' },
      { term: '二甲双胍', source: 'raw' },
    ],
    condition: ['高血压'],
    intent: 'dose',
  });
  const r = lexical.lexicalSearch(q, pool, { lexicon: lx, config: cfg() });

  assert.ok(r.coverage.ratio < 0.5, `覆盖率 ${r.coverage.ratio} 应该低于门槛，否则这条用例测不到东西`);
  assert.equal(r.gate.passed, false);
  assert.equal(r.gate.reason, 'low_coverage');
  assert.deepEqual(r.hits, [], '没过门槛就一条都不许进结果集');
  assert.ok(r.weak.length > 0, '候选要留着，缺口日志的 weak_candidates 靠它');
});

test('4.4 只命中常见词不算：最高 IDF 的核心词必须出现在块里', () => {
  const pool = mkPool(['高血压患者', '高血压患者服用二甲双胍']);
  const q = normalizeQuery({
    raw: '高血压和二甲双胍',
    terms: [
      { term: '高血压', source: 'raw' },
      { term: '二甲双胍', source: 'raw' },
    ],
    condition: ['高血压'],
    intent: 'dose',
  });
  const r = lexical.lexicalSearch(q, pool, { lexicon: lx, config: cfg() });

  assert.equal(r.gate.passed, true, '两个词都有块命中，覆盖率是 1');
  assert.deepEqual(r.gate.topTerms, ['二甲双胍'], '二甲双胍 df=1，是这里最稀的词');
  assert.equal(r.hits.length, 1, '只提"高血压"的那块必须被刷掉——它正是"看着相关"的噪声');
  assert.equal(r.hits[0].chunk_id, findChunk(pool, '二甲双胍'));
  assert.equal(r.hits[0].rank, 1);
});

test('4.4 返回项只有 rank 与命中词，没有可以拿来比大小的字段', () => {
  const pool = mkPool(['高血压患者应限盐', '高血压，爱吃咸菜']);
  const q = normalizeQuery({ raw: '咸菜', terms: [{ term: '咸菜', source: 'raw' }], condition: ['高血压'], intent: 'risk' });
  const r = lexical.lexicalSearch(q, pool, { lexicon: lx, config: cfg() });

  assert.ok(r.hits.length > 0);
  for (const hit of r.hits) {
    assert.deepEqual(Object.keys(hit).sort(), ['chunk_id', 'matched', 'rank'], '结果项字段被改动了');
  }
  assert.equal(JSON.stringify(r.hits).match(/score|bm25|cos\b|idf|weight/i), null, '分数不许外泄（design D5）');
  assert.equal(JSON.stringify(r.hits).includes('NaN'), false);
});

test('4.4 排序是稳定序：同样输入两次，命中顺序逐位相同', () => {
  const pool = mkPool(['高血压患者', '高血压，规范治疗', '高血压，爱吃咸菜']);
  const q = normalizeQuery({ raw: '高血压', terms: [{ term: '高血压', source: 'raw' }], condition: ['高血压'], intent: 'risk' });
  const a = lexical.lexicalSearch(q, pool, { lexicon: lx, config: cfg() }).hits.map((h) => h.chunk_id);
  const b = lexical.lexicalSearch(q, pool, { lexicon: lx, config: cfg() }).hits.map((h) => h.chunk_id);
  assert.deepEqual(a, b);
  assert.deepEqual([...a].sort(), a, '同分时按 chunk_id 排，不该随 Map 遍历顺序飘');
});

// ── 4.5 词典不可用 ───────────────────────────────────────────────────────────

test('4.5 词典版本为空：自报 unavailable，且一条词面命中都不给', () => {
  const pool = mkPool(['高血压患者应限盐']);
  const q = normalizeQuery({ raw: '高血压', terms: [{ term: '高血压', source: 'raw' }], condition: ['高血压'], intent: 'risk' });
  const r = lexical.lexicalSearch(q, pool, { lexicon: { ...lx, version: '' }, config: cfg() });

  assert.equal(r.status, 'unavailable', '词典没加载时不许"尽力而为"（M003 §6.1 故障 3）');
  assert.deepEqual(r.hits, []);
  assert.deepEqual(r.weak, [], '连降级候选都不给：它的失败方式是"返回一堆看着正常的结果"');
  assert.equal(r.codes[0].code, 'lexicon_unavailable');
  assert.equal(r.gate.passed, false);
});

test('4.5 空池不伪装成 no_hit：报 pool_empty', () => {
  const pool = buildPool({ blocks: [], condition: ['高血压'], lexiconVersion: lx.version });
  const q = normalizeQuery({ raw: '高血压', terms: [{ term: '高血压', source: 'raw' }], condition: ['高血压'], intent: 'risk' });
  const r = lexical.lexicalSearch(q, pool, { lexicon: lx, config: cfg() });

  assert.equal(r.status, 'degraded');
  assert.equal(r.gate.reason, 'pool_empty');
  assert.ok(r.codes.some((c) => c.code === 'pool_empty'));
});

// ── 3.7 词面半边：候选不许超出池 ─────────────────────────────────────────────

test('3.7 单块池里，词面候选不超过一块', () => {
  const pool = mkPool(['高血压患者应限盐']);
  const q = normalizeQuery({ raw: '高血压', terms: [{ term: '高血压', source: 'raw' }], condition: ['高血压'], intent: 'risk' });
  const r = lexical.lexicalSearch(q, pool, { lexicon: lx, config: cfg() });

  assert.ok(r.hits.length <= pool.size);
  for (const hit of r.hits) assert.ok(pool.byId(hit.chunk_id), '出现池外块说明"事后过滤"混回来了');
});

// ── 4.6 延迟 ─────────────────────────────────────────────────────────────────

test('4.6 1500 块 top-50：打印 p50/p95，目标 10ms', () => {
  const pool = buildBigPool();
  const q = normalizeQuery({
    raw: '降压药要一直吃吗',
    terms: [{ term: '降压药', source: 'raw' }],
    condition: ['高血压'],
    intent: 'howto',
  });

  lexical.getIndex(pool, lx); // 预热：建索引是启动成本，不计入单次查询
  for (let i = 0; i < 20; i += 1) lexical.lexicalSearch(q, pool, { lexicon: lx, config: cfg() });

  const samples = [];
  for (let i = 0; i < 100; i += 1) {
    const startedAt = performance.now();
    lexical.lexicalSearch(q, pool, { lexicon: lx, config: cfg() });
    samples.push(performance.now() - startedAt);
  }
  samples.sort((a, b) => a - b);
  const p50 = samples[50];
  const p95 = samples[95];
  console.log(`    [4.6] 1500 块 top-50：p50 ${p50.toFixed(2)}ms / p95 ${p95.toFixed(2)}ms`);

  assert.ok(p95 < 10, `p95 ${p95.toFixed(2)}ms 超过 §9 的 10ms 目标`);
});

test('4.6 单次超过 lexical_slow_ms 时自报 degraded:lexical', () => {
  const pool = mkPool(['高血压患者应限盐']);
  const q = normalizeQuery({ raw: '高血压', terms: [{ term: '高血压', source: 'raw' }], condition: ['高血压'], intent: 'risk' });

  const fast = lexical.lexicalSearch(q, pool, { lexicon: lx, config: cfg() });
  assert.equal(fast.status, 'ok');
  assert.equal(fast.codes.length, 0);

  const slow = lexical.lexicalSearch(q, pool, { lexicon: lx, config: cfg({ lexical_slow_ms: 0 }) });
  assert.equal(slow.status, 'degraded', '慢不是错，但必须让调用方看见，好把 verdict 上限压下来');
  assert.ok(slow.codes.some((c) => c.code === 'lexical_slow'));
  assert.ok(slow.hits.length > 0, '慢不等于不可用：命中照常给，只是标了降级');
});
