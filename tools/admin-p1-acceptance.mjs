// admin-console P1 验收（`M012` §16）：A9–A15、A18。
//
//   A9  仪表盘口径      A10 空状态        A11 会话详情与回放   A12 记忆删除
//   A13 资料中心（文档 / 版本 / 作业）    A14 来源与外部资料   A15 审计不记内容   A18 健康 unknown
//
// 依赖 P2 写动作的断言标 `blocked` 并写明原因，**不假绿**。
// 数据用临时患者库种子（老会话 + 近会话 + 回合 + 记忆 + outbox），不碰 `data/patient.sqlite`。

import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from '../runtime/store.mjs';
import { memoryView } from '../runtime/memory.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const results = [];
const ok = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const item = (id, name, status, detail = '') => {
  results.push({ id, status });
  console.log(`${status === 'pass' ? 'PASS' : status === 'blocked' ? 'BLOCK' : 'FAIL'}  ${id}  ${name}${detail ? `\n      ${detail}` : ''}`);
};

const DAY = 24 * 60 * 60 * 1000;
const dir = mkdtempSync(join(tmpdir(), 'admin-p1-'));
const DB = join(dir, 'patient.sqlite');
const PHRASE = '这是一句只出现在会话详情里的患者原话';
const SECRET = 'sk-admin-p1-acceptance';
const PATIENT = 'p_admin_p1';

const { hashPassword } = await import('../app/admin/auth.mjs');
const PASSWORD = 'correct-horse';
const sha = hashPassword(PASSWORD, { N: 4096 });

// ---- 种子：老会话（40 天前，只能在 30 天窗之外）+ 近会话（3 天前）
function seed(file, { now, patient, withTurn, phrase }) {
  // 快照目录也放临时目录：别把测试迁移快照写进仓库 data/snapshots
  const s = openStore({ file, snapshot_dir: dir, now: () => now });
  s.ensurePatient({ id: patient, name: '验收患者', birth_year: 1960 });
  const { session } = s.openSession({ patient_id: patient });
  let turn = null;
  if (withTurn) {
    const r = s.commitTurn({
      session_id: session.id,
      turn_no: 1,
      spoken_text: '我在听着，您慢慢说。',
      latency_ms: 900,
      verdict: 'clue',
      health: 'ok',
      prompt_version: 'v2-1',
      retrieval: { verdict: 'clue', index_snapshot: 'snap-acc', result_ids: ['r1', 'r2'] },
      usage: { total_tokens: 120 },
      tool_calls: [
        { seq: 1, actor: 'program', tool: 'search_knowledge', code: 'ok', ms: 12, window: 'W_BASE', partial: false, cached: false },
      ],
      readings: [{ systolic: 150, diastolic: 92, pulse: 78, measured_at: now, confirmed: true }],
    });
    turn = r.turn ?? null;
    if (turn) {
      s.appendEvidence({ session_id: session.id, turn_id: turn.id, result_id: 'r1', verdict: 'clue', index_snapshot: 'snap-acc' });
      s.appendContextManifest({ turn_id: turn.id, context_hash: 'ctx-acc', dropped: { progress: 1 } });
    }
    s.appendTranscript(session.id, { turn_no: 1, patient_text: phrase, at: now });
  }
  s.proposeMemory({
    patient_id: patient,
    kind: 'condition',
    key: 'bp_high',
    value_text: '血压偏高',
    source_session_id: session.id,
    source_type: 'patient_said',
  });
  if (withTurn) {
    const ob = s.enqueueOutbox({ session_id: session.id, turn_no: 1, kind: 'memory_item', payload: { k: 1 }, error: 'boom' });
    s.failOutbox(ob, 'boom', 3);
  }
  s.closeSession({ session_id: session.id });
  s.close();
  return session.id;
}

const oldSession = seed(DB, { now: Date.now() - 40 * DAY, patient: PATIENT, withTurn: false, phrase: PHRASE });
const recentSession = seed(DB, { now: Date.now() - 3 * DAY, patient: PATIENT, withTurn: true, phrase: PHRASE });

process.env.MIMO_API_KEY = SECRET;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.PATIENT_DB_PATH = DB;
process.env.ADMIN_USER = 'tester';
process.env.ADMIN_PASSWORD_HASH = sha;
process.env.HARNESS_DEV = '1';
delete process.env.ADMIN_SESSION_TTL_MS;

const { createAdmin } = await import('../app/admin/index.mjs');
const { server } = await import('../app/server.mjs');
await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
const base = `http://127.0.0.1:${server.address().port}`;

async function loginOn(b) {
  const r = await fetch(`${b}/admin/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: b },
    body: JSON.stringify({ user: 'tester', password: PASSWORD }),
  });
  const body = await r.json();
  ok(r.status === 200, `登录失败：${r.status} ${JSON.stringify(body)}`);
  return { cookie: (r.headers.get('set-cookie') || '').split(';')[0], csrf: body.csrf };
}

const auth = await loginOn(base);
const call = async (b, sess, path, { method = 'GET', body } = {}) => {
  const r = await fetch(b + path, {
    method,
    headers: {
      Cookie: sess.cookie,
      Origin: b,
      'X-Admin-CSRF': sess.csrf,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  return { status: r.status, body: json, text };
};
const get = (path, opts) => call(base, auth, path, opts);
const post = (path, body) => call(base, auth, path, { method: 'POST', body: body ?? {} });

try {
  // ---- A9 仪表盘口径
  try {
    const cards24 = await get('/admin/api/dashboard?window=24h');
    ok(cards24.status === 200 && cards24.body.data?.cards?.length === 6, '仪表盘应返回 6 张卡');
    for (const c of cards24.body.data.cards) {
      ok(c.window && c.denominator !== undefined && Array.isArray(c.sources) && c.status, `卡 ${c.card} 缺 window / denominator / sources / status`);
    }
    const sessions24 = cards24.body.data.cards.find((c) => c.card === 'sessions');
    const latency24 = cards24.body.data.cards.find((c) => c.card === 'latency');
    ok(sessions24.status === 'empty', `24h 内无数据应 empty，实际 ${sessions24.status}`);
    ok(latency24.status === 'empty' && latency24.data.p50 === null, '空窗口不得给 0ms');
    const cards7 = await get('/admin/api/dashboard?window=7d&card=sessions');
    ok(cards7.body.data?.data?.new === 1, `7d 应有 1 个新会话，实际 ${JSON.stringify(cards7.body.data?.data)}`);
    const lat7 = await get('/admin/api/dashboard?card=latency&window=7d');
    ok(lat7.body.data?.data?.samples === 1 && lat7.body.data?.data?.p95 > 0, '7d 延迟样本应为 1 且 p95 > 0');
    item('A9', '仪表盘口径', 'pass', '六卡带窗口/分母/来源；24h 空窗为 empty（p50=null），7d 有 1 个样本');
  } catch (e) {
    item('A9', '仪表盘口径', 'fail', e.message);
  }

  // ---- A10 空状态（库未建 / kb 未起）
  try {
    const brokenStore = createAdmin({
      env: process.env,
      distDir: join(ROOT, 'admin', 'dist'),
      store: () => {
        throw new Error('患者库没建');
      },
      kb: () => null,
      dataDir: join(ROOT, 'data'),
      root: ROOT,
    });
    const bare = createServer(async (req, res) => {
      const p = new URL(req.url, 'http://x').pathname;
      if (!(await brokenStore.handle(req, res, p))) {
        res.writeHead(404).end('{}');
      }
    });
    await new Promise((r) => bare.listen(0, '127.0.0.1', r));
    const bbase = `http://127.0.0.1:${bare.address().port}`;
    const sess = await loginOn(bbase);
    const dash = await call(bbase, sess, '/admin/api/dashboard?card=sessions');
    const mem = await call(bbase, sess, '/admin/api/memory?patient_id=p_x');
    const docs = await call(bbase, sess, '/admin/api/library/docs');
    const health = await call(bbase, sess, '/admin/api/health');
    ok(dash.body.data?.status === 'not_ready', `仪表盘应 not_ready，实际 ${dash.body.data?.status}`);
    ok(mem.status === 503 && mem.body.code === 'not_ready', `记忆应 503 not_ready，实际 ${mem.status} ${mem.body.code}`);
    ok(docs.status === 503 && docs.body.code === 'not_ready', `文档应 503 not_ready，实际 ${docs.status} ${docs.body.code}`);
    const pcard = health.body.data?.cards?.find((c) => c.id === 'patient_db');
    const kcard = health.body.data?.cards?.find((c) => c.id === 'kb');
    ok(pcard?.status === 'not_ready' && kcard?.status === 'not_ready', '健康页患者库/知识库应为 not_ready');
    await new Promise((r) => bare.close(r));
    item('A10', '空状态', 'pass', '库未建 / kb 未起 → not_ready（不是 0 条、不是 ok）');
  } catch (e) {
    item('A10', '空状态', 'fail', e.message);
  }

  // ---- A11 会话详情与回放（只读部分 + 回放守卫）
  try {
    const list = await get('/admin/api/sessions?per_page=10');
    ok(list.status === 200 && list.body.total >= 2, `会话列表应有 ≥2 条，实际 ${list.body.total}`);
    ok(!JSON.stringify(list.body).includes(PHRASE), '会话列表不得出现患者原话');
    const over = await get(`/admin/api/sessions/${recentSession}?tab=overview`);
    ok(over.body.data?.session?.id === recentSession, '会话概况不对');
    const dialog = await get(`/admin/api/sessions/${recentSession}?tab=dialog`);
    ok(JSON.stringify(dialog.body).includes(PHRASE), '对话 tab 应能查到患者原话');
    for (const tab of ['turns', 'tools', 'retrieval', 'context', 'evidence', 'memory', 'outbox']) {
      const r = await get(`/admin/api/sessions/${recentSession}?tab=${tab}`);
      ok(r.status === 200, `tab ${tab} 应 200，实际 ${r.status}`);
    }
    const rp = await post(`/admin/api/sessions/${recentSession}/replay`, { turn_no: 1 });
    const rp2 = await post(`/admin/api/sessions/${recentSession}/replay`, { turn_no: 1 });
    const replayNote = `只读 9 个 tab 全通；回放两次 HTTP ${rp.status}/${rp2.status}，duplicate=${rp.body?.data?.duplicate}/${rp2.body?.data?.duplicate}，hash_match=${rp.body?.data?.hash_match}`;
    item(
      'A11',
      '会话详情与回放',
      rp.status === 200 ? 'blocked' : 'fail',
      rp.status === 200
        ? `${replayNote}；hash 对比需要真实模型回合（种子回合 pack_hash 为空），归 admin-console-p2`
        : `回放失败：${rp.status} ${JSON.stringify(rp.body).slice(0, 200)}`
    );
  } catch (e) {
    item('A11', '会话详情与回放', 'fail', e.message);
  }

  // ---- A12 记忆：读取口径一致；删除属 P2
  try {
    const view = await get(`/admin/api/memory?patient_id=${PATIENT}`);
    const store = openStore({ file: DB, snapshot_dir: dir });
    const direct = memoryView({ store, patient_id: PATIENT });
    store.close();
    ok(view.status === 200, `记忆读取应 200，实际 ${view.status}`);
    for (const k of ['profile', 'memory', 'events', 'audit']) {
      ok(view.body.data[k].length === direct[k].length, `${k} 条数应一致：admin ${view.body.data[k].length} vs view ${direct[k].length}`);
    }
    const del = await post('/admin/api/memory/delete', { patient_id: PATIENT, memory_ids: ['x'], reason: 'patient_request' });
    ok(del.status === 501 && del.body.code === 'not_implemented', `删除应 501 not_implemented，实际 ${del.status}`);
    ok(!JSON.stringify(view.body).includes(SECRET), '记忆响应含密钥');
    item(
      'A12',
      '记忆删除',
      'blocked',
      `读取口径与 memoryView 一致（memory=${view.body.data.memory.length} / events=${view.body.data.events.length}）；三类删除与两条审计归 admin-console-p2`
    );
  } catch (e) {
    item('A12', '记忆删除', 'fail', e.message);
  }

  // ---- A13 资料中心（文档 / 版本 / 作业）
  try {
    const docs = await get('/admin/api/library/docs');
    ok(docs.status === 200, `文档列表应 200，实际 ${docs.status}`);
    const jobs = await get('/admin/api/library/ingest-jobs?only=all');
    const statuses = new Set((docs.body.data ?? []).map((d) => d.status));
    for (const j of jobs.body.data ?? []) ok(statuses.has(j.status), `作业 ${j.job_id} 的状态 ${j.status} 不在 documents.status 里`);
    const versions = await get('/admin/api/library/versions');
    ok(versions.body.data?.current?.index_snapshot, '当前索引代缺 index_snapshot');
    const up = await post('/admin/api/library/docs/ingest', { path: 'x.md' });
    const resume = await post('/admin/api/library/docs/x/resume', {});
    ok(up.status === 501 && resume.status === 501, `写动作应 501，实际 ${up.status}/${resume.status}`);
    item(
      'A13',
      '资料中心（文档/版本/作业）',
      'blocked',
      `文档 ${docs.body.total} 个、作业与 documents.status 对得上、当前代 ${versions.body.data.current.index_snapshot}；上传/摄入/续跑/退役归 admin-console-p2`
    );
  } catch (e) {
    item('A13', '资料中心（文档/版本/作业）', 'fail', e.message);
  }

  // ---- A14 来源与外部资料
  try {
    const src = await get('/admin/api/library/sources');
    ok(src.status === 200, `来源列表应 200，实际 ${src.status}`);
    const local = (src.body.data ?? []).find((r) => r.kind === 'local_file' && r.sha256);
    ok(src.body.readiness?.url === 'not_ready', 'url-sources.json 缺失时 url 应为 not_ready');
    let verify = null;
    if (local) {
      const v = await post('/admin/api/library/sources/verify', { file: local.id });
      verify = v.body.data;
      ok(v.status === 200 && verify.match === true, `sha256 校验应一致，实际 ${JSON.stringify(verify)}`);
    }
    const dup = await post('/admin/api/library/sources/dedupe-check', { path: 'x' });
    const confirm = await post('/admin/api/library/sources/confirm', { id: 'url-0001', action: 'confirm' });
    ok(dup.status === 501 && confirm.status === 501, `预检/确认应 501，实际 ${dup.status}/${confirm.status}`);
    ok(!confirm.body.ok, '确认不得假装成功');
    item(
      'A14',
      '资料中心（来源/外部资料）',
      'blocked',
      local
        ? `本地 sha256 一致（${local.id.slice(0, 18)}…）；URL/anysearch 登记文件缺失 → not_ready；重复预检与确认动作归 admin-console-p2/p3`
        : '没有可校验的本地原件；URL/anysearch → not_ready；确认动作归 P3'
    );
  } catch (e) {
    item('A14', '资料中心（来源/外部资料）', 'fail', e.message);
  }

  // ---- A15 审计不记内容
  try {
    const sources = ['memory', 'kb', 'session', 'outbox', 'recent'];
    const all = [];
    for (const s of sources) {
      const r = await get(`/admin/api/audit?source=${s}`);
      ok(r.status === 200, `audit ${s} 应 200，实际 ${r.status}`);
      all.push(r.text);
    }
    const admin = await get('/admin/api/audit?source=admin');
    ok(admin.status === 501, `audit admin 应 501，实际 ${admin.status}`);
    const blob = all.join('\n');
    ok(!blob.includes(PHRASE), '审计响应出现患者原话');
    ok(!blob.includes(SECRET), '审计响应出现密钥值');
    ok(!/zs_admin=/.test(blob), '审计响应出现 Cookie');
    ok(!/correct-horse/.test(blob), '审计响应出现口令');
    ok(!/payload_json/.test(blob), 'outbox 审计不应给 payload 正文');
    item('A15', '审计不记内容', 'pass', '四源 + 最近动态均无患者原话 / 密钥 / Cookie / 口令 / payload 正文；admin 源 501');
  } catch (e) {
    item('A15', '审计不记内容', 'fail', e.message);
  }

  // ---- A18 健康 unknown / not_ready
  try {
    const h = await get('/admin/api/health');
    ok(h.status === 200, `健康应 200，实际 ${h.status}`);
    const ret = h.body.data.cards.find((c) => c.id === 'retrieval');
    const pdb = h.body.data.cards.find((c) => c.id === 'patient_db');
    const kb = h.body.data.cards.find((c) => c.id === 'kb');
    const evalCard = h.body.data.cards.find((c) => c.id === 'eval');
    ok(h.body.data.cards.length === 9, `应 9 张卡，实际 ${h.body.data.cards.length}`);
    ok(ret.status === 'unknown', `过期健康快照应为 unknown，实际 ${ret.status}`);
    ok(pdb.status === 'ok', `患者库应 ok，实际 ${pdb.status}`);
    ok(kb.status === 'ok' || kb.status === 'warn', `知识库应为 ok/warn，实际 ${kb.status}`);
    ok(evalCard.status === 'not_implemented', `评测索引缺失应 not_implemented，实际 ${evalCard.status}`);
    for (const c of h.body.data.cards) ok(c.evidence, `卡 ${c.id} 缺证据`);
    item('A18', '健康 unknown', 'pass', `检索卡 unknown（快照过期）；患者库 ok；评测 not_implemented；九卡都带证据`);
  } catch (e) {
    item('A18', '健康 unknown', 'fail', e.message);
  }

  // ---- 旁证：排序白名单与未知端点
  try {
    const bad = await get('/admin/api/sessions?sort=transcript_json');
    ok(bad.status === 400 && bad.body.code === 'invalid_sort', `非法排序应 400 invalid_sort，实际 ${bad.status}`);
    const nf = await get('/admin/api/not-a-thing');
    ok(nf.status === 404 && nf.body.code === 'not_found', `未知端点应 404 not_found，实际 ${nf.status}`);
    const st = await get('/admin/api/settings');
    ok(st.status === 200, '设置应 200');
    const stText = JSON.stringify(st.body);
    ok(!stText.includes(SECRET), '设置响应含密钥值');
    ok(stText.includes('已配置'), '设置页密钥只报存在性');
    console.log('PASS  X1  排序白名单 / 未知端点 / 设置只读');
  } catch (e) {
    console.log(`FAIL  X1  排序白名单 / 未知端点 / 设置只读\n      ${e.message}`);
    results.push({ id: 'X1', status: 'fail' });
  }
} finally {
  await new Promise((r) => server.close(r));
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    /* Windows 下句柄可能没放完，留给系统清理 */
  }
}

const pass = results.filter((r) => r.status === 'pass').length;
const blocked = results.filter((r) => r.status === 'blocked').length;
const fail = results.filter((r) => r.status === 'fail').length;
console.log(`\n${pass} pass / ${blocked} blocked / ${fail} fail / ${results.length} total`);
if (fail) process.exit(1);
