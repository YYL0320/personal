// 资料中心（`M012` §8）：一个一级页面七个 tab，每个 tab 独立状态。
//
// 读来源：`kb.admin`（知识库）、`runtime/store`（轨迹 / 引用）、文件（原件台账 / URL 登记 / 缺口 / OOV）。
// 写动作（上传 / 摄入 / 续跑 / 退役 / 取代 / 隔离 / 确认）一律 501，归 P2 / P3。

import { readdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { createCiter } from '../../../retrieval/cite.mjs';
import { fileStat, originals, sha256Of, tailJsonl, urlSources } from '../files.mjs';
import {
  boolParam,
  intParam,
  invalidArgs,
  notFound,
  notImplemented,
  paging,
  requireKb,
  requireStore,
  sortOf,
  success,
} from '../http.mjs';

const DOC_SORTS = ['registered_at', 'title', 'chunks'];

const tabState = (extra) => ({ extra });

/** 文档列表：kb 没起 → not_ready；起了但没文档 → empty（不是 0 条假数据）。 */
export function docs(ctx) {
  const kb = requireKb(ctx);
  const { page, per_page, offset } = paging(ctx.query);
  const { sort, order } = sortOf(ctx.query, DOC_SORTS, 'registered_at');
  const status = ctx.query.get('status') || null;
  const tier = ctx.query.get('tier') || null;
  const authority = ctx.query.get('authority') || null;
  const condition = ctx.query.get('condition') || null;
  const q = (ctx.query.get('q') || '').trim().toLowerCase();

  let rows = kb.admin.listDocs();
  if (status) rows = rows.filter((d) => d.status === status);
  if (tier) rows = rows.filter((d) => d.tier === tier);
  if (authority) rows = rows.filter((d) => d.authority === authority);
  if (condition) rows = rows.filter((d) => (d.conditions ?? []).includes(condition));
  if (q) rows = rows.filter((d) => String(d.title || '').toLowerCase().includes(q));
  const dir = order === 'asc' ? 1 : -1;
  rows.sort((a, b) => {
    if (sort === 'title') return String(a.title).localeCompare(String(b.title)) * dir;
    if (sort === 'chunks') return ((a.chunks ?? 0) - (b.chunks ?? 0)) * dir;
    return ((a.registered_at ?? 0) - (b.registered_at ?? 0)) * dir;
  });
  const total = rows.length;
  return success(rows.slice(offset, offset + per_page), {
    total,
    page,
    per_page,
    ...tabState({ status: total ? 'ok' : 'empty', note: total ? '' : '知识库还没有文档' }),
  });
}

export function doc(ctx, id) {
  const kb = requireKb(ctx);
  const version = ctx.query.get('version');
  const d = kb.admin.docDetail(id, version);
  if (!d) throw notFound('文档', id);
  return success(d);
}

export function docVersions(ctx, id) {
  const kb = requireKb(ctx);
  const rows = kb.admin.listDocVersions(id);
  if (!rows.length) throw notFound('文档', id);
  return success(rows, { total: rows.length });
}

export function docChunks(ctx, id) {
  const kb = requireKb(ctx);
  const { page, per_page, offset } = paging(ctx.query);
  const version = intParam(ctx.query, 'version', null);
  const withText = boolParam(ctx.query, 'with_text') === true;
  if (version == null) throw invalidArgs('version required', 'version');
  const out = kb.admin.listChunksPaged(id, version, { limit: per_page, offset, withText });
  return success(out.rows, { total: out.total, page, per_page });
}

export function docStatusLog(ctx, id) {
  const kb = requireKb(ctx);
  const version = intParam(ctx.query, 'version', null);
  if (version == null) throw invalidArgs('version required', 'version');
  const rows = kb.admin.listStatusLog(id, version);
  return success(rows, { total: rows.length });
}

/** 来源合并表：本地原件 + URL / anysearch；两种登记文件各自给就绪状态。 */
export function sources(ctx) {
  const orig = originals(ctx.dataDir);
  const urls = urlSources(ctx.dataDir);
  const rows = [];
  const readiness = { local_file: 'ok', url: 'ok', anysearch: 'ok' };

  const dir = join(ctx.dataDir, 'sources');
  let disk = [];
  try {
    disk = readdirSync(dir);
  } catch {
    disk = [];
  }
  const registered = new Set();
  if (orig.ok) {
    for (const o of orig.rows) {
      registered.add(o.file);
      const st = fileStat(join(dir, o.file));
      rows.push({
        kind: 'local_file',
        id: o.file,
        title: o.file,
        source: o.source ?? null,
        fetched_at: o.fetched_at ?? null,
        sha256: o.sha256 ?? null,
        doc_id: o.doc_id || null,
        status: o.doc_id ? 'registered' : 'unregistered',
        present: st.exists,
        note: o.note ?? '',
      });
    }
    for (const f of disk) {
      if (registered.has(f)) continue;
      rows.push({
        kind: 'local_file',
        id: f,
        title: f,
        source: null,
        fetched_at: null,
        sha256: null,
        doc_id: null,
        status: 'unregistered',
        present: true,
        note: '磁盘有原件，台账没有登记',
      });
    }
  } else {
    readiness.local_file = orig.missing ? 'not_ready' : 'error';
  }

  if (urls.ok) {
    for (const u of urls.rows) {
      rows.push({
        kind: u.kind,
        id: u.id,
        title: u.title ?? u.url ?? u.id,
        url: u.url ?? null,
        source: u.url ?? null,
        fetched_at: u.fetched_at ?? null,
        credibility: u.credibility ?? 'unknown',
        credibility_basis: u.credibility_basis ?? null,
        rank: u.rank ?? null,
        score: u.score ?? null,
        status: u.status ?? 'candidate',
        doc_id: u.doc_id ?? null,
      });
    }
  } else {
    readiness.url = urls.missing ? 'not_ready' : 'error';
    readiness.anysearch = urls.missing ? 'not_ready' : 'error';
  }

  const status = rows.length ? 'ok' : readiness.local_file === 'ok' && readiness.url === 'ok' ? 'empty' : 'not_ready';
  return success(rows, {
    total: rows.length,
    ...tabState({
      status,
      note:
        status === 'not_ready'
          ? 'data/url-sources.json 尚未建立（URL / anysearch 登记属资料采集变更单）；本地原件台账状态见 readiness'
          : status === 'empty'
            ? '还没有登记任何来源'
            : '',
      readiness,
    }),
  });
}

/** 校验原件 sha256：只显示一致 / 不一致，不写回（§8.3）。 */
export function verifySource(ctx) {
  const name = basename(String(ctx.body?.file ?? '').trim());
  if (!name) throw invalidArgs('file required', 'file');
  const orig = originals(ctx.dataDir);
  if (!orig.ok) throw notFound('原件台账');
  const row = orig.rows.find((o) => o.file === name);
  if (!row) throw notFound('原件登记', name);
  const got = sha256Of(join(ctx.dataDir, 'sources', name));
  if (!got.ok) {
    return success({ file: name, registered: row.sha256 ?? null, actual: null, match: null, error: got.error });
  }
  return success({
    file: name,
    registered: row.sha256 ?? null,
    actual: got.sha256,
    match: row.sha256 ? got.sha256 === row.sha256 : null,
  });
}

/** 当前代 + 历史代：历史从 `turns.retrieval_json` 与 `evidence_ledger` 聚合（§8.4）。 */
export function versions(ctx) {
  const out = { current: null, history: [], docs: [], status: 'ok', note: '' };
  if (ctx.kb) {
    out.current = ctx.kb.admin.currentIndexGeneration();
    out.docs = ctx.kb.admin.listDocs().map((d) => ({
      doc_id: d.doc_id,
      doc_version: d.doc_version,
      title: d.title,
      status: d.status,
      sha256: d.sha256_original,
      content_hash: d.content_hash,
      registered_at: d.registered_at,
    }));
  } else {
    out.status = 'not_ready';
    out.note = '知识库模块没起来，当前代未知';
  }

  if (ctx.store) {
    const bySnapshot = new Map();
    const bump = (snapshot, at, kind) => {
      if (!snapshot) return;
      const cur = bySnapshot.get(snapshot) ?? { snapshot, first_at: at, last_at: at, turns: 0, citations: 0 };
      cur.first_at = Math.min(cur.first_at ?? at, at);
      cur.last_at = Math.max(cur.last_at ?? at, at);
      cur[kind] += 1;
      bySnapshot.set(snapshot, cur);
    };
    for (const t of ctx.store.listRetrievalTraces({ limit: 1000, offset: 0 })) bump(t.index_snapshot, t.at, 'turns');
    for (const c of ctx.store.listCitationRecords({ limit: 1000, offset: 0 })) bump(c.index_snapshot, c.at, 'citations');
    const currentSnapshot = out.current?.index_snapshot ?? null;
    out.history = [...bySnapshot.values()]
      .map((h) => ({ ...h, current: currentSnapshot != null && h.snapshot === currentSnapshot }))
      .sort((a, b) => (b.last_at ?? 0) - (a.last_at ?? 0));
    if (!out.status || out.status === 'ok') {
      if (!out.history.length) {
        out.status = 'empty';
        out.note = '还没有回合或证据记录，历史代为空';
      }
    }
  }

  return success(out, tabState({ status: out.status, note: out.note }));
}

export function ingestJobs(ctx) {
  const kb = requireKb(ctx);
  const { page, per_page, offset } = paging(ctx.query);
  const only = ctx.query.get('only') || 'active';
  let rows = kb.admin.listIngestJobs();
  if (only === 'failed') rows = rows.filter((r) => r.status === 'failed');
  else if (only === 'resumable') rows = rows.filter((r) => r.resumable);
  else if (only === 'active') rows = rows.filter((r) => !['published', 'retired', 'superseded'].includes(r.status));
  const total = rows.length;
  return success(rows.slice(offset, offset + per_page), {
    total,
    page,
    per_page,
    ...tabState({
      status: total ? 'ok' : 'empty',
      note: total ? '作业状态是 documents.status + status_log 的投影，没有独立 jobs 表' : '当前筛选下没有作业',
    }),
  });
}

export function traces(ctx) {
  const store = requireStore(ctx);
  const { page, per_page, offset } = paging(ctx.query);
  const filter = {
    session_id: ctx.query.get('session_id') || null,
    patient_id: ctx.query.get('patient_id') || null,
    verdict: ctx.query.get('verdict') || null,
    has_results: boolParam(ctx.query, 'has_results'),
    from: ctx.query.get('from') ? Number(ctx.query.get('from')) : null,
    to: ctx.query.get('to') ? Number(ctx.query.get('to')) : null,
  };
  const rows = store.listRetrievalTraces({ ...filter, limit: per_page, offset });
  const total = store.countRetrievalTraces(filter);
  return success(rows, {
    total,
    page,
    per_page,
    ...tabState({
      status: total ? 'ok' : 'empty',
      note: total ? '轨迹是回合级摘要；查询原文没有持久化' : '还没有带检索的回合',
    }),
  });
}

export function citations(ctx) {
  const store = requireStore(ctx);
  const { page, per_page, offset } = paging(ctx.query);
  const filter = {
    session_id: ctx.query.get('session_id') || null,
    patient_id: ctx.query.get('patient_id') || null,
    from: ctx.query.get('from') ? Number(ctx.query.get('from')) : null,
    to: ctx.query.get('to') ? Number(ctx.query.get('to')) : null,
  };
  const rows = store.listCitationRecords({ ...filter, limit: per_page, offset });
  const total = store.countCitationRecords(filter);
  const mapped = rows.map((r) => ({
    ...r,
    citation: ctx.kb
      ? ctx.kb.admin.resolveCitation(r)
      : { resolve: 'not_resolvable', check: 'unknown', reason: '知识库未就绪' },
  }));
  return success(mapped, {
    total,
    page,
    per_page,
    ...tabState({
      status: total ? 'ok' : 'empty',
      note: total ? '历史证据行没有 chunk_id，引用回指一律 not_resolvable（P3）' : '还没有证据台账记录',
    }),
  });
}

export function gaps(ctx) {
  const limit = Math.min(500, Math.max(1, intParam(ctx.query, 'limit', 200)));
  const r = tailJsonl(join(ctx.dataDir, 'gap-log.jsonl'), limit);
  if (!r.ok) return success([], tabState({ status: 'error', note: r.error }));
  return success(r.rows, {
    total: r.rows.length,
    ...tabState({ status: r.rows.length ? 'ok' : 'empty', note: r.rows.length ? '' : '还没有缺口记录' }),
  });
}

export function oov(ctx) {
  const limit = Math.min(500, Math.max(1, intParam(ctx.query, 'limit', 200)));
  const r = tailJsonl(join(ctx.dataDir, 'oov-log.jsonl'), limit);
  if (!r.ok) return success([], tabState({ status: 'error', note: r.error }));
  const byTerm = new Map();
  for (const row of r.rows) {
    for (const t of row.oov_terms ?? []) {
      const cur = byTerm.get(t) ?? { term: t, count: 0, last_at: null };
      cur.count += 1;
      if (!cur.last_at || String(row.ts) > String(cur.last_at)) cur.last_at = row.ts ?? null;
      byTerm.set(t, cur);
    }
  }
  const rows = [...byTerm.values()].sort((a, b) => b.count - a.count);
  return success(rows, {
    total: rows.length,
    ...tabState({ status: rows.length ? 'ok' : 'empty', note: rows.length ? '' : '还没有 OOV 记录' }),
  });
}

/** 检索调试（`M012` §8.8）：不落库、不保存查询；结果只给 id 与引用三态，不展开正文。 */
export async function search(ctx) {
  const kb = requireKb(ctx);
  const body = ctx.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw invalidArgs('检索只收查询包对象', 'body');
  }
  const started = Date.now();
  const r = kb.retrieval();
  let final = null;
  for await (const out of r.search(body)) final = out;
  const results = final?.results ?? [];
  const citer = createCiter(results, { dataDir: kb.info().dataDir });
  return success(
    {
      verdict: final?.verdict ?? null,
      reason: final?.reason ?? null,
      path_status: final?.path_status ?? {},
      codes: final?.codes ?? [],
      index_snapshot: final?.index_snapshot ?? r.pool?.snapshot ?? null,
      pool_size: r.pool?.size ?? 0,
      usable: r.pool?.usableCount ?? 0,
      result_count: results.length,
      results: results.map((it) => ({
        result_id: it.result_id,
        chunk_id: it.chunk_id,
        doc_id: it.doc_id,
        doc_version: it.doc_version,
        tier: it.tier,
        authority: it.authority,
        evidence_grade: it.evidence_grade,
        title_path: it.title_path,
        chars: typeof it.text === 'string' ? it.text.length : null,
        citation: { resolve: citer.resolve(it.result_id), check: citer.check(it.result_id) },
      })),
      elapsed_ms: Date.now() - started,
      note: '本次调试不生成检索轨迹，也不保存查询原文',
    },
    tabState({ status: 'ok' })
  );
}

// ---- 写动作（P2 / P3）

export function notYet(ctx) {
  const action = ctx.query?.get('action') || ctx.path.split('/').pop();
  return notImplemented(`资料中心写动作（${action}）归 admin-console-p2`, 'admin-console-p2');
}

export function confirmSource() {
  throw notImplemented('URL / anysearch 确认归资料采集变更单（admin-console-p3）', 'admin-console-p3');
}
