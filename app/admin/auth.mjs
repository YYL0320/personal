// 单用户鉴权（`M012` §3）：口令哈希校验、进程内会话、Cookie、CSRF、登录限流、回环判断。
//
// 三条边界：
//   1. 只认哈希，不存明文、没有默认口令；凭据没配就整块关掉（`index.mjs` 回 503）；
//   2. 会话只在进程内，重启即失效；sid / csrf 不进 URL、不进日志；
//   3. 这里只做判断，不碰 HTTP 响应（除 Cookie 头字符串）。

import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';

export const COOKIE_NAME = 'zs_admin';
export const DEFAULT_IDLE_MS = 12 * 60 * 60 * 1000;
export const DEFAULT_ABSOLUTE_MS = 24 * 60 * 60 * 1000;
export const MAX_SESSIONS = 8;
export const RATE_WINDOW_MS = 10 * 60 * 1000;
export const RATE_MAX_FAILURES = 5;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/** `scrypt$N$r$p$saltHex$hashHex` → 参数；格式不对返回 null。 */
export function parsePasswordHash(encoded) {
  if (typeof encoded !== 'string') return null;
  const parts = encoded.trim().split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const [, n, r, p, salt, hash] = parts;
  const N = Number(n);
  const rr = Number(r);
  const pp = Number(p);
  if (!Number.isInteger(N) || !Number.isInteger(rr) || !Number.isInteger(pp)) return null;
  if (!/^[0-9a-f]+$/i.test(salt) || !/^[0-9a-f]+$/i.test(hash)) return null;
  return { N, r: rr, p: pp, salt, hash };
}

/** 生成哈希串（`tools/admin-passwd.mjs` 用）；默认与解析侧同参数。 */
export function hashPassword(password, { N = 16384, r = 8, p = 1, salt } = {}) {
  const saltHex = salt ?? randomBytes(16).toString('hex');
  const buf = scryptSync(String(password), Buffer.from(saltHex, 'hex'), 64, { N, r, p, maxmem: 128 * 1024 * 1024 });
  return `scrypt$${N}$${r}$${p}$${saltHex}$${buf.toString('hex')}`;
}

/** 常量时间比口令；格式错一律 false（不区分「用户不存在」与「口令不对」）。 */
export function verifyPassword(password, encoded) {
  const parsed = parsePasswordHash(encoded);
  if (!parsed) return false;
  try {
    const expected = Buffer.from(parsed.hash, 'hex');
    const actual = scryptSync(String(password ?? ''), Buffer.from(parsed.salt, 'hex'), expected.length, {
      N: parsed.N,
      r: parsed.r,
      p: parsed.p,
      maxmem: 128 * 1024 * 1024,
    });
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (!k) continue;
    out[k] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/** 请求指纹：回环统一算一个来源（`M012` §3.5）。 */
export function clientKey(req) {
  const addr = req?.socket?.remoteAddress ?? '';
  return LOOPBACK.has(addr) ? 'loopback' : String(addr || 'unknown');
}

/**
 * @param {{env?:object, now?:()=>number, isLocalReq?:Function}} opts
 */
export function createAuth({ env = process.env, now = () => Date.now(), isLocalReq = null } = {}) {
  const user = String(env.ADMIN_USER ?? '').trim();
  const encoded = String(env.ADMIN_PASSWORD_HASH ?? '').trim();
  const parsed = parsePasswordHash(encoded);
  const ttlMs = Number(env.ADMIN_SESSION_TTL_MS) > 0 ? Number(env.ADMIN_SESSION_TTL_MS) : DEFAULT_IDLE_MS;
  const configured = Boolean(user && parsed);
  const reason = configured ? null : !user ? 'ADMIN_USER 未配置' : 'ADMIN_PASSWORD_HASH 未配置或格式不对';

  /** @type {Map<string, {user:string, csrf:string, created_at:number, last_seen_at:number}>} */
  const sessions = new Map();
  /** @type {Map<string, {count:number, first_at:number}>} */
  const failures = new Map();

  const local = (req) =>
    typeof isLocalReq === 'function' ? Boolean(isLocalReq(req)) : LOOPBACK.has(req?.socket?.remoteAddress ?? '');

  function prune() {
    const t = now();
    for (const [sid, s] of sessions) {
      const idle = t - s.last_seen_at > ttlMs;
      const absolute = t - s.created_at > DEFAULT_ABSOLUTE_MS;
      if (idle || absolute) sessions.delete(sid);
    }
  }

  function issueSession() {
    prune();
    // 最多 8 条：超了淘汰最早创建的（`M012` §3.3）
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = [...sessions.entries()].sort((a, b) => a[1].created_at - b[1].created_at)[0];
      if (oldest) sessions.delete(oldest[0]);
    }
    const sid = randomBytes(32).toString('hex');
    const csrf = randomBytes(32).toString('hex');
    const t = now();
    sessions.set(sid, { user, csrf, created_at: t, last_seen_at: t });
    return { sid, csrf, expires_at: t + ttlMs };
  }

  function readSession(req) {
    prune();
    const sid = parseCookies(req?.headers?.cookie)[COOKIE_NAME];
    if (!sid) return null;
    const s = sessions.get(sid);
    if (!s) return null;
    s.last_seen_at = now();
    return { sid, ...s, expires_at: s.last_seen_at + ttlMs };
  }

  function destroySession(req) {
    const sid = parseCookies(req?.headers?.cookie)[COOKIE_NAME];
    if (sid) sessions.delete(sid);
  }

  function cookieHeader(sid, secure = false) {
    const attrs = [`${COOKIE_NAME}=${sid}`, 'HttpOnly', 'SameSite=Strict', 'Path=/admin', `Max-Age=${Math.floor(ttlMs / 1000)}`];
    if (secure) attrs.push('Secure');
    return attrs.join('; ');
  }

  function clearCookieHeader(secure = false) {
    const attrs = [`${COOKIE_NAME}=`, 'HttpOnly', 'SameSite=Strict', 'Path=/admin', 'Max-Age=0'];
    if (secure) attrs.push('Secure');
    return attrs.join('; ');
  }

  function csrfOk(req, session) {
    if (!session) return false;
    const got = String(req?.headers?.['x-admin-csrf'] ?? '');
    if (!got) return false;
    const a = Buffer.from(got);
    const b = Buffer.from(session.csrf);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** `Origin` 同源 + `Sec-Fetch-Site` 不是 cross-site；登录接口也要过这一关。 */
  function originOk(req) {
    const site = String(req?.headers?.['sec-fetch-site'] ?? '');
    if (site === 'cross-site') return false;
    const origin = req?.headers?.origin;
    if (!origin) return true;
    try {
      return new URL(origin).host === String(req?.headers?.host ?? '');
    } catch {
      return false;
    }
  }

  function rateBlocked(key) {
    const row = failures.get(key);
    if (!row) return false;
    if (now() - row.first_at > RATE_WINDOW_MS) {
      failures.delete(key);
      return false;
    }
    return row.count >= RATE_MAX_FAILURES;
  }

  function noteFailure(key) {
    const t = now();
    const row = failures.get(key);
    if (!row || t - row.first_at > RATE_WINDOW_MS) {
      failures.set(key, { count: 1, first_at: t });
      return 1;
    }
    row.count += 1;
    return row.count;
  }

  function noteSuccess(key) {
    failures.delete(key);
  }

  /** 只给对外摘要：不给值，只给存在性（A7）。 */
  function summary() {
    return { configured, user: configured ? user : null, reason, ttl_ms: ttlMs };
  }

  return {
    configured,
    reason,
    user,
    ttlMs,
    summary,
    verify: (password) => verifyPassword(password, encoded),
    local,
    issueSession,
    readSession,
    destroySession,
    cookieHeader,
    clearCookieHeader,
    csrfOk,
    originOk,
    rateBlocked,
    noteFailure,
    noteSuccess,
    sessionCount: () => sessions.size,
    // 只给单测用：会话指纹，不含 sid（防止测试把 sid 写进日志）
    fingerprint: () => createHash('sha256').update(String(sessions.size)).digest('hex').slice(0, 8),
  };
}
