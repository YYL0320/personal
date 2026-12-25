// admin-console P0 验收（A1–A8、A19）：起真实服务（临时端口 + 临时患者库），不碰现有数据。
//
//   A1 同进程同端口   A2 未登录拒绝   A3 登录限流   A4 Cookie 属性
//   A5 CSRF          A6 仅本机       A7 密钥不回显 A8 单写者   A19 构建与 fallback
//
// 判据来源：`M012` §16。A6 用注入的 isLocalReq 验（HTTP 层伪造不了 remoteAddress）。

import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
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

const dir = mkdtempSync(join(tmpdir(), 'admin-acc-'));
const SECRET = 'sk-admin-acceptance-not-real';

process.env.MIMO_API_KEY = SECRET;
process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.PATIENT_DB_PATH = join(dir, 'patient.sqlite');
process.env.ADMIN_USER = 'tester';
delete process.env.ADMIN_SESSION_TTL_MS;
delete process.env.HARNESS_DEV;

const { hashPassword, createAuth } = await import('../app/admin/auth.mjs');
const { createAdmin } = await import('../app/admin/index.mjs');
process.env.ADMIN_PASSWORD_HASH = hashPassword('correct-horse', { N: 4096 });
const PASSWORD = 'correct-horse';

/** 假 req/res：给不走 HTTP 的断言用（A6 / A19）。 */
function fakePair({ method = 'GET', headers = {}, body = null, remote = '127.0.0.1' } = {}) {
  const req = {
    method,
    headers: { host: '127.0.0.1:1', origin: 'http://127.0.0.1:1', ...headers },
    socket: { remoteAddress: remote },
    async *[Symbol.asyncIterator]() {
      if (body != null) yield Buffer.from(JSON.stringify(body));
    },
  };
  const out = { status: 0, headers: {}, body: '' };
  const res = {
    writeHead(code, hdrs = {}) {
      out.status = code;
      out.headers = hdrs;
    },
    end(buf) {
      if (buf != null) out.body = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
    },
  };
  return { req, res, out };
}

const { server } = await import('../app/server.mjs');
await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

const getCookie = (res) => (res.headers.get('set-cookie') || '').split(';')[0];

try {
  // ---- A2 未登录拒绝
  try {
    const r = await fetch(`${base}/admin/api/sessions`);
    const j = await r.json();
    ok(r.status === 401 && j.code === 'unauthorized', `期望 401 unauthorized，实际 ${r.status} ${j.code}`);
    item('A2', '未登录拒绝', 'pass', 'GET /admin/api/sessions → 401 unauthorized');
  } catch (e) {
    item('A2', '未登录拒绝', 'fail', e.message);
  }

  // ---- A1 同进程同端口（/admin 静态与 /api 落在同一个地址）
  try {
    const a = await fetch(`${base}/admin`, { redirect: 'manual' });
    ok(a.status === 302, `/admin 应该 302，实际 ${a.status}`);
    ok(a.headers.get('location') === '/admin/', `/admin 的 Location 不对：${a.headers.get('location')}`);
    const b = await fetch(`${base}/admin/`);
    ok(b.status === 200, `/admin/ 应该 200，实际 ${b.status}`);
    ok((await b.text()).includes('<div id="root">'), '/admin/ 没返回 SPA 入口');
    const q = await fetch(`${base}/api/kb/status`);
    ok(q.status < 500, `/api/* 仍应可用，实际 ${q.status}`);
    ok(server.address().port === port, '端口变了');
    item('A1', '同进程同端口', 'pass', `:${port} 同时服务 /admin 与 /api/*，未新增监听`);
  } catch (e) {
    item('A1', '同进程同端口', 'fail', e.message);
  }

  // ---- 登录（后续断言都要会话）
  let login = null;
  try {
    const r = await fetch(`${base}/admin/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ user: 'tester', password: PASSWORD }),
    });
    login = { status: r.status, body: await r.json(), cookie: getCookie(r), raw: r };
    ok(r.status === 200, `登录失败：${r.status} ${JSON.stringify(login.body)}`);
    ok(login.body.csrf && login.body.user === 'tester', '登录响应缺 csrf / user');
  } catch (e) {
    item('LOGIN', '登录', 'fail', e.message);
  }

  // ---- A4 Cookie 属性
  try {
    const c = login?.raw?.headers.get('set-cookie') ?? '';
    ok(/zs_admin=[0-9a-f]{32,}/.test(c), 'Cookie 名或 sid 形态不对');
    ok(/HttpOnly/i.test(c), '缺 HttpOnly');
    ok(/SameSite=Strict/i.test(c), '缺 SameSite=Strict');
    ok(/Path=\/admin/i.test(c), '缺 Path=/admin');
    item('A4', 'Cookie 属性', 'pass', c.replace(/zs_admin=[0-9a-f]+/, 'zs_admin=<sid>'));
  } catch (e) {
    item('A4', 'Cookie 属性', 'fail', e.message);
  }

  // ---- A5 CSRF
  try {
    const bad = await fetch(`${base}/admin/api/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: login.cookie, Origin: base },
    });
    const badJson = await bad.json();
    ok(bad.status === 403 && badJson.code === 'csrf_failed', `缺 CSRF 应 403，实际 ${bad.status} ${badJson.code}`);
    const good = await fetch(`${base}/admin/api/auth/logout`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: login.cookie,
        Origin: base,
        'X-Admin-CSRF': login.body.csrf,
      },
    });
    ok(good.status === 200, `带正确 CSRF 应 200，实际 ${good.status}`);
    item('A5', 'CSRF', 'pass', '缺头 403 csrf_failed；带头 200');
  } catch (e) {
    item('A5', 'CSRF', 'fail', e.message);
  }

  // ---- A7 密钥不回显（响应 + 登录页 + 前端产物）
  try {
    const login = await fetch(`${base}/admin/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ user: 'tester', password: PASSWORD }),
    });
    const loginText = await login.text();
    const cookie = getCookie(login);
    const me = await fetch(`${base}/admin/api/auth/me`, { headers: { Cookie: cookie } });
    const meText = await me.text();
    const page = await (await fetch(`${base}/admin/`)).text();
    ok(!loginText.includes(SECRET) && !meText.includes(SECRET) && !page.includes(SECRET), '响应里出现了密钥值');
    ok(!/ZHIPU_API_KEY\s*[:=]\s*\S{8,}/.test(page), '页面里出现了密钥形态');
    for (const f of ['index.html', ...readdirSync(join(ROOT, 'admin', 'dist', 'assets')).map((x) => `assets/${x}`)]) {
      const text = readFileSync(join(ROOT, 'admin', 'dist', f), 'utf8');
      ok(!text.includes(SECRET), `构建产物 ${f} 含密钥值`);
    }
    item('A7', '密钥不回显', 'pass', '登录页 / auth 响应 / 构建产物均无密钥值');
  } catch (e) {
    item('A7', '密钥不回显', 'fail', e.message);
  }

  // ---- A8 单写者（源码形状）
  try {
    const files = readdirSync(join(ROOT, 'app', 'admin')).filter((f) => f.endsWith('.mjs'));
    const bad = [];
    for (const f of files) {
      const text = readFileSync(join(ROOT, 'app', 'admin', f), 'utf8');
      for (const pat of ['DatabaseSync', /\bINSERT\s+INTO\b/i, /\bUPDATE\s+\w+\s+SET\b/i, /\bDELETE\s+FROM\b/i]) {
        if (typeof pat === 'string' ? text.includes(pat) : pat.test(text)) bad.push(`${f}:${pat}`);
      }
    }
    ok(bad.length === 0, `app/admin 出现直接写库：${bad.join(', ')}`);
    item('A8', '单写者', 'pass', 'app/admin/*.mjs 无数据库句柄与写 SQL');
  } catch (e) {
    item('A8', '单写者', 'fail', e.message);
  }

  // ---- A6 仅本机
  try {
    const admin = createAdmin({ env: process.env, isLocalReq: () => false, distDir: join(ROOT, 'admin', 'dist') });
    const { req, res, out } = fakePair();
    await admin.handle(req, res, '/admin/api/auth/me');
    const j = JSON.parse(out.body || '{}');
    ok(out.status === 403 && j.code === 'local_only', `非回环应 403 local_only，实际 ${out.status} ${j.code}`);
    item('A6', '仅本机', 'pass', '非回环请求 → 403 local_only');
  } catch (e) {
    item('A6', '仅本机', 'fail', e.message);
  }

  // ---- A19 构建与 fallback
  try {
    const missing = await fetch(`${base}/admin/assets/not-exist.js`);
    ok(missing.status === 404, `缺资源应 404，实际 ${missing.status}`);
    ok(!(await missing.text()).includes('<div id="root">'), '缺资源回退成了 HTML');

    const emptyDist = join(dir, 'dist-empty');
    const admin = createAdmin({ env: process.env, distDir: emptyDist });
    const { req, res, out } = fakePair();
    await admin.handle(req, res, '/admin');
    ok(out.status === 302, 'dist 缺失时 /admin 仍应先 302 到 /admin/');
    const { req: r2, res: s2, out: o2 } = fakePair();
    await admin.handle(r2, s2, '/admin/');
    ok(o2.status === 503 && /npm --prefix admin/.test(o2.body), 'dist 缺失时 /admin/ 应 503 并给构建命令');

    const { req: r3, res: s3, out: o3 } = fakePair();
    await admin.handle(r3, s3, '/admin/api/auth/me');
    const j3 = JSON.parse(o3.body || '{}');
    ok(o3.status === 503 && j3.code === 'admin_not_built', `dist 缺失时 API 应 503 admin_not_built，实际 ${o3.status}`);
    item('A19', '构建与 fallback', 'pass', '缺资源 404 非 HTML；dist 缺失 503 + 构建命令');
  } catch (e) {
    item('A19', '构建与 fallback', 'fail', e.message);
  }

  // ---- A3 登录限流（放最后：回环统一算一个来源，会污染后续登录）
  try {
    const statuses = [];
    for (let i = 0; i < 6; i += 1) {
      const r = await fetch(`${base}/admin/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({ user: 'tester', password: 'wrong' }),
      });
      statuses.push(r.status);
    }
    ok(statuses.slice(0, 5).every((s) => s === 401), `前 5 次应 401，实际 ${statuses.join(',')}`);
    ok(statuses[5] === 429, `第 6 次应 429，实际 ${statuses[5]}`);
    const right = await fetch(`${base}/admin/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ user: 'tester', password: PASSWORD }),
    });
    ok(right.status === 429, `窗口内正确口令也应拒绝，实际 ${right.status}`);
    item('A3', '登录限流', 'pass', `状态序列 ${statuses.join(',')}；窗口内正确口令 429`);
  } catch (e) {
    item('A3', '登录限流', 'fail', e.message);
  }

  // ---- auth 单元：解析 / 校验 / 会话上限
  try {
    const auth = createAuth({
      env: { ADMIN_USER: 'u', ADMIN_PASSWORD_HASH: hashPassword('pw', { N: 4096 }) },
      now: () => 1_700_000_000_000,
    });
    ok(auth.configured, '合法哈希应配置成功');
    ok(auth.verify('pw'), '正确口令没通过');
    ok(!auth.verify('nope'), '错误口令通过了');
    ok(!createAuth({ env: { ADMIN_USER: 'u', ADMIN_PASSWORD_HASH: 'scrypt$x' } }).configured, '坏格式应判未配置');
    for (let i = 0; i < 12; i += 1) auth.issueSession();
    ok(auth.sessionCount() === 8, `会话上限应为 8，实际 ${auth.sessionCount()}`);
    console.log('PASS  A4+  auth 单元：哈希解析 / 口令校验 / 会话上限 8');
  } catch (e) {
    results.push({ id: 'A4+', status: 'fail' });
    console.log(`FAIL  A4+  auth 单元\n      ${e.message}`);
  }
} finally {
  await new Promise((r) => server.close(r));
  // 患者库句柄由 server 持有，Windows 下可能删不掉：清理尽力而为
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    /* 临时目录留给系统清理 */
  }
}

const failed = results.filter((r) => r.status !== 'pass').length;
console.log(`\n${results.length - failed} pass / ${failed} fail / ${results.length} total`);
process.exit(failed ? 1 : 0);
