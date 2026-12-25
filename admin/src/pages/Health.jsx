// 健康状况（`M012` §11.3）：九张卡，逐项给证据；拿不到就是 unknown。

import { useApi } from '../hooks/useApi.js';
import { ErrorState, Loading, SectionCard, StatusBadge } from '../components/ui.jsx';

export default function Health() {
  const { data, loading, error, reload } = useApi('/health');
  return (
    <div style={{ padding: 24 }}>
      <h2 style={{ fontSize: 18, margin: '0 0 8px' }}>健康状况</h2>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 12 }}>
        <button type="button" onClick={reload}>
          刷新
        </button>
        {data?.summary ? (
          <span style={{ fontSize: 12, color: '#666' }}>
            {Object.entries(data.summary)
              .map(([k, v]) => `${k} ${v}`)
              .join(' · ')}
          </span>
        ) : null}
      </div>
      {loading ? (
        <Loading />
      ) : error ? (
        <ErrorState code={error.code} message={error.message} requestId={error.body?.request_id} />
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 16 }}>
          {(data?.cards ?? []).map((c) => (
            <SectionCard key={c.id} title={c.title} status={c.status}>
              <div style={{ fontSize: 13, lineHeight: 1.7, wordBreak: 'break-all' }}>{c.evidence || '—'}</div>
              {c.fix ? <div style={{ marginTop: 8, fontSize: 12, color: '#8a5a00' }}>修复入口：{c.fix}</div> : null}
            </SectionCard>
          ))}
        </div>
      )}
      <div style={{ marginTop: 10 }}>
        <StatusBadge status="not_implemented" hint="一键修复 / 自动重试不在第一版" />
      </div>
    </div>
  );
}
