// M006 §8.3：读法归一化单测

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeReadForm,
  integerToChinese,
  numberToChinese,
  stripStageTags,
  LETTER_NAMES,
} from '../readform.mjs';

test('读法：整数与中文数字', () => {
  assert.equal(integerToChinese('0'), '零');
  assert.equal(integerToChinese('10'), '十');
  assert.equal(integerToChinese('11'), '十一');
  assert.equal(integerToChinese('20'), '二十');
  assert.equal(integerToChinese('101'), '一百零一');
  assert.equal(integerToChinese('110'), '一百一十');
  assert.equal(integerToChinese('135'), '一百三十五');
  assert.equal(integerToChinese('1001'), '一千零一');
  assert.equal(integerToChinese('10001'), '一万零一');
  assert.equal(numberToChinese('3.14'), '三点一四');
  assert.equal(numberToChinese('0.5'), '零点五');
});

test('读法：百分比 / 小数 / 范围 / 单位', () => {
  assert.equal(normalizeReadForm('95%'), '百分之九十五');
  assert.equal(normalizeReadForm('3.14'), '三点一四');
  assert.equal(normalizeReadForm('3.5%'), '百分之三点五');
  assert.equal(normalizeReadForm('每天吃5mg，一天一次'), '每天吃五毫克，一天一次');
  assert.equal(normalizeReadForm('食盐不超过5g'), '食盐不超过五克');
  assert.equal(normalizeReadForm('5g 和 5mg 不一样'), '五克 和 五毫克 不一样');
  assert.equal(normalizeReadForm('血压150/90mmHg'), '血压一百五十和九十毫米汞柱');
  assert.equal(normalizeReadForm('限盐 3~5克'), '限盐 三到五克');
  assert.equal(normalizeReadForm('人口服 100mg/dL'), '人口服 一百毫克每分升');
  assert.equal(normalizeReadForm('浓度 5mmol/L'), '浓度 五毫摩尔每升');
});

test('读法：血压读数模板（与 v0.3 §4.4 回读一致）', () => {
  assert.equal(normalizeReadForm('135/85'), '一百三十五和八十五');
  assert.equal(normalizeReadForm('135 / 85'), '一百三十五和八十五');
  assert.equal(normalizeReadForm('血压 150/90'), '血压 一百五十和九十');
  // 合理性校验不过的比值不当血压模板
  assert.notEqual(normalizeReadForm('85/135'), '八十五和一百三十五');
});

test('读法：英文缩写逐字母读', () => {
  assert.equal(normalizeReadForm('RAG'), '阿尔诶吉');
  assert.equal(normalizeReadForm('ACEI 类药'), `${LETTER_NAMES.A}${LETTER_NAMES.C}${LETTER_NAMES.E}${LETTER_NAMES.I} 类药`);
  assert.equal(normalizeReadForm('OK'), '欧凯');
});

test('读法：剥掉情绪 / 手势 / 舞台标签，保留正文与标点', () => {
  assert.equal(stripStageTags('[微笑] 您好（停顿）'), ' 您好');
  assert.equal(normalizeReadForm('[微笑] 您好（停顿）'), '您好');
  assert.equal(normalizeReadForm('【严肃】请马上就医！'), '请马上就医！');
  assert.equal(normalizeReadForm('（点头）我记下了。'), '我记下了。');
  assert.equal(stripStageTags('*点头示意*好的'), '好的');
  assert.equal(stripStageTags('<smile>嗯。</smile>'), '嗯。');
  // 非舞台说明的括号内容别误删
  assert.equal(stripStageTags('（血压）'), '血压');
});

test('读法：非字符串抛错，空串返回空串（由引擎判级）', () => {
  assert.throws(() => normalizeReadForm(null), TypeError);
  assert.throws(() => normalizeReadForm(123), TypeError);
  assert.equal(normalizeReadForm(''), '');
  assert.equal(normalizeReadForm('   '), '');
  assert.equal(normalizeReadForm('[微笑]'), '');
});

test('读法：药名与阿拉伯数字混排', () => {
  assert.equal(normalizeReadForm('氨氯地平每天1片'), '氨氯地平每天一片');
  assert.equal(normalizeReadForm('2型糖尿病'), '二型糖尿病');
});
