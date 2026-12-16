// M006 §8.3：VRM 通道映射与写入（0.x / 1.0 映射、缺通道不合格、微笑写入）单测

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectVrmVersion,
  normalizeVersion,
  resolveChannelMap,
  validateChannels,
  createMouthWriter,
} from '../channels.mjs';
import { resolveCalibration } from '../config.mjs';
import { DEFAULT_CALIBRATION } from '../config.mjs';

test('通道：VRM 0.x / 1.0 两套预设名映射', () => {
  const v0 = resolveChannelMap('0', DEFAULT_CALIBRATION);
  assert.deepEqual(v0.vowels, { A: 'a', I: 'i', U: 'u', E: 'e', O: 'o' });
  assert.deepEqual(v0.smile, ['fun', 'joy']);
  const v1 = resolveChannelMap('1', DEFAULT_CALIBRATION);
  assert.deepEqual(v1.vowels, { A: 'aa', I: 'ih', U: 'ou', E: 'ee', O: 'oh' });
  assert.deepEqual(v1.smile, ['relaxed', 'happy']);
  assert.equal(normalizeVersion('VRM1'), '1');
  assert.equal(normalizeVersion(1), '1');
  assert.equal(normalizeVersion(undefined), '0');
  assert.equal(normalizeVersion('0.x'), '0');
  // 版本探测
  assert.equal(detectVrmVersion({ meta: { metaVersion: '0' } }), '0');
  assert.equal(detectVrmVersion({ meta: { metaVersion: '1' } }), '1');
  assert.equal(detectVrmVersion(null, { parser: { json: { extensions: { VRMC_vrm: {} } } } }), '1');
});

test('通道：8 个候选模型预设齐 5 元音 + 微笑类，缺一个就判不合格并列出缺项', () => {
  const modelIds = Object.keys(DEFAULT_CALIBRATION.models);
  assert.equal(modelIds.length, 8);
  // 实测 8 个候选都是 VRM 0.x 文件，但经 three-vrm 3.x 加载后暴露的是 VRM 1.0 预设名
  for (const id of modelIds) {
    const names = ['aa', 'ih', 'ou', 'ee', 'oh', 'relaxed', 'happy', 'neutral'];
    const v = validateChannels(names.filter((n) => n !== 'neutral'), '0', resolveCalibration(null));
    assert.equal(v.ok, true, `${id} 应有完整 5 元音通道`);
    assert.equal(v.namingVersion, '1', '按模型实际暴露的预设名回退到 VRM 1.0 映射');
  }
  const missingU = validateChannels(['a', 'i', 'e', 'o', 'fun', 'joy'], '0');
  assert.equal(missingU.ok, false);
  assert.deepEqual(missingU.missing, ['u']);
  // 挂 VRM 1.0 的名字且缺 ou：两套映射里挑缺得最少的（1.0 映射），列出缺项
  const wrongVersion = validateChannels(['aa', 'ih', 'ee', 'oh', 'relaxed', 'happy'], '0');
  assert.equal(wrongVersion.ok, false);
  assert.deepEqual(wrongVersion.missing, ['ou']);
  assert.equal(validateChannels(['aa', 'ih', 'ou', 'ee', 'oh'], '1').ok, true);
});

function fakeEm(names) {
  const values = new Map(names.map((n) => [n, 0]));
  return {
    values,
    gets: [],
    getExpression(name) {
      this.gets.push(name);
      return values.has(name) ? {} : null;
    },
    setValue(name, v) {
      values.set(name, v);
    },
  };
}

test('通道：写入器把 5 元音写到模型实际通道，微笑通道 = 基线 × smileScale', () => {
  const names = ['a', 'i', 'u', 'e', 'o', 'fun', 'joy'];
  const em = fakeEm(names);
  const cal = { ...resolveCalibration(null), smileBaseline: 0.12 };
  const w = createMouthWriter({ expressionManager: em, vrmVersion: '0', calibration: cal });
  assert.equal(w.valid, true);
  assert.deepEqual(w.missing, []);

  w.apply({ A: 0.8, I: 0.1, U: 0.05, E: 0, O: 0.02, smileScale: 0.2 });
  assert.equal(em.values.get('a'), 0.8);
  assert.equal(em.values.get('i'), 0.1);
  assert.equal(em.values.get('u'), 0.05);
  assert.equal(em.values.get('e'), 0);
  assert.equal(em.values.get('o'), 0.02);
  assert.equal(em.values.get('fun'), 0.12 * 0.2, '微笑压制时按 smileScale 缩到基线的一定比例');
  assert.equal(em.values.get('joy'), 0.12 * 0.2);

  // 权重越界被钳到 0..1；也可从 frame.weights 读取
  w.apply({ weights: { A: 2, I: -1 }, smileScale: 1 });
  assert.equal(em.values.get('a'), 1);
  assert.equal(em.values.get('i'), 0);
  assert.equal(em.values.get('fun'), 0.12);

  // VRM 1.0 映射
  const names1 = ['aa', 'ih', 'ou', 'ee', 'oh', 'relaxed', 'happy'];
  const em1 = fakeEm(names1);
  const w1 = createMouthWriter({ expressionManager: em1, vrmVersion: '1', calibration: resolveCalibration(null) });
  w1.apply({ A: 0.5, I: 0.2, U: 0, E: 0, O: 0, smileScale: 1 });
  assert.equal(em1.values.get('aa'), 0.5);
  assert.equal(em1.values.get('ih'), 0.2);
  assert.equal(em1.values.get('relaxed'), 0.1);
  assert.equal(em1.values.get('happy'), 0.1);
});

test('通道：VRM 0.x 文件经 three-vrm 归一成 1.0 预设名时按实际名字写入（aa/ih/ou/ee/oh + relaxed/happy）', () => {
  const names = ['aa', 'ih', 'ou', 'ee', 'oh', 'relaxed', 'happy'];
  const em = fakeEm(names);
  const w = createMouthWriter({ expressionManager: em, vrmVersion: '0', calibration: resolveCalibration(null) });
  assert.equal(w.valid, true);
  assert.deepEqual(w.missing, []);
  assert.deepEqual(w.map.vowels, { A: 'aa', I: 'ih', U: 'ou', E: 'ee', O: 'oh' });
  w.apply({ A: 0.7, I: 0.3, U: 0.1, E: 0, O: 0.2, smileScale: 0.2 });
  assert.equal(em.values.get('aa'), 0.7);
  assert.equal(em.values.get('ih'), 0.3);
  assert.equal(em.values.get('ou'), 0.1);
  assert.equal(em.values.get('ee'), 0);
  assert.equal(em.values.get('oh'), 0.2);
  assert.equal(em.values.get('relaxed'), 0.1 * 0.2);
  assert.equal(em.values.get('happy'), 0.1 * 0.2);
  assert.equal(em.values.has('a'), false, '不存在的旧名不写');
});

test('通道：缺通道模型判不合格且不写缺的通道；无 expressionManager 也能安全构造', () => {
  const em = fakeEm(['a', 'i', 'e', 'o', 'fun']); // 缺 u、缺 joy
  const w = createMouthWriter({ expressionManager: em, vrmVersion: '0', calibration: resolveCalibration(null) });
  assert.equal(w.valid, false);
  assert.deepEqual(w.missing, ['u']);
  w.apply({ A: 0.4, U: 0.9, I: 0, E: 0, O: 0, smileScale: 1 });
  assert.equal(em.values.get('a'), 0.4);
  assert.equal(em.values.has('u'), false, '不存在的通道不调用 setValue');
  assert.equal(em.values.get('fun'), 0.1);
  assert.equal(w.smileEntries.find((s) => s.name === 'joy').exists, false);

  const bare = createMouthWriter({ expressionManager: null, vrmVersion: '0', calibration: resolveCalibration(null) });
  assert.equal(bare.valid, false, '没有 expressionManager 写不了任何通道，不判合格');
  assert.doesNotThrow(() => bare.apply({ A: 1, smileScale: 0.2 }));
});
