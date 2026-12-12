// 运维用的 HTTP 接口（design D3）。
//
// 只有六个：清单 / 详情 / 触发 / 续跑 / 改状态 / 预检。
// **检索侧不走这里**——M003 同进程 import kb/query.mjs（design D10）。
//
// 安全边界：唯一一个「让请求读本地文件」的入口是 /ingest 与 /dedupe-check 的
// path 参数，两者都过 registration.resolveSourcePath（realpath + 白名单 + 拒 UNC）。

import * as db from './db.mjs';
import * as state from './state.mjs';
import * as ingest from './ingest.mjs';

function json(res, code, obj) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': b.length });
  res.end(b);
}

async function readBody(req, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new ingest.IngestError('body 过大', { code: 'body_too_large', status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

const STAGE_OF = {
  not_found: 'request',
  bad_json: 'request',
  not_resumable: 'request',
  bad_tier: 'validate',
  bad_origin: 'validate',
  bad_authority: 'validate',
  bad_source_kind: 'validate',
  missing_conditions: 'validate',
  inconsistent_tier_authority: 'validate',
  missing_path: 'validate',
  not_absolute: 'validate',
  bad_extension: 'validate',
  path_not_found: 'validate',
  path_not_allowed: 'validate',
  unc_rejected: 'validate',
  file_too_large: 'validate',
  model_generated_rejected: 'validate',
  bad_encoding: 'normalize',
  empty_document: 'normalize',
  duplicate_file: 'dedupe',
  duplicate_content: 'dedupe',
  unchanged: 'dedupe',
  substrate_changed: 'probe',
  probe_failed: 'probe',
  probe_dim_changed: 'probe',
  probe_set_changed: 'probe',
};

function fail(res, e) {
  const status = e?.status || 500;
  const code = e?.code || 'internal_error';
  return json(res, status, {
    error: String(e?.message || e),
    code,
    failed_stage: e?.failed_stage || STAGE_OF[code] || 'request',
    reason: String(e?.message || e),
    retryable: e?.retryable === true,
    ...(e?.detail ? { detail: e.detail } : {}),
  });
}

/**
 * 404 也走同一套诊断三项。spec 要求「接口错误一律带 failed_stage / reason / retryable」，
 * 404 是最常见的错误出口，不能因为它「不像失败」就少给字段——调用方要能统一处理。
 */
function notFound(res, what) {
  return fail(res, new ingest.IngestError(`${what} 不存在`, { code: 'not_found', status: 404 }));
}

function parseJson(buf) {
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new ingest.IngestError('body 不是合法 JSON', { code: 'bad_json', status: 400 });
  }
}

/**
 * @param {object} ctx createContext() 的返回
 * @returns {(req, res, pathname) => Promise<boolean>} 处理了返回 true
 */
export function createKbApi(ctx) {
  return async function handle(req, res, p) {
    if (!p.startsWith('/api/kb')) return false;

    try {
      // ---- 清单
      if (p === '/api/kb/docs' && req.method === 'GET') {
        const docs = ingest.listDocs(ctx.h).map((d) => ({
          ...d,
          resumable: ingest.isResumable(ctx.h, ctx, db.getDocument(ctx.h, d.doc_id, d.doc_version)),
        }));
        return json(res, 200, { docs }), true;
      }

      // ---- 详情
      const mDetail = /^\/api\/kb\/docs\/([^/]+)$/.exec(p);
      if (mDetail && req.method === 'GET') {
        const d = ingest.docDetail(ctx, decodeURIComponent(mDetail[1]));
        if (!d) return notFound(res, '文档'), true;
        return json(res, 200, d), true;
      }

      // ---- 触发摄入
      if (p === '/api/kb/ingest' && req.method === 'POST') {
        const body = parseJson(await readBody(req));
        const r = await ingest.startIngest(ctx, body);
        // 202：doc 行已落库、状态已到 normalized，③~⑦ 在后台
        r.job?.catch?.(() => {});
        return json(res, 202, { doc_id: r.doc_id, doc_version: r.doc_version, status: r.status }), true;
      }

      // ---- 续跑
      const mResume = /^\/api\/kb\/docs\/([^/]+)\/resume$/.exec(p);
      if (mResume && req.method === 'POST') {
        const doc_id = decodeURIComponent(mResume[1]);
        const doc = latest(ctx.h, doc_id);
        if (!doc) return notFound(res, '文档'), true;
        if (!ingest.isResumable(ctx.h, ctx, doc)) {
          return json(res, 409, {
            error: `状态 ${doc.status} 不可续跑`,
            code: 'not_resumable',
            failed_stage: doc.failed_stage || 'unknown',
            reason: doc.failed_reason || '',
            retryable: false,
          }), true;
        }
        ingest.continueIngest(ctx, { doc_id, doc_version: doc.doc_version }).catch(() => {});
        return json(res, 202, { doc_id, doc_version: doc.doc_version, status: 'resuming' }), true;
      }

      // ---- 人工动作
      const mStatus = /^\/api\/kb\/docs\/([^/]+)\/status$/.exec(p);
      if (mStatus && req.method === 'POST') {
        const doc_id = decodeURIComponent(mStatus[1]);
        const body = parseJson(await readBody(req));
        const doc = body.doc_version ? db.getDocument(ctx.h, doc_id, Number(body.doc_version)) : latest(ctx.h, doc_id);
        if (!doc) return notFound(res, '文档'), true;
        const r = state.applyManualAction(ctx.h, {
          doc_id,
          doc_version: doc.doc_version,
          action: body.action,
          reason: body.reason,
          actor: body.actor || 'operator',
        });
        return json(res, 200, { doc_id, doc_version: doc.doc_version, from: r.from, to: r.to }), true;
      }

      // ---- 预检
      if (p === '/api/kb/dedupe-check' && req.method === 'POST') {
        const body = parseJson(await readBody(req));
        return json(res, 200, ingest.dedupeCheck(ctx, body)), true;
      }

      return fail(res, new ingest.IngestError('未知的 kb 接口', { code: 'unknown_route', status: 404, failed_stage: 'request' })), true;
    } catch (e) {
      // 不按异常类型分派：fail() 自己读 e.status / e.code / e.retryable，
      // 认得这三个字段的异常（IngestError / RegistrationError / NormalizeError /
      // StateError / ManualActionError）自然拿到正确的状态码，其余落 500。
      // 之前这里按 instanceof 列了一遍、两个分支体却完全一样，等于白判断。
      return fail(res, e), true;
    }
  };
}

function latest(h, doc_id) {
  return db.getDocument(h, doc_id);
}
