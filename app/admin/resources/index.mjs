// 数据端点路由表（`M012` §12.3）：路径 / 方法 → 资源处理函数。
//
// 只做匹配，不做鉴权与信封（那是 `app/admin/index.mjs` 的事）。
// 未列出的写动作统一 `not_implemented` + `change`，不假装成功。

import * as dashboard from './dashboard.mjs';
import * as patients from './patients.mjs';
import * as sessions from './sessions.mjs';
import * as memory from './memory.mjs';
import * as library from './library.mjs';
import * as audit from './audit.mjs';
import * as health from './health.mjs';
import * as settings from './settings.mjs';
import * as persona from './persona.mjs';
import * as evals from './eval.mjs';
import { notImplemented } from '../http.mjs';

const GET = [
  [/^\/admin\/api\/dashboard$/, dashboard.get],
  [/^\/admin\/api\/patients$/, patients.list],
  [/^\/admin\/api\/patients\/([^/]+)$/, patients.one, ['id']],
  [/^\/admin\/api\/sessions$/, sessions.list],
  [/^\/admin\/api\/sessions\/([^/]+)$/, sessions.one, ['id']],
  [/^\/admin\/api\/sessions\/([^/]+)\/turns$/, sessions.turns, ['id']],
  [/^\/admin\/api\/turns\/([^/]+)$/, sessions.turn, ['id']],
  [/^\/admin\/api\/memory$/, memory.get],
  [/^\/admin\/api\/library\/docs$/, library.docs],
  [/^\/admin\/api\/library\/docs\/([^/]+)$/, library.doc, ['id']],
  [/^\/admin\/api\/library\/docs\/([^/]+)\/versions$/, library.docVersions, ['id']],
  [/^\/admin\/api\/library\/docs\/([^/]+)\/chunks$/, library.docChunks, ['id']],
  [/^\/admin\/api\/library\/docs\/([^/]+)\/status-log$/, library.docStatusLog, ['id']],
  [/^\/admin\/api\/library\/sources$/, library.sources],
  [/^\/admin\/api\/library\/versions$/, library.versions],
  [/^\/admin\/api\/library\/ingest-jobs$/, library.ingestJobs],
  [/^\/admin\/api\/library\/traces$/, library.traces],
  [/^\/admin\/api\/library\/citations$/, library.citations],
  [/^\/admin\/api\/library\/gaps$/, library.gaps],
  [/^\/admin\/api\/library\/oov$/, library.oov],
  [/^\/admin\/api\/audit$/, audit.get],
  [/^\/admin\/api\/health$/, health.get],
  [/^\/admin\/api\/settings$/, settings.get],
  [/^\/admin\/api\/persona$/, persona.get],
  [/^\/admin\/api\/eval\/datasets$/, evals.datasets],
  [/^\/admin\/api\/eval\/runs$/, evals.runs],
  [/^\/admin\/api\/eval\/gates$/, evals.gates],
];

const notYet = (what, change) => () => {
  throw notImplemented(`${what} 属写动作，归 ${change}`, change);
};

const POST = [
  [/^\/admin\/api\/library\/search$/, library.search],
  [/^\/admin\/api\/library\/sources\/verify$/, library.verifySource],
  [/^\/admin\/api\/library\/sources\/confirm$/, library.confirmSource],
  [/^\/admin\/api\/library\/sources\/upload$/, notYet('上传原件', 'admin-console-p2')],
  [/^\/admin\/api\/library\/sources\/dedupe-check$/, notYet('摄入预检', 'admin-console-p2')],
  [/^\/admin\/api\/library\/docs\/ingest$/, notYet('摄入', 'admin-console-p2')],
  [/^\/admin\/api\/library\/docs\/([^/]+)\/resume$/, notYet('摄入续跑', 'admin-console-p2'), ['id']],
  [/^\/admin\/api\/library\/docs\/([^/]+)\/status$/, notYet('退役 / 取代 / 隔离', 'admin-console-p2'), ['id']],
  [/^\/admin\/api\/memory\/delete$/, memory.remove],
  [/^\/admin\/api\/sessions\/([^/]+)\/replay$/, sessions.replay, ['id']],
  [/^\/admin\/api\/eval\/runs$/, evals.run],
];

function match(table, method, path) {
  for (const [re, fn, names = []] of table) {
    const m = re.exec(path);
    if (!m) continue;
    const params = {};
    names.forEach((n, i) => {
      params[n] = decodeURIComponent(m[i + 1]);
    });
    return { fn, params };
  }
  return null;
}

/** @returns {{fn:Function, params:object}|null} */
export function route(method, path) {
  if (method === 'GET' || method === 'HEAD') return match(GET, method, path);
  if (method === 'POST') return match(POST, method, path);
  return null;
}

export { notImplemented };
