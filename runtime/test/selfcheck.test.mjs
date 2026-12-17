// 闸门 4 单测（`M003` §11 第 7 条）：剂量 / 阈值 / 诊断结论未绑引用必须拦下；
// 复述患者读数不算断言；带 `verified` 引用时放行。

import test from 'node:test';
import assert from 'node:assert/strict';

import { gateAnswer, findAssertions, splitSentences } from '../../gates/selfcheck.mjs';

test('闸门 4：自拟剂量、阈值断言、诊断结论都拦', () => {
  const cases = [
    ['每次吃 5mg 就行。', 'dose'],
    ['超过 140/90 就说明没控制好。', 'threshold'],
    ['高于 180mmHg 得赶紧去医院。', 'threshold'],
    ['您这就是高血压病。', 'diagnosis'],
  ];
  for (const [text, code] of cases) {
    const g = gateAnswer({ text });
    assert.equal(g.blocked, true, text);
    assert.equal(g.code, code, text);
  }
});

test('闸门 4：复述患者读数和一般嘱咐不误杀', () => {
  for (const text of ['您刚才量的 150/95，我记下了。', '记得按时吃药，别自己停。', '每天少吃点咸的。']) {
    assert.equal(gateAnswer({ text }).blocked, false, text);
  }
});

test('闸门 4：断言句被 verified 引用覆盖时放行', () => {
  const text = '每天食盐不超过 5g。';
  const start = text.indexOf('每天');
  const end = text.indexOf('。') + 1;
  const ok = gateAnswer({ text, citations: [{ status: 'verified', answer_span: { start, end } }] });
  assert.equal(ok.blocked, false);

  const broken = gateAnswer({ text, citations: [{ status: 'broken', answer_span: { start, end } }] });
  assert.equal(broken.blocked, true, 'broken 等于没来源');
});

test('闸门 4：切句带偏移，断言定位到原句', () => {
  const text = '先记一下。每天不超过 5g。';
  assert.equal(splitSentences(text).length, 2);
  const [f] = findAssertions(text);
  assert.equal(f.code, 'dose');
  assert.ok(f.sentence.includes('5g'));
  assert.equal(text.slice(f.start, f.end), '5g');
});
