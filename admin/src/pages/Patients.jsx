// 患者（`M012` §6.1）：列表 + 详情（概况 / 病种 / 画像 / 读数 / 事实 / 记忆 / 会话 / 未闭环）。
// 第一版只读：不改画像、不确认待确认项（Q5）。

import { useState } from 'react';
import { useApi } from '../hooks/useApi.js';
import { ErrorState, KeyValues, Loading, SectionCard, StatusBadge, Table, Time } from '../components/ui.jsx';

const COLUMNS = [
  { key: 'id', title: '患者', render: (r) => <b>{r.id}</b> },
  { key: 'name', title: '称呼', render: (r) => r.name || '—' },
  { key: 'birth_year', title: '出生年' },
  {
    key: 'conditions',
    title: '病种',
    render: (r) =>
      r.conditions?.length
        ? r.conditions.map((c) => `${c.display}${c.is_primary ? '（主）' : ''}`).join('、')
        : '—',
  },
  { key: 'last_session_at', title: '最近会话', render: (r) => <Time at={r.last_session_at} /> },
  { key: 'talked_count', title: '聊过次数' },
  { key: 'pending_confirm', title: '待确认' },
  { key: 'open_loops', title: '未闭环' },
];

function PatientDetail({ id }) {
  const { data, loading, error } = useApi(`/patients/${encodeURIComponent(id)}`);
  if (loading) return <Loading />;
  if (error) return <ErrorState code={error.code} message={error.message} requestId={error.body?.request_id} />;
  if (!data) return null;
  const byLayer = (data.profile ?? []).reduce((acc, p) => {
    (acc[p.layer] = acc[p.layer] || []).push(p);
    return acc;
  }, {});
  return (
    <div style={{ marginTop: 16 }}>
      <SectionCard title={`概况 · ${data.patient.id}`} status="ok">
        <KeyValues
          value={{
            称呼: data.patient.name || null,
            出生年: data.patient.birth_year,
            建档时间: new Date(data.patient.created_at).toISOString(),
            紧急联系人: data.patient.emergency_contact,
            聊过次数: data.stats?.sessions,
            第一次: data.stats?.first_at ? new Date(data.stats.first_at).toISOString() : null,
            上次: data.stats?.last_at ? new Date(data.stats.last_at).toISOString() : null,
            待确认: data.counts?.profile_pending,
            未闭环: data.counts?.open_loops,
          }}
        />
      </SectionCard>

      <SectionCard title="病种" status={data.conditions?.length ? 'ok' : 'empty'}>
        <Table
          rows={data.conditions}
          rowKey={(r) => r.condition_code}
          columns={[
            { key: 'condition_code', title: '病种码' },
            { key: 'display', title: '显示名' },
            { key: 'is_primary', title: '主病种', render: (r) => (r.is_primary ? '是' : '') },
            { key: 'since', title: '起始' },
            { key: 'cadence', title: '随访节奏' },
          ]}
          empty="还没有病种记录"
        />
      </SectionCard>

      {['L0', 'L1', 'L2'].map((layer) => (
        <SectionCard key={layer} title={`画像 ${layer}`} status={byLayer[layer]?.length ? 'ok' : 'empty'}>
          <Table
            rows={byLayer[layer] ?? []}
            columns={[
              { key: 'key', title: 'key' },
              { key: 'value', title: 'value', render: (r) => r.value ?? '（未回读）' },
              { key: 'confidence', title: '置信度' },
              { key: 'status', title: '状态' },
              { key: 'source_type', title: '来源' },
              { key: 'updated_at', title: '更新时间', render: (r) => <Time at={r.updated_at} /> },
            ]}
            empty={`${layer} 还没有条目`}
          />
        </SectionCard>
      ))}

      <SectionCard title="读数" status={data.readings?.length ? 'ok' : 'empty'}>
        <Table
          rows={data.readings}
          columns={[
            { key: 'measured_at', title: '测量时间', render: (r) => <Time at={r.measured_at} /> },
            { key: 'systolic', title: '收缩压' },
            { key: 'diastolic', title: '舒张压' },
            { key: 'pulse', title: '脉搏' },
            { key: 'confirmed', title: '已确认', render: (r) => (r.confirmed ? '是' : '否') },
            { key: 'source_session_id', title: '来源会话' },
          ]}
          empty="还没有读数"
        />
      </SectionCard>

      <SectionCard title="事实" status={data.facts?.length ? 'ok' : 'empty'}>
        <Table
          rows={data.facts}
          columns={[
            { key: 'kind', title: 'kind' },
            { key: 'text', title: 'text' },
            { key: 'valid_from', title: '有效起', render: (r) => <Time at={r.valid_from} /> },
            { key: 'valid_to', title: '有效止', render: (r) => <Time at={r.valid_to} /> },
            { key: 'source_session_id', title: '来源会话' },
          ]}
          empty="还没有事实"
        />
      </SectionCard>

      <SectionCard title="记忆" status={data.memory?.memory?.length || data.memory?.events?.length ? 'ok' : 'empty'}>
        <KeyValues value={data.memory?.counts} />
        <h4 style={{ margin: '12px 0 6px', fontSize: 13 }}>长期记忆</h4>
        <Table
          rows={data.memory?.memory ?? []}
          columns={[
            { key: 'kind', title: 'kind' },
            { key: 'key', title: 'key' },
            { key: 'value_text', title: '值', render: (r) => r.value_text ?? '—' },
            { key: 'status', title: '状态' },
            { key: 'decay_at', title: '沉底时间', render: (r) => <Time at={r.decay_at} /> },
          ]}
          empty="还没有长期记忆"
        />
        <h4 style={{ margin: '12px 0 6px', fontSize: 13 }}>情节</h4>
        <Table
          rows={data.memory?.events ?? []}
          columns={[
            { key: 'event_type', title: '类型' },
            { key: 'title', title: '标题' },
            { key: 'occurred_at', title: '发生时间', render: (r) => <Time at={r.occurred_at} /> },
          ]}
          empty="还没有情节"
        />
      </SectionCard>

      <SectionCard title="会话" status={data.sessions?.rows?.length ? 'ok' : 'empty'} hint={`共 ${data.sessions?.total ?? 0} 个`}>
        <Table
          rows={data.sessions?.rows ?? []}
          columns={[
            { key: 'id', title: '会话' },
            { key: 'started_at', title: '开始', render: (r) => <Time at={r.started_at} /> },
            { key: 'status', title: '状态' },
            { key: 'turn_count', title: '回合' },
            { key: 'ended_reason', title: '结束原因' },
          ]}
          empty="还没有会话"
        />
      </SectionCard>

      <SectionCard title="未闭环" status={data.open_loops?.length ? 'warn' : 'empty'}>
        <Table
          rows={data.open_loops ?? []}
          columns={[
            { key: 'key', title: 'key' },
            { key: 'value_text', title: '内容' },
            { key: 'valid_from', title: '提出时间', render: (r) => <Time at={r.valid_from} /> },
          ]}
          empty="没有未闭环项"
        />
      </SectionCard>
    </div>
  );
}

export default function Patients() {
  const [q, setQ] = useState('');
  const [input, setInput] = useState('');
  const [sel, setSel] = useState(null);
  const { data, loading, error, total, reload } = useApi(`/patients?per_page=50${q ? `&q=${encodeURIComponent(q)}` : ''}`);
  return (
    <div style={{ padding: 24 }}>
      <h2 style={{ fontSize: 18, margin: '0 0 8px' }}>患者</h2>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 12 }}>
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="患者 id / 称呼"
          style={{ padding: '4px 8px' }}
        />
        <button type="button" onClick={() => setQ(input.trim())}>
          查询
        </button>
        <button type="button" onClick={reload}>
          刷新
        </button>
        <span style={{ fontSize: 12, color: '#666' }}>共 {total ?? '—'} 位患者（只读）</span>
      </div>
      {loading ? (
        <Loading />
      ) : error ? (
        <ErrorState code={error.code} message={error.message} requestId={error.body?.request_id} />
      ) : (
        <>
          <Table columns={COLUMNS} rows={data ?? []} onRowClick={(r) => setSel(r.id)} empty="患者库还没有患者" />
          <div style={{ marginTop: 8 }}>
            <StatusBadge status="not_implemented" hint="确认待确认项 / 更正画像归对话门控（Q5）" />
          </div>
          {sel ? <PatientDetail id={sel} /> : null}
        </>
      )}
    </div>
  );
}
