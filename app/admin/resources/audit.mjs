// 审计（`M012` §11.1–§11.2）：四源分页 + 最近动态合并。
// `admin_audit` 表属 P2，`source=admin` 直接回 501 并标变更单；审计里不放患者原话。

import { auditSource, recentActivity } from '../../../runtime/admin.mjs';
import { invalidArgs, notImplemented, paging, requireKb, requireStore, success } from '../http.mjs';

const SOURCES = ['memory', 'kb', 'session', 'outbox', 'admin', 'recent'];

export function get(ctx) {
  const source = ctx.query.get('source') || 'memory';
  if (!SOURCES.includes(source)) throw invalidArgs(`source 只接受 ${SOURCES.join(' / ')}`, 'source');
  if (source === 'admin') {
    throw notImplemented('后台操作审计（admin_audit）归 admin-console-p2', 'admin-console-p2');
  }

  const { page, per_page, offset } = paging(ctx.query);
  const patient_id = ctx.query.get('patient_id') || null;

  if (source === 'kb') {
    const kb = requireKb(ctx);
    const out = kb.admin.listAudit({ limit: per_page, offset });
    return success(out.rows, {
      total: out.total,
      page,
      per_page,
      extra: { source, status: out.total ? 'ok' : 'empty', note: out.total ? '' : '知识库还没有状态变更' },
    });
  }

  if (source === 'recent') {
    const store = requireStore(ctx);
    const rows = recentActivity({ store, limit: 20 });
    const merged = [...rows];
    if (ctx.kb) {
      const kbRows = ctx.kb.admin.listAudit({ limit: 20, offset: 0 }).rows.map((r) => ({
        source: 'kb',
        at: r.at,
        action: `${r.from_status ?? '?'} → ${r.to_status ?? '?'}`,
        actor: r.actor ?? null,
        resource: 'kb.documents',
        resource_id: `${r.doc_id}@${r.doc_version}`,
        summary: r.reason ?? '',
      }));
      merged.push(...kbRows);
    }
    merged.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
    return success(merged.slice(0, 100), {
      total: merged.length,
      page: 1,
      per_page: 100,
      extra: {
        source,
        status: merged.length ? 'ok' : 'empty',
        note: merged.length ? '各源取最近 20 条合并，最多 100 条；不做跨源分页' : '还没有任何审计记录',
      },
    });
  }

  const store = requireStore(ctx);
  const out = auditSource({ store, source, limit: per_page, offset, patient_id });
  if (!out) throw invalidArgs(`source 不支持：${source}`, 'source');
  return success(out.rows, {
    total: out.total,
    page,
    per_page,
    extra: { source, status: out.total ? 'ok' : 'empty', note: out.total ? '' : '该来源还没有记录' },
  });
}
