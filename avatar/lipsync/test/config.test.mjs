// M006 §2.3 / §9：配置分层与每模型标定表单测

import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, DEFAULT_CALIBRATION, loadConfig, resolveCalibration } from '../config.mjs';

test('配置：默认参数文件齐全（初始值都有出处，不散落在代码里）', () => {
  assert.equal(DEFAULT_CONFIG.meta.calibrated, false);
  assert.equal(DEFAULT_CONFIG.frameMs, 10);
  assert.equal(DEFAULT_CONFIG.sampleRate, 24000);
  assert.equal(DEFAULT_CONFIG.energy.highWeight, 1.8);
  assert.equal(DEFAULT_CONFIG.lookaheadMs, 80);
  assert.equal(typeof DEFAULT_CONFIG.latencyFallbackMs, 'number');
  assert.equal(DEFAULT_CONFIG.smoothing.attack > DEFAULT_CONFIG.smoothing.release, true);
  assert.ok(DEFAULT_CONFIG.duration.minMs <= DEFAULT_CONFIG.duration.defaultMs);
  assert.ok(DEFAULT_CONFIG.duration.defaultMs <= DEFAULT_CONFIG.duration.maxMs);
  assert.ok(DEFAULT_CONFIG.caps.channelMax <= 1 && DEFAULT_CONFIG.caps.sumMax <= 1.1);
  for (const v of ['A', 'I', 'U', 'E', 'O']) assert.equal(typeof DEFAULT_CONFIG.spectrum.weights[v], 'number');
  assert.equal(DEFAULT_CONFIG.smile.suppress, 0.8);
});

test('配置：loadConfig 深合并覆盖项，不改默认值', async () => {
  const snapshot = JSON.stringify(DEFAULT_CONFIG);
  const c = await loadConfig({ smoothing: { attack: 45 }, debug: { maxOffsetMs: 80 } });
  assert.equal(c.smoothing.attack, 45);
  assert.equal(c.smoothing.release, DEFAULT_CONFIG.smoothing.release, '未覆盖的同级键保留默认');
  assert.equal(c.debug.maxOffsetMs, 80);
  assert.equal(c.debug.minScale, DEFAULT_CONFIG.debug.minScale);
  assert.equal(JSON.stringify(DEFAULT_CONFIG), snapshot, '默认配置对象未被污染');
});

test('标定：每个模型有独立表，换模型只换标定不改代码；未知模型退回 defaults 且标未标定', () => {
  const ids = Object.keys(DEFAULT_CALIBRATION.models);
  assert.deepEqual(ids.sort(), ['a', 'b', 'base', 'darkness', 'shino', 'tsukuyomi', 'victoria', 'vivi']);
  for (const id of ids) {
    const cal = resolveCalibration(id);
    assert.equal(cal.modelId, id);
    assert.equal(typeof cal.calibrated, 'boolean');
    assert.equal(Object.keys(cal.balance).length, 5);
    for (const v of ['A', 'I', 'U', 'E', 'O']) assert.ok(cal.balance[v] > 0);
    assert.ok(cal.displacementMm && cal.displacementMm.A > 0, `${id} 位移实测在表里`);
  }
  // 给某个模型改标定不影响其他模型
  const custom = structuredClone(DEFAULT_CALIBRATION);
  custom.models.victoria.balance.A = 1.5;
  custom.models.victoria.calibrated = true;
  const v = resolveCalibration('victoria', custom);
  assert.equal(v.balance.A, 1.5);
  assert.equal(v.calibrated, true);
  assert.equal(v.balance.O, custom.defaults.balance.O, '同类键缺省由 defaults 补齐');
  const other = resolveCalibration('a', custom);
  assert.equal(other.balance.A, DEFAULT_CALIBRATION.models.a.balance.A);
  assert.equal(other.calibrated, false);
  // 未知 / 空模型：退回 defaults
  for (const id of [null, undefined, 'not-a-model']) {
    const cal = resolveCalibration(id);
    assert.equal(cal.calibrated, false);
    assert.equal(cal.balance.A, DEFAULT_CALIBRATION.defaults.balance.A);
    assert.equal(cal.displacementMm, null);
    assert.deepEqual(cal.vrmVersions, DEFAULT_CALIBRATION.vrmVersions);
  }
});
