// affect-state 验收（A16–A20 + G24）：临时患者库 + 假模型，不碰真实数据。
//
//   A16 两维/量化/范围/基础态/未知维度
//   A17 单回合上限（普通 ±0.3 / 强情绪 ±0.6）、不累计、不给不写
//   A18 2 小时自然回落，只读不写
//   A19 状态只压温度上限，风险仍 T0，P2/P3 不变
//   A20 状态前后值进 manifest，P14 可重放
//   G24 每患者一行、不参与召回 / 衰减
//
// 判据来源：`M011` §6.9 / §8 A16–A20、`M009` §10.4 G24。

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

const HOUR = 3_600_000;
const T0 = 1_700_000_000_000;

const { loadConfig } = await import('../runtime/config.mjs');
const { createMount } = await import('../app/mount.mjs');
const { one } = await import('../runtime/db.mjs');
const { driftAffect, baselineAffect, applyAffectDelta, affectCapTier, renderAffectLine } = await import('../runtime/affect.mjs');
const { estimateWarmth } = await import('../runtime/warmth.mjs');
const { buildV2Pack } = await import('../runtime/prompt.mjs');

const cfg = loadConfig();
const clock = { t: T0 };
const now = () => clock.t;
let pendingDelta = null;

function stubTransport() {
  return {
    model: 'stub',
    async chat() {
      return {
        model: 'stub',
        message: {
          role: 'assistant',
          content: '好的，我记着呢。',
          tool_calls: [],
          reasoning_content: null,
          ...(pendingDelta ? { affect_delta: pendingDelta } : {}),
        },
        finish_reason: 'stop',
        usage: { total_tokens: 12 },
        ms: 1,
      };
    },
  };
}

const dir = mkdtempSync(join(tmpdir(), 'affect-acc-'));
let seen = [];
const transport = {
  model: 'stub',
  async chat(args) {
    seen = args.messages;
    return stubTransport().chat(args);
  },
};
const mount = createMount({ file: join(dir, 'patient.sqlite'), snapshot_dir: join(dir, 'snap'), now, transport });
const latestManifest = () => {
  const row = one(mount.store.db, 'SELECT dropped_json FROM context_manifest ORDER BY rowid DESC LIMIT 1');
  return row?.dropped_json ? JSON.parse(row.dropped_json) : null;
};
const lastMessages = () => seen;
const lastSystem = () =>
  lastMessages()
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n');

try {
  const PATIENT = 'p_aff';
  let session = null;

  // ---- A16 两维 / 量化 / 范围 / 基础态 / 未知维度
  try {
    const base = baselineAffect(cfg.affect);
    ok(base.comfort === 0.2 && base.energy === 0.8, '基础态不对');
    const dims = cfg.affect.dimensions.map((d) => `${d.id}:${d.min}..${d.max}@${d.step}`);
    ok(dims.join(',') === 'comfort:-1..1@0.1,energy:0..1@0.1', `维度注册不对：${dims}`);
    const clamped = applyAffectDelta({ state: { comfort: -0.9, energy: 0.1 }, delta: { comfort: -0.3 }, cfg: cfg.affect, at: now() });
    ok(clamped.after.comfort === -1 && clamped.clamp_reason?.comfort === 'min', '下界没夹紧');
    const unknown = applyAffectDelta({ state: base, delta: { mood: 0.3, energy: 0.1 }, cfg: cfg.affect, at: now() });
    ok(unknown.dropped.includes('mood') && unknown.delta.energy === 0.1, '未知维度没丢弃');
    ok(renderAffectLine({ comfort: 0.4, energy: 0.55 }).includes('精力 0.6'), 'P14 没按一位小数');
    item('A16', '两维 / 量化 / 范围 / 基础态', 'pass', `基础态 ${JSON.stringify(base)}，维度 ${dims.join('，')}，未知维度丢弃`);
  } catch (e) {
    item('A16', '两维 / 量化 / 范围 / 基础态', 'fail', e.message);
  }

  // ---- A17 单回合上限、不累计、不给不写
  try {
    session = mount.openForPatient(PATIENT);
    pendingDelta = { comfort: -0.2, energy: -0.1 };
    const r1 = await mount.runTurn({ session_id: session.session_id, patient_text: '今天吃药了吗' });
    ok(r1.ok, '第一回合失败');
    const m1 = latestManifest();
    ok(m1.delta.comfort === -0.2 && m1.delta.energy === -0.1, `普通回合增量不对：${JSON.stringify(m1.delta)}`);
    ok(m1.affect_after.comfort === 0 && m1.affect_after.energy === 0.7, `落库值不对：${JSON.stringify(m1.affect_after)}`);

    // 强情绪：放宽到 0.6
    pendingDelta = { energy: -0.5 };
    const r2 = await mount.runTurn({ session_id: session.session_id, patient_text: '我特别紧张' });
    const m2 = latestManifest();
    ok(m2.strong_emotion === true, '强情绪没标记');
    ok(m2.delta.energy === -0.5, `强情绪没放宽：${m2.delta.energy}`);

    // 普通回合：截到 0.3（先重置到范围内，避免被下界夹住干扰断言）
    mount.store.saveAffect({ patient_id: PATIENT, comfort: 0, energy: 0.7, turn_id: 'reset', at: now() });
    pendingDelta = { energy: -0.5 };
    await mount.runTurn({ session_id: session.session_id, patient_text: '今天还好' });
    const m3 = latestManifest();
    ok(m3.delta.energy === -0.3, `普通回合没截断：${m3.delta.energy}`);

    // 不给就不写
    pendingDelta = null;
    const before = mount.store.getAffect(PATIENT);
    const r4 = await mount.runTurn({ session_id: session.session_id, patient_text: '今天还好' });
    const after = mount.store.getAffect(PATIENT);
    ok(r4.ok && before.updated_at === after.updated_at, '没给增量却写了库');
    const m4 = latestManifest();
    ok(Object.keys(m4.delta).length === 0, 'manifest 里 delta 应为空');
    item('A17', '单回合上限与不累计', 'pass', '普通 -0.2/-0.1；强情绪 -0.5；普通 -0.5→-0.3；不给不写');
  } catch (e) {
    item('A17', '单回合上限与不累计', 'fail', e.message);
  }

  // ---- A18 2 小时回落，只读不写
  try {
    mount.store.saveAffect({ patient_id: PATIENT, comfort: 0.8, energy: 0.8, turn_id: 'manual', at: now() });
    const stored = mount.store.getAffect(PATIENT);
    const twoHours = driftAffect(stored, cfg.affect, now() + 2 * HOUR);
    ok(twoHours.comfort === 0.5 && twoHours.energy === 0.65, `2 小时回落不对：${JSON.stringify(twoHours)}`);
    const fourHours = driftAffect(stored, cfg.affect, now() + 4 * HOUR);
    ok(Math.abs(fourHours.comfort - 0.35) < 0.02, `4 小时回落不对：${fourHours.comfort}`);
    const afterDrift = mount.store.getAffect(PATIENT);
    ok(afterDrift.updated_at === stored.updated_at, '回落写了库');

    // 时钟前进 4 小时后再说话：注入值应为回落后的值（30 分钟会话已过期，重开一个）
    clock.t += 4 * HOUR;
    session = mount.openForPatient(PATIENT);
    pendingDelta = null;
    await mount.runTurn({ session_id: session.session_id, patient_text: '今天怎么样' });
    const m = latestManifest();
    ok(Math.abs(m.affect_before.comfort - 0.35) < 0.02, `回落值没进 P14：${m.affect_before.comfort}`);
    ok(lastSystem().includes('舒服度 0.4') || lastSystem().includes('舒服度 0.3'), 'P14 数值不是回落后的');
    const stillStored = mount.store.getAffect(PATIENT);
    ok(stillStored.updated_at === stored.updated_at, '跨时区读回合改了 updated_at');
    item('A18', '2 小时自然回落只读', 'pass', '0.8→0.5（2h）→0.35（4h）；updated_at 不变');
  } catch (e) {
    item('A18', '2 小时自然回落只读', 'fail', e.message);
  }

  // ---- A19 只压温度上限、风险仍 T0、P2/P3 不变
  try {
    ok(affectCapTier({ comfort: 0.2, energy: 0.2 }) === 2, '低精力没压到 T2');
    ok(affectCapTier({ comfort: 0.2, energy: 0.1 }) === 1, '极低精力没压到 T1');
    ok(affectCapTier({ comfort: -0.5, energy: 0.9 }) === 1, '低舒服度没压到 T1');
    const capped = estimateWarmth({ text: '今天怎么样', intent: 'chitchat', relationSessions: 3, affectCap: 2 });
    ok(capped.tier <= 2, `状态没压住档位：${capped.tier}`);
    const risk = estimateWarmth({ text: '胸口疼', intent: 'risk', affectCap: 1 });
    ok(risk.tier === 0, '风险没有优先 T0');

    const ses = { started_at: now() };
    const base = {
      persona: cfg.persona,
      guardrails: cfg.guardrails,
      condition: cfg.condition,
      session: ses,
      profile: [],
      agenda: { next_agenda: null, pending: [] },
      progress: { window: 'W_BASE', intent: 'followup', step: 'S4', ask_no: 1 },
      tools: [],
      memory: [],
      now: now(),
    };
    const p1 = buildV2Pack({ ...base, affect: { comfort: 0.2, energy: 0.8 }, warmth_tier: 3 });
    const p2 = buildV2Pack({ ...base, affect: { comfort: -0.8, energy: 0.1 }, warmth_tier: 1 });
    const slotOf = (p, id) => p.slots.find((s) => s.id === id)?.content ?? '';
    ok(slotOf(p1, 'P2') === slotOf(p2, 'P2') && slotOf(p1, 'P3') === slotOf(p2, 'P3'), 'P2/P3 随状态变了');
    ok(slotOf(p1, 'P14') !== slotOf(p2, 'P14'), 'P14 没随状态变');
    item('A19', '状态只压温度上限', 'pass', '精力 0.2→T2、0.1→T1；舒服度 -0.5→T1；风险 T0；P2/P3 不变');
  } catch (e) {
    item('A19', '状态只压温度上限', 'fail', e.message);
  }

  // ---- A20 manifest 六项 + P14 可重放
  try {
    pendingDelta = { comfort: 0.1 };
    await mount.runTurn({ session_id: session.session_id, patient_text: '今天还好' });
    const m = latestManifest();
    for (const key of ['affect_before', 'affect_after', 'drift_hours', 'delta', 'clamp_reason', 'strong_emotion', 'affect_version']) {
      ok(key in m, `manifest 缺 ${key}`);
    }
    const replayPack = buildV2Pack({
      persona: cfg.persona,
      guardrails: cfg.guardrails,
      condition: cfg.condition,
      session: { started_at: now() },
      profile: [],
      agenda: { next_agenda: null, pending: [] },
      progress: { window: 'W_BASE', intent: 'followup', step: 'S4', ask_no: 1 },
      tools: [],
      memory: [],
      affect: m.affect_before,
      affect_version: m.affect_version,
      now: now(),
    });
    const p14 = replayPack.slots.find((s) => s.id === 'P14')?.content ?? '';
    ok(p14 === renderAffectLine(m.affect_before), '重放 P14 与记录不一致');
    ok(m.drift_hours === cfg.affect.drift_hours, 'drift_hours 没记录');
    item('A20', '状态进 manifest 且可重放', 'pass', `before=${JSON.stringify(m.affect_before)} after=${JSON.stringify(m.affect_after)} delta=${JSON.stringify(m.delta)}`);
  } catch (e) {
    item('A20', '状态进 manifest 且可重放', 'fail', e.message);
  }

  // ---- G24 每患者一行、不参与召回 / 衰减
  try {
    const rows = mount.store.getAffect(PATIENT);
    ok(rows && rows.patient_id === PATIENT, '状态行缺失');
    const mem = mount.store.listMemoryItems(PATIENT, { kinds: ['affect'] });
    ok(mem.length === 0, '状态被写进记忆表');
    const { recallMemory } = await import('../runtime/memory.mjs');
    const rec = recallMemory({ store: mount.store, patient_id: PATIENT, text: '今天血压还好', now });
    ok(!rec.recalled.some((r) => r.kind === 'affect'), '状态参与了召回');
    item('G24', '状态表不被召回 / 衰减', 'pass', 'affect_state 一行；memory_items 无 affect；召回不含状态');
  } catch (e) {
    item('G24', '状态表不被召回 / 衰减', 'fail', e.message);
  }

  if (session?.session_id) {
    try {
      mount.closeSession({ session_id: session.session_id });
    } catch {}
  }
} finally {
  try {
    mount.close();
  } catch {}
  rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter((r) => r.status !== 'pass').length;
console.log(`\n${results.length - failed} pass / ${failed} fail / ${results.length} total`);
process.exit(failed ? 1 : 0);
