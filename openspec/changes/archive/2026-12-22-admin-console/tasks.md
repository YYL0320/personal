# Tasks

## 1. 后端骨架

- [x] 1.1 `app/admin/auth.mjs`：凭据解析（`scrypt$N$r$p$salt$hash`）、口令校验、会话 Map（8 条 / 空闲 12h / 绝对 24h）、Cookie、CSRF、Origin 校验、登录限流、回环判断。验证：单测覆盖解析、校验、过期、限流
- [x] 1.2 `app/admin/static.mjs`：`/admin` 302、`/admin/assets/*` 404、SPA fallback、dist 缺失 503 HTML + 构建命令、CSP 与安全响应头。验证：单测走假 req/res
- [x] 1.3 `app/admin/index.mjs`：`/admin/api/auth/{login,logout,me}`、未登录 401、非回环 403、CSRF 403、未配置 503、统一 `no-store`。验证：单测覆盖状态码与错误码
- [x] 1.4 `app/server.mjs` 挂载一行 + `.gitignore` 补 `admin/dist`。验证：`/admin` 与 `/api/*` 同端口

## 2. 口令工具

- [x] 2.1 `tools/admin-passwd.mjs`：交互输入不回显、输出 `ADMIN_PASSWORD_HASH=...`；`scrypt` 参数与 `auth.mjs` 解析一致。验证：单测生成后能被 `verifyPassword` 通过

## 3. 前端工程

- [x] 3.1 `admin/` 工程：`package.json` / `vite.config.mjs`（`base:'/admin/'`）/ `index.html` / `src/main.jsx` / `App.jsx`。验证：`npm --prefix admin run build` 产出 `dist/index.html`
- [x] 3.2 `apiClient` / `authProvider` / `dataProvider`：CSRF 头、401 跳登录、错误归一、`getPermissions` 恒 `admin`。验证：构建通过且登录流可走通
- [x] 3.3 十个一级页面空态 + 通用组件（`StatusBadge` / `EmptyState` / `ErrorState` / `JsonBlock` / `SectionCard` / `ConfirmAction`）+ 主题。验证：侧边栏十项齐全、每页写明「P1 待开」、无假数据

## 4. 验收

- [x] 4.1 新增 `tools/admin-acceptance.mjs`：A1–A8、A19。验证：全 pass
- [x] 4.2 回归：`app/server.mjs` 旧路由与五个旧页面（A22）；全量单测。验证：无新增失败

## 5. 文档

- [x] 5.1 `M012` §15 标 P0 已交付、`docs/design/README.md`、`docs/design/CHANGELOG.md`、`AGENTS.md`。验证：索引状态与验收一致

## Workflow follow-up

- `openspec archive admin-console`，delta 先 sync 进 `openspec/specs/`。
- P1/P2/P3 另开变更单（`admin-console-p1` 等），不扩本期范围。

