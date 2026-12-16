// M006 §8.3：拼音声韵单测

import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePinyinText, decomposePinyin, splitTone } from '../pinyin.mjs';
import { planSyllable, shapeAt, sumShape, SHAPES } from '../shape.mjs';
import { loadConfig } from '../config.mjs';

const CONFIG = await loadConfig();
const parse = (text, opts) => parsePinyinText(text, opts).syllables;
const plansOf = (text, opts) => parse(text, opts).map(planSyllable);

test('拼音：声韵拆解（含 y/w 拼写还原与 j/q/x + u → ü）', () => {
  assert.deepEqual(decomposePinyin('xue'), { initial: 'x', final: 'üe', apical: false });
  assert.deepEqual(decomposePinyin('ju'), { initial: 'j', final: 'ü', apical: false });
  assert.deepEqual(decomposePinyin('quan'), { initial: 'q', final: 'üan', apical: false });
  assert.deepEqual(decomposePinyin('yu'), { initial: 'y', final: 'ü', apical: false });
  assert.deepEqual(decomposePinyin('ye'), { initial: 'y', final: 'ie', apical: false });
  assert.deepEqual(decomposePinyin('wu'), { initial: 'w', final: 'u', apical: false });
  assert.deepEqual(decomposePinyin('wei'), { initial: 'w', final: 'uei', apical: false });
  assert.deepEqual(decomposePinyin('zhi'), { initial: 'zh', final: 'i', apical: true });
  assert.deepEqual(decomposePinyin('si'), { initial: 's', final: 'i', apical: true });
  assert.deepEqual(decomposePinyin('lü'), { initial: 'l', final: 'ü', apical: false });
  assert.deepEqual(splitTone('xue4'), { pinyin: 'xue', tone: 4 });
});

test('拼音：多音字按词组级词典定音（血压 xuè yā，不是 xiě）', () => {
  const sy = parse('血压');
  assert.deepEqual(sy.map((s) => s.pinyin), ['xue', 'ya']);
  assert.deepEqual(sy.map((s) => s.tone), [4, 1]);
  assert.equal(sy[0].source, 'phrase');
  // 银行 / 行走；睡觉 / 觉得；吃了（了读 le）
  assert.deepEqual(parse('银行').map((s) => s.pinyin), ['yin', 'hang']);
  assert.deepEqual(parse('行走').map((s) => s.pinyin), ['xing', 'zou']);
  assert.deepEqual(parse('睡觉').map((s) => s.pinyin), ['shui', 'jiao']);
  assert.deepEqual(parse('觉得').map((s) => s.pinyin), ['jue', 'de']);
  assert.equal(parse('吃了')[1].tone, 0);
});

test('拼音：药名 / 商品名按 meds 拼音表定音（与 lexicon 同源）', () => {
  const p = parse('氨氯地平');
  assert.deepEqual(p.map((s) => s.pinyin + s.tone), ['an1', 'lü4', 'di4', 'ping2']);
  assert.equal(p[0].source, 'phrase');
  assert.equal(p[0].phrase, '氨氯地平');
  assert.deepEqual(parse('二甲双胍').map((s) => s.pinyin), ['er', 'jia', 'shuang', 'gua']);
  // 商品名 络活喜 / 拜新同 也能从药名表读出来
  assert.deepEqual(parse('络活喜').map((s) => s.pinyin), ['luo', 'huo', 'xi']);
});

test('拼音：词典未命中 → 单字兜底，标 unknown 且形状层不配声母起音', () => {
  const custom = {
    single: { 好: 'hao3' },
    phrases: {},
    meds: {},
  };
  const sy = parse('好龘', custom);
  assert.equal(sy.length, 2);
  assert.equal(sy[0].source, 'single');
  assert.equal(sy[1].source, 'fallback');
  assert.equal(sy[1].unknown, true);
  const plans = sy.map(planSyllable);
  assert.equal(plans[0].onset?.type, 'velar');
  assert.equal(plans[1].onset, null);
  const shape = shapeAt(plans[1], 0.5, CONFIG, 180);
  assert.deepEqual(Object.keys(shape), ['A', 'I', 'U', 'E', 'O']);
  assert.equal(shape.A, 1);
  assert.equal(shape.I + shape.U + shape.E + shape.O, 0);
});

test('拼音：标点作为停顿标记、不生成音节', () => {
  const out = parsePinyinText('你好，啊！');
  assert.deepEqual(out.syllables.map((s) => s.char), ['你', '好', '啊']);
  assert.deepEqual(out.pauses.map((p) => p.char), ['，', '！']);
  assert.equal(out.pauses[0].beforeIndex, 2);
  assert.equal(out.pauses[1].beforeIndex, 3);
});

test('形状：单韵母与撮口呼（ü 用 U 为主混少量 I）', () => {
  const plan = (t) => plansOf(t)[0];
  assert.equal(shapeAt(plan('啊'), 0.5, CONFIG, 180).A, 1);
  assert.equal(shapeAt(plan('哦'), 0.5, CONFIG, 180).O, 1);
  assert.equal(shapeAt(plan('鹅'), 0.5, CONFIG, 180).E, 1);
  // 女 nü：撮口
  const nü = plan('女');
  assert.equal(nü.final, 'ü');
  const s = shapeAt(nü, 0.5, CONFIG, 180);
  assert.ok(s.U > s.I && s.I > 0, `撮口应为 U 主 + I 辅: ${JSON.stringify(s)}`);
  // 居 ju：j 后的 u 实际是 ü
  const ju = plan('居');
  assert.equal(ju.final, 'ü');
  const sj = shapeAt(ju, 0.5, CONFIG, 180);
  assert.ok(sj.U > sj.I && sj.I > 0);
});

test('形状：舌尖元音比普通 i 收敛', () => {
  const chi = plansOf('吃')[0];
  const yi = plansOf('一')[0];
  assert.equal(chi.apical, true);
  const sc = shapeAt(chi, 0.5, CONFIG, 180);
  const si = shapeAt(yi, 0.5, CONFIG, 180);
  assert.ok(sc.I < si.I && sc.I > 0);
  assert.ok(sc.E > 0, '舌尖元音混少量 E');
});

test('形状：复韵母滑动发生在音节中段 24%–80%，前后各留稳定段', () => {
  const ai = plansOf('爱')[0];
  const at = (p) => shapeAt(ai, p, CONFIG, 180);
  assert.equal(at(0.05).A, 1);
  assert.equal(at(0.2).A, 1);
  assert.equal(at(0.24).A, 1);
  const mid = at(0.52);
  assert.ok(mid.A > 0 && mid.I > 0, '中段应处于滑动中');
  assert.ok(Math.abs(mid.A - mid.I) < 0.15, '中点应接近 50/50');
  assert.equal(at(0.8).I, 1);
  assert.equal(at(0.95).I, 1);
  // üe 由撮口滑到 E
  const üe = plansOf('月')[0];
  assert.ok(üe.final === 'üe');
  const early = shapeAt(üe, 0.3, CONFIG, 180);
  const late = shapeAt(üe, 0.7, CONFIG, 180);
  assert.ok(early.U > early.E && early.I > 0, '起段撮口');
  assert.ok(late.E > late.U, '收段到 E');
});

test('形状：鼻韵尾不新开口型，尾巴向中性收拢轻偏 E/I，ng 收得更短', () => {
  const an = plansOf('安')[0];
  const ang = plansOf('昂')[0];
  const midAn = shapeAt(an, 0.5, CONFIG, 180);
  assert.deepEqual([midAn.I, midAn.E], [0, 0]);
  assert.equal(midAn.A, 1);
  const tailAn = shapeAt(an, 0.98, CONFIG, 180);
  const tailAng = shapeAt(ang, 0.98, CONFIG, 180);
  assert.ok(tailAn.E > 0 && tailAn.I > 0);
  assert.ok(tailAng.E > 0 && tailAng.I > 0);
  assert.ok(tailAn.E > tailAng.E, 'an 的鼻尾收拢量应大于 ng');
  // ng 更短：p=0.95 已收完（end=0.92），an 仍在收（end=0.95）
  assert.ok(shapeAt(ang, 0.95, CONFIG, 180).E === shapeAt(ang, 1, CONFIG, 180).E);
});

test('形状：声母起音表逐类（f / 舌尖 / 舌根 / w / y）', () => {
  const onset = (t) => plansOf(t)[0].onset;
  const shape0 = (t) => shapeAt(plansOf(t)[0], 0, CONFIG, 200);
  // 唇齿音 f：轻收下唇 I + U
  assert.equal(onset('发').type, 'labiodental');
  const sf = shape0('发');
  assert.ok(sf.I > 0 && sf.U > 0 && sf.A === 0);
  // 舌尖 / 卷舌 / 舌面：微露齿 I + E
  for (const [ch, type] of [['大', 'alveolar'], ['那', 'alveolar'], ['知', 'retroflex'], ['家', 'palatal'], ['西', 'palatal']]) {
    assert.equal(onset(ch).type, type, ch);
    const s = shape0(ch);
    assert.ok(s.I > 0 && s.E > 0 && s.A === 0, ch);
  }
  // 舌根 / 喉音：口腔后部微张 E + A
  for (const ch of ['高', '看', '好']) {
    assert.equal(onset(ch).type, 'velar', ch);
    const s = shape0(ch);
    assert.ok(s.E > 0 && s.A > 0 && s.I === 0, ch);
  }
  // w / y 起头
  assert.equal(onset('我').type, 'w');
  assert.ok(shape0('我').U > 0);
  assert.equal(onset('一').type, 'y');
  assert.ok(shape0('一').I > 0);
});

test('形状：双唇音起点前闭唇、起点后 10ms 内弹开', () => {
  const ba = plansOf('八')[0];
  assert.equal(ba.bilabial, true);
  const dur = 200;
  // p=0（起点）形状为 0（闭唇），5ms 时张开一半，10ms 起完全弹开
  assert.equal(sumShape(shapeAt(ba, 0, CONFIG, dur)), 0);
  const at5 = shapeAt(ba, 5 / dur, CONFIG, dur);
  const at10 = shapeAt(ba, 10 / dur, CONFIG, dur);
  assert.ok(at5.A > 0.4 && at5.A < 0.6, `5ms 应为半开: ${at5.A}`);
  assert.ok(at10.A > 0.99, `10ms 应弹开: ${at10.A}`);
  assert.equal(shapeAt(ba, 0.5, CONFIG, dur).A, 1);
});

test('形状：韵母时长权重（多字词拆字用）与 allowsLow 标记', () => {
  const p = (t) => plansOf(t)[0];
  assert.ok(p('昂').finalWeight > p('啊').finalWeight || p('安').finalWeight > p('啊').finalWeight);
  assert.ok(p('吃').finalWeight < p('一').finalWeight);
  assert.equal(p('八').allowsLow, true);
  assert.equal(p('妈').allowsLow, true);
  assert.equal(p('拿').allowsLow, true);
  assert.equal(p('啊').allowsLow, false);
});
