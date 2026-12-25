// 人格系统（`M012` §10）：设计态 / 实现态矩阵；不展示设计数值，不造素材与状态值。

import { useApi } from '../hooks/useApi.js';
import { ErrorState, KeyValues, Loading, SectionCard, StatusBadge, Table } from '../components/ui.jsx';

export default function Persona() {
  const { data, loading, error } = useApi('/persona');
  return (
    <div style={{ padding: 24 }}>
      <h2 style={{ fontSize: 18, margin: '0 0 8px' }}>人格</h2>
      {loading ? (
        <Loading />
      ) : error ? (
        <ErrorState code={error.code} message={error.message} requestId={error.body?.request_id} />
      ) : data ? (
        <>
          <SectionCard title="设计态 / 实现态矩阵" status="ok" hint={data.note}>
            <Table
              rows={data.rows ?? []}
              rowKey={(r) => r.block}
              columns={[
                { key: 'block', title: '块' },
                { key: 'design', title: '设计依据' },
                { key: 'code', title: '当前代码' },
                { key: 'status', title: '状态', render: (r) => <StatusBadge status={r.status} /> },
                { key: 'change', title: '变更单/相关' },
                { key: 'evidence', title: '证据' },
              ]}
              empty="没有可展示的块"
            />
          </SectionCard>

          <SectionCard title="当前人设快照（只读）" status={data.persona ? 'ok' : 'warn'}>
            {data.config_error ? <div style={{ color: '#cf5c46', marginBottom: 8 }}>{data.config_error}</div> : null}
            <KeyValues value={data.persona} />
          </SectionCard>

          <div style={{ marginTop: 10 }}>
            <StatusBadge status="not_implemented" hint="素材池生成 / 状态值与编排图只读占位（admin-console-p3）" />
          </div>
        </>
      ) : null}
    </div>
  );
}
