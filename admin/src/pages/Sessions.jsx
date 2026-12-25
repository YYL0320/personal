// 会话（`M012` §6.2–§6.5）：列表 + 详情分 tab；患者原话只在「对话」tab 出现。

import { useState } from 'react';
import { useApi } from '../hooks/useApi.js';
import { ErrorState, JsonBlock, KeyValues, Loading, SectionCard, StatusBadge, Table, Time } from '../components/ui.jsx';

const TABS = [
  ['overview', '概况'],
  ['dialog', '对话'],
  ['turns', '回合'],
  ['tools', '工具'],
  ['retrieval', '检索'],
  ['context', '上下文'],
  ['evidence', '证据'],
  ['memory', '记忆'],
  ['outbox', 'outbox'],
];

const STATUSES = ['', 'opening', 'active', 'closing', 'closed', 'aborted'];

const columns = [
  { key: 'id', title: '会话', render: (r) => <b>{r.id}</b> },
  { key: 'patient_id', title: '患者', render: (r) => r.patient_name || r.patient_id },
  { key: 'started_at', title: '开始', render: (r) => <Time at={r.started_at} /> },
  { key: 'ended_at', title: '结束', render: (r) => <Time at={r.ended_at} /> },
  { key: 'status', title: '状态' },
  { key: 'turn_count', title: '回合' },
  { key: 'last_verdict', title: '判决' },
  { key: 'last_error_code', title: '错误', render: (r) => (r.last_error_code ? <span style={{ color: '#cf5c46' }}>{r.last_error_code}</span> : '—') },
  { key: 'ended_reason', title: '结束原因' },
  { key: 'query_privacy', title: '隐私档' },
];

function TabBody({ id, tab }) {
  const { data, loading, error } = useApi(`/sessions/${encodeURIComponent(id)}?tab=${tab}`);
  if (loading) return <Loading />;
  if (error) return <ErrorState code={error.code} message={error.message} requestId={error.body?.request_id} />;
  if (!data) return null;

  if (tab === 'dialog') {
    return (
      <div>
        <div style={{ padding: '8px 10px', background: '#fff5f2', borderLeft: '3px solid #cf5c46', marginBottom: 10, fontSize: 13 }}>
          这是患者原话，仅用于核对；不要复制到外部工具。
        </div>
        <Table
          rows={data.dialog ?? []}
          rowKey={(r) => r.turn_no}
          columns={[
            { key: 'turn_no', title: '回合' },
            { key: 'patient_text', title: '患者原话', render: (r) => <pre style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{r.patient_text ?? '—'}</pre> },
            { key: 'spoken_text', title: '已播文本', render: (r) => <pre style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{r.spoken_text ?? '—'}</pre> },
            { key: 'interrupted', title: '打断', render: (r) => (r.interrupted ? '是' : '') },
            { key: 'verdict', title: '判决' },
          ]}
          empty="没有对话记录"
        />
      </div>
    );
  }

  if (tab === 'overview') {
    return <KeyValues value={data.session} />;
  }

  if (tab === 'memory') {
    return (
      <div>
        <h4 style={{ fontSize: 13, margin: '0 0 6px' }}>本会话画像</h4>
        <JsonBlock value={data.profile ?? []} />
        <h4 style={{ fontSize: 13, margin: '12px 0 6px' }}>事实 / 读数</h4>
        <JsonBlock value={{ facts: data.facts ?? [], readings: data.readings ?? [] }} />
        <h4 style={{ fontSize: 13, margin: '12px 0 6px' }}>情节</h4>
        <JsonBlock value={data.events ?? []} />
        <h4 style={{ fontSize: 13, margin: '12px 0 6px' }}>session_memory</h4>
        <JsonBlock value={data.session_memory ?? null} />
      </div>
    );
  }

  if (tab === 'context') {
    return (
      <Table
        rows={data.rows ?? []}
        rowKey={(r) => r.turn_no}
        columns={[
          { key: 'turn_no', title: '回合' },
          { key: 'prompt_version', title: 'prompt' },
          { key: 'pack_hash', title: 'pack_hash' },
          { key: 'context', title: '上下文清单', render: (r) => <JsonBlock value={r.context} max={600} /> },
        ]}
        empty="没有上下文清单"
      />
    );
  }

  if (tab === 'turns') {
    return (
      <Table
        rows={data.rows ?? []}
        rowKey={(r) => r.id}
        columns={[
          { key: 'turn_no', title: '回合' },
          { key: 'latency_ms', title: '延迟 ms' },
          { key: 'verdict', title: '判决' },
          { key: 'health', title: '健康' },
          { key: 'error_code', title: '错误' },
          { key: 'prompt_version', title: 'prompt' },
          { key: 'pack_hash', title: 'pack_hash' },
          { key: 'created_at', title: '创建', render: (r) => <Time at={r.created_at} /> },
          { key: 'committed_at', title: '提交', render: (r) => <Time at={r.committed_at} /> },
        ]}
        empty="没有回合"
      />
    );
  }

  if (tab === 'tools') {
    return (
      <Table
        rows={data.rows ?? []}
        rowKey={(r, i) => `${r.turn_no}-${r.seq}-${i}`}
        columns={[
          { key: 'turn_no', title: '回合' },
          { key: 'seq', title: 'seq' },
          { key: 'actor', title: 'actor' },
          { key: 'tool', title: '工具' },
          { key: 'code', title: 'code' },
          { key: 'ms', title: 'ms' },
          { key: 'window', title: 'window' },
          { key: 'partial', title: 'partial', render: (r) => (r.partial ? '是' : '') },
          { key: 'cached', title: 'cached', render: (r) => (r.cached ? '是' : '') },
        ]}
        empty="没有工具往返"
      />
    );
  }

  if (tab === 'retrieval') {
    return (
      <Table
        rows={data.rows ?? []}
        rowKey={(r) => r.turn_id}
        columns={[
          { key: 'turn_no', title: '回合' },
          { key: 'verdict', title: '判决' },
          { key: 'index_snapshot', title: '快照' },
          { key: 'result_count', title: '结果数' },
          { key: 'result_ids', title: '结果 id', render: (r) => <JsonBlock value={r.result_ids} max={300} /> },
          { key: 'latency_ms', title: '整回合 ms' },
        ]}
        empty="没有检索轨迹"
      />
    );
  }

  if (tab === 'evidence') {
    return (
      <Table
        rows={data.rows ?? []}
        rowKey={(r) => r.id}
        columns={[
          { key: 'result_id', title: 'result_id' },
          { key: 'verdict', title: '判决' },
          { key: 'index_snapshot', title: '快照' },
          { key: 'at', title: '时间', render: (r) => <Time at={r.at} /> },
        ]}
        empty="没有证据台账"
      />
    );
  }

  if (tab === 'outbox') {
    return (
      <Table
        rows={data.rows ?? []}
        rowKey={(r) => r.id}
        columns={[
          { key: 'kind', title: 'kind' },
          { key: 'attempts', title: '尝试' },
          { key: 'status', title: '状态' },
          { key: 'last_error', title: '最后错误' },
          { key: 'created_at', title: '创建', render: (r) => <Time at={r.created_at} /> },
        ]}
        empty="没有 outbox 记录"
      />
    );
  }

  return <JsonBlock value={data} />;
}

function SessionDetail({ id }) {
  const [tab, setTab] = useState('overview');
  const { data } = useApi(`/sessions/${encodeURIComponent(id)}?tab=overview`);
  return (
    <SectionCard title={`会话详情 · ${id}`} status="ok" hint={data?.session?.status ?? ''}>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 12 }}>
        {TABS.map(([id2, label]) => (
          <button key={id2} type="button" onClick={() => setTab(id2)} style={{ fontWeight: tab === id2 ? 700 : 400 }}>
            {label}
          </button>
        ))}
      </div>
      <TabBody id={id} tab={tab} />
      <div style={{ marginTop: 10 }}>
        <StatusBadge status="not_implemented" hint="回放需 HARNESS_DEV=1 + 本机（admin-console-p2）" />
      </div>
    </SectionCard>
  );
}

export default function Sessions() {
  const [status, setStatus] = useState('');
  const [sel, setSel] = useState(null);
  const { data, loading, error, total, reload } = useApi(`/sessions?per_page=50${status ? `&status=${status}` : ''}`);
  return (
    <div style={{ padding: 24 }}>
      <h2 style={{ fontSize: 18, margin: '0 0 8px' }}>会话</h2>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 12 }}>
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {s || '全部状态'}
            </option>
          ))}
        </select>
        <button type="button" onClick={reload}>
          刷新
        </button>
        <span style={{ fontSize: 12, color: '#666' }}>共 {total ?? '—'} 个会话（列表不含患者原话）</span>
      </div>
      {loading ? (
        <Loading />
      ) : error ? (
        <ErrorState code={error.code} message={error.message} requestId={error.body?.request_id} />
      ) : (
        <>
          <Table columns={columns} rows={data ?? []} onRowClick={(r) => setSel(r.id)} empty="还没有会话" />
          {sel ? <SessionDetail id={sel} /> : null}
        </>
      )}
    </div>
  );
}
