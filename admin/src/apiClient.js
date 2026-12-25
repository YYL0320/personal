// 接口封装：CSRF 放内存（不写 localStorage）、401 交给 authProvider、错误归一。
// 只有 `login` / `me` 会写入 csrf；写请求自动带 `X-Admin-CSRF`。

const BASE = '/admin/api';

let csrf = null;
export const setCsrf = (v) => {
  csrf = v || null;
};
export const getCsrf = () => csrf;

export class ApiError extends Error {
  constructor(status, code, message, body) {
    super(message || `HTTP ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

async function request(path, { method = 'GET', body, allowAnonymous = false } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && method !== 'HEAD' && csrf) headers['X-Admin-CSRF'] = csrf;

  const res = await fetch(BASE + path, {
    method,
    headers,
    credentials: 'same-origin',
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }

  if (!res.ok) {
    const code = payload?.code || `http_${res.status}`;
    if (res.status === 401 && !allowAnonymous) setCsrf(null);
    throw new ApiError(res.status, code, payload?.error || res.statusText, payload);
  }
  return payload;
}

export const apiClient = {
  async login(username, password) {
    const data = await request('/auth/login', { method: 'POST', body: { user: username, password }, allowAnonymous: true });
    setCsrf(data?.csrf);
    return data;
  },
  async me() {
    const data = await request('/auth/me', { allowAnonymous: true });
    setCsrf(data?.csrf);
    return data;
  },
  async logout() {
    try {
      await request('/auth/logout', { method: 'POST' });
    } finally {
      setCsrf(null);
    }
  },
  request,
};
