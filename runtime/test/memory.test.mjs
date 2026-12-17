// context-memory：写入门控、取代链、遗忘、召回（意图门/词面/预算/敏感度）、巩固、P12 注入。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as db from '../db.mjs';
import { createStore } from '../store.mjs';
import {
  recallMemory,
  recallMemorySemantic,
  shouldRecall,
  consolidateSession,
  updateRollingSummary,
  memoryView,
  decayScore,
  isDecayExempt,
  decayAtOf,
  DECAY_ARCHIVE_FLOOR,
  resolveRecall,
  resolveSemantic,
  MEMORY_POLICY_VERSION,
} from '../memory.mjs';
import { buildV2Pack, renderV2Messages } from '../prompt.mjs';
import { loadConfig } from '../config.mjs';

const T0 = 1_700_000_000_000;
const MIN = 60 * 1000;
const cfg = loadConfig();

function fresh({ at = T0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'context-memory-'));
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

const count = (h, table, where = '1 = 1', ...args) => db.one(h, `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, ...args).n;

// ---------------------------------------------------------------- 写入与门控

test('写入：safety / interaction 未确认只落 pending_confirm 且不带值；其余静默写', () => {
  const s = fresh();
  try {
    s.store.ensurePatient({ id: 'p1' });

    const safety = s.store.proposeMemory({
      patient_id: 'p1',
      kind: 'safety',
      key: 'safety.medication.amlodipine',
      value_text: '在吃氨氯地平',
      source_type: 'patient_said',
    });
    assert.equal(safety.status, 'pending_confirm');
    assert.equal(safety.needs_confirm, true);

    const confirmed = s.store.proposeMemory({
      patient_id: 'p1',
      kind: 'safety',
      key: 'safety.medication.amlodipine',
      value_text: '在吃氨氯地平',
      source_type: 'patient_said',
      confirmed: true,
    });
    assert.equal(confirmed.status, 'active');
    assert.equal(confirmed.confidence, 1);

    const inter = s.store.proposeMemory({ patient_id: 'p1', kind: 'interaction', key: 'style.speech_rate', value_text: '说慢一点' });
    assert.equal(inter.status, 'pending_confirm');
    const interOk = s.store.proposeMemory({
      patient_id: 'p1',
      kind: 'interaction',
      key: 'style.speech_rate',
      value_text: '说慢一点',
      confirmed: true,
    });
    assert.equal(interOk.status, 'active');

    const lifestyle = s.store.proposeMemory({
      patient_id: 'p1',
      kind: 'lifestyle',
      key: 'lifestyle.diet.salt',
      value_text: '爱吃咸菜',
      source_type: 'patient_said',
    });
    assert.equal(lifestyle.status, 'active');
    assert.equal(lifestyle.confidence, 0.9, '置信度按出处分档，模型传什么都不用');

    assert.equal(s.store.proposeMemory({ patient_id: 'p1', kind: 'unknown', key: 'x', value_text: 'x' }).ok, false);
  } finally {
    s.done();
  }
});

test('幂等与新值取代：旧值 superseded 不物理删，取代链可查', () => {
  const s = fresh();
  try {
    s.store.ensurePatient({ id: 'p1' });
    const a = s.store.openSession({ patient_id: 'p1' }).session;
    s.store.closeSession({ session_id: a.id, reason: 'user_closed' });
    s.advance(31 * MIN);
    const b = s.store.openSession({ patient_id: 'p1' }).session;
    assert.notEqual(a.id, b.id, '两个会话单元必须是两个 id');

    const first = s.store.proposeMemory({
      patient_id: 'p1',
      kind: 'lifestyle',
      key: 'lifestyle.diet.salt',
      value_text: '爱吃咸菜',
      source_session_id: a.id,
    });
    const dup = s.store.proposeMemory({
      patient_id: 'p1',
      kind: 'lifestyle',
      key: 'lifestyle.diet.salt',
      value_text: '爱吃咸菜',
      source_session_id: a.id,
    });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.item_id, first.item_id);

    const second = s.store.proposeMemory({
      patient_id: 'p1',
      kind: 'lifestyle',
      key: 'lifestyle.diet.salt',
      value_text: '咸菜减到每周两次',
      source_session_id: b.id,
    });
    assert.notEqual(second.item_id, first.item_id);

    const alive = s.store.listMemoryItems('p1');
    assert.equal(alive.length, 1);
    assert.equal(alive[0].value_text, '咸菜减到每周两次');

    const history = s.store.listMemoryItems('p1', { statuses: null });
    assert.equal(history.length, 2);
    const old = history.find((r) => r.id === first.item_id);
    assert.equal(old.status, 'superseded');
    assert.ok(old.valid_to);
    const link = db.one(s.h, "SELECT * FROM memory_links WHERE from_id = ? AND relation = 'supersedes'", second.item_id);
    assert.equal(link?.to_id, first.item_id);
  } finally {
    s.done();
  }
});

test('画像切片：superseded 不进 P7 数据源，历史要显式查', () => {
  const s = fresh();
  try {
    s.store.ensurePatient({ id: 'p1' });
    const a = s.store.openSession({ patient_id: 'p1' }).session;
    s.store.closeSession({ session_id: a.id, reason: 'user_closed' });
    s.advance(31 * MIN);
    const b = s.store.openSession({ patient_id: 'p1' }).session;
    assert.notEqual(a.id, b.id, '两个会话单元必须是两个 id');

    s.store.proposeProfileItem({ patient_id: 'p1', layer: 'L1', kind: 'medication', key: 'med', value: '氨氯地平', source_session_id: a.id });
    s.store.proposeProfileItem({ patient_id: 'p1', layer: 'L1', kind: 'medication', key: 'med', value: '缬沙坦', source_session_id: b.id });

    const alive = s.store.listProfile('p1');
    assert.equal(alive.length, 1);
    assert.equal(alive[0].value, '缬沙坦');
    assert.equal(s.store.listProfile('p1', { statuses: null }).length, 2);

    // 跨患者隔离
    s.store.ensurePatient({ id: 'p2' });
    assert.equal(s.store.listProfile('p2').length, 0);
  } finally {
    s.done();
  }
});

// ---------------------------------------------------------------- 召回

test('意图门：寒暄不召回；时间词 / 安全词 / 议程 / 开场放行', () => {
  assert.equal(shouldRecall({ text: '您好呀', intent: 'chitchat' }).pass, false);
  assert.equal(shouldRecall({ text: '上次那个药还有吗', intent: 'chitchat' }).pass, true);
  assert.equal(shouldRecall({ text: '今天吃药了吗', intent: 'followup' }).pass, true);
  assert.equal(shouldRecall({ text: '嗯', intent: 'followup', agenda: '睡眠｜几点睡' }).pass, true);
  assert.equal(shouldRecall({ text: '嗯', intent: 'followup', turn_no: 1 }).pass, true);
  assert.equal(resolveRecall('off'), false);
  assert.equal(resolveRecall(''), true);
});

test('召回：词面命中带出处与时间，不给分数；空候选就弃权', () => {
  const s = fresh();
  try {
    s.store.ensurePatient({ id: 'p1' });
    const session = s.store.openSession({ patient_id: 'p1' }).session;
    s.store.proposeMemory({
      patient_id: 'p1',
      kind: 'lifestyle',
      key: 'lifestyle.diet.salt',
      value_text: '爱吃咸菜，口味重',
      source_session_id: session.id,
    });

    const hit = recallMemory({ store: s.store, patient_id: 'p1', text: '上次说爱吃咸菜，现在还咸吗', now: s.now });
    assert.equal(hit.gate.pass, true);
    assert.ok(hit.recalled.length >= 1);
    const top = hit.recalled[0];
    assert.equal(top.text.includes('咸菜'), true);
    assert.equal(top.source_label, '患者说');
    assert.ok(top.at);
    assert.equal('score' in top, false, '分数不许给模型');
    assert.equal(hit.policy_version, MEMORY_POLICY_VERSION);

    const empty = recallMemory({ store: s.store, patient_id: 'p1', text: '您好呀', intent: 'chitchat', now: s.now });
    assert.equal(empty.recalled.length, 0);
    const other = recallMemory({ store: s.store, patient_id: 'p2', text: '上次说爱吃咸菜', now: s.now });
    assert.equal(other.recalled.length, 0, '跨患者不许召回');
  } finally {
    s.done();
  }
});

test('召回预算：≤8 条、≤240 token、同类 ≤3', () => {
  const s = fresh();
  try {
    s.store.ensurePatient({ id: 'p1' });
    const session = s.store.openSession({ patient_id: 'p1' }).session;
    for (let i = 0; i < 20; i += 1) {
      s.store.proposeMemory({
        patient_id: 'p1',
        kind: 'lifestyle',
        key: `lifestyle.food.${i}`,
        value_text: `第${i}条：爱吃咸菜，口味重`,
        source_session_id: session.id,
      });
    }
    const out = recallMemory({ store: s.store, patient_id: 'p1', text: '上次说爱吃咸菜', now: s.now });
    assert.ok(out.recalled.length <= 8);
    assert.ok(out.tokens <= 240);
    assert.ok(out.recalled.length <= 3, '同 kind 最多 3 条');
  } finally {
    s.done();
  }
});

test('敏感度：S2 不按新近度补位，词面命中才召回', () => {
  const s = fresh();
  try {
    s.store.ensurePatient({ id: 'p1' });
    const session = s.store.openSession({ patient_id: 'p1' }).session;
    s.store.proposeMemory({
      patient_id: 'p1',
      kind: 'relationship',
      key: 'family.conflict',
      value_text: '跟女儿吵架，心情不好',
      sensitivity: 'S2',
      source_session_id: session.id,
    });

    const unrelated = recallMemory({ store: s.store, patient_id: 'p1', text: '今天吃药了吗', now: s.now });
    assert.equal(unrelated.recalled.some((r) => r.key === 'family.conflict'), false);

    const related = recallMemory({ store: s.store, patient_id: 'p1', text: '最近和女儿吵架了吗', now: s.now });
    assert.equal(related.recalled.some((r) => r.key === 'family.conflict'), true);
  } finally {
    s.done();
  }
});

test('遗忘：删除后不再召回，审计留删除记录', () => {
  const s = fresh();
  try {
    s.store.ensurePatient({ id: 'p1' });
    const session = s.store.openSession({ patient_id: 'p1' }).session;
    const item = s.store.proposeMemory({
      patient_id: 'p1',
      kind: 'lifestyle',
      key: 'lifestyle.diet.salt',
      value_text: '爱吃咸菜',
      source_session_id: session.id,
    });

    const del = s.store.deleteMemory({ patient_id: 'p1', ids: [item.item_id], reason: '患者要求' });
    assert.equal(del.deleted, 1);

    const out = recallMemory({ store: s.store, patient_id: 'p1', text: '上次说爱吃咸菜', now: s.now });
    assert.equal(out.recalled.length, 0);
    const audit = s.store.listMemoryAudit('p1');
    assert.equal(audit[0].action, 'delete');
    assert.deepEqual(audit[0].memory_ids, [item.item_id]);
    assert.equal(count(s.h, 'memory_items', 'id = ?', item.item_id), 1, '软删除，不物理删');
  } finally {
    s.done();
  }
});

test('衰减：低价值久未使用的条目归档后不再召回，安全项豁免', () => {
  const s = fresh();
  try {
    s.store.ensurePatient({ id: 'p1' });
    const now = s.now();
    const old = now - 400 * 86_400_000;
    const low = s.store.proposeMemory({
      patient_id: 'p1',
      kind: 'lifestyle',
      key: 'lifestyle.sleep',
      value_text: '睡得晚',
      importance: 0.3,
      source_type: 'patient_said',
      valid_from: old,
    });
    const safe = s.store.proposeMemory({
      patient_id: 'p1',
      kind: 'safety',
      key: 'allergy.penicillin',
      value_text: '青霉素过敏',
      importance: 0.3,
      source_type: 'patient_said',
      valid_from: old,
    });

    const rows = s.store.listMemoryItems('p1');
    const lowRow = rows.find((r) => r.id === low.item_id);
    const safeRow = rows.find((r) => r.id === safe.item_id);
    assert.ok(decayScore(lowRow, now) < DECAY_ARCHIVE_FLOOR, '低价值条目应过归档线');
    assert.equal(decayScore(safeRow, now), 1, '安全项不衰减');
    assert.equal(isDecayExempt({ kind: 'safety' }), true);
    assert.ok(decayAtOf('reading', now) > now);

    const r = s.store.archiveMemory({ patient_id: 'p1', ids: [low.item_id] });
    assert.equal(r.archived, 1);
    assert.ok(r.audit_id);

    const recalled = recallMemory({ store: s.store, patient_id: 'p1', text: '上次说睡得晚', now: s.now });
    assert.equal(recalled.recalled.some((x) => x.id === low.item_id), false, '归档后不再召回');
    assert.ok(recalled.dropped.some((x) => x.id === low.item_id && x.reason === 'decayed'));
    assert.equal(s.store.listMemoryAudit('p1')[0].action, 'update');
  } finally {
    s.done();
  }
});

test('保守合并：同类型标题相同的情节跨会话只写 supports 链接，不改证据', () => {
  const s = fresh();
  try {
    s.store.ensurePatient({ id: 'p1' });
    const s1 = s.store.openSession({ patient_id: 'p1' }).session;
    s.store.proposeProfileItem({
      patient_id: 'p1',
      layer: 'L2',
      kind: 'lifestyle',
      key: 'lifestyle.diet.pickle',
      value: '爱吃咸菜',
      source_type: 'patient_said',
      source_session_id: s1.id,
    });
    const first = consolidateSession({ store: s.store, session_id: s1.id, now: s.now });
    const e1 = first.written.find((w) => w.kind === 'event' && w.event_type === 'life_event')?.event_id;
    assert.ok(e1, '第一会话应产生情节');
    s.store.closeSession({ session_id: s1.id });

    const s2 = s.store.openSession({ patient_id: 'p1' }).session;
    assert.notEqual(s2.id, s1.id, '两次会话必须是不同会话');
    s.store.proposeProfileItem({
      patient_id: 'p1',
      layer: 'L2',
      kind: 'lifestyle',
      key: 'lifestyle.diet.pickle2',
      value: '爱吃咸菜',
      source_type: 'patient_said',
      source_session_id: s2.id,
    });
    const second = consolidateSession({ store: s.store, session_id: s2.id, now: s.now });
    const linked = second.written.find((w) => w.kind === 'event' && w.links?.length);
    assert.ok(linked, '第二会话应产生 supports 链接');
    const links = s.store.listMemoryLinks(linked.event_id);
    assert.ok(links.some((l) => l.to_id === e1 && l.relation === 'supports'));
    assert.equal(s.store.listMemoryEvents('p1').length, 2, '只写链接，不合并、不删证据');
  } finally {
    s.done();
  }
});

test('情节到期：decay_at 已过的不再召回', () => {
  const s = fresh();
  try {
    s.store.ensurePatient({ id: 'p1' });
    const ev = s.store.appendMemoryEvent({
      patient_id: 'p1',
      event_type: 'reading',
      title: '血压：150/95',
      occurred_at: s.now() - 200 * 86_400_000,
      decay_at: s.now() - 86_400_000,
    });
    const out = recallMemory({ store: s.store, patient_id: 'p1', text: '上次血压多少', now: s.now });
    assert.equal(out.recalled.some((r) => r.id === ev.event_id), false);
    assert.ok(out.dropped.some((d) => d.id === ev.event_id && d.reason === 'decayed'));
  } finally {
    s.done();
  }
});

test('语义召回：默认关；开启后语义命中，敏感项仍需词面，embedder 失败退回词面', async () => {
  const s = fresh();
  try {
    s.store.ensurePatient({ id: 'p1' });
    const session = s.store.openSession({ patient_id: 'p1' }).session;
    s.store.proposeMemory({
      patient_id: 'p1',
      kind: 'lifestyle',
      key: 'lifestyle.diet.taste',
      value_text: '吃饭口重',
      source_session_id: session.id,
    });
    s.store.proposeMemory({
      patient_id: 'p1',
      kind: 'condition',
      key: 'condition.family',
      value_text: '家里吵架',
      sensitivity: 'S2',
      source_session_id: session.id,
    });

    assert.equal(resolveSemantic(), false, '默认必须关');
    assert.equal(resolveSemantic('1'), true);
    assert.equal(resolveSemantic('off'), false);

    const q = '上次说口味偏咸吗';
    const lexical = recallMemory({ store: s.store, patient_id: 'p1', text: q, now: s.now });
    assert.equal(lexical.recalled.some((r) => r.text.includes('口重')), false, '词面基线不该命中');

    // 三句都给同一个向量：语义上「都相关」，用来验证敏感项仍不许语义补位
    const embedder = {
      embed: async ({ texts }) => ({
        vectors: texts.map((t) => (/口味|口重|吵架/.test(t) ? [1, 0, 0] : [0, 1, 0])),
      }),
    };
    const sem = await recallMemorySemantic({ store: s.store, patient_id: 'p1', text: q, now: s.now, embedder });
    assert.equal(sem.semantic.enabled, true);
    assert.ok(sem.recalled.some((r) => r.text.includes('口重')), '语义没召回');
    assert.equal(sem.recalled.some((r) => r.text.includes('吵架')), false, '敏感项不许语义补位');

    const noEmbed = await recallMemorySemantic({ store: s.store, patient_id: 'p1', text: q, now: s.now });
    assert.equal(noEmbed.semantic.enabled, false);
    assert.equal(noEmbed.recalled.length, lexical.recalled.length, '没有 embedder 就退回词面');

    const broken = {
      embed: async () => {
        throw new Error('embeddings 挂了');
      },
    };
    const fb = await recallMemorySemantic({ store: s.store, patient_id: 'p1', text: q, now: s.now, embedder: broken });
    assert.equal(fb.semantic.enabled, false);
    assert.match(fb.semantic.error, /挂了/);
    assert.equal(fb.recalled.length, lexical.recalled.length);
  } finally {
    s.done();
  }
});

test('情节记忆：事件进候选，带发生时间与内容', () => {
  const s = fresh();
  try {
    s.store.ensurePatient({ id: 'p1' });
    const session = s.store.openSession({ patient_id: 'p1' }).session;
    s.store.appendMemoryEvent({
      patient_id: 'p1',
      session_id: session.id,
      event_type: 'escalation',
      title: '转诊：doctor',
      summary: '血压 180/110，建议门诊',
      occurred_at: T0,
    });
    const out = recallMemory({ store: s.store, patient_id: 'p1', text: '上次说血压高要转诊', now: s.now });
    const ev = out.recalled.find((r) => r.source === 'event');
    assert.ok(ev, '情节记忆没进候选');
    assert.equal(ev.text.includes('180/110'), true);
    assert.ok(ev.at);
  } finally {
    s.done();
  }
});

// ---------------------------------------------------------------- 巩固

test('巩固：next_agenda 落 open_loop，重复调用幂等，新会话取代旧议程', () => {
  const s = fresh();
  try {
    const a = s.store.openSession({ patient_id: 'p1' }).session;
    s.store.saveSessionMemory(a.id, { next_agenda: '睡眠｜这周几点睡' });

    const first = consolidateSession({ store: s.store, session_id: a.id, now: s.now });
    assert.equal(first.ok, true);
    assert.equal(first.written.length, 1);
    const again = consolidateSession({ store: s.store, session_id: a.id, now: s.now });
    assert.equal(again.written[0].duplicate, true);

    s.store.closeSession({ session_id: a.id, reason: 'user_closed' });
    s.advance(31 * MIN);
    const b = s.store.openSession({ patient_id: 'p1' }).session;
    s.store.saveSessionMemory(b.id, { next_agenda: '低盐｜口味还重吗' });
    consolidateSession({ store: s.store, session_id: b.id, now: s.now });

    const alive = s.store.listMemoryItems('p1', { kinds: ['open_loop'] });
    assert.equal(alive.length, 1);
    assert.equal(alive[0].value_text, '低盐｜口味还重吗');
    assert.equal(s.store.listMemoryItems('p1', { kinds: ['open_loop'], statuses: null }).length, 2);
  } finally {
    s.done();
  }
});

// ---------------------------------------------------------------- 情节巩固

test('情节巩固：会话证据派生症状/用药/生活/读数/决定，可跨会话召回', () => {
  const s = fresh();
  try {
    const session = s.store.openSession({ patient_id: 'p1' }).session;
    s.store.proposeProfileItem({
      patient_id: 'p1',
      layer: 'L1',
      kind: 'symptom',
      key: 'symptom.headache',
      value: '早上起来头晕',
      source_type: 'patient_said',
      source_session_id: session.id,
    });
    s.store.proposeProfileItem({
      patient_id: 'p1',
      layer: 'L1',
      kind: 'medication',
      key: 'medication.current',
      value: '氨氯地平',
      source_type: 'patient_said',
      source_session_id: session.id,
    });
    s.store.proposeProfileItem({
      patient_id: 'p1',
      layer: 'L2',
      kind: 'lifestyle',
      key: 'lifestyle.diet.salt',
      value: '爱吃咸菜',
      source_type: 'patient_said',
      source_session_id: session.id,
    });
    s.store.recordReading({ session_id: session.id, systolic: 150, diastolic: 95, pulse: 88, confirmed: true });
    s.store.saveSessionMemory(session.id, { decisions: [{ type: 'decision', text: '先观察三天', at: T0 + MIN }] });

    const out = consolidateSession({ store: s.store, session_id: session.id, now: s.now });
    assert.equal(out.ok, true);
    const events = s.store.listMemoryEvents('p1');
    const types = new Set(events.map((e) => e.event_type));
    for (const t of ['symptom', 'medication', 'life_event', 'reading', 'decision']) {
      assert.ok(types.has(t), `缺 ${t} 情节：${[...types].join(',')}`);
    }
    const symptom = events.find((e) => e.event_type === 'symptom');
    assert.equal(symptom.title, '症状：早上起来头晕');
    assert.equal(symptom.details.source, 'profile_item');
    assert.ok(symptom.occurred_at);
    const reading = events.find((e) => e.event_type === 'reading');
    assert.equal(reading.title, '血压：150/95');
    assert.equal(reading.details.pulse, 88);

    // 跨会话按词面召回情节
    const recalled = recallMemory({ store: s.store, patient_id: 'p1', text: '上次说的头晕还犯吗', now: s.now });
    assert.equal(recalled.gate.pass, true);
    assert.ok(recalled.recalled.some((r) => r.source === 'event' && r.kind === 'symptom'), '情节没被召回');
  } finally {
    s.done();
  }
});

test('情节巩固：重复巩固幂等；未确认/低置信/敏感不进情节', () => {
  const s = fresh();
  try {
    const session = s.store.openSession({ patient_id: 'p1' }).session;
    s.store.proposeProfileItem({
      patient_id: 'p1',
      layer: 'L1',
      kind: 'symptom',
      key: 'symptom.dizzy',
      value: '站起来发晕',
      source_type: 'patient_said',
      source_session_id: session.id,
    });
    s.store.recordReading({ session_id: session.id, systolic: 140, diastolic: 90, confirmed: true });
    // 未确认的 L0 用药：pending_confirm 且无值
    s.store.proposeProfileItem({
      patient_id: 'p1',
      layer: 'L0',
      kind: 'medication',
      key: 'medication.current',
      value: '缬沙坦',
      source_type: 'patient_said',
      source_session_id: session.id,
    });
    // 推断来源：confidence 0.6，低于患者自述档
    s.store.proposeProfileItem({
      patient_id: 'p1',
      layer: 'L2',
      kind: 'lifestyle',
      key: 'lifestyle.sleep',
      value: '睡得晚',
      source_type: 'inferred',
      source_session_id: session.id,
    });
    // 未确认读数
    s.store.recordReading({ session_id: session.id, systolic: 132, diastolic: 84, confirmed: false });
    // 敏感记忆：不是情节来源，也不许被巩固带出
    s.store.proposeMemory({
      patient_id: 'p1',
      kind: 'relationship',
      key: 'family.conflict',
      value_text: '跟女儿吵架',
      sensitivity: 'S2',
      source_session_id: session.id,
    });

    const first = consolidateSession({ store: s.store, session_id: session.id, now: s.now });
    const afterFirst = s.store.listMemoryEvents('p1');
    assert.equal(afterFirst.length, 2, `只该有症状与已确认读数：${afterFirst.map((e) => e.title).join(',')}`);
    assert.equal(first.written.filter((w) => w.kind === 'event' && !w.duplicate).length, 2);
    assert.ok(!afterFirst.some((e) => /缬沙坦|睡得晚|吵架|132\/84/.test(`${e.title}${e.summary ?? ''}`)), '不该收未确认/低置信/敏感');

    const again = consolidateSession({ store: s.store, session_id: session.id, now: s.now });
    assert.equal(s.store.listMemoryEvents('p1').length, 2, '重复巩固产生了新行');
    assert.equal(again.written.filter((w) => w.kind === 'event').every((w) => w.duplicate), true);
  } finally {
    s.done();
  }
});

// ---------------------------------------------------------------- 关系时间线

test('关系时间线：按聊过的会话计数，开场召回、中途不补位、重复巩固幂等', () => {
  const s = fresh();
  try {
    // 空会话不计次
    const empty = s.store.openSession({ patient_id: 'p1' }).session;
    const r0 = consolidateSession({ store: s.store, session_id: empty.id, now: s.now });
    assert.equal(r0.written.some((w) => w.kind === 'relationship'), false, '空会话不该记关系');
    s.store.closeSession({ session_id: empty.id });
    s.advance(31 * MIN);

    // 第一次真正聊过
    const a = s.store.openSession({ patient_id: 'p1' }).session;
    s.store.commitTurn({ session_id: a.id, turn_no: 1 });
    const r1 = consolidateSession({ store: s.store, session_id: a.id, now: s.now });
    assert.equal(r1.written.find((w) => w.kind === 'relationship')?.duplicate, false);
    let alive = s.store.listMemoryItems('p1', { kinds: ['relationship'] });
    assert.equal(alive.length, 1);
    assert.match(alive[0].value_text, /^聊过 1 次｜第一次 \d{2}-\d{2}$/);
    const again = consolidateSession({ store: s.store, session_id: a.id, now: s.now });
    assert.equal(again.written.find((w) => w.kind === 'relationship').duplicate, true);
    assert.equal(s.store.listMemoryItems('p1', { kinds: ['relationship'] }).length, 1, '重复巩固产生了第二行');

    // 第二次会话 → 取代链
    s.store.closeSession({ session_id: a.id });
    s.advance(31 * MIN);
    const b = s.store.openSession({ patient_id: 'p1' }).session;
    s.store.commitTurn({ session_id: b.id, turn_no: 1 });
    consolidateSession({ store: s.store, session_id: b.id, now: s.now });
    alive = s.store.listMemoryItems('p1', { kinds: ['relationship'] });
    assert.equal(alive.length, 1);
    assert.match(alive[0].value_text, /^聊过 2 次｜第一次 \d{2}-\d{2}｜上次 \d{2}-\d{2}$/);
    assert.equal(s.store.listMemoryItems('p1', { kinds: ['relationship'], statuses: null }).length, 2, '旧值应保留历史');

    // 开场召回；中途不因置顶补位
    const opening = recallMemory({ store: s.store, patient_id: 'p1', text: '今天感觉怎么样', intent: 'followup', turn_no: 1, now: s.now });
    assert.ok(opening.recalled.some((r) => r.key === 'relationship.timeline'), '开场没召回关系时间线');
    const mid = recallMemory({ store: s.store, patient_id: 'p1', text: '今天吃药了吗', intent: 'followup', turn_no: 3, now: s.now });
    assert.equal(mid.recalled.some((r) => r.key === 'relationship.timeline'), false, '中途不该补位');
  } finally {
    s.done();
  }
});

// ---------------------------------------------------------------- 滚动摘要

test('滚动摘要：患者原话生成 ≤120 字，内容不变不重写', () => {
  const s = fresh();
  try {
    const session = s.store.openSession({ patient_id: 'p1' }).session;
    for (let i = 1; i <= 3; i += 1) {
      s.store.appendTranscript(session.id, { turn_no: i, patient_text: `第${i}轮：早上起来头晕，量了血压`, at: T0 + i * MIN });
    }
    const r = updateRollingSummary({ store: s.store, session_id: session.id, turn_no: 3 });
    assert.equal(r.ok, true);
    assert.ok(r.summary.length <= 120, `摘要超长：${r.summary.length}`);
    assert.match(r.summary, /头晕/);
    const sm = s.store.getSessionMemory(session.id);
    assert.equal(sm.rolling_summary, r.summary);
    assert.equal(sm.summary_turn_no, 3);

    const again = updateRollingSummary({ store: s.store, session_id: session.id, turn_no: 4 });
    assert.equal(again.duplicate, true, '内容没变不该重写');
  } finally {
    s.done();
  }
});

// ---------------------------------------------------------------- 注入

const base = {
  persona: cfg.persona,
  guardrails: cfg.guardrails,
  condition: cfg.condition,
  session: { id: 's1', started_at: T0 },
  summary: null,
  turns: [],
  profile: [],
  agenda: {},
  progress: { intent: 'followup', step: 'S4', ask_no: 1, window: 'W_BASE', budget: {} },
  tools: [],
  now: T0 + 60_000,
};

test('P12：有召回才渲染、带 [记忆·数据]；快照与 id 进 pack_hash', () => {
  const memory = [
    { id: 'mi_1', source: 'memory', kind: 'open_loop', text: '低盐｜口味还重吗', source_type: 'system', source_label: '系统', at: T0, sensitivity: 'S1' },
    { id: 'mi_2', source: 'memory', kind: 'lifestyle', text: '爱吃咸菜', source_type: 'patient_said', source_label: '患者说', at: T0, sensitivity: 'S1' },
  ];
  const withMemory = buildV2Pack({ ...base, memory, memory_ids: memory.map((m) => m.id), memory_snapshot_version: 'snap1', memory_policy_version: MEMORY_POLICY_VERSION });
  const p12 = withMemory.slots.find((s) => s.id === 'P12');
  assert.match(p12.content, /\[记忆·数据\]/);
  assert.match(p12.content, /爱吃咸菜/);
  assert.ok(p12.tokens <= 240);

  const messages = renderV2Messages(withMemory, { patient_text: '上次说的那个' });
  const tail = messages.filter((m) => m.role === 'system').at(-1).content;
  assert.match(tail, /记忆·数据/);
  assert.equal(messages.at(-1).role, 'user', '当前话必须排在最后');

  const without = buildV2Pack({ ...base });
  assert.equal(without.slots.find((s) => s.id === 'P12').content, '');
  assert.notEqual(withMemory.pack_hash, without.pack_hash);
  const otherSnapshot = buildV2Pack({ ...base, memory, memory_ids: memory.map((m) => m.id), memory_snapshot_version: 'snap2' });
  assert.notEqual(withMemory.pack_hash, otherSnapshot.pack_hash, '记忆快照变了 hash 必须变');
});

// ---------------------------------------------------------------- 记忆治理页（memory-page）

test('治理页：memoryView 聚合四块，history 才带历史状态', () => {
  const s = fresh();
  try {
    s.store.ensurePatient({ id: 'p1' });
    const session = s.store.openSession({ patient_id: 'p1' }).session;
    const prof = s.store.proposeProfileItem({
      patient_id: 'p1',
      layer: 'L2',
      kind: 'lifestyle',
      key: 'lifestyle.diet.salt',
      value: '爱吃咸菜',
      source_type: 'patient_said',
      source_session_id: session.id,
    });
    const mem = s.store.proposeMemory({
      patient_id: 'p1',
      kind: 'interaction',
      key: 'style.speech_rate',
      value_text: '说话慢一点',
      confirmed: true,
      source_type: 'patient_said',
    });
    s.store.appendMemoryEvent({
      patient_id: 'p1',
      session_id: session.id,
      event_type: 'symptom',
      title: '症状：头晕',
      occurred_at: T0,
      details: { source: 'profile_item', ref_id: prof.item_id },
    });
    s.store.deleteMemory({ patient_id: 'p1', ids: [mem.item_id], reason: '患者要求' });

    const live = memoryView({ store: s.store, patient_id: 'p1' });
    assert.equal(live.ok, true);
    assert.equal(live.counts.profile, 1);
    assert.equal(live.counts.memory, 0, '已删除的记忆不在默认视图');
    assert.equal(live.counts.events, 1, '删除未点名证据的记忆不影响别的派生情节');
    assert.ok(live.counts.audit >= 1);
    assert.equal(live.audit[0].action, 'delete');

    const hist = memoryView({ store: s.store, patient_id: 'p1', history: true });
    assert.equal(hist.history, true);
    assert.equal(hist.counts.memory, 1, 'history=1 要能核对已删条目');
    assert.equal(hist.memory[0].status, 'deleted');
    assert.throws(() => memoryView({ store: s.store }), /patient_id/);
  } finally {
    s.done();
  }
});

test('治理页：删除画像软删除 + 派生情节清理，召回不再命中', () => {
  const s = fresh();
  try {
    s.store.ensurePatient({ id: 'p1' });
    const session = s.store.openSession({ patient_id: 'p1' }).session;
    const prof = s.store.proposeProfileItem({
      patient_id: 'p1',
      layer: 'L2',
      kind: 'lifestyle',
      key: 'lifestyle.diet.salt',
      value: '爱吃咸菜，口味重',
      source_type: 'patient_said',
      source_session_id: session.id,
    });
    s.store.appendMemoryEvent({
      patient_id: 'p1',
      session_id: session.id,
      event_type: 'life_event',
      title: '生活：爱吃咸菜',
      occurred_at: T0,
      details: { source: 'profile_item', ref_id: prof.item_id },
    });

    assert.ok(recallMemory({ store: s.store, patient_id: 'p1', text: '上次说爱吃咸菜', now: s.now }).recalled.length >= 1);

    const del = s.store.deleteProfile({ patient_id: 'p1', ids: [prof.item_id], reason: '患者要求' });
    assert.equal(del.deleted, 1);
    assert.equal(del.derived_events, 1, '派生情节要一起删');
    assert.ok(del.audit_id, '删除要留审计 id');

    assert.equal(s.store.listProfile('p1').length, 0);
    assert.equal(recallMemory({ store: s.store, patient_id: 'p1', text: '上次说爱吃咸菜', now: s.now }).recalled.length, 0);
    assert.equal(s.store.listMemoryEvents('p1').length, 0);
    assert.equal(count(s.h, 'profile_items', 'id = ?', prof.item_id), 1, '软删除，不物理删');
    assert.equal(s.store.listProfile('p1', { statuses: null })[0].status, 'deleted');
    assert.equal(s.store.listMemoryAudit('p1')[0].action, 'delete');
  } finally {
    s.done();
  }
});

test('治理页：情节物理删除只删点名行；跨患者删不动', () => {
  const s = fresh();
  try {
    s.store.ensurePatient({ id: 'p1' });
    s.store.ensurePatient({ id: 'p2' });
    const session = s.store.openSession({ patient_id: 'p1' }).session;
    const e1 = s.store.appendMemoryEvent({ patient_id: 'p1', session_id: session.id, event_type: 'symptom', title: '症状：头晕', occurred_at: T0 });
    const e2 = s.store.appendMemoryEvent({ patient_id: 'p1', session_id: session.id, event_type: 'reading', title: '血压：150/95', occurred_at: T0 });

    const cross = s.store.deleteMemoryEvents({ patient_id: 'p2', ids: [e1.event_id] });
    assert.equal(cross.deleted, 0, '跨患者不可删');
    assert.equal(s.store.listMemoryEvents('p1').length, 2);

    const del = s.store.deleteMemoryEvents({ patient_id: 'p1', ids: [e1.event_id], reason: '患者要求' });
    assert.equal(del.deleted, 1);
    const left = s.store.listMemoryEvents('p1');
    assert.deepEqual(left.map((e) => e.id), [e2.event_id]);
    assert.equal(count(s.h, 'memory_events', 'id = ?', e1.event_id), 0, '情节是派生数据，物理删');
    assert.equal(s.store.listMemoryAudit('p1')[0].action, 'delete');
  } finally {
    s.done();
  }
});
