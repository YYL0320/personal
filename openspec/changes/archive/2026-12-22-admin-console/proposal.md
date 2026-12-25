# Proposal

## Why

`M012` 把现在散在 `index.html` / `patient.html` / `kb.html` / `memory.html` / `harness.html` 的可见面收敛成一个管理后台：一个前端工程、一个 BFF、一个端口、单用户鉴权。设计已定稿到 v0.1，但一行代码没有。本期只落 **P0 骨架**（`M012` §15）：工程、托管、鉴权、SPA fallback、dataProvider/authProvider 与十个空页面，其余分期另开变更单。

## What Changes

- 新增 `admin/`（react-admin + Vite，`base=/admin/`，产物 `admin/dist`）：`apiClient` / `authProvider` / `dataProvider` / 主题 / 通用组件 / 十个一级页面的空态占位。
- 新增 `app/admin/`：`index.mjs`（路由分发）、`auth.mjs`（scrypt 口令校验、进程内会话、Cookie、CSRF、登录限流、回环判断）、`static.mjs`（`/admin` 静态与 SPA fallback、`dist` 缺失 503）。
- `app/server.mjs` 只加一处挂载：请求进静态之前 `if (await admin.handle(req, res, p)) return;`；不新增进程、不新增端口。
- 新增 `tools/admin-passwd.mjs`：交互生成 `ADMIN_PASSWORD_HASH`（`scrypt$N$r$p$salt$hash`），不写文件。
- `.env` 约定新增 `ADMIN_USER` / `ADMIN_PASSWORD_HASH` / `ADMIN_SESSION_TTL_MS`；缺失或格式错只关闭后台（`503 admin_not_configured`），不拦患者端。
- `.gitignore` 补 `admin/dist`；`admin/package-lock.json` 进版本库。
- 验收：新增 `tools/admin-acceptance.mjs`（A1–A8、A19）；旧页面（A22）回归。

**BREAKING**：无。`/api/*` 与所有现有静态路径行为不变；未配置凭据时 `/admin/api/*` 503，患者端不受影响。

## Capabilities

### New Capabilities

- `admin-console`: 同一 BFF 同端口托管的单用户管理后台骨架——登录 / 登出 / 当前用户、会话 Cookie、CSRF、限流、仅回环、SPA fallback 与安全响应头、前端十个一级页面的空态导航。数据页与写动作不在此能力内（P1/P2 另开）。

## Impact

- 代码：`admin/`（新，前端工程）、`app/admin/*`（新，BFF 门面）、`app/server.mjs`（一行挂载）、`tools/admin-passwd.mjs`、`tools/admin-acceptance.mjs`。
- 依赖：只在 `admin/` 装前端构建依赖；BFF 仍零依赖。
- 数据：无迁移、无新表（`admin_audit` 属 P2）。
- 不做：数据聚合与列表（P1）、写动作与 `admin_audit`（P2）、评测/人格占位页内容（P3）、远程访问与 MFA（P4）。
