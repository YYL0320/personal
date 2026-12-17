// app-mount 验收（M1–M7）：临时患者库 + 假模型，不碰真实数据、不调真实模型。
//
//   1. 新会话打开：resumed=false，session_id 落库
//   2. 刷新续会话：同库重开 mount → resumed=true，最近回合还在；第二轮请求带第一轮原话
//   3. 28 分钟收尾窗口：set_next_agenda 可见；30 分钟回合后会话关闭、ended=true
//   4. 超过 30 分钟：新单元 resumed=false，开场白沿用上单元 next_agenda
//   5. 主动关闭：status=closed
//   6. 打断：aborted=true 且无文本
//   7. 35 分钟后回合：session_closed，不再接新问题
//
// 跑法：node tools/mount-acceptance.mjs

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const results = [];
const ok = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const item = (id, name, status, detail = '') => {
  results.push({ id, name, status, detail });
  console.log(`${status === 'pass' ? 'PASS' : 'FAIL'}  ${id}  ${name}${detail ? `\n      ${detail}` : ''}`);
};

const MIN = 60 * 1000;

function stubTransport(script) {
  const calls = [];
  let i = 0;
  return {
    model: 'stub',
    calls,
    async chat({ messages, tools }) {
      calls.push({ messages: messages.map((m) => ({ role: m.role, content: m.content })), tools: (tools ?? []).map((t) => t.function?.name) });
      const step = script[Math.min(i, script.length - 1)] ?? { content: '嗯。' };
      i += 1;
      const tool_calls = step.tool_calls ?? [];
      return {
        model: 'stub',
        message: { role: 'assistant', content: step.content ?? '', tool_calls, reasoning_content: null },
        finish_reason: step.finish_reason ?? (tool_calls.length ? 'tool_calls' : 'stop'),
        usage: { total_tokens: 12 },
        ms: 1,
      };
    },
  };
}

const { createMount } = await import('../app/mount.mjs');

const dir = mkdtempSync(join(tmpdir(), 'mount-acc-'));
const file = join(dir, 'patient.sqlite');
const snapshot_dir = join(dir, 'snap');
const clock = { t: 1_700_000_000_000 };
const now = () => clock.t;
const transport = stubTransport([{ content: '好的，我记下了。您这两天头晕吗？' }]);

const mount = createMount({ file, snapshot_dir, now, transport });
let m3 = null;
let firstSession = null;

try {
  // ---- M1 新会话
  try {
    const out = mount.openForPatient('p_acc');
    ok(out.session_id, '没返回 session_id');
    ok(out.resumed === false, `第一次打开不该 resumed=true（实际 ${out.resumed}）`);
    ok(mount.store.getSession(out.session_id), '会话没落库');
    firstSession = out.session_id;
    item('M1', '新会话打开', 'pass', `session=${out.session_id}`);
  } catch (e) {
    item('M1', '新会话打开', 'fail', e.message);
  }

  // ---- M2 两轮上下文 + 刷新续会话
  try {
    const r1 = await mount.runTurn({ session_id: firstSession, patient_text: '我血压 150/90，早上吃了氨氯地平' });
    ok(r1.ok, `第一轮没成功：${r1.error_code}`);
    ok(r1.text, '第一轮没出话');
    ok(r1.turn_no === 1, `第一轮 turn_no=${r1.turn_no}`);

    clock.t += MIN;

    // 模拟刷新：关掉再在同一库上重开 mount
    mount.close();
    const mount2 = createMount({ file, snapshot_dir, now, transport });
    const reopened = mount2.openForPatient('p_acc');
    ok(reopened.resumed === true, '刷新后没有续上同一会话');
    ok(reopened.session_id === firstSession, '刷新后 session_id 变了');
    ok(reopened.recent.length >= 1, '刷新后最近回合为空');
    ok(reopened.recent[0].patient_text?.includes('150/90'), `最近回合原话丢了：${reopened.recent[0]?.patient_text}`);
    ok(reopened.opener?.includes('头晕'), `开场白没重述上一句：${reopened.opener}`);

    const before = transport.calls.length;
    const r2 = await mount2.runTurn({ session_id: firstSession, patient_text: '头不晕，就是睡不好' });
    ok(r2.ok, `第二轮没成功：${r2.error_code}`);
    const sent = transport.calls[before]?.messages ?? [];
    const flat = sent.map((m) => m.content ?? '').join('\n');
    ok(flat.includes('150/90'), '第二轮请求里没有第一轮患者原话');
    ok(flat.includes('头晕吗'), '第二轮请求里没有第一轮医生回复');
    mount2.close();
    item('M2', '刷新续会话 + 最近轮次进上下文', 'pass', `resumed=true，第二轮带上第一轮原话与回复`);
  } catch (e) {
    item('M2', '刷新续会话 + 最近轮次进上下文', 'fail', e.message);
  }

  // ---- 重新打开，继续用真实 clock 的 mount
  m3 = createMount({ file, snapshot_dir, now, transport });

  // ---- M3 28 / 30 分钟
  try {
    const s = m3.store.getSession(firstSession);
    clock.t = s.started_at + 28.5 * MIN;
    const before = transport.calls.length;
    const r = await m3.runTurn({ session_id: firstSession, patient_text: '我该注意点什么' });
    ok(r.ok, `28 分钟回合失败：${r.error_code}`);
    ok(r.closing === true, '28 分钟没标 closing');
    const names = transport.calls[before]?.tools ?? [];
    ok(names.includes('set_next_agenda'), `28 分钟收尾窗口看不到 set_next_agenda：${names.join(',')}`);

    clock.t = s.started_at + 30.5 * MIN;
    const r2 = await m3.runTurn({ session_id: firstSession, patient_text: '好的' });
    ok(r2.ok, `30 分钟回合失败：${r2.error_code}`);
    ok(r2.ended === true, '30 分钟没标 ended');
    ok(m3.store.getSession(firstSession).status === 'closed', '30 分钟后会话没关闭');
    item('M3', '28 分钟收尾窗口 / 30 分钟关闭', 'pass', 'set_next_agenda 可见；回合后 status=closed');
  } catch (e) {
    item('M3', '28 分钟收尾窗口 / 30 分钟关闭', 'fail', e.message);
  }

  // ---- M4 超 30 分钟开新单元 + 议程开场
  try {
    m3.store.saveSessionMemory(firstSession, { next_agenda: '低盐饮食｜最近口味重不重？' });
    clock.t += 1 * MIN;
    const reopened = m3.openForPatient('p_acc');
    ok(reopened.resumed === false, '超时后不该续上旧会话');
    ok(reopened.session_id !== firstSession, '超时后 session_id 没变');
    ok(reopened.opener?.includes('低盐'), `新单元开场白没带议程：${reopened.opener}`);
    item('M4', '超 30 分钟开新单元', 'pass', `新 session；开场白=${reopened.opener}`);
  } catch (e) {
    item('M4', '超 30 分钟开新单元', 'fail', e.message);
  }

  // ---- M5 主动关闭
  try {
    const cur = m3.openForPatient('p_acc');
    const r = m3.closeSession({ session_id: cur.session_id });
    ok(r.ok, 'closeSession 没成功');
    ok(m3.store.getSession(cur.session_id).status === 'closed', '主动关闭后状态不是 closed');
    item('M5', '主动关闭会话', 'pass', `session=${cur.session_id} status=closed`);
  } catch (e) {
    item('M5', '主动关闭会话', 'fail', e.message);
  }

  // ---- M6 打断
  try {
    const cur = m3.openForPatient('p_acc');
    const r = await m3.runTurn({ session_id: cur.session_id, patient_text: '我跟你说个事', is_active: () => false });
    ok(r.aborted === true, 'is_active=false 时没标 aborted');
    ok(!r.text, `打断后仍出话：${r.text}`);
    item('M6', '打断不出话', 'pass', 'aborted=true、text 为空');
  } catch (e) {
    item('M6', '打断不出话', 'fail', e.message);
  }

  // ---- M7 35 分钟后拒绝新回合
  try {
    const cur = m3.openForPatient('p_acc');
    const s = m3.store.getSession(cur.session_id);
    clock.t = s.started_at + 36 * MIN;
    const r = await m3.runTurn({ session_id: cur.session_id, patient_text: '还在吗' });
    ok(r.ok === false, '35 分钟后仍接新回合');
    ok(r.code === 'session_closed', `code=${r.code}，应为 session_closed`);
    item('M7', '35 分钟后拒接新回合', 'pass', 'code=session_closed');
  } catch (e) {
    item('M7', '35 分钟后拒接新回合', 'fail', e.message);
  }
} finally {
  try {
    mount.close();
  } catch {}
  try {
    m3?.close();
  } catch {}
  rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter((r) => r.status !== 'pass').length;
console.log(`\n${results.length - failed} pass / ${failed} fail / ${results.length} total`);
process.exit(failed ? 1 : 0);
