// memory-warmth：情绪线索、原话 / 感受抽取、温度估档、TTS 档位、14 天半衰与召回抖动。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as db from '../db.mjs';
import { createStore } from '../store.mjs';
import {
  inferEmotion,
  extractQuote,
  extractFeeling,
  estimateWarmth,
  normalizeWarmthTier,
  moodBackdrop,
  ttsPlan,
  DEFAULT_T1_INSTRUCT,
} from '../warmth.mjs';
import {
  recallMemory,
  writeHumaneMemories,
  decayScore,
  halfLifeOf,
  detectExplicitRecall,
  HALF_LIFE_DAYS,
  DECAY_ARCHIVE_FLOOR,
} from '../memory.mjs';
import { buildV2Pack } from '../prompt.mjs';
import { loadConfig } from '../config.mjs';

const T0 = 1_700_000_000_000;
const DAY = 86_400_000;
const cfg = loadConfig();

function fresh({ at = T0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'memory-warmth-'));
  const h = db.open(join(dir, 'patient.sqlite'), { snapshot_dir: join(dir, 'snap') });
  const clock = { t: at };
  const store = createStore(h, { now: () => clock.t });
  return {
    h,
    store,
    now: () => clock.t,
    advance: (ms) => {
      clock.t += ms;
    },
    done: () => {
      db.close(h);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('2.1 情绪线索：八标签、三档强度、否定词与冲突', () => {
  const a = inferEmotion('我最近有点紧张');
  assert.equal(a.label, '焦虑');
  assert.equal(a.intensity, '轻');
  assert.equal(a.source_type, 'patient_said');

  assert.equal(inferEmotion('特别害怕，晚上不敢关灯').label, '害怕');
  assert.equal(inferEmotion('特别害怕，晚上不敢关灯').intensity, '强');
  assert.equal(inferEmotion('今天挺开心的').label, '高兴');
  assert.equal(inferEmotion('还行，没什么').label, '平静');
  assert.equal(inferEmotion('累得不想动').label, '疲惫');

  // 否定词不认：不紧张不是紧张
  assert.equal(inferEmotion('我不紧张'), null);
  // 两类并列 → 说不清，不猜
  const conflict = inferEmotion('又紧张又害怕');
  assert.equal(conflict.label, '说不清');
  assert.equal(conflict.conflict, true);
  // 从用词推断的算 inferred
  assert.equal(inferEmotion('听着心里堵得慌').source_type, 'inferred');
});

test('2.1 原话逐字 ≤40、感受只取一个分句', () => {
  const said = '夜里总醒，一醒就想着孩子的事。吃药吃得心里烦。';
  const quote = extractQuote(said);
  assert.ok(quote, '没抽到原话');
  assert.ok(said.includes(quote), '原话不是逐字');
  assert.ok(quote.length <= 40);
  assert.equal(extractQuote('今天去社区医院量了个血压'), null, '无情绪线索不该抽原话');

  const feeling = extractFeeling(said);
  assert.ok(feeling, '没抽到感受');
  assert.ok(feeling.length <= 60);
  assert.ok(!feeling.includes('。'), '感受不该跨句');
  assert.equal(extractFeeling('今天去复查了'), null);
});

test('2.1 情绪底色只按近 12 条的负向信号加权', () => {
  const items = Array.from({ length: 10 }, () => ({
    value_json: { label: '低落', intensity: '强' },
  }));
  assert.equal(moodBackdrop(items), 1);
  assert.equal(moodBackdrop([{ value_json: { label: '高兴', intensity: '强' } }]), 0);
  assert.equal(moodBackdrop([]), 0);
});

test('2.2 温度估档：基线 T1、情绪 +1、关系 +1、风险 T0、收尾回 T1', () => {
  const base = estimateWarmth({ text: '今天吃药了吗', intent: 'followup', relationSessions: 1 });
  assert.equal(base.target, 1);
  assert.equal(base.tier, 1);

  const anxious = estimateWarmth({ text: '我有点紧张', intent: 'followup', relationSessions: 0 });
  assert.equal(anxious.target, 2);

  const close = estimateWarmth({ text: '我有点紧张', intent: 'followup', window: 'W_CLOSING' });
  assert.equal(close.target, 1, '收尾窗口应压到 T1');

  const familiar = estimateWarmth({ text: '今天怎么样', intent: 'chitchat', relationSessions: 3 });
  assert.equal(familiar.target, 3);

  const risk = estimateWarmth({ text: '胸口疼', intent: 'risk', prevTier: 3 });
  assert.equal(risk.tier, 0, '风险必须强制 T0');
  assert.equal(risk.target, 0);
});

test('2.2 温度滞回：每回合最多移动一档', () => {
  const up = estimateWarmth({ text: '我有点紧张', intent: 'chitchat', relationSessions: 3, prevTier: 1 });
  assert.equal(up.target, 4);
  assert.equal(up.tier, 2, '从 T1 只能走到 T2');

  const down = estimateWarmth({ text: '今天吃药了吗', intent: 'followup', prevTier: 3 });
  assert.equal(down.tier, 2, '没有信号时也只能降一档');

  const hold = estimateWarmth({ text: '今天吃药了吗', intent: 'followup', prevTier: 1 });
  assert.equal(hold.tier, 1);
});

test('2.3 档位归一与 TTS：只收档位、拒收 instruct、缺档回 T1', () => {
  assert.equal(normalizeWarmthTier(undefined), 1);
  assert.equal(normalizeWarmthTier(null), 1);
  assert.equal(normalizeWarmthTier(''), 1);
  assert.equal(normalizeWarmthTier(9), 1);
  assert.equal(normalizeWarmthTier('2.5'), 1);
  assert.equal(normalizeWarmthTier(3), 3);

  const persona = cfg.persona;
  const plan = ttsPlan({ text: '你好', warmth_tier: 2 }, persona);
  assert.equal(plan.ok, true);
  assert.equal(plan.tier, 2);
  assert.equal(plan.instruct, persona.warmth.t2.voice_instruct);

  const forbidden = ttsPlan({ text: '你好', instruct: '用播报腔' }, persona);
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.code, 'instruct_forbidden');

  const missing = ttsPlan({ text: '你好' }, null);
  assert.equal(missing.tier, 1);
  assert.equal(missing.instruct, DEFAULT_T1_INSTRUCT);
});

test('2.4 三类记忆：逐字原话、单句感受、情绪只留最强，半衰期 14 天', () => {
  const t = fresh();
  try {
    const pid = 'p_humane';
    const ses = t.store.openSession({ patient_id: pid }).session;
    const out = writeHumaneMemories({
      store: t.store,
      patient_id: pid,
      session_id: ses.id,
      text: '夜里总醒，一醒就想着孩子的事。吃药吃得心里烦。',
      at: t.now(),
    });
    assert.equal(out.ok, true);
    const kinds = out.written.map((w) => w.kind).sort();
    assert.deepEqual(kinds, ['emotion', 'feeling', 'quote']);

    const rows = t.store.listMemoryItems(pid, { kinds: ['quote', 'feeling'] });
    for (const r of rows) assert.equal(r.half_life_days, 14, `${r.kind} 半衰期应为 14 天`);
    const quote = rows.find((r) => r.kind === 'quote');
    assert.ok(quote.value_text.length <= 40);

    // 同会话同标签只留最强：轻 → 强
    writeHumaneMemories({ store: t.store, patient_id: pid, session_id: ses.id, text: '我有点紧张', at: t.now() });
    writeHumaneMemories({ store: t.store, patient_id: pid, session_id: ses.id, text: '我特别紧张', at: t.now() });
    const emotions = t.store.listMemoryItems(pid, { kinds: ['emotion'] });
    const anxious = emotions.filter((r) => r.value_json?.label === '焦虑');
    assert.equal(anxious.length, 1, '同会话同标签应只留一条');
    assert.equal(anxious[0].value_json.intensity, '强', '应保留强度最高的一条');
    assert.equal(emotions.filter((r) => r.value_json?.label === '低落').length, 1, '不同标签各留一条');

    // 重复写不增行（同会话幂等）
    writeHumaneMemories({
      store: t.store,
      patient_id: pid,
      session_id: ses.id,
      text: '夜里总醒，一醒就想着孩子的事。',
      at: t.now(),
    });
    assert.equal(t.store.listMemoryItems(pid, { kinds: ['quote'] }).length, 1);

    // 平静 / 说不清不落库
    writeHumaneMemories({ store: t.store, patient_id: pid, session_id: ses.id, text: '还行，没什么', at: t.now() });
    assert.equal(t.store.listMemoryItems(pid, { kinds: ['emotion'] }).length, 2);
  } finally {
    t.done();
  }
});

test('2.4 临床类半衰期不被 14 天改写', () => {
  const t = fresh();
  try {
    const pid = 'p_clinic';
    const ses = t.store.openSession({ patient_id: pid }).session;
    const r = t.store.proposeMemory({
      patient_id: pid,
      kind: 'condition',
      key: 'condition.bp',
      value_text: '高血压',
      source_type: 'patient_said',
      source_session_id: ses.id,
      valid_from: t.now(),
    });
    const row = t.store.listMemoryItems(pid).find((x) => x.id === r.item_id);
    assert.equal(halfLifeOf(row), 365);
    assert.ok(decayScore(row, t.now()) > DECAY_ARCHIVE_FLOOR);
    assert.equal(HALF_LIFE_DAYS.condition, 365);
  } finally {
    t.done();
  }
});

test('2.5 召回抖动：只抖人情味三类、未召回不抖、夹在 3–90 天', () => {
  const t = fresh();
  try {
    const pid = 'p_jitter';
    const ses = t.store.openSession({ patient_id: pid }).session;
    writeHumaneMemories({
      store: t.store,
      patient_id: pid,
      session_id: ses.id,
      text: '夜里总醒，一醒就想着孩子的事。',
      at: t.now(),
    });
    const quote = t.store.listMemoryItems(pid, { kinds: ['quote'] })[0];
    const clinic = t.store.proposeMemory({
      patient_id: pid,
      kind: 'condition',
      key: 'condition.bp',
      value_text: '高血压',
      source_type: 'patient_said',
      source_session_id: ses.id,
      valid_from: t.now(),
    });

    // 固定随机数 1 → ×1.5
    const rec = recallMemory({
      store: t.store,
      patient_id: pid,
      text: '上次说孩子的事',
      now: t.now,
      random: () => 1,
    });
    assert.ok(rec.recalled.some((r) => r.id === quote.id), '原话没被召回');
    const after = t.store.listMemoryItems(pid, { kinds: ['quote'] })[0];
    assert.equal(after.half_life_days, 21, '14 × 1.5 = 21');
    assert.equal(after.use_count, 1);
    const clinicAfter = t.store.listMemoryItems(pid, { kinds: ['condition'] }).find((x) => x.id === clinic.item_id);
    assert.equal(clinicAfter.half_life_days ?? null, null, '临床类不该被抖动写回');

    // 再召回一次 → 21 × 1.5 = 31.5
    recallMemory({ store: t.store, patient_id: pid, text: '上次说孩子的事', now: t.now, random: () => 1 });
    assert.equal(t.store.listMemoryItems(pid, { kinds: ['quote'] })[0].half_life_days, 31.5);

    // 未被召回的不抖
    const feelingFree = t.store.proposeMemory({
      patient_id: pid,
      kind: 'feeling',
      key: 'feeling.x',
      value_text: '吃药吃得心里烦',
      source_type: 'patient_said',
      half_life_days: 14,
      source_session_id: ses.id,
      valid_from: t.now(),
    });
    recallMemory({ store: t.store, patient_id: pid, text: '上次说孩子的事', now: t.now, random: () => 1 });
    const untouched = t.store.listMemoryItems(pid, { kinds: ['feeling'] }).find((x) => x.id === feelingFree.item_id);
    assert.equal(untouched.half_life_days, 14);
  } finally {
    t.done();
  }
});

test('2.6 沉底不删：主动 0 命中，显式提及可召回并带出处、可回主动池', () => {
  const t = fresh();
  try {
    const pid = 'p_sunk';
    const ses = t.store.openSession({ patient_id: pid }).session;
    // 36 天前的原话：14 天半衰 → 0.5×0.5^(36/14) ≈ 0.084 < 0.15
    const old = t.now() - 36 * DAY;
    const r = t.store.proposeMemory({
      patient_id: pid,
      kind: 'quote',
      key: 'quote.sunk',
      value_text: '夜里总醒，一醒就想着孩子的事',
      source_type: 'patient_said',
      source_session_id: ses.id,
      valid_from: old,
      half_life_days: 14,
      importance: 0.5,
    });
    const row = t.store.listMemoryItems(pid, { kinds: ['quote'] }).find((x) => x.id === r.item_id);
    assert.ok(decayScore(row, t.now()) < DECAY_ARCHIVE_FLOOR, '测试数据没跌破归档线');

    const archived = t.store.archiveMemory({ patient_id: pid, ids: [r.item_id], at: t.now() });
    assert.equal(archived.archived, 1);
    assert.equal(t.store.listMemoryItems(pid, { kinds: ['quote'] }).length, 1, '沉底不该删行');

    // 主动召回：0 命中
    const active = recallMemory({ store: t.store, patient_id: pid, text: '孩子', now: t.now });
    assert.ok(!active.recalled.some((x) => x.id === r.item_id));
    assert.ok(active.dropped.some((d) => d.id === r.item_id && d.reason === 'decayed'));

    // 显式提及：可召回，带 explicit_recall，且行还在
    assert.equal(detectExplicitRecall('上次我说过心里烦'), true);
    assert.equal(detectExplicitRecall('今天吃什么'), false);
    const explicit = recallMemory({
      store: t.store,
      patient_id: pid,
      text: '上次我说过孩子的事',
      now: t.now,
      random: () => 1,
    });
    const hit = explicit.recalled.find((x) => x.id === r.item_id);
    assert.ok(hit, '显式召回没命中沉底条目');
    assert.equal(hit.explicit_recall, true);
    assert.equal(t.store.listMemoryItems(pid, { kinds: ['quote'] }).length, 1);

    // 36 天 + 21 天半衰 → 0.5×0.5^(36/21) ≈ 0.152 ≥ 0.15，应回主动池
    const back = t.store.listMemoryItems(pid, { kinds: ['quote'] })[0];
    assert.equal(back.half_life_days, 21);
    assert.equal(back.decay_at, null, '重算回线以上应清 decay_at');

    // P12 渲染带「您上次提过」
    const pack = buildV2Pack({
      persona: cfg.persona,
      guardrails: cfg.guardrails,
      condition: cfg.condition,
      session: ses,
      summary: null,
      turns: [],
      profile: [],
      agenda: { next_agenda: null, pending: [] },
      progress: { window: 'W_BASE', intent: 'followup', step: 'S4', ask_no: 1 },
      tools: [],
      memory: explicit.recalled.filter((x) => x.kind === 'quote'),
      model: 'stub',
      now: t.now(),
    });
    const p12 = pack.slots.find((s) => s.id === 'P12');
    assert.ok(p12 && p12.content.includes('您上次提过'), 'P12 没标注显式召回');
  } finally {
    t.done();
  }
});
