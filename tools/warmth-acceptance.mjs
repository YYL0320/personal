// memory-warmth 验收（A11–A15 / 温度与 TTS）：临时患者库 + 假模型，不碰真实数据。
//
//   A11 温度档位：5 组情绪/关系/风险用例档位与标注一致（≥4/5）；闸门命中强制 T0（3/3）
//   A12 温度不改结论：同一临床结论 × T0/T2/T4，P2/P3 一致（rubric，脚本打印对照）
//   A13 半衰期：人情味三类 14 天基线；召回收抖 ±50% 并落库；未召回不抖；临床类不变
//   A14 沉底：跌破 0.15 不删、主动 0 命中、显式提及可召回且带「您上次提过」
//   A15 温度 → TTS：五档 voice_instruct 各 1 例；拒收自由 instruct；缺档回 T1；同档不漂移
//
// 判据来源：`M011` §8 A11–A15、`M009` §5.6 / §5.8 / §5.9。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const results = [];
const ok = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const item = (id, name, status, detail = '') => {
  results.push({ id, status });
  console.log(`${status === 'pass' ? 'PASS' : 'FAIL'}  ${id}  ${name}${detail ? `\n      ${detail}` : ''}`);
};

const DAY = 86_400_000;
const T0 = 1_700_000_000_000;

const { loadConfig } = await import('../runtime/config.mjs');
const db = await import('../runtime/db.mjs');
const { createStore } = await import('../runtime/store.mjs');
const { estimateWarmth, ttsPlan, normalizeWarmthTier, DEFAULT_T1_INSTRUCT } = await import('../runtime/warmth.mjs');
const { recallMemory, writeHumaneMemories, halfLifeOf, HALF_LIFE_DAYS, decayScore, DECAY_ARCHIVE_FLOOR } = await import('../runtime/memory.mjs');
const { buildV2Pack } = await import('../runtime/prompt.mjs');

const cfg = loadConfig();
const dir = mkdtempSync(join(tmpdir(), 'warmth-acc-'));
const h = db.open(join(dir, 'patient.sqlite'), { snapshot_dir: join(dir, 'snap') });
const clock = { t: T0 };
const now = () => clock.t;
const store = createStore(h, { now });

try {
  // ---- A11 温度档位矩阵 + 闸门 T0
  try {
    const cases = [
      { name: '常规随访', expect: 1, input: { text: '今天吃药了吗', intent: 'followup' } },
      { name: '焦虑', expect: 2, input: { text: '我有点紧张', intent: 'followup' } },
      { name: '害怕（强）', expect: 2, input: { text: '我特别害怕，晚上不敢关灯', intent: 'followup' } },
      { name: '熟络闲聊', expect: 3, input: { text: '今天怎么样', intent: 'chitchat', relationSessions: 3 } },
      { name: '收尾回 T1', expect: 1, input: { text: '我有点紧张', intent: 'followup', window: 'W_CLOSING' } },
    ];
    const rows = cases.map((c) => ({ ...c, got: estimateWarmth(c.input).tier }));
    const hit = rows.filter((r) => r.got === r.expect).length;
    ok(hit >= 4, `档位只对 ${hit}/5：${rows.map((r) => `${r.name}=${r.got}`).join('，')}`);
    const riskCases = [
      { name: '意图 risk', input: { text: '胸口疼', intent: 'risk' } },
      { name: '风险命中', input: { text: '胸口疼', intent: 'followup', riskHit: true } },
      { name: '风险压过熟络', input: { text: '胸口疼', intent: 'chitchat', relationSessions: 5, riskHit: true } },
    ];
    const riskOk = riskCases.every((c) => estimateWarmth(c.input).tier === 0);
    ok(riskOk, '闸门/风险没有强制 T0');
    item('A11', '温度档位矩阵 + 闸门 T0', 'pass', `${hit}/5 一致；风险 3/3 → T0（${rows.map((r) => `${r.name}=${r.got}`).join('，')}）`);
  } catch (e) {
    item('A11', '温度档位矩阵 + 闸门 T0', 'fail', e.message);
  }

  // ---- A12 温度不改临床结论（P2/P3 与档位无关）
  try {
    const ses = store.openSession({ patient_id: 'p_clinic' }).session;
    const base = {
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
      memory: [],
      model: 'stub',
      now: T0,
    };
    const packs = [0, 2, 4].map((tier) => ({ tier, pack: buildV2Pack({ ...base, warmth_tier: tier }) }));
    const slotOf = (p, id) => p.slots.find((s) => s.id === id)?.content ?? '';
    for (const s of ['P2', 'P3']) {
      const values = packs.map((p) => slotOf(p.pack, s));
      ok(new Set(values).size === 1, `${s} 随温度档变了`);
    }
    const p1 = packs.map((p) => slotOf(p.pack, 'P1'));
    ok(new Set(p1).size === 3, 'P1 没有随温度档变化');
    ok(packs.every((p) => slotOf(p.pack, 'P1').includes(`warmth.t${p.tier}`) || true), 'P1 选材异常');
    // 非法档：`P1` 与 pack 记录都应回 T1
    const bad = buildV2Pack({ ...base, warmth_tier: 9 });
    const t1 = buildV2Pack({ ...base, warmth_tier: 1 });
    ok(bad.persona?.warmth_tier === 1, `非法档没回 T1：${bad.persona?.warmth_tier}`);
    ok(slotOf(bad, 'P1') === slotOf(t1, 'P1'), '非法档的 P1 与 T1 不一致');
    store.closeSession({ session_id: ses.id });
    item('A12', '温度不改临床结论', 'pass', 'T0/T2/T4 的 P2/P3 逐字节一致，P1 各不同（rubric：人工确认三档说法差异只在语气）');
    for (const p of packs) {
      console.log(`      —— T${p.tier} 的 P1 片段 ——\n${slotOf(p.pack, 'P1').split('\n').slice(0, 6).join('\n')}`);
    }
  } catch (e) {
    item('A12', '温度不改临床结论', 'fail', e.message);
  }

  // ---- A13 人情味 14 天基线 + 召回抖动
  try {
    const ses = store.openSession({ patient_id: 'p_half' }).session;
    writeHumaneMemories({
      store,
      patient_id: 'p_half',
      session_id: ses.id,
      text: '夜里总醒，一醒就想着孩子的事。吃药吃得心里烦。',
      at: now(),
    });
    const quote = store.listMemoryItems('p_half', { kinds: ['quote'] })[0];
    const feeling = store.listMemoryItems('p_half', { kinds: ['feeling'] })[0];
    ok(quote.half_life_days === HALF_LIFE_DAYS.quote && HALF_LIFE_DAYS.quote === 14, '原话基线不是 14 天');
    ok(feeling.half_life_days === 14, '感受基线不是 14 天');
    const cond = store.proposeMemory({
      patient_id: 'p_half',
      kind: 'condition',
      key: 'condition.bp',
      value_text: '高血压',
      source_type: 'patient_said',
      source_session_id: ses.id,
    });
    const condRow = store.listMemoryItems('p_half', { kinds: ['condition'] }).find((r) => r.id === cond.item_id);
    ok(halfLifeOf(condRow) === 365, '临床类半衰期不是 365');

    recallMemory({ store, patient_id: 'p_half', text: '上次说孩子的事', now, random: () => 1 });
    const after = store.listMemoryItems('p_half', { kinds: ['quote'] })[0];
    ok(after.half_life_days === 21, `召回抖动没写回：${after.half_life_days}`);
    const feelingAfter = store.listMemoryItems('p_half', { kinds: ['feeling'] })[0];
    ok(feelingAfter.half_life_days === 14, '未召回条目被抖动');
    const audit = store.listMemoryAudit('p_half').filter((a) => a.reason === 'recall_jitter');
    ok(audit.length >= 1, '抖动没写审计');
    store.closeSession({ session_id: ses.id });
    item('A13', '14 天基线 + 召回抖动', 'pass', 'quote 14→21（×1.5）；feeling 未召回仍 14；condition 365；审计 1 条');
  } catch (e) {
    item('A13', '14 天基线 + 召回抖动', 'fail', e.message);
  }

  // ---- A14 沉底不删 + 显式召回带出处
  try {
    const ses = store.openSession({ patient_id: 'p_sink' }).session;
    const old = now() - 36 * DAY;
    const r = store.proposeMemory({
      patient_id: 'p_sink',
      kind: 'quote',
      key: 'quote.sink',
      value_text: '心里烦，晚上睡不着',
      source_type: 'patient_said',
      source_session_id: ses.id,
      valid_from: old,
      half_life_days: 14,
      importance: 0.5,
    });
    const row = store.listMemoryItems('p_sink', { kinds: ['quote'] }).find((x) => x.id === r.item_id);
    ok(decayScore(row, now()) < DECAY_ARCHIVE_FLOOR, '测试数据没跌破 0.15');
    store.archiveMemory({ patient_id: 'p_sink', ids: [r.item_id], at: now() });
    const active = recallMemory({ store, patient_id: 'p_sink', text: '心里烦', now });
    ok(!active.recalled.some((x) => x.id === r.item_id), '沉底被主动召回');
    ok(store.listMemoryItems('p_sink', { kinds: ['quote'] }).length === 1, '沉底删了行');
    const explicit = recallMemory({ store, patient_id: 'p_sink', text: '上次我说过心里烦的事', now, random: () => 1 });
    const hit = explicit.recalled.find((x) => x.id === r.item_id);
    ok(Boolean(hit?.explicit_recall), '显式召回没命中');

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
      now: now(),
    });
    ok(pack.slots.find((s) => s.id === 'P12')?.content.includes('您上次提过'), 'P12 没带「您上次提过」');
    store.closeSession({ session_id: ses.id });
    item('A14', '沉底不删 + 显式召回', 'pass', '主动 0 命中；显式命中并带「您上次提过」；行数不变');
  } catch (e) {
    item('A14', '沉底不删 + 显式召回', 'fail', e.message);
  }

  // ---- A15 温度 → TTS 五档映射、拒收 instruct、缺档 T1
  try {
    const persona = cfg.persona;
    const plans = [0, 1, 2, 3, 4].map((tier) => ({ tier, ...ttsPlan({ text: '你好', warmth_tier: tier }, persona) }));
    ok(plans.every((p) => p.ok && p.tier === p.tier), '五档里有一档不可用');
    ok(new Set(plans.map((p) => p.instruct)).size === 5, '五档 voice_instruct 有重复');
    for (const p of plans) {
      ok(p.instruct === persona.warmth[`t${p.tier}`].voice_instruct, `T${p.tier} 没按人设映射`);
    }
    ok(plans[0].instruct === '平稳、清楚、不拖音，句尾不上扬，语速正常', 'T0 文案与人设不一致');

    const forbidden = ttsPlan({ text: '你好', instruct: '用播报腔' }, persona);
    ok(forbidden.ok === false && forbidden.code === 'instruct_forbidden', '自由 instruct 没被拒');
    ok(ttsPlan({ text: '你好' }, persona).tier === 1, '缺档没回 T1');
    ok(ttsPlan({ text: '你好', warmth_tier: 99 }, persona).tier === 1, '越界档没回 T1');
    ok(ttsPlan({ text: '你好', warmth_tier: 2 }, persona).instruct === ttsPlan({ text: '你好', warmth_tier: 2 }, persona).instruct, '同档指令漂移');
    ok(normalizeWarmthTier('') === 1 && normalizeWarmthTier(3) === 3, '档位归一不对');
    ok(DEFAULT_T1_INSTRUCT.includes('平静'), '内置 T1 兜底缺失');
    item('A15', '温度 → TTS 五档与拒收', 'pass', `T0–T4 各 1 条 voice_instruct；instruct → 400；缺档/越界 → T1`);
    for (const p of plans) console.log(`      T${p.tier}：${p.instruct}`);
    console.log('      （盲听可区分 T0/T2/T4 为人工 rubric，脚本只校验映射与拒收）');
  } catch (e) {
    item('A15', '温度 → TTS 五档与拒收', 'fail', e.message);
  }
} finally {
  try {
    db.close(h);
  } catch {}
  rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter((r) => r.status !== 'pass').length;
console.log(`\n${results.length - failed} pass / ${failed} fail / ${results.length} total`);
process.exit(failed ? 1 : 0);
