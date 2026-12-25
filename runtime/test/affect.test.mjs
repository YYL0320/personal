// affect-state：两维状态、量化 / 夹紧、2 小时回落、P14 与温度上限。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as db from '../db.mjs';
import { createStore } from '../store.mjs';
import { loadConfig } from '../config.mjs';
import {
  driftAffect,
  baselineAffect,
  applyAffectDelta,
  affectCapTier,
  renderAffectLine,
} from '../affect.mjs';
import { estimateWarmth } from '../warmth.mjs';
import { buildV2Pack, renderV2Messages } from '../prompt.mjs';

const cfg = loadConfig();
const AFFECT = cfg.affect;
const T0 = 1_700_000_000_000;
const HOUR = 3_600_000;

test('3.1 配置：两维、2 小时回落、基础态', () => {
  assert.equal(AFFECT.drift_hours, 2);
  assert.deepEqual(AFFECT.dimensions.map((d) => d.id), ['comfort', 'energy']);
  assert.deepEqual(baselineAffect(AFFECT), { comfort: 0.2, energy: 0.8 });
  assert.equal(AFFECT.degraded, undefined);
});

test('3.2 回落：每 2 小时向中间态减半，只读不写', () => {
  const state = { comfort: 0.8, energy: 0.8, updated_at: T0 };
  assert.deepEqual(driftAffect(state, AFFECT, T0), { comfort: 0.8, energy: 0.8 });
  assert.deepEqual(driftAffect(state, AFFECT, T0 + 2 * HOUR), { comfort: 0.5, energy: 0.65 });
  const four = driftAffect(state, AFFECT, T0 + 4 * HOUR);
  assert.equal(four.comfort, 0.35); // 0.2 + 0.6×0.25
  assert.equal(four.energy, 0.57); // 0.5 + 0.3×0.25 ≈ 0.575 → 两位
  assert.equal(state.comfort, 0.8, '回落不许改原对象');
});

test('3.2 增量：普通 ±0.3、强情绪 ±0.6、未知维度丢弃、越界夹紧', () => {
  const base = { comfort: 0.2, energy: 0.8 };
  const normal = applyAffectDelta({ state: base, delta: { comfort: -0.2, energy: -0.1 }, cfg: AFFECT, at: T0 });
  assert.equal(normal.applied, true);
  assert.deepEqual(normal.delta, { comfort: -0.2, energy: -0.1 });
  assert.deepEqual(normal.after, { comfort: 0, energy: 0.7 });

  const capped = applyAffectDelta({ state: base, delta: { energy: -0.5 }, cfg: AFFECT, at: T0 });
  assert.equal(capped.delta.energy, -0.3, '普通回合单维最多 0.3');

  const strong = applyAffectDelta({ state: base, delta: { energy: -0.5 }, cfg: AFFECT, strongEmotion: true, at: T0 });
  assert.equal(strong.delta.energy, -0.5);
  assert.equal(strong.strong_emotion, true);

  const unknown = applyAffectDelta({ state: base, delta: { mood: 0.2, comfort: 0.1 }, cfg: AFFECT, at: T0 });
  assert.deepEqual(unknown.dropped, ['mood']);
  assert.deepEqual(unknown.delta, { comfort: 0.1 });

  const clampMax = applyAffectDelta({ state: { comfort: 0.9, energy: 0.8 }, delta: { comfort: 0.2 }, cfg: AFFECT, at: T0 });
  assert.equal(clampMax.after.comfort, 1);
  assert.equal(clampMax.delta.comfort, 0.1);
  assert.equal(clampMax.clamp_reason.comfort, 'max');

  const none = applyAffectDelta({ state: base, delta: null, cfg: AFFECT, at: T0 });
  assert.equal(none.applied, false);
  assert.deepEqual(none.after, base);
});

test('3.3 状态 → 温度上限：只压不抬，风险仍 T0', () => {
  assert.equal(affectCapTier({ comfort: 0.2, energy: 0.8 }), null);
  assert.equal(affectCapTier({ comfort: 0.2, energy: 0.25 }), 2);
  assert.equal(affectCapTier({ comfort: 0.2, energy: 0.1 }), 1);
  assert.equal(affectCapTier({ comfort: -0.35, energy: 0.8 }), 1);
  assert.equal(affectCapTier({ comfort: -0.7, energy: 0.8 }), 1);

  const low = estimateWarmth({ text: '今天怎么样', intent: 'chitchat', relationSessions: 3, affectCap: 2 });
  assert.equal(low.target, 2, '低精力应把 T3 压到 T2');
  const risk = estimateWarmth({ text: '胸口疼', intent: 'risk', affectCap: 2 });
  assert.equal(risk.tier, 0, '风险仍 T0');
  const lifted = estimateWarmth({ text: '今天吃药了吗', intent: 'followup', affectCap: 1 });
  assert.equal(lifted.target, 1, '状态不许把基线压到 0 以下或抬高');
  // 上限是硬约束：上一档 T3 也要直接压到 T1，不许停在上限之上
  const forced = estimateWarmth({ text: '今天吃药了吗', intent: 'followup', prevTier: 3, affectCap: 1 });
  assert.equal(forced.tier, 1, '滞回不许突破状态上限');
});

test('3.4 P14：格式、预算与 legacy 不含', () => {
  const line = renderAffectLine({ comfort: 0.4, energy: 0.6 });
  assert.equal(line, '[状态·数据] 舒服度 0.4；精力 0.6。如本回合情绪明显可微调，各维 ±0.1–0.3。');
  assert.ok(line.length <= 80);

  const ses = { started_at: T0 };
  const pack = buildV2Pack({
    persona: cfg.persona,
    guardrails: cfg.guardrails,
    condition: cfg.condition,
    session: ses,
    profile: [],
    agenda: { next_agenda: null, pending: [] },
    progress: { window: 'W_BASE', intent: 'followup', step: 'S4', ask_no: 1 },
    tools: [],
    memory: [],
    affect: { comfort: 0.4, energy: 0.6 },
    affect_version: AFFECT.version,
    now: T0,
  });
  const p14 = pack.slots.find((s) => s.id === 'P14');
  assert.ok(p14, 'P14 缺失');
  assert.ok(p14.content.includes('舒服度 0.4'), 'P14 数值不对');
  assert.ok(p14.tokens <= p14.budget, 'P14 超预算');
  assert.deepEqual(pack.affect, { comfort: 0.4, energy: 0.6, version: AFFECT.version });

  const msgs = renderV2Messages(pack, { turns: [], patient_text: '你好' });
  const systems = msgs.filter((m) => m.role === 'system');
  assert.ok(systems.at(-1).content.includes('[状态·数据]'), 'P14 应在 system 最末');
});

test('3.5 存储：每患者一行、覆盖写、审计一行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'affect-'));
  const h = db.open(join(dir, 'patient.sqlite'), { snapshot_dir: join(dir, 'snap') });
  const clock = { t: T0 };
  const store = createStore(h, { now: () => clock.t });
  try {
    const pid = 'p_affect';
    const ses = store.openSession({ patient_id: pid }).session;
    assert.equal(store.getAffect(pid), null);
    store.saveAffect({ patient_id: pid, comfort: 0, energy: 0.7, turn_id: 't1', at: clock.t });
    const row = store.getAffect(pid);
    assert.equal(row.comfort, 0);
    assert.equal(row.energy, 0.7);
    assert.equal(row.last_turn_id, 't1');

    clock.t += 1000;
    store.saveAffect({ patient_id: pid, comfort: -0.1, energy: 0.6, turn_id: 't2', at: clock.t });
    const rows = db.all(h, 'SELECT * FROM affect_state WHERE patient_id = ?', pid);
    assert.equal(rows.length, 1, '每患者只许一行');
    assert.equal(rows[0].comfort, -0.1);
    const audits = store.listMemoryAudit(pid).filter((a) => a.reason === 'affect_adjust');
    assert.equal(audits.length, 2);
    store.closeSession({ session_id: ses.id });
  } finally {
    db.close(h);
    rmSync(dir, { recursive: true, force: true });
  }
});
