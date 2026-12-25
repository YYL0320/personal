# Spec Delta

## ADDED Requirements

### Requirement: 同一 BFF 同端口托管

管理后台 MUST 由现有 `app/server.mjs` 在同一端口托管：`/admin` 与 `/admin/api/*` 不新增监听端口、不新增 Node 进程。`/admin` MUST 302 到 `/admin/`；SPA 路由 MUST 回退到 `admin/dist/index.html`；`/admin/assets/*` 找不到 MUST 返回 404，MUST NOT 回退成 HTML。`admin/dist` 不存在时 `/admin` MUST 返回 503 并给出构建命令，`/admin/api/*` MUST 返回 503 `admin_not_built`。

#### Scenario: 同一端口
- **WHEN** 服务启动后请求 `/admin` 与 `/admin/api/auth/me`
- **THEN** 两者 MUST 落在同一个监听端口，进程数 MUST 不变

#### Scenario: 资源缺失
- **WHEN** 请求 `/admin/assets/not-exist.js`
- **THEN** MUST 返回 404，MUST NOT 返回 index.html

### Requirement: 单用户登录与会话

后台 MUST 只支持一个账号：`ADMIN_USER` 与 `ADMIN_PASSWORD_HASH`（`scrypt$N$r$p$salt$hash`）。口令 MUST 只以哈希比较，MUST NOT 存明文、MUST NOT 有默认口令。登录成功 MUST 下发 `zs_admin` Cookie，属性含 `HttpOnly`、`SameSite=Strict`、`Path=/admin`，HTTPS 下 MUST 含 `Secure`。会话 MUST 存进程内、最多 8 条、空闲 12 小时与绝对 24 小时同时生效、重启即失效。凭据缺失或格式错时 `/admin/api/*` MUST 一律 503 `admin_not_configured`，且 MUST NOT 拦住患者端接口。

#### Scenario: 未登录
- **WHEN** 未登录请求 `/admin/api/sessions`
- **THEN** MUST 返回 401 `unauthorized`

#### Scenario: 凭据未配置
- **WHEN** 没有 `ADMIN_PASSWORD_HASH` 时请求 `/admin/api/auth/login`
- **THEN** MUST 返回 503 `admin_not_configured`，`/api/session/*` MUST 不受影响

### Requirement: CSRF、限流与网络边界

所有非 GET/HEAD 请求 MUST 带 `X-Admin-CSRF` 并与会话值常量时间比较，缺失或不符 MUST 403 `csrf_failed`。`Origin` 与 `Host` 不同源、或 `Sec-Fetch-Site: cross-site` MUST 拒绝。登录失败 MUST 按来源限流：10 分钟窗口 5 次，超出 MUST 429 `rate_limited`。`/admin/api/*` MUST 只接受回环请求，非回环 MUST 403 `local_only`。所有 `/admin/api/*` 响应 MUST `Cache-Control: no-store`。

#### Scenario: 缺 CSRF
- **WHEN** 已登录但不带 `X-Admin-CSRF` 发 POST
- **THEN** MUST 返回 403 `csrf_failed`

#### Scenario: 限流
- **WHEN** 同一来源连续 6 次错误口令
- **THEN** 第 6 次 MUST 返回 429，且窗口内正确口令 MUST 也被拒绝

### Requirement: 密钥不回显与单写者

后台响应与页面 MUST NOT 回显 `MIMO_API_KEY` / `ZHIPU_API_KEY` 或任何口令、Cookie、会话 id，只 MAY 返回 `configured: true/false`。`app/admin/*` MUST NOT 直接使用数据库句柄、MUST NOT 出现 `INSERT` / `UPDATE` / `DELETE` 语句；写动作只能经 `runtime/` 与 `kb/` 暴露的方法（P0 尚无写动作）。

#### Scenario: 不回显密钥
- **WHEN** 检查登录页与任意 `/admin/api/*` 响应
- **THEN** MUST 不含密钥值，只 MAY 含配置存在性

### Requirement: 前端骨架与空页面

`admin/` MUST 是 react-admin + Vite 工程，`base=/admin/`，产物由 BFF 托管。侧边栏 MUST 有十个一级入口（仪表盘 / 患者 / 会话 / 记忆 / 资料中心 / 评测 / 人格 / 审计 / 健康 / 设置），P0 每页 MUST 显示空态并写明「P1 待开」，MUST NOT 展示任何编造的数据或假指标。前端 MUST NOT 使用 `dangerouslySetInnerHTML`，MUST NOT 引 CDN 或远程字体。

#### Scenario: 空页面不造假
- **WHEN** 登录后逐个打开十个页面
- **THEN** 每页 MUST 只显示空态与后续变更单说明，MUST NOT 出现样例数值或样例记忆
