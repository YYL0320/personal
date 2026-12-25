# Design

## 0. 范围

只落 `M012` §15 的 **P0 骨架**：`admin/` 工程、`/admin` 静态与 SPA fallback、单用户登录与会话、CSRF / 限流 / 仅回环、dataProvider/authProvider、侧边栏与十个空页面。P1 的数据聚合、P2 的写动作与 `admin_audit`、P3 的占位页内容都不进本期。

## 1. 挂载与路径

- `app/server.mjs` 在 `/api/kb` 之后、静态之前插入一行：`if (await admin.handle(req, res, p)) return;`。`admin` 在模块顶层创建一次。
- `/admin` → 302 `/admin/`；`/admin/api/*` → JSON；其余 GET/HEAD `/admin/*` → 若 `admin/dist/index.html` 存在返回它，否则 503 HTML + 构建命令。
- `/admin/assets/*` 找不到就 404，**不回退 index.html**（避免 JS 404 被当 HTML 返回）。
- 未配置凭据时：`/admin/api/*` 一律 503 `admin_not_configured`，`/admin` 静态仍可开（前端登录页会显示未配置）；不拦患者端。

## 2. 鉴权

- 凭据：`ADMIN_USER` + `ADMIN_PASSWORD_HASH`（`scrypt$N$r$p$salt$hash`，salt/hash 为 hex）。启动解析一次；格式不对只关后台。
- `tools/admin-passwd.mjs`：`node tools/admin-passwd.mjs` 交互输入（不回显），输出 `ADMIN_PASSWORD_HASH=...`；支持 `--user` 只打印提示，不写 `.env`。
- 会话：进程内 `Map<sid, {user, csrf, created_at, last_seen_at}>`，最多 8 条；sid 32 字节随机；空闲 12 小时 / 绝对 24 小时（`ADMIN_SESSION_TTL_MS` 调空闲窗口）；重启全失效。
- Cookie：`zs_admin`，`HttpOnly; SameSite=Strict; Path=/admin; Max-Age=<ttl>`，HTTPS 时加 `Secure`。
- 登录：`POST /admin/api/auth/login {user, password}` → `{user, expires_at, csrf}` + Set-Cookie；失败口令统一 401 `invalid_credentials`，不区分「用户不存在」。
- 登出：`POST /admin/api/auth/logout`（要 CSRF）删会话 + 清 Cookie。
- 当前用户：`GET /admin/api/auth/me` → `{user, csrf, expires_at}`；未登录 401。

## 3. CSRF / 限流 / 网络边界

- 所有非 GET/HEAD 请求必须带 `X-Admin-CSRF`，与会话 `csrf` 常量时间比较；缺失或不符 → 403 `csrf_failed`。登录接口不要求 CSRF。
- `Origin` 存在时必须与 `Host` 同源；`Sec-Fetch-Site: cross-site` 直接 403。
- 登录限流：10 分钟窗口、每来源 5 次失败，超出 429 `rate_limited` 并延迟 1 秒；回环统一算一个来源；只记用户名 / 成败 / 时间 / 是否回环。
- `/admin/api/*` 只接受回环（复用 `server.mjs` 的 `isLocalReq`）；非回环 403 `local_only`。
- 统一 `Cache-Control: no-store`；HTML 加 CSP（`default-src 'self'`，禁 frame 嵌入）与 `nosniff` / `Referrer-Policy: no-referrer`。
- 敏感值不回显：健康 / 设置类响应只给 `configured: true/false`（P0 只在 `/auth/me` 外给一个 `configured` 摘要，不含值）。

## 4. 前端

- `admin/package.json`：`react` / `react-dom` / `react-admin` / `react-router-dom`；dev：`vite` / `@vitejs/plugin-react`；`vite.config.mjs` 设 `base:'/admin/'`、`build.outDir:'dist'`。
- `src/apiClient.js`：`fetch` 封装——带 `X-Admin-CSRF`（内存）、401 抛 `unauthorized`（authProvider 跳登录）、错误归一成 `{status, code, message}`。
- `authProvider.js`：`login` / `logout` / `checkAuth` / `checkError` / `getIdentity` / `getPermissions`（恒 `admin`）。
- `dataProvider.js`：通用 REST 适配（`getList` / `getOne` / `getMany` / `getManyReference` / 其余返回 `not_implemented`）；P0 页面不触发取数。
- 十个一级页面用资源占位：`dashboard` / `patients` / `sessions` / `memory` / `library` / `eval` / `persona` / `audit` / `health` / `settings`，每页一个 `EmptyState`，写明「P1 待开」与 `M012` 章节，不造数据。
- 组件：`StatusBadge`（八种状态词）、`EmptyState`、`ErrorState`、`JsonBlock`、`SectionCard`、`ConfirmAction`（P2 才用，先留骨架）。
- 主题：teal `#237a62` / warm `#cf5c46` / 米白底，系统字体栈；不引 CDN、不引图表库。

## 5. 验收映射

| 断言 | 判据 |
|---|---|
| A1 同进程同端口 | `/admin` 与 `/api/*` 同一 `server.address().port`；无新监听 |
| A2 未登录拒绝 | `GET /admin/api/sessions` → 401 `unauthorized` |
| A3 限流 | 连续 6 次错口令 → 第 6 次 429；窗口内正确口令也拒 |
| A4 Cookie 属性 | `HttpOnly` / `SameSite=Strict` / `Path=/admin` |
| A5 CSRF | 无 `X-Admin-CSRF` 的 POST → 403 `csrf_failed`；带对通过 |
| A6 仅本机 | 非回环请求 `/admin/api/*` → 403 `local_only`（用 `isLocalReq` 注入假值验） |
| A7 密钥不回显 | 响应体与登录页不含 `MIMO_API_KEY` / `ZHIPU_API_KEY` 的值 |
| A8 单写者 | `app/admin/*` 不含 `DatabaseSync` / `INSERT` / `UPDATE` / `DELETE` |
| A19 构建与 fallback | dist 缺失 → `/admin` 503 且含构建命令；`/admin/assets/x.js` → 404 非 HTML |

## 6. 回滚

删 `admin.handle` 那一行挂载即回到现状；`admin/` 与 `app/admin/` 可整体移除；`.env` 的 `ADMIN_*` 不配等于后台关闭。
