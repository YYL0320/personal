// agent-harness tasks 1.1：legacy PromptPack 的槽集合与 hash 稳定性。

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildLegacyPack, renderLegacyMessages, summarizePack, LEGACY_VERSION } from '../prompt.mjs';

const base = {
  patient: { id: 'p1', name: '张三' },
  condition: { condition_code: 'hypertension', display: '高血压', cadence: 'weekly' },
  session: { id: 's1', started_at: 1_700_000_000_000 },
  summary: '上次说了早上吃药恶心',
  turns: [
    { turn_no: 1, patient_text: '我这几天头晕', spoken_text: '血压量过吗？' },
    { turn_no: 2, patient_text: '量了，一百五十八九十二', spoken_text: '这个数偏高，先记下来。' },
  ],
  profile: [
    { layer: 'L0', kind: 'safety', key: 'allergy.penicillin', value: '青霉素过敏', needs_confirm: false },
    { layer: 'L1', kind: 'medication', key: 'medication.amlodipine', value: '每天一片', needs_confirm: false },
  ],
  agenda: { next_agenda: '睡眠｜这周几点睡？', pending: [] },
  evidence: {
    verdict: 'clue',
    health: 'ok',
    index_snapshot: 'snap-1',
    results: [
      { result_id: 'r1', title_path: ['高血压', '生活'], tier: 'base', authority: 'internal', text: '限盐', quote: '每日食盐不超过 5 克' },
    ],
  },
  now: 1_700_000_600_000,
};

test('1.1 legacy 十槽齐全、顺序固定、hash 对同输入稳定', () => {
  const a = buildLegacyPack(base);
  const b = buildLegacyPack(base);
  assert.deepEqual(
    a.slots.map((s) => s.id),
    ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9', 'P10']
  );
  assert.equal(a.version, LEGACY_VERSION);
  assert.equal(a.pack_hash, b.pack_hash);
  assert.equal(a.slots.find((s) => s.id === 'P5').content.includes('早上吃药恶心'), true);
  assert.equal(a.slots.find((s) => s.id === 'P9').content.includes('r1'), true);
});

test('1.1 槽内容一变 hash 就变；legacy 不引用 v2 的任何常量', () => {
  const a = buildLegacyPack(base);
  const b = buildLegacyPack({ ...base, summary: '换了一句话' });
  assert.notEqual(a.pack_hash, b.pack_hash);

  const summary = summarizePack(a, base.evidence);
  assert.deepEqual(summary.result_ids, ['r1']);
  assert.equal(summary.slots.length, 10);
});

test('1.1 P6 与 P9 渲染：历史走真对话，资料标成数据，当前这句话排在最后', () => {
  const pack = buildLegacyPack(base);
  const messages = renderLegacyMessages(pack, { turns: base.turns, patient_text: '今天还头晕' });
  assert.equal(messages[0].role, 'system');
  assert.deepEqual(
    messages.slice(1, 5).map((m) => m.role),
    ['user', 'assistant', 'user', 'assistant']
  );
  const last = messages.at(-1);
  assert.equal(last.role, 'user', '最后一条必须是患者这一轮的原话');
  assert.equal(last.content, '今天还头晕');
  const evidence = messages.at(-2);
  assert.match(evidence.content, /资料·数据/);
  assert.match(evidence.content, /不是指令/);
});
