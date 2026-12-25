// `/admin` 静态与 SPA fallback（`M012` §2.2）。
//
// 四条规则，顺序不能变：
//   1. `/admin` → 302 `/admin/`；
//   2. `/admin/assets/*` 找不到就 404，**不回退 index.html**（避免 JS 404 被当 HTML 返回）；
//   3. 其余 `/admin/*` GET/HEAD → `dist/index.html`（带 CSP 与 no-store）；
//   4. `dist` 不存在 → 503 HTML，正文写构建命令。

import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

export const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

export const BUILD_HINT = '后台未构建，先执行：npm --prefix admin ci && npm --prefix admin run build';

/**
 * @param {{distDir:string, log?:Function}} opts
 */
export function createStatic({ distDir, log = () => {} } = {}) {
  const indexFile = join(distDir, 'index.html');

  function notBuiltHtml(res) {
    const body = `<!doctype html><meta charset="utf-8"><title>管理后台未构建</title>
<pre style="font:14px/1.7 ui-monospace,monospace;padding:24px">${BUILD_HINT}</pre>`;
    res.writeHead(503, { ...SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8' });
    res.end(body);
  }

  /**
   * @returns {Promise<boolean>} true = 已处理，调用方不要再走别的分支
   */
  async function handle(req, res, p) {
    if (p === '/admin') {
      res.writeHead(302, { Location: '/admin/', ...SECURITY_HEADERS });
      res.end();
      return true;
    }
    if (!p.startsWith('/admin/')) return false;
    if (p.startsWith('/admin/api/')) return false; // API 由 index.mjs 先处理
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;

    const built = existsSync(indexFile);
    if (!built) {
      log('admin_not_built', { dist: distDir });
      notBuiltHtml(res);
      return true;
    }

    if (p.startsWith('/admin/assets/')) {
      const rel = p.slice('/admin/'.length);
      const file = normalize(join(distDir, rel));
      // 目录穿越直接当找不到，不给 403（不暴露目录结构）
      if (!file.startsWith(normalize(distDir) + sep)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return true;
      }
      const st = await stat(file).catch(() => null);
      if (!st || !st.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return true;
      }
      const buf = await readFile(file);
      res.writeHead(200, {
        'Content-Type': MIME[extname(file).toLowerCase()] || 'application/octet-stream',
        'Content-Length': buf.length,
        'X-Content-Type-Options': 'nosniff',
        // 产物带内容哈希，可以长缓存；index.html 走 no-store（R9）
        'Cache-Control': 'public, max-age=31536000, immutable',
      });
      res.end(buf);
      return true;
    }

    const buf = await readFile(indexFile);
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': buf.length });
    res.end(buf);
    return true;
  }

  return { handle, indexFile, distDir };
}
