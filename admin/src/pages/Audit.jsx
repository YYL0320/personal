// 审计（`M012` §11.1）：四源分 tab + 最近动态；`admin_audit` 属 P2，页面如实显示未实现。

import { useState } from 'react';
import { useApi } from '../hooks/useApi.js';
import { ErrorState, JsonBlock, Loading, SectionCard, StatusBadge, Table, Time } from '../components/ui.jsx';

const SOURCES = [
  ['recent', '最近动态'],
  ['memory', '记忆'],
  ['kb', '知识库'],
  ['session', '会话结束'],
  ['outbox', '写失败'],
  ['admin', '后台操作'],
];

function Body({ source }) {
  const { data, loading, error, total, status, note } = useApi(`/audit?source=${source}`);
  if (loading) return <Loading />;
  if (error) {
    return (
      <div>
        <ErrorState code={error.code} message={error.message} requestId={error.body?.request_id} />
        {error.body?.detail?.change ? (
          <div style={{ marginTop: 8 }}>
            <StatusBadge status="not_implemented" hint={`变更单：${error.body.detail.change}`} />
          </div>
        ) : null}
      </div>
    );
  }
  if (status && status !== 'ok') {
    return <StatusBadge status={status} hint={note || ''} />;
  }
  if (source === 'recent') {
    return (
      <>
        {note ? <div style={{ fontSize: 12, color: '#666', marginBottom: 8 }}>{note}</div> : null}
        <Table
          rows={data ?? []}
          rowKey={(r, i) => `${r.source}-${r.resource_id}-${i}`}
          columns={[
            { key: 'at', title: '时间', render: (r) => <Time at={r.at} /> },
            { key: 'source', title: '来源' },
            { key: 'action', title: '动作' },
            { key: 'resource', title: '资源' },
            { key: 'resource_id', title: 'id' },
            { key: 'summary', title: '摘要' },
          ]}
          empty="还没有任何审计记录"
        />
      </>
    );
  }
  if (source === 'memory') {
    return (
      <Table
        rows={data ?? []}
        rowKey={(r) => r.id}
        columns={[
          { key: 'at', title: '时间', render: (r) => <Time at={r.at} /> },
          { key: 'patient_id', title: '患者' },
          { key: 'action', title: 'action' },
          { key: 'memory_ids', title: 'ids', render: (r) => <JsonBlock value={r.memory_ids} max={200} /> },
          { key: 'reason', title: 'reason' },
        ]}
        empty="还没有记忆审计"
      />
    );
  }
  if (source === 'kb') {
    return (
      <Table
        rows={data ?? []}
        rowKey={(r) => r.log_id ?? `${r.doc_id}-${r.at}`}
        columns={[
          { key: 'at', title: '时间', render: (r) => <Time at={r.at} /> },
          { key: 'doc_id', title: 'doc_id' },
          { key: 'doc_version', title: '版本' },
          { key: 'from_status', title: 'from' },
          { key: 'to_status', title: 'to' },
          { key: 'affected', title: 'affected' },
          { key: 'reason', title: 'reason' },
          { key: 'actor', title: 'actor' },
        ]}
        empty="还没有知识库状态变更"
      />
    );
  }
  if (source === 'session') {
    return (
      <Table
        rows={data ?? []}
        rowKey={(r) => r.session_id}
        columns={[
          { key: 'started_at', title: '开始', render: (r) => <Time at={r.started_at} /> },
          { key: 'ended_at', title: '结束', render: (r) => <Time at={r.ended_at} /> },
          { key: 'session_id', title: '会话' },
          { key: 'patient_id', title: '患者' },
          { key: 'status', title: '状态' },
          { key: 'ended_reason', title: '结束原因' },
          { key: 'turn_count', title: '回合' },
        ]}
        empty="还没有会话"
      />
    );
  }
  return (
    <Table
      rows={data ?? []}
      rowKey={(r) => r.id}
      columns={[
        { key: 'created_at', title: '时间', render: (r) => <Time at={r.created_at} /> },
        { key: 'kind', title: 'kind' },
        { key: 'attempts', title: '尝试' },
        { key: 'status', title: '状态' },
        { key: 'last_error', title: '最后错误' },
      ]}
      empty="还没有写失败记录"
    />
  );
}

export default function Audit() {
  const [source, setSource] = useState('recent');
  return (
    <div style={{ padding: 24 }}>
      <h2 style={{ fontSize: 18, margin: '0 0 8px' }}>审计</h2>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 12 }}>
        {SOURCES.map(([id, label]) => (
          <button key={id} type="button" onClick={() => setSource(id)} style={{ fontWeight: source === id ? 700 : 400 }}>
            {label}
          </button>
        ))}
      </div>
      <SectionCard title={SOURCES.find(([id]) => id === source)?.[1] ?? source} status="ok">
        <Body source={source} />
      </SectionCard>
      <div style={{ fontSize: 12, color: '#666' }}>审计只记 id、动作与原因，不记患者原话、材料正文、口令、Cookie 或密钥。</div>
    </div>
  );
}
