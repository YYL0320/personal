// 管理后台的只读聚合（`M012` §2.5 / §5–§6 / §13.3）。
//
// 边界：
//   - 这里只组合 `store` 的读方法与文件快照，不写库、不碰 HTTP；
//   - SQL 全部留在 `runtime/store.mjs`；本文件不做字符串拼 SQL；
//   - 拿不到数据就返回 `not_ready` / `unknown`，返回体带 `denominator` 与 `sources`，
//     不用 0 冒充指标（`M012` §4.3）。

import { memoryView } from './memory.mjs';

export const WINDOWS = Object.freeze({
  '24h': { ms: 24 * 60 * 60 * 1000, label: '24 小时' },
  '7d': { ms: 7 * 24 * 60 * 60 * 1000, label: '7 天' },
  '30d': { ms: 30 * 24 * 60 * 60 * 1000, label: '30 天' },
});

export const DASHBOARD_CARDS = ['sessions', 'latency', 'retrieval', 'memory', 'library', 'issues'];

/** 窗口换算：`to` 是当前时刻，`from = to - 窗口`；未知窗口按 7 天。 */
export function windowRange(window = '7d', now = Date.now()) {
  const w = WINDOWS[window] ?? WINDOWS['7d'];
  return { window: WINDOWS[window] ? window : '7d', label: w.label, from: now - w.ms, to: now };
}

/** 最近秩分位数；样本为空返回 null（不返回 0）。 */
export function percentile(values, p) {
  if (!Array.isArray(values) || !values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1));
  return s[i];
}

const round1 = (x) => (x == null ? null : Math.round(x * 10) / 10);

// ---------------------------------------------------------------- 仪表盘

/**
 * 单张卡。`opts.health` 是 `data/retrieval-health.json` 的只读快照（拿不到给 null）。
 * `opts.kb` 是 `createKb()` 的返回；没起就是 null。
 */
export function dashboardCard({ store, kb = null, health = null, card = 'sessions', window = '7d', now = Date.now() } = {}) {
  const range = windowRange(window, now);
  const base = {
    card,
    window: range.window,
    window_label: range.label,
    range: { from: range.from, to: range.to },
    generated_at: now,
  };
  const noStore = {
    ...base,
    status: 'not_ready',
    note: '患者库还没建：先跑一回合，或检查 PATIENT_DB_PATH',
    denominator: null,
    sources: ['patient.sqlite'],
    data: null,
  };
  if (!store && card !== 'library') return noStore;

  if (card === 'sessions') {
    const c = store.dashboardCounts(range);
    const empty = c.turns.total === 0 && c.sessions.new === 0;
    return {
      ...base,
      status: empty ? 'empty' : 'ok',
      note: empty ? '窗口内没有会话与回合' : '',
      denominator: '新开会话按 started_at；回合按 created_at',
      sources: ['sessions', 'turns'],
      data: { ...c.sessions, turns: c.turns.total },
    };
  }

  if (card === 'latency') {
    const samples = store.listTurnLatencies({ from: range.from, to: range.to });
    const c = store.dashboardCounts(range);
    if (!samples.length) {
      return {
        ...base,
        status: 'empty',
        note: '窗口内没有已提交且带延迟的回合，不给 0ms',
        denominator: `已提交回合（committed_at 非空）样本 0 条`,
        sources: ['turns'],
        data: { samples: 0, p50: null, p95: null, failure_rate: null, interrupted: c.turns.interrupted },
      };
    }
    const failureRate = c.turns.total ? c.turns.failures / c.turns.total : null;
    return {
      ...base,
      status: failureRate != null && failureRate > 0.05 ? 'warn' : 'ok',
      note: failureRate != null && failureRate > 0.05 ? '回合失败率超过 5%（M012 §11.4 提示阈值）' : '',
      denominator: `已提交回合样本 ${samples.length} 条（上限 5000）`,
      sources: ['turns'],
      data: {
        samples: samples.length,
        p50: percentile(samples, 0.5),
        p95: percentile(samples, 0.95),
        failure_rate: failureRate == null ? null : round1(failureRate * 100) / 100,
        failures: c.turns.failures,
        interrupted: c.turns.interrupted,
      },
    };
  }

  if (card === 'retrieval') {
    const verdicts = store.dashboardVerdicts(range);
    const dist = Object.fromEntries(verdicts.map((v) => [v.verdict, v.n]));
    const total = verdicts.reduce((s, v) => s + v.n, 0);
    const fresh = health && Number.isFinite(health.at) ? now - health.at <= 24 * 60 * 60 * 1000 : false;
    return {
      ...base,
      status: total === 0 && !fresh ? 'empty' : fresh ? 'ok' : 'unknown',
      note: fresh
        ? ''
        : health
          ? '检索健康快照超过 24 小时，路径状态不可判断'
          : '没有检索健康快照（data/retrieval-health.json），路径状态未知',
      denominator: `窗内带 verdict 的回合 ${total} 条`,
      sources: ['turns.retrieval_json', 'data/retrieval-health.json'],
      data: {
        verdicts: dist,
        total,
        path_status: fresh ? health.path_status ?? null : null,
        pool_size: fresh ? health.pool_size ?? null : null,
        snapshot_at: health?.at ?? null,
      },
    };
  }

  if (card === 'memory') {
    const m = store.memoryTotals();
    const empty = !m.profile && !m.memory && !m.events;
    return {
      ...base,
      status: empty ? 'empty' : 'ok',
      note: empty ? '还没有画像 / 长期记忆 / 情节' : '',
      denominator: '活跃 = status in (active,pending_confirm) 且 decay_at 为空',
      sources: ['profile_items', 'memory_items', 'memory_events'],
      data: m,
    };
  }

  if (card === 'library') {
    if (!kb) {
      return {
        ...base,
        status: 'not_ready',
        note: '知识库模块没起来，/api/kb/* 也不可用',
        denominator: null,
        sources: ['data/kb.sqlite'],
        data: null,
      };
    }
    const docs = kb.admin.listDocs();
    const byStatus = {};
    for (const d of docs) byStatus[d.status] = (byStatus[d.status] || 0) + 1;
    const chunks = docs.reduce((s, d) => s + (d.chunks || 0), 0);
    return {
      ...base,
      status: docs.length ? 'ok' : 'empty',
      note: docs.length ? '' : '知识库还没有文档',
      denominator: '按 doc_id + doc_version 逐版本计数',
      sources: ['kb.documents', 'kb.chunks'],
      data: {
        docs: docs.length,
        by_status: byStatus,
        chunks,
        recent_registered_at: docs.reduce((m, d) => Math.max(m, d.registered_at ?? 0), 0) || null,
      },
    };
  }

  // issues
  const outboxFailed = store.countOutbox({ status: 'failed' });
  const marked = kb?.check?.marked?.length ?? null;
  return {
    ...base,
    status: outboxFailed > 0 ? 'error' : marked > 0 ? 'warn' : outboxFailed === 0 && marked === 0 ? 'ok' : 'unknown',
    note:
      outboxFailed > 0
        ? `outbox 有 ${outboxFailed} 条写失败`
        : marked > 0
          ? `知识库启动检查标了 ${marked} 篇不一致`
          : kb
            ? ''
            : '知识库未就绪，KB 自检状态未知',
    denominator: 'outbox 失败 = status=failed；KB 自检 = 启动一致性检查',
    sources: ['outbox', 'kb.check'],
    data: {
      outbox_failed: outboxFailed,
      kb_marked: marked,
      last_login: null,
      last_login_note: '登录审计属 admin-console-p2（admin_audit）',
    },
  };
}

// ---------------------------------------------------------------- 患者

export function patientsList({ store, limit = 25, offset = 0, q = null, sort = 'last_session_at', order = 'desc' } = {}) {
  const rows = store.listPatientsDetailed({ limit, offset, q, sort, order });
  const total = store.countPatients({ q });
  const ids = rows.map((r) => r.id);
  const conditions = ids.length ? store.listConditionsFor(ids) : [];
  const byPatient = new Map();
  for (const c of conditions) {
    const list = byPatient.get(c.patient_id) ?? [];
    list.push(c);
    byPatient.set(c.patient_id, list);
  }
  return {
    rows: rows.map((r) => ({ ...r, conditions: byPatient.get(r.id) ?? [] })),
    total,
  };
}

export function patientDetail({ store, id } = {}) {
  const patient = store.getPatient(id);
  if (!patient) return null;
  const conditions = store.listConditions(id);
  const stats = store.sessionStats(id);
  const sessions = store.listSessionsFiltered({ patient_id: id, limit: 20, offset: 0 });
  const sessionTotal = store.countSessionsFiltered({ patient_id: id });
  const memory = memoryView({ store, patient_id: id, limit: 200 });
  return {
    patient,
    conditions,
    stats,
    profile: store.listProfile(id, { limit: 200 }),
    readings: store.listReadings(id, { limit: 200 }),
    facts: store.listFacts(id, { limit: 200 }),
    memory: { memory: memory.memory, events: memory.events, counts: memory.counts },
    sessions: { rows: sessions, total: sessionTotal },
    open_loops: store.listMemoryItems(id, { kinds: ['open_loop'], limit: 50 }),
    counts: store.memoryCounts(id),
  };
}

// ---------------------------------------------------------------- 会话

const SESSION_STATUS = new Set(['opening', 'active', 'closing', 'closed', 'aborted']);

export function sessionsList(filter = {}) {
  const { store } = filter;
  const rows = store.listSessionsFiltered(filter);
  const total = store.countSessionsFiltered(filter);
  return { rows, total };
}

/** 会话详情：`tab` 决定额外取哪一块，每次只取一块（`M012` §6.3 懒加载）。 */
export function sessionDetail({ store, id, tab = 'overview' } = {}) {
  const session = store.getSession(id);
  if (!session) return null;
  const sessionMemory = store.getSessionMemory(id);
  const overview = {
    id: session.id,
    patient_id: session.patient_id,
    started_at: session.started_at,
    ended_at: session.ended_at,
    expires_at: session.expires_at,
    last_activity_at: session.last_activity_at,
    status: session.status,
    intent: session.intent,
    trigger_reason: session.trigger_reason,
    opener_text: session.opener_text,
    ended_reason: session.ended_reason,
    turn_count: session.turn_count,
    query_privacy: session.query_privacy,
    summary_text: session.summary_text,
    rolling_summary: sessionMemory?.rolling_summary ?? null,
    next_agenda: session.next_agenda ?? sessionMemory?.next_agenda ?? null,
    session_memory: sessionMemory
      ? {
          rolling_summary: sessionMemory.rolling_summary,
          open_loops: sessionMemory.open_loops,
          decisions: sessionMemory.decisions,
          next_agenda: sessionMemory.next_agenda,
          warmth_tier: sessionMemory.warmth_tier ?? null,
        }
      : null,
  };

  if (tab === 'dialog') {
    // 患者原话只在这里出现（`M012` §6.5）：按 turn_no 合并她说的与已播文本
    const transcript = store.getTranscript(id);
    const turns = store.listTurnsPaged({ session_id: id, limit: 200, offset: 0 });
    const byNo = new Map(transcript.map((t) => [t.turn_no, t]));
    const rows = [];
    const maxNo = Math.max(0, ...transcript.map((t) => t.turn_no ?? 0), ...turns.map((t) => t.turn_no ?? 0));
    for (let n = 1; n <= maxNo; n += 1) {
      const said = byNo.get(n) ?? null;
      const turn = turns.find((t) => t.turn_no === n) ?? null;
      if (!said && !turn) continue;
      rows.push({
        turn_no: n,
        patient_text: said?.patient_text ?? null,
        at: said?.at ?? turn?.created_at ?? null,
        spoken_text: turn?.spoken_text ?? null,
        interrupted: turn?.interrupted ?? false,
        verdict: turn?.verdict ?? null,
      });
    }
    return { session: overview, tab, dialog: rows };
  }

  if (tab === 'turns') {
    return { session: overview, tab, rows: store.listTurnsPaged({ session_id: id, limit: 200, offset: 0 }) };
  }

  if (tab === 'tools') {
    const turns = store.listTurnsPaged({ session_id: id, limit: 200, offset: 0 });
    return {
      session: overview,
      tab,
      rows: turns.flatMap((t) =>
        store.listToolCalls(t.id).map((c) => ({ turn_no: t.turn_no, ...c }))
      ),
    };
  }

  if (tab === 'retrieval') {
    const rows = store.listRetrievalTraces({ session_id: id, limit: 200, offset: 0 });
    return { session: overview, tab, rows };
  }

  if (tab === 'context') {
    const turns = store.listTurnsPaged({ session_id: id, limit: 200, offset: 0 });
    const rows = turns.map((t) => ({
      turn_no: t.turn_no,
      pack_hash: t.pack_hash,
      prompt_version: t.prompt_version,
      context: store.getContextManifest(t.id),
    }));
    return { session: overview, tab, rows };
  }

  if (tab === 'evidence') {
    return { session: overview, tab, rows: store.listEvidence(id, { limit: 200 }) };
  }

  if (tab === 'memory') {
    return {
      session: overview,
      tab,
      profile: store.listProfileBySession(id),
      facts: store.listFactsBySession(id),
      readings: store.listReadingsBySession(id),
      events: store.listMemoryEvents(overview.patient_id, { limit: 200 }).filter((e) => e.session_id === id),
      session_memory: sessionMemory,
    };
  }

  if (tab === 'outbox') {
    return {
      session: overview,
      tab,
      rows: store.listOutboxPaged({ session_id: id, limit: 200, offset: 0 }),
    };
  }

  return { session: overview, tab: 'overview' };
}

/** 单回合详情：工具、检索、上下文、证据一次给全（`M012` §6.3）。 */
export function turnDetail({ store, id } = {}) {
  const turn = store.getTurn(id);
  if (!turn) return null;
  return {
    turn: {
      id: turn.id,
      session_id: turn.session_id,
      turn_no: turn.turn_no,
      spoken_text: turn.spoken_text,
      interrupted: turn.interrupted,
      latency_ms: turn.latency_ms,
      verdict: turn.verdict,
      health: turn.health,
      prompt_version: turn.prompt_version,
      pack_hash: turn.pack_hash,
      error_code: turn.error_code,
      trace_id: turn.trace_id,
      usage: turn.usage,
      created_at: turn.created_at,
      committed_at: turn.committed_at,
      retrieval: turn.retrieval,
    },
    tool_calls: store.listToolCalls(id),
    context: store.getContextManifest(id),
    evidence: store.listEvidence(turn.session_id, { limit: 200 }).filter((e) => e.turn_id === id),
  };
}

// ---------------------------------------------------------------- 审计（患者库三源）

export function auditSource({ store, source = 'memory', limit = 25, offset = 0, patient_id = null } = {}) {
  if (source === 'memory') {
    return {
      source,
      rows: store.listAllMemoryAudit({ limit, offset, patient_id }),
      total: store.countAllMemoryAudit({ patient_id }),
    };
  }
  if (source === 'session') {
    const rows = store.listSessionsFiltered({ limit, offset, sort: 'started_at', order: 'desc' }).map((s) => ({
      session_id: s.id,
      patient_id: s.patient_id,
      started_at: s.started_at,
      ended_at: s.ended_at,
      ended_reason: s.ended_reason,
      status: s.status,
      turn_count: s.turn_count,
    }));
    const total = store.countSessionsFiltered({});
    return { source, rows, total };
  }
  if (source === 'outbox') {
    return {
      source,
      rows: store.listOutboxPaged({ limit, offset }),
      total: store.countOutbox({}),
    };
  }
  return null; // kb / admin 由资源层处理
}

/** 「最近动态」：各源取最近 20 条按时间合并，最多 100 条（只展示，不做跨源分页）。 */
export function recentActivity({ store, limit = 20 } = {}) {
  const items = [];
  const push = (rows, map) => {
    for (const r of rows) {
      const it = map(r);
      if (it && Number.isFinite(it.at)) items.push(it);
    }
  };
  push(store.listAllMemoryAudit({ limit, offset: 0 }), (r) => ({
    source: 'memory',
    at: r.at,
    action: r.action,
    actor: r.actor ?? null,
    resource: 'memory_audit',
    resource_id: r.patient_id,
    summary: `记忆 ${r.action}（${(r.memory_ids ?? []).length} 条）`,
  }));
  push(store.listSessionsFiltered({ limit, offset: 0 }).filter((s) => s.ended_at), (s) => ({
    source: 'session',
    at: s.ended_at,
    action: 'session_closed',
    actor: null,
    resource: 'sessions',
    resource_id: s.id,
    summary: `会话结束：${s.ended_reason ?? 'unknown'}`,
  }));
  push(store.listOutboxPaged({ limit, offset: 0 }), (o) => ({
    source: 'outbox',
    at: o.created_at,
    action: `outbox_${o.status}`,
    actor: null,
    resource: 'outbox',
    resource_id: o.id,
    summary: `${o.kind} 第 ${o.attempts} 次，${o.status}`,
  }));
  return items.sort((a, b) => b.at - a.at).slice(0, Math.min(100, limit * 5));
}

export { SESSION_STATUS };
