// 设置（`M012` §11.5 / §12）：账号 / 开关 / 版本 / 数据，全部只读。
// 不提供 env 与 config 编辑：改开关必须改 .env 并重启。

import { useApi } from '../hooks/useApi.js';
import { ErrorState, KeyValues, Loading, SectionCard, StatusBadge, Table, Time } from '../components/ui.jsx';

export default function Settings() {
  const { data, loading, error, reload } = useApi('/settings');
  return (
    <div style={{ padding: 24 }}>
      <h2 style={{ fontSize: 18, margin: '0 0 8px' }}>设置</h2>
      <div style={{ marginBottom: 12 }}>
        <button type="button" onClick={reload}>
          刷新
        </button>
      </div>
      {loading ? (
        <Loading />
      ) : error ? (
        <ErrorState code={error.code} message={error.message} requestId={error.body?.request_id} />
      ) : data ? (
        <>
          <SectionCard title="账号" status={data.account?.configured ? 'ok' : 'warn'}>
            <KeyValues
              value={{
                user: data.account?.user,
                configured: data.account?.configured,
                ttl_ms: data.account?.ttl_ms,
                sessions: data.account?.sessions,
                last_login: data.account?.last_login,
                last_login_note: data.account?.last_login_note,
              }}
            />
          </SectionCard>

          <SectionCard title="运行开关（只读）" status="ok" hint="改完需重启">
            <Table
              rows={data.switches ?? []}
              rowKey={(r) => r.key}
              columns={[
                { key: 'key', title: '变量' },
                { key: 'value', title: '当前值', render: (r) => (r.value == null ? <span style={{ color: '#999' }}>未设置</span> : String(r.value)) },
                { key: 'set', title: '来源', render: (r) => (r.set ? 'env / .env' : '默认') },
              ]}
              empty="没有可展示的开关"
            />
          </SectionCard>

          <SectionCard title="版本" status={data.versions?.config ? 'ok' : 'warn'}>
            {data.versions?.config_error ? (
              <div style={{ color: '#cf5c46', marginBottom: 8 }}>{data.versions.config_error}</div>
            ) : null}
            <KeyValues value={data.versions} />
          </SectionCard>

          <SectionCard title="数据" status="ok">
            <KeyValues
              value={{
                patient: data.data?.patient,
                kb: data.data?.kb,
                sources_count: data.data?.sources_count,
                data_dir: data.data?.data_dir,
              }}
            />
            <h4 style={{ fontSize: 13, margin: '12px 0 6px' }}>迁移前快照（只列，不恢复）</h4>
            <Table
              rows={data.data?.snapshots ?? []}
              rowKey={(r) => r.file}
              columns={[
                { key: 'file', title: '文件' },
                { key: 'bytes', title: '字节' },
                { key: 'mtime', title: '时间', render: (r) => <Time at={r.mtime} /> },
              ]}
              empty="没有快照"
            />
          </SectionCard>

          <div style={{ fontSize: 12, color: '#666' }}>{data.note}</div>
          <div style={{ marginTop: 8 }}>
            <StatusBadge status="not_implemented" hint="env / config 编辑与保留期策略不在第一版" />
          </div>
        </>
      ) : null}
    </div>
  );
}
