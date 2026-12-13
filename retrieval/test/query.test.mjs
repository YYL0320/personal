// 查询包与改写验收：tasks 3.3 / 3.4

import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeQuery, coreTerms, SOURCES, INTENTS } from '../query.mjs';

const q = (patch) => normalizeQuery({ raw: '我天天吃咸菜，要紧吗', terms: [], condition: ['高血压'], intent: 'risk', ...patch });
const codes = (r) => r.status.degraded.map((d) => d.code);

test('3.3 只收查询包：传患者原话字符串直接抛错', () => {
  assert.throws(() => normalizeQuery('我天天吃咸菜'), /不接受患者原话字符串/);
  assert.throws(() => normalizeQuery(null), /必须是对象/);
  assert.throws(() => normalizeQuery(['a']), /必须是对象/);
});

test('3.3 缺 terms / terms 为空：退化并标原因，不抛错', () => {
  const missing = q({ terms: undefined });
  assert.ok(codes(missing).includes('terms_missing'));
  assert.equal(missing.terms.length, 0);

  const empty = q({ terms: [] });
  assert.ok(codes(empty).includes('terms_empty'));
  assert.equal(empty.status.degradedEver, true);
});

test('3.3 缺 intent：intent 落 null 并标 intent_missing，不许猜成 symptom', () => {
  const r = q({ intent: undefined });
  assert.equal(r.intent, null);
  assert.ok(codes(r).includes('intent_missing'));

  const bad = q({ intent: '随便' });
  assert.equal(bad.intent, null);
  assert.ok(codes(bad).includes('intent_unknown'));
});

test('3.3 缺 condition：不过滤但留痕', () => {
  const r = q({ condition: [] });
  assert.deepEqual(r.condition, []);
  assert.ok(codes(r).includes('condition_missing'));
});

test('3.3 缺 raw：退化，但 terms 还能用', () => {
  const r = normalizeQuery({ terms: [{ term: '钠盐摄入', source: 'raw' }], condition: ['高血压'], intent: 'risk' });
  assert.equal(r.raw, null);
  assert.ok(codes(r).includes('raw_missing'));
  // 核心词只有 1 条；term 总数会更多，因为同义扩展会补进来，那些是 synonym 不进分母
  assert.deepEqual(coreTerms(r).map((t) => t.term), ['钠盐摄入']);
});

test('3.3 history 传多轮：只留最近一轮，其余丢弃并记', () => {
  const r = q({
    terms: [{ term: '钠盐摄入', source: 'raw' }],
    history: [
      { prev_terms: ['二甲双胍'] },
      { prev_terms: ['钠盐摄入', '高血压'] },
    ],
  });
  assert.deepEqual(r.history.prev_terms, ['钠盐摄入', '高血压']);
  assert.ok(r.status.notes.some((n) => n.code === 'history_trimmed' && /2 轮/.test(n.detail)));
});

test('3.3 history 里混进原话：丢掉，不从原话里推断指代', () => {
  const r = q({
    raw: '这个要紧吗',
    terms: [{ term: '钠盐摄入', source: 'raw' }],
    history: { prev_terms: ['钠盐摄入', '我天天吃咸菜要不要紧'] },
  });
  assert.deepEqual(r.history.prev_terms, ['钠盐摄入']);
  assert.ok(r.status.notes.some((n) => n.code === 'history_not_terms'));
});

test('3.3 患者标识一律拒收，结果里一个字节都不留', () => {
  const r = q({ patient_id: 'p-1', session_id: 's-9', 姓名: '张三', id: 'x' });
  for (const key of ['patient_id', 'session_id', '姓名', 'id']) {
    assert.ok(r.status.rejected.includes(key), `${key} 没被记进 rejected`);
  }
  const dump = JSON.stringify(r);
  for (const leak of ['p-1', 's-9', '张三']) {
    assert.equal(dump.includes(leak), false, `${leak} 泄漏进了查询包`);
  }
});

test('3.3 terms 裸字符串能用，但补的 source 要留痕', () => {
  const r = q({ terms: ['钠盐摄入'] });
  assert.equal(r.terms[0].source, 'raw');
  assert.ok(r.status.assumed.some((a) => a.field === 'terms.source'));
});

test('3.3 source 取值不在四值域内：退化，不许静默接受', () => {
  const r = q({ terms: [{ term: '钠盐摄入', source: 'model' }] });
  assert.ok(codes(r).includes('term_source_invalid'));
});

test('3.4 术语归一：口重 → 钠盐摄入，source 仍是 raw，原写法留在 surface', () => {
  const r = q({ raw: '我口重', terms: [{ term: '口重', source: 'raw' }] });
  const hit = r.terms.find((t) => t.term === '钠盐摄入');
  assert.ok(hit, '口重 没被归一成 钠盐摄入');
  assert.equal(hit.source, 'raw');
  assert.equal(hit.surface, '口重');
  assert.equal(r.terms.some((t) => t.term === '口重'), false);
});

test('3.4 一跳同义：扩展词标 synonym、带 from，且不进覆盖率分母', () => {
  const r = q({ raw: '我口重', terms: [{ term: '口重', source: 'raw' }] });
  const synonyms = r.terms.filter((t) => t.source === 'synonym');
  assert.ok(synonyms.length > 0, '一条 synonym 都没产出来——扩展缩回规范词就成空转了');
  assert.ok(synonyms.some((t) => t.term === '咸菜'), '"咸菜"应在扩展词里');
  assert.equal(synonyms[0].from, '钠盐摄入');

  const core = coreTerms(r);
  assert.equal(core.some((t) => t.source === 'synonym'), false, 'synonym 不许进分母');
  assert.deepEqual(core.map((t) => t.term), ['钠盐摄入']);
});

test('3.4 history 为空时不产生任何 source=context', () => {
  const r = q({ raw: '这个要紧吗', terms: [{ term: '钠盐摄入', source: 'raw' }] });
  assert.equal(r.terms.some((t) => t.source === 'context'), false);
  assert.ok(r.status.notes.some((n) => n.code === 'context_unavailable'));
});

test('3.4 有指代词 + 有上一轮：补 context，且 context 计入分母', () => {
  const r = q({
    raw: '这个要紧吗',
    terms: [{ term: '钠盐摄入', source: 'raw' }],
    history: { prev_terms: ['高血压'] },
  });
  const ctx = r.terms.filter((t) => t.source === 'context');
  assert.deepEqual(ctx.map((t) => t.term), ['高血压']);
  assert.ok(coreTerms(r).some((t) => t.source === 'context'), 'context 是内容，分母要算它');
});

test('3.4 没有指代词时，即使有 history 也不补', () => {
  const r = q({
    raw: '盐吃多了怎么办',
    terms: [{ term: '钠盐摄入', source: 'raw' }],
    history: { prev_terms: ['高血压'] },
  });
  assert.equal(r.terms.some((t) => t.source === 'context'), false);
});

test('3.4 改写可回溯：每个 term 的 source 都落在四值域内', () => {
  const r = q({
    raw: '这个二甲双瓜还要吃吗',
    terms: [
      { term: '二甲双瓜', source: 'raw' },
      { term: '二甲双胍', source: 'lexicon' },
    ],
    intent: 'dose',
    history: { prev_terms: ['糖尿病'] },
  });
  for (const t of r.terms) {
    assert.ok(SOURCES.includes(t.source), `${t.term} 的 source 是 ${t.source}`);
  }
  assert.ok(r.terms.some((t) => t.term === '二甲双胍' && t.source === 'raw' && t.surface === '二甲双瓜'));
  assert.ok(INTENTS.includes(r.intent));
});
