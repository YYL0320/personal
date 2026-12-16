// M006 §8.3：时间戳适配器（跨片合并、汇总幂等、多字词拆字、标点强制闭嘴）单测

import test from 'node:test';
import assert from 'node:assert/strict';
import { createTimestampAdapter, inForcedPause } from '../timestamps.mjs';
import { parsePinyinText } from '../pinyin.mjs';
import { planSyllable } from '../shape.mjs';

const plansOf = (text) => parsePinyinText(text).syllables.map(planSyllable);

test('时间戳：同一词拆成多行（piece）按词序号合并成完整词区间', () => {
  const plans = plansOf('血压');
  const ad = createTimestampAdapter({ syllablesPlans: plans });
  assert.equal(ad.getTimeline().ready, false);
  let tl = ad.push({ kind: 'word', seq: 0, piece: '血', start: 0, end: 60 });
  assert.equal(tl.ready, true);
  assert.equal(tl.count, 1, '首字已落位');
  assert.equal(tl.complete, false);
  // 续行：补完「压」，区间扩到 0..200
  tl = ad.push({ kind: 'word', seq: 0, piece: '压', start: 60, end: 200 });
  assert.equal(tl.count, 2, '合并成两字词后占 2 个字位');
  assert.equal(tl.complete, true);
  assert.equal(tl.intervals[0].startMs, 0);
  assert.equal(tl.intervals[1].endMs, 200);
  for (const iv of tl.intervals) assert.ok(iv.endMs >= iv.startMs);
});

test('时间戳：多字词按韵母时长权重拆字（不是平均分）', () => {
  const plans = plansOf('血压');
  const w0 = plans[0].finalWeight;
  const w1 = plans[1].finalWeight;
  assert.notEqual(w0, w1, '测试词两个字的韵母时长权重应不同（üe 1.05 vs ia 1.0）');
  const ad = createTimestampAdapter({ syllablesPlans: plans });
  const tl = ad.push({ kind: 'word', seq: 0, word: '血压', start: 100, end: 300 });
  const boundary = 100 + (200 * w0) / (w0 + w1);
  assert.equal(tl.intervals[0].startMs, 100);
  assert.ok(Math.abs(tl.intervals[0].endMs - boundary) < 1e-9, `拆字边界按权重 ${boundary}`);
  assert.ok(Math.abs(tl.intervals[1].startMs - boundary) < 1e-9, '下一个字从同一拆点开始');
  assert.equal(tl.intervals[1].endMs, 300);
  assert.notEqual(tl.intervals[0].endMs, 200, '不是平均对半分');
});

test('时间戳：结束前的全句汇总行幂等（重复汇总不产生重复音节/不挪区间）', () => {
  const plans = plansOf('血压正常');
  const ad = createTimestampAdapter({ syllablesPlans: plans });
  ad.push({ kind: 'word', seq: 0, word: '血压', start: 0, end: 200 });
  const summary = {
    kind: 'summary',
    segments: [
      { word: '血压', start: 0, end: 200, seq: 0 },
      { word: '正常', start: 220, end: 460, seq: 1 },
    ],
  };
  let tl = ad.push(summary);
  assert.equal(tl.complete, true);
  assert.equal(tl.count, 4);
  const before = JSON.stringify(tl.intervals);
  tl = ad.push(summary); // 同一汇总再来一遍
  assert.equal(JSON.stringify(tl.intervals), before, '重复汇总不改任何区间');
  assert.equal(tl.pauses.length, 0);
  // 汇总里带标点区间 → 强制闭嘴区间
  tl = ad.push({
    kind: 'summary',
    segments: [
      { word: '血压', start: 0, end: 200, seq: 0 },
      { word: '，', start: 200, end: 220, seq: 1 },
      { word: '正常', start: 220, end: 460, seq: 2 },
    ],
  });
  assert.equal(tl.pauses.length, 1, '标点摘要行登记为显式静音区间');
  assert.deepEqual([tl.pauses[0].start, tl.pauses[0].end], [200, 220]);
  assert.equal(tl.intervals[2].startMs, 220);
});

test('时间戳：标点强制闭嘴（显式 pause / 标点词），重复登记幂等', () => {
  const plans = plansOf('血压');
  const ad = createTimestampAdapter({ syllablesPlans: plans });
  ad.push({ kind: 'word', seq: 0, word: '血压', start: 0, end: 200 });
  ad.push({ kind: 'pause', start: 200, end: 320 });
  ad.push({ kind: 'pause', start: 200, end: 320 }); // 重复
  ad.push({ kind: 'word', seq: 1, word: '。', start: 320, end: 400 });
  const tl = ad.getTimeline();
  assert.equal(tl.pauses.length, 2, '两段不同静音区间，重复的被去重');
  assert.equal(inForcedPause(250, tl.pauses), true);
  assert.equal(inForcedPause(350, tl.pauses), true);
  assert.equal(inForcedPause(400, tl.pauses), false, '区间右开');
  assert.equal(inForcedPause(100, tl.pauses), false);
  assert.equal(inForcedPause(200, tl.pauses), true);
});

test('时间戳：字数对不上不硬塞；reset 清空', () => {
  const plans = plansOf('血压');
  const ad = createTimestampAdapter({ syllablesPlans: plans });
  // 4 个字塞进 2 个音节的句子：整条跳过，不破坏布局
  const tl = ad.push({ kind: 'word', seq: 0, word: '血压正常', start: 0, end: 400 });
  assert.equal(tl.count, 0);
  assert.equal(tl.ready, false);
  // 合法词到达后正常落位
  ad.push({ kind: 'word', seq: 0, word: '血压', start: 0, end: 200 });
  assert.equal(ad.getTimeline().complete, true);
  ad.reset();
  const empty = ad.getTimeline();
  assert.equal(empty.ready, false);
  assert.equal(empty.count, 0);
  assert.equal(empty.pauses.length, 0);
});
