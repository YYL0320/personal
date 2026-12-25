// turn-orchestration 验收（A21–A23）：临时患者库 + 假模型，不碰真实数据。
//
//   A21 编排路由：记忆进取数（P12）、状态进取数与组装（P14）、人设进组装（P1）、素材 v1 不注入；四路来源不混
//   A22 并行取数：本地取数 p95 ≤30ms；任一路失败不阻塞；同回合只取一次快照；不新增模型调用
//   A23 打断与取消：取消丢未提交、已提交写入幂等；被打断的回合不写 quote / feeling
//
// 判据来源：`M011` §6.10 / §8 A21–A23。

import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const results = [];
const ok = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const item = (id, name, status, detail = '') => {
  results.push({ id, status });
  console.log(`${status === 'pass' ? 'PASS' : 'FAIL'}  ${id}  ${name}${detail ? `\n      ${detail}` : ''}`);
};

const { loadConfig } = await import('../runtime/config.mjs');
const { createMount } = await import('../app/mount.mjs');
const { one } = await import('../runtime/db.mjs');
const { takeTurnSnapshot, prefetchTurnContext } = await import('../runtime/orchestrate.mjs');
const { renderAffectLine } = await import('../runtime/affect.mjs');

const cfg = loadConfig();
let seenMessages = [];
const transport = {
  model: 'stub',
  async chat(args) {
    seenMessages = args.messages ?? [];
    return {
      model: 'stub',
      message: { role: 'assistant', content: '好的，我记着呢。', tool_calls: [], reasoning_content: null },
      finish_reason: 'stop',
      usage: { total_tokens: 12 },
      ms: 1,
    };
  },
};

const dir = mkdtempSync(join(tmpdir(), 'orch-acc-'));
const mount = createMount({ file: join(dir, 'patient.sqlite'), snapshot_dir: join(dir, 'snap'), transport });

const latestManifest = () => {
  const row = one(mount.store.db, 'SELECT dropped_json FROM context_manifest ORDER BY rowid DESC LIMIT 1');
  return row?.dropped_json ? JSON.parse(row.dropped_json) : null;
};
const memCount = (patient_id, kinds) => mount.store.listMemoryItems(patient_id, { kinds }).length;

const PATIENT = 'p_orch';
let session = null;

try {
  session = mount.openForPatient(PATIENT);
  const sid = session.session_id;

  // 种一条带独特文案的记忆，用来验证「只从记忆路进 P12、不串到别处」
  const MARK = '我每天早上吃氨氯地平';
  mount.store.proposeMemory({
    patient_id: PATIENT,
    kind: 'quote',
    key: 'quote.orchestration-mark',
    value_text: MARK,
    source_session_id: sid,
    source_type: 'patient_said',
    importance: 0.6,
  });

  // ---- A21 编排路由
  try {
    const r = await mount.runTurn({ session_id: sid, patient_text: '氨氯地平还在吃吗' });
    ok(r.ok, '回合失败');
    const m = latestManifest();
    const o = m.orchestration;
    ok(o, 'manifest 缺 orchestration');
    ok(o.routes.persona === 'assemble', `人设路由不对：${o.routes.persona}`);
    ok(o.routes.memory === 'prefetch', `记忆路由不对：${o.routes.memory}`);
    ok(o.routes.affect === 'prefetch', `状态路由不对：${o.routes.affect}`);
    ok(o.routes.warmth === 'prefetch_join', `温度应汇合后定档：${o.routes.warmth}`);
    ok(o.routes.life_pool === 'skipped', `素材池应为未启用：${o.routes.life_pool}`);
    ok(o.life_pool?.injected === false, '素材池被注入了');
    ok(m.memory.items.some((it) => it.text === MARK), '种下的记忆没被召回');

    // P12 只放记忆；P14 只放状态；两者不互相带内容
    const r2 = await mount.runTurn({ session_id: sid, patient_text: '氨氯地平还在吃吗' });
    ok(r2.ok, '第二回合失败');
    const m2 = latestManifest();
    const systemText = seenMessages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    ok(systemText.includes('[记忆·数据]'), 'P12 没进上下文');
    ok(systemText.split(MARK).length - 1 === 1, '记忆文本出现次数不为 1（可能串到了别的槽）');
    const memoryBlock = systemText.split('[记忆·数据]')[1] ?? '';
    ok(memoryBlock.includes(MARK), '记忆不在 [记忆·数据] 块内');
    const affectLine = renderAffectLine(m2.affect_before);
    ok(systemText.includes(affectLine), `P14 与状态渲染不一致：期望 ${affectLine}`);
    const affectBlock = systemText.split('[状态·数据]')[1] ?? '';
    ok(!affectBlock.includes(MARK), '记忆串进了状态行');
    const recalledTexts = (m2.memory.items ?? []).map((it) => it.text).filter(Boolean);
    ok(recalledTexts.length > 0, '本回合没有召回，无法断言来源');
    ok(!recalledTexts.some((t) => (cfg.persona && JSON.stringify(cfg.persona)).includes(t)), '记忆串进了人设');
    item('A21', '编排路由与四路来源', 'pass', `routes=${JSON.stringify(o.routes)}；素材 injected=false；记忆只在 [记忆·数据]、状态只在 [状态·数据]`);
  } catch (e) {
    item('A21', '编排路由与四路来源', 'fail', e.message);
  }

  // ---- A22 并行取数
  try {
    // 1) 同回合只取一次快照
    const turnNo = mount.store.nextTurnNo(sid);
    const snap = takeTurnSnapshot({ store: mount.store, session: { id: sid }, sessionRow: mount.store.getSession(sid), turnNo });
    const bad = Object.entries(snap.reads).filter(([, n]) => n !== 1);
    ok(bad.length === 0, `有来源读了多次：${JSON.stringify(bad)}`);

    // 2) p95 ≤30ms（200 次取数，含记忆召回）
    const tooks = [];
    for (let i = 0; i < 200; i += 1) {
      const s = takeTurnSnapshot({ store: mount.store, session: { id: sid }, sessionRow: mount.store.getSession(sid), turnNo });
      const p = await prefetchTurnContext({
        store: mount.store,
        snapshot: s,
        patient_text: '最近睡得不太好，血压还行',
        intent: 'followup',
        window: 'W_BASE',
        config: mount.config,
        now: () => Date.now(),
        recall: { enabled: true, patient_id: PATIENT, turn_no: turnNo },
      });
      tooks.push(p.took_ms);
    }
    tooks.sort((a, b) => a - b);
    const p95 = tooks[Math.min(tooks.length - 1, Math.floor(tooks.length * 0.95))];
    ok(p95 <= 30, `本地取数 p95 超了：${p95}ms`);

    // 3) 任一路失败不阻塞（记忆 / 状态各一例）
    const throwingStore = new Proxy(mount.store, {
      get(target, prop) {
        if (prop === 'listMemoryItems' || prop === 'listMemoryEvents') throw new Error('memory boom');
        return target[prop];
      },
    });
    const snap2 = takeTurnSnapshot({ store: mount.store, session: { id: sid }, sessionRow: mount.store.getSession(sid), turnNo });
    const pMem = await prefetchTurnContext({
      store: throwingStore,
      snapshot: snap2,
      patient_text: '最近睡得不太好',
      intent: 'followup',
      window: 'W_BASE',
      config: mount.config,
      now: () => Date.now(),
      recall: { enabled: true, patient_id: PATIENT, turn_no: turnNo },
    });
    ok(pMem.failures.includes('memory'), `记忆失败没被隔离：${pMem.failures}`);
    ok(pMem.memory && pMem.memory.recalled.length === 0, '记忆失败后应为空召回');
    ok(pMem.warmth && Number.isInteger(pMem.warmth.tier), '记忆失败后温度没算出来');

    const snapThrows = {
      ...snap2,
      get affectRow() {
        throw new Error('affect boom');
      },
    };
    const pAff = await prefetchTurnContext({
      store: mount.store,
      snapshot: snapThrows,
      patient_text: '最近睡得不太好',
      intent: 'followup',
      window: 'W_BASE',
      config: mount.config,
      now: () => Date.now(),
      recall: { enabled: true, patient_id: PATIENT, turn_no: turnNo },
    });
    ok(pAff.failures.includes('affect'), `状态失败没被隔离：${pAff.failures}`);
    ok(typeof pAff.affect?.comfort === 'number', '状态失败后没回基础态');

    // 4) 端到端：状态读坏仍出话，notes 记 affect_unavailable
    const origGetAffect = mount.store.getAffect;
    mount.store.getAffect = () => {
      throw new Error('boom');
    };
    const r3 = await mount.runTurn({ session_id: sid, patient_text: '今天还好' });
    mount.store.getAffect = origGetAffect;
    ok(r3.ok && r3.text, '状态读坏时回合没出话');
    ok((r3.notes ?? []).includes('affect_unavailable'), `notes 没记 affect_unavailable：${JSON.stringify(r3.notes)}`);
    ok(Number.isInteger(r3.timings?.prefetch_ms), 'timings 缺 prefetch_ms');

    // 5) 新增 0 次模型调用：一次常规回合只有 1 次
    const r4 = await mount.runTurn({ session_id: sid, patient_text: '今天还好' });
    ok((r4.model_calls ?? []).length <= 1, `编排新增了模型调用：${(r4.model_calls ?? []).length}`);
    item('A22', '并行取数 / 快照一次 / 故障隔离', 'pass', `p95=${p95}ms（200 次），每路读取各 1 次，记忆/状态失败均不阻塞`);
  } catch (e) {
    item('A22', '并行取数 / 快照一次 / 故障隔离', 'fail', e.message);
  }

  // ---- A23 打断与取消
  try {
    // 1) 取消只丢未提交条目
    const queued = mount.outbox.enqueue({
      session_id: sid,
      turn_no: 90,
      kind: 'humane_memory',
      payload: { patient_id: PATIENT, session_id: sid, text: '我昨天有点担心', at: Date.now() },
    });
    ok(queued.ok && mount.outbox.pending() >= 1, '入队失败');
    const cancelled = mount.cancelTurn({ session_id: sid, turn_no: 90 });
    ok(cancelled.ok && cancelled.dropped >= 1, `取消没丢条目：${JSON.stringify(cancelled)}`);
    const pendingRows = mount.store.listOutbox('pending');
    ok(pendingRows.length === 0, `取消后仍有 pending：${pendingRows.length}`);

    // 2) 已提交写入幂等：同 payload 重放不产生第二条记忆
    const before = memCount(PATIENT, ['quote', 'feeling', 'emotion']);
    const payload = {
      patient_id: PATIENT,
      session_id: sid,
      turn_id: 't_idem',
      text: '我昨天特别担心，整晚没睡好',
      at: Date.now(),
    };
    mount.outbox.enqueue({ session_id: sid, turn_no: 91, kind: 'humane_memory', payload });
    mount.outbox.flush();
    const afterFirst = memCount(PATIENT, ['quote', 'feeling', 'emotion']);
    mount.outbox.enqueue({ session_id: sid, turn_no: 92, kind: 'humane_memory', payload });
    mount.outbox.flush();
    const afterSecond = memCount(PATIENT, ['quote', 'feeling', 'emotion']);
    ok(afterFirst === afterSecond, `重放产生了新记忆：${afterFirst} → ${afterSecond}`);
    ok(afterFirst >= before, '写入没落库');

    // 3) 被打断的回合不写 quote / feeling
    const beforeAbort = memCount(PATIENT, ['quote', 'feeling']);
    const rAbort = await mount.runTurn({
      session_id: sid,
      patient_text: '我特别难受，一晚上没睡着，心里发慌',
      is_active: () => false,
    });
    ok(rAbort.aborted === true, '没走打断分支');
    const afterAbort = memCount(PATIENT, ['quote', 'feeling']);
    ok(afterAbort === beforeAbort, `打断回合写了人情味记忆：${beforeAbort} → ${afterAbort}`);

    // 4) 客户端打断接线：句队列可清 + 调取消接口（源码形状，人工按一次复核）
    const patientJs = readFileSync(join(ROOT, 'app', 'public', 'patient.js'), 'utf8');
    ok(/function clearSpeechQueue\s*\(/.test(patientJs), '缺 clearSpeechQueue');
    ok(patientJs.includes('/api/session/turn/cancel'), '客户端没调取消接口');
    ok(/function interruptTurn\s*\(/.test(patientJs), '缺 interruptTurn');
    const serverJs = readFileSync(join(ROOT, 'app', 'server.mjs'), 'utf8');
    ok(serverJs.includes('/api/session/turn/cancel'), '服务端没有取消接口');
    item('A23', '打断与取消 / 写入幂等', 'pass', `取消丢弃条目；重放记忆条数 ${afterFirst}=${afterSecond}；打断回合不写 quote/feeling`);
  } catch (e) {
    item('A23', '打断与取消 / 写入幂等', 'fail', e.message);
  }
} finally {
  try {
    if (session?.session_id) mount.closeSession({ session_id: session.session_id });
  } catch {}
  try {
    mount.close();
  } catch {}
  rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter((r) => r.status !== 'pass').length;
console.log(`\n${results.length - failed} pass / ${failed} fail / ${results.length} total`);
process.exit(failed ? 1 : 0);

