// 记忆治理（`M012` §7）：复用 `memoryView`；删除属 P2，按钮置灰。

import { useState } from 'react';
import { useApi } from '../hooks/useApi.js';
import { ErrorState, JsonBlock, KeyValues, Loading, SectionCard, StatusBadge, Table, Time } from '../components/ui.jsx';

function Blocks({ view }) {
  const byLayer = (view.profile ?? []).reduce((acc, p) => {
    (acc[p.layer] = acc[p.layer] || []).push(p);
    return acc;
  }, {});
  return (
    <div>
      <SectionCard title="画像（L0 / L1 / L2）" status={view.profile?.length ? 'ok' : 'empty'}>
        {['L0', 'L1', 'L2'].map((layer) => (
          <div key={layer} style={{ marginBottom: 10 }}>
            <h4 style={{ fontSize: 13, margin: '0 0 4px' }}>{layer}</h4>
            <Table
              rows={byLayer[layer] ?? []}
              rowKey={(r) => r.id}
              columns={[
                { key: 'key', title: 'key' },
                { key: 'value', title: 'value', render: (r) => r.value ?? '（未回读）' },
                { key: 'confidence', title: '置信度' },
                { key: 'status', title: '状态' },
                { key: 'valid_to', title: '失效', render: (r) => <Time at={r.valid_to} /> },
                { key: 'supersedes_id', title: '取代' },
              ]}
              empty="没有条目"
            />
          </div>
        ))}
      </SectionCard>

      <SectionCard title="长期记忆" status={view.memory?.length ? 'ok' : 'empty'}>
        <Table
          rows={view.memory ?? []}
          rowKey={(r) => r.id}
          columns={[
            { key: 'kind', title: 'kind' },
            { key: 'key', title: 'key' },
            { key: 'value_text', title: '值' },
            { key: 'status', title: '状态' },
            { key: 'half_life_days', title: '半衰期' },
            { key: 'decay_at', title: '沉底', render: (r) => <Time at={r.decay_at} /> },
            { key: 'valid_from', title: '起', render: (r) => <Time at={r.valid_from} /> },
          ]}
          empty="没有长期记忆"
        />
      </SectionCard>

      <SectionCard title="情节" status={view.events?.length ? 'ok' : 'empty'}>
        <Table
          rows={view.events ?? []}
          rowKey={(r) => r.id}
          columns={[
            { key: 'event_type', title: '类型' },
            { key: 'title', title: '标题' },
            { key: 'occurred_at', title: '发生', render: (r) => <Time at={r.occurred_at} /> },
            { key: 'decay_at', title: '预计归档', render: (r) => <Time at={r.decay_at} /> },
          ]}
          empty="没有情节"
        />
      </SectionCard>

      <SectionCard title="删除审计" status={view.audit?.length ? 'ok' : 'empty'}>
        <Table
          rows={view.audit ?? []}
          rowKey={(r) => r.id}
          columns={[
            { key: 'at', title: '时间', render: (r) => <Time at={r.at} /> },
            { key: 'action', title: 'action' },
            { key: 'memory_ids', title: 'ids', render: (r) => <JsonBlock value={r.memory_ids} max={200} /> },
            { key: 'reason', title: 'reason' },
          ]}
          empty="没有删除审计"
        />
      </SectionCard>
    </div>
  );
}

export default function Memory() {
  const [input, setInput] = useState('p_default');
  const [id, setId] = useState('p_default');
  const [history, setHistory] = useState(false);
  const path = id ? `/memory?patient_id=${encodeURIComponent(id)}${history ? '&history=true' : ''}` : null;
  const { data, loading, error, reload } = useApi(path);

  return (
    <div style={{ padding: 24 }}>
      <h2 style={{ fontSize: 18, margin: '0 0 8px' }}>记忆</h2>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 12 }}>
        <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="患者 id" style={{ padding: '4px 8px' }} />
        <button type="button" onClick={() => setId(input.trim())}>
          加载
        </button>
        <label style={{ fontSize: 13 }}>
          <input type="checkbox" checked={history} onChange={(e) => setHistory(e.target.checked)} /> 含历史（superseded / deleted）
        </label>
        <button type="button" onClick={reload}>
          刷新
        </button>
        <StatusBadge status="not_implemented" hint="删除归 admin-console-p2" />
      </div>
      {!id ? (
        <Loading text="先选一个患者" />
      ) : loading ? (
        <Loading />
      ) : error ? (
        <ErrorState code={error.code} message={error.message} requestId={error.body?.request_id} />
      ) : data ? (
        <>
          <KeyValues value={data.counts} />
          <Blocks view={data} />
        </>
      ) : null}
    </div>
  );
}
