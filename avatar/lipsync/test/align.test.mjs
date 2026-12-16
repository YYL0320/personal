// M006 §8.3：流式自对齐（提交边界不回跳、允许停顿、500ms 失败、降级边界）单测

import test from 'node:test';
import assert from 'node:assert/strict';
import { createSelfAligner } from '../align.mjs';
import { DEFAULT_CONFIG } from '../config.mjs';
import { parsePinyinText } from '../pinyin.mjs';
import { planSyllable } from '../shape.mjs';
import { silence, tone, concatPcm, analyzeFrames } from './helpers.mjs';

const ENERGY = DEFAULT_CONFIG.energy;

function plansOf(text, priorMs = 180) {
  const plans = parsePinyinText(text).syllables.map(planSyllable);
  for (const p of plans) { p.priorMs = priorMs; p.durationMs = priorMs; }
  return plans;
}

function framesOf(parts) {
  return analyzeFrames(concatPcm(parts), { energy: ENERGY });
}

test('自对齐：实测边界落在真实音段上，提交不回跳、不越提交边界', () => {
  const frames = framesOf([silence(200), tone(180), silence(50), tone(180), silence(40), tone(180), silence(200)]);
  assert.equal(frames.length, 103);
  const plans = plansOf('啊一乌');
  const al = createSelfAligner({ syllables: plans, config: DEFAULT_CONFIG });

  const truth = [[20, 38], [43, 61], [65, 83]];
  const seen = [];
  for (let n = 10; n <= frames.length; n += 10) {
    const snap = al.update(frames, n);
    // 已提交前缀只增不改（不回跳）
    for (let i = 0; i < seen.length; i++) {
      assert.deepEqual(snap.committed[i], seen[i], `arrived=${n * 10}ms 第 ${i} 个已提交音节被改动`);
    }
    assert.ok(snap.committed.length >= seen.length, '提交数单调不减');
    // 每次新提交都必须落在当时的提交边界内（已到达 − 200ms）
    for (let i = seen.length; i < snap.committed.length; i++) {
      assert.ok(snap.committed[i].end <= n - 20, `新提交 [${snap.committed[i].start},${snap.committed[i].end}] 越过边界 ${n - 20}`);
    }
    // 提交区间互不重叠、均位于活跃音段内
    for (let i = 0; i < snap.committed.length; i++) {
      const c = snap.committed[i];
      assert.equal(c.index, i);
      assert.ok(c.end > c.start);
      if (i > 0) assert.ok(c.start >= snap.committed[i - 1].end, '区间不重叠');
      assert.ok(frames[c.start].active && frames[c.end - 1].active, '音节区间首尾都在有效能量上');
    }
    seen.length = snap.committed.length;
    for (let i = 0; i < seen.length; i++) seen[i] = { ...snap.committed[i] };
    if (n === 50) assert.equal(snap.committed.length, 0, '500ms 时首音节真实结尾 380ms 尚未过提交边界 300ms，不提前压短提交');
  }
  const done = al.update(frames, frames.length, { ended: true });
  assert.equal(done.failed, false);
  assert.equal(done.done, true);
  assert.deepEqual(
    done.committed.map((c) => [c.start, c.end]),
    truth,
    '三个音节边界与真实音段完全一致（±0 帧）',
  );
});

test('自对齐：允许停顿——300ms 停顿不破坏对齐，不算失败', () => {
  const frames = framesOf([silence(200), tone(180), silence(300), tone(180), silence(200)]);
  const plans = plansOf('啊一');
  const al = createSelfAligner({ syllables: plans, config: DEFAULT_CONFIG });
  for (let n = 10; n <= frames.length; n += 10) al.update(frames, n);
  const snap = al.update(frames, frames.length, { ended: true });
  assert.equal(snap.failed, false);
  assert.deepEqual(snap.committed.map((c) => [c.start, c.end]), [[20, 38], [68, 86]]);
});

test('自对齐：实测语速偏快 / 偏慢（150ms / 230ms 音节）仍贴合', () => {
  // 快：150ms 音节 + 30ms 间隙
  const fast = framesOf([silence(100), tone(150), silence(30), tone(150), silence(30), tone(150), silence(200)]);
  const alF = createSelfAligner({ syllables: plansOf('啊一乌'), config: DEFAULT_CONFIG });
  for (let n = 10; n <= fast.length; n += 10) alF.update(fast, n);
  const sF = alF.update(fast, fast.length, { ended: true });
  assert.equal(sF.failed, false);
  assert.deepEqual(sF.committed.map((c) => [c.start, c.end]), [[10, 25], [28, 43], [46, 61]]);

  // 慢：230ms 音节 + 50ms 间隙（超出 180 缺省，靠 durationRange 1.45 覆盖）
  const slow = framesOf([silence(150), tone(230), silence(50), tone(230), silence(50), tone(230), silence(200)]);
  const alS = createSelfAligner({ syllables: plansOf('啊一乌'), config: DEFAULT_CONFIG });
  for (let n = 10; n <= slow.length; n += 10) alS.update(slow, n);
  const sS = alS.update(slow, slow.length, { ended: true });
  assert.equal(sS.failed, false);
  // 边界允许 ±1 帧（10ms）：分析器低通拖尾会让音段末尾多出 1 个刚过门限的活跃帧
  const truthSlow = [[15, 38], [43, 66], [71, 94]];
  assert.equal(sS.committed.length, 3);
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(sS.committed[i].start - truthSlow[i][0]) <= 1, `慢速第 ${i} 个起点偏差 >10ms：${sS.committed[i].start}`);
    assert.ok(Math.abs(sS.committed[i].end - truthSlow[i][1]) <= 1, `慢速第 ${i} 个终点偏差 >10ms：${sS.committed[i].end}`);
  }
});

test('自对齐：连续 >500ms 有声音却无法提交任何音节 → failed，之后不再提交', () => {
  // 有活跃帧（eff 0.07 过 6% 门限）但都低于 minMaxEnergy（0.08），DP 落不下任何音节
  const frames = new Array(200).fill(null).map(() => ({ eff: 0.07, highNorm: 0.07, active: true, volume: 0.07 }));
  const al = createSelfAligner({ syllables: plansOf('啊一'), config: DEFAULT_CONFIG });
  assert.equal(al.update(frames, 70).failed, false, '70 帧（前瞻 20 + 失败 50）内尚不判失败');
  const snap = al.update(frames, 71);
  assert.equal(snap.failed, true);
  assert.equal(snap.failReason, 'no_commit_over_500ms');
  assert.equal(snap.committedCount, 0);
  // 失败后即使来了有效音频也不再接续对齐（由引擎本句降级频谱）
  const late = analyzeFrames(concatPcm([tone(180), silence(100)]));
  const after = al.update(late, late.length, { ended: true });
  assert.equal(after.failed, true);
  assert.equal(after.committedCount, 0);
});

test('自对齐：长时间静音（>500ms）不误判失败，等真实声音到达仍能对齐', () => {
  const frames = framesOf([silence(750), tone(180), silence(220)]);
  const al = createSelfAligner({ syllables: plansOf('啊'), config: DEFAULT_CONFIG });
  for (let n = 10; n <= frames.length; n += 10) {
    const snap = al.update(frames, n);
    assert.equal(snap.failed, false, `静音到达 ${n * 10}ms 不应判失败`);
  }
  const snap = al.update(frames, frames.length, { ended: true });
  assert.equal(snap.failed, false);
  assert.deepEqual(snap.committed.map((c) => [c.start, c.end]), [[75, 93]]);
});

test('自对齐：流结束仍有音节没对齐 → failed（文本与音频不匹配）', () => {
  const frames = framesOf([silence(200), tone(180), silence(400)]);
  const al = createSelfAligner({ syllables: plansOf('啊一乌'), config: DEFAULT_CONFIG });
  for (let n = 10; n <= frames.length; n += 10) al.update(frames, n);
  const snap = al.update(frames, frames.length, { ended: true });
  assert.equal(snap.failed, true);
  assert.equal(snap.failReason, 'ended_without_full_alignment');
  assert.equal(snap.committedCount, 1, '先到的一句对齐部分仍保留（本句随后整体降级频谱）');
});

test('自对齐：文本比音频短（只对齐说出来的部分）不算失败', () => {
  const frames = framesOf([silence(200), tone(180), silence(100)]);
  const al = createSelfAligner({ syllables: plansOf('啊'), config: DEFAULT_CONFIG });
  for (let n = 10; n <= frames.length; n += 10) al.update(frames, n);
  const snap = al.update(frames, frames.length, { ended: true });
  assert.equal(snap.failed, false);
  assert.equal(snap.done, true);
  assert.deepEqual(snap.committed.map((c) => [c.start, c.end]), [[20, 38]]);
});
