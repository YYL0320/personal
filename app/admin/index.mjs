// 管理后台的 BFF 门面（`M012` §2.4 / §3 / §12）：鉴权、前置检查、路由、统一信封。
//
// 边界：
//   - 这里不写 SQL、不读数据库；数据走 `app/admin/resources/*` → `runtime/admin.mjs` / `kb/admin.mjs`；
//   - `/admin` 与 `/admin/api/*` 都挂在现有 `server.mjs` 上，不新增端口；
//   - 未配置凭据只关后台，不拦患者端；
//   - store / kb 以惰性 getter 注入：登录页与静态资源不产生打开数据库的副作用。

import { join, dirname } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createAuth, clientKey } from './auth.mjs';
import { createStatic } from './static.mjs';
import { route } from './resources/index.mjs';
import { HttpError, requestId, success } from './http.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, '..', '..');
const DEFAULT_DIST = join(ROOT, 'admin', 'dist');
const SECURE_COOKIE = process.env.ADMIN_SECURE_COOKIE === '1';

// 只有这三个端点需要请求体；其余 POST 是 501，不读 body（避免把 20MB 上传读进内存）
const BODY_ROUTES = [/^\/admin\/api\/library\/search$/, /^\/admin\/api\/library\/sources\/verify$/, /^\/admin\/api\/sessions\/[^/]+\/replay$/];

function json(res, code, obj, extra = {}) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': b.length,
    'Cache-Control': 'no-store',
    ...extra,
  });
  res.end(b);
}

async function readJsonBody(req, limit = 16 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, 'invalid_args', 'body 过大');
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid_args', 'body 不是合法 JSON');
  }
}

/**
 * @param {{
 *   env?:object, isLocalReq?:Function, now?:()=>number, distDir?:string, log?:Function,
 *   store?:()=>object, kb?:()=>object|null, root?:string, dataDir?:string, models?:object,
 *   replay?:Function, uptime?:number
 * }} opts
 */
export function createAdmin({
  env = process.env,
  isLocalReq = null,
  now = () => Date.now(),
  distDir = DEFAULT_DIST,
  log = () => {},
  store = null,
  kb = null,
  root = ROOT,
  dataDir = join(ROOT, 'data'),
  models = {},
  replay = null,
  uptime = 0,
} = {}) {
  const auth = createAuth({ env, now, isLocalReq });
  const statics = createStatic({ distDir, log });
  const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

  const resolve = (v) => {
    if (!v) return { value: null, error: null };
    try {
      return { value: typeof v === 'function' ? v() : v, error: null };
    } catch (e) {
      return { value: null, error: String(e?.message || e) };
    }
  };

  async function handleApi(req, res, p) {
    const rid = requestId();
    const started = Date.now();
    const reqExtras = { 'X-Request-Id': rid };
    const fail = (status, code, message, detail = null) =>
      json(res, status, { ok: false, error: message, code, ...(detail ? { detail } : {}), request_id: rid }, reqExtras);

    // 1) 仅回环（A6）：先于一切，非本机连「有没有这个端点」都不告诉
    if (!auth.local(req)) return fail(403, 'local_only', '仅限本机访问'), true;

    // 2) 产物没构建：API 明确回 `admin_not_built`（`M012` §2.2 规则 4），不假装 401
    if (!existsSync(join(distDir, 'index.html'))) {
      return fail(503, 'admin_not_built', '后台未构建（npm --prefix admin run build）'), true;
    }

    // 3) 凭据未配置：整块后台关闭（不拦患者端）
    if (!auth.configured) {
      return fail(503, 'admin_not_configured', '后台未配置管理员凭据'), true;
    }

    const key = clientKey(req);

    // ---------- 登录 ----------
    if (p === '/admin/api/auth/login') {
      if (req.method !== 'POST') return fail(405, 'method_not_allowed', 'method'), true;
      if (!auth.originOk(req)) return fail(403, 'origin_rejected', '来源不合法'), true;
      if (auth.rateBlocked(key)) {
        await new Promise((r) => setTimeout(r, 1000));
        return fail(429, 'rate_limited', '尝试次数过多，请稍后再试'), true;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        return fail(400, 'bad_request', 'body 不是合法 JSON'), true;
      }
      const user = String(body?.user ?? '').trim();
      const password = String(body?.password ?? '');
      const okUser = user === auth.user;
      const okPass = auth.verify(password);
      if (!okUser || !okPass) {
        auth.noteFailure(key);
        log('admin_login_failed', { user, local: true, at: now() });
        return fail(401, 'invalid_credentials', '用户名或口令不对'), true;
      }
      auth.noteSuccess(key);
      const s = auth.issueSession();
      log('admin_login_ok', { user: auth.user, at: now() });
      return (
        json(res, 200, { user: auth.user, csrf: s.csrf, expires_at: s.expires_at }, {
          ...reqExtras,
          'Set-Cookie': auth.cookieHeader(s.sid, SECURE_COOKIE),
        }),
        true
      );
    }

    // ---------- 以下都要登录 ----------
    const session = auth.readSession(req);
    if (!session) return fail(401, 'unauthorized', '未登录'), true;

    if (p === '/admin/api/auth/logout') {
      if (req.method !== 'POST') return fail(405, 'method_not_allowed', 'method'), true;
      if (!auth.originOk(req)) return fail(403, 'origin_rejected', '来源不合法'), true;
      if (!auth.csrfOk(req, session)) return fail(403, 'csrf_failed', 'CSRF 校验失败'), true;
      auth.destroySession(req);
      return json(res, 200, { ok: true }, { ...reqExtras, 'Set-Cookie': auth.clearCookieHeader(SECURE_COOKIE) }), true;
    }

    if (p === '/admin/api/auth/me') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return fail(405, 'method_not_allowed', 'method'), true;
      return json(res, 200, { user: session.user, csrf: session.csrf, expires_at: session.expires_at }, reqExtras), true;
    }

    // 写请求统一要 CSRF（A5）
    if (WRITE.has(req.method) && !auth.csrfOk(req, session)) {
      return fail(403, 'csrf_failed', 'CSRF 校验失败'), true;
    }

    const hit = route(req.method, p);
    if (!hit) {
      if (req.method === 'POST') req.resume();
      return fail(404, 'not_found', `未知端点：${p}`), true;
    }

    let body = {};
    if (req.method === 'POST' && BODY_ROUTES.some((re) => re.test(p))) {
      try {
        body = await readJsonBody(req, 64 * 1024);
      } catch (e) {
        return fail(e.status ?? 400, e.code ?? 'invalid_args', e.message ?? 'body 不合法'), true;
      }
    } else if (req.method === 'POST') {
      req.resume(); // 501 不读 body，但要把连接读空避免 keep-alive 卡住
    }

    const st = resolve(store);
    const kbRes = resolve(kb);
    const ctx = {
      method: req.method,
      path: p,
      query: new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`).searchParams,
      body,
      store: st.value,
      storeError: st.error,
      kb: kbRes.value,
      kbError: kbRes.error,
      env,
      now,
      root,
      dataDir,
      distDir,
      models,
      replay,
      uptime: typeof uptime === 'function' ? uptime() : uptime,
      sessionCount: auth.sessionCount(),
      adminSummary: () => auth.summary(),
    };

    try {
      const out = await hit.fn(ctx, ...Object.values(hit.params));
      const extra = out?.extra ?? {};
      const payload = out?.ok === true ? out : success(out, extra);
      log('admin_api', { method: req.method, path: p, status: 200, ms: Date.now() - started, request_id: rid });
      return json(res, 200, payload, reqExtras), true;
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      const code = e instanceof HttpError ? e.code : 'internal';
      const message = String(e?.message || e);
      log('admin_api', { method: req.method, path: p, status, ms: Date.now() - started, request_id: rid, code });
      if (status >= 500 && !(e instanceof HttpError)) log('admin_api_error', { path: p, message });
      return fail(status, code, message, e?.detail ?? null), true;
    }
  }

  /**
   * @returns {Promise<boolean>} true = 已处理
   */
  async function handle(req, res, p) {
    if (p === '/admin/api' || p === '/admin/api/' || p.startsWith('/admin/api/')) {
      return handleApi(req, res, p);
    }
    if (p === '/admin' || p.startsWith('/admin/')) return statics.handle(req, res, p);
    return false;
  }

  return { handle, auth, configured: auth.configured, distDir, summary: () => auth.summary() };
}
