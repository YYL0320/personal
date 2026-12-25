// 仪表盘（`M012` §5）：六张卡各自请求，一张失败不拖垮整页；每张卡带口径与来源。

import { useState } from 'react';
import { useApi } from '../hooks/useApi.js';
import { ErrorState, KeyValues, Loading, SectionCard, StatusBadge } from '../components/ui.jsx';

const CARDS = [
  ['sessions', '对话量'],
  ['latency', '延迟与失败'],
  ['retrieval', '检索质量'],
  ['memory', '记忆'],
  ['library', '资料'],
  ['issues', '异常与待办'],
];

const WINDOWS = [
  ['24h', '24 小时'],
  ['7d', '7 天'],
  ['30d', '30 天'],
];

function Card({ card, label, win }) {
  const { data, loading, error, reload } = useApi(`/dashboard?card=${card}&window=${win}`);
  return (
    <SectionCard title={label} status={data?.status ?? (error ? 'error' : 'unknown')} hint={data?.window_label ?? ''}>
      {loading ? (
        <Loading />
      ) : error ? (
        <ErrorState code={error.code} message={error.message} requestId={error.body?.request_id} />
      ) : data ? (
        <>
          <KeyValues value={data.data} />
          {data.note ? <div style={{ marginTop: 10, color: '#8a5a00', fontSize: 13 }}>{data.note}</div> : null}
          <div style={{ marginTop: 10, color: '#666', fontSize: 12 }}>
            口径：{data.denominator ?? '—'} · 来源：{(data.sources ?? []).join(' / ') || '—'}
          </div>
        </>
      ) : null}
      <div style={{ marginTop: 8 }}>
        <button type="button" onClick={reload}>
          刷新
        </button>
      </div>
    </SectionCard>
  );
}

export default function Dashboard() {
  const [win, setWin] = useState('7d');
  const { data, error } = useApi('/health');
  return (
    <div style={{ padding: 24 }}>
      <h2 style={{ fontSize: 18, margin: '0 0 8px' }}>仪表盘</h2>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 16 }}>
        {WINDOWS.map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setWin(id)}
            style={{ fontWeight: win === id ? 700 : 400, borderColor: win === id ? '#237a62' : undefined }}
          >
            {label}
          </button>
        ))}
        {error ? null : data?.summary ? (
          <span style={{ fontSize: 12, color: '#666' }}>
            健康：{Object.entries(data.summary)
              .map(([k, v]) => `${k} ${v}`)
              .join(' · ')}
          </span>
        ) : null}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 16 }}>
        {CARDS.map(([card, label]) => (
          <Card key={card} card={card} label={label} win={win} />
        ))}
      </div>
      <div style={{ marginTop: 8 }}>
        <StatusBadge status="not_implemented" hint="评测触发 / 导出 / 恢复属 P4" />
      </div>
    </div>
  );
}
