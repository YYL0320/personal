// 资料中心（`M012` §8）：一个一级页面七个 tab；每个 tab 独立状态，不互相拖累。
// 写动作（上传 / 摄入 / 续跑 / 退役 / 取代 / 隔离 / 确认）在 P2 / P3，按钮置灰并写明变更单。

import { useState } from 'react';
import { apiClient } from '../apiClient.js';
import { useApi } from '../hooks/useApi.js';
import { ErrorState, JsonBlock, KeyValues, Loading, SectionCard, StatusBadge, Table, Time } from '../components/ui.jsx';

const TABS = [
  ['docs', '文档'],
  ['sources', '来源'],
  ['versions', '版本与索引代'],
  ['jobs', '摄入作业'],
  ['traces', '检索轨迹'],
  ['citations', '引用记录'],
  ['debug', '检索调试'],
];

const TabState = ({ status, note }) =>
  status && status !== 'ok' ? (
    <div style={{ marginBottom: 10 }}>
      <StatusBadge status={status} hint={note || ''} />
    </div>
  ) : note ? (
    <div style={{ marginBottom: 10, fontSize: 12, color: '#8a5a00' }}>{note}</div>
  ) : null;

function DocChunks({ id, version }) {
  const { data, loading, error } = useApi(`/library/docs/${encodeURIComponent(id)}/chunks?version=${version}&per_page=50`);
  if (loading) return <Loading />;
  if (error) return <ErrorState code={error.code} message={error.message} />;
  return (
    <Table
      rows={data ?? []}
      rowKey={(r) => r.chunk_id}
      columns={[
        { key: 'chunk_id', title: 'chunk_id' },
        { key: 'seq', title: 'seq' },
        { key: 'status', title: '状态' },
        { key: 'chars', title: '字数' },
        { key: 'text_hash', title: 'text_hash' },
      ]}
      empty="没有块"
    />
  );
}

function DocDetail({ id }) {
  const [showChunks, setShowChunks] = useState(false);
  const { data, loading, error } = useApi(`/library/docs/${encodeURIComponent(id)}`);
  if (loading) return <Loading />;
  if (error) return <ErrorState code={error.code} message={error.message} requestId={error.body?.request_id} />;
  if (!data) return null;
  return (
    <SectionCard title={`文档详情 · ${data.doc_id} v${data.doc_version}`} status="ok" hint={data.status}>
      <KeyValues
        value={{
          title: data.title,
          status: data.status,
          tier: data.tier,
          authority: data.authority,
          origin: data.origin,
          conditions: data.conditions,
          sha256: data.sha256_original,
          content_hash: data.content_hash,
          source_path: data.source_path,
          counts: data.counts,
          resumable: data.resumable,
          failed_stage: data.failed_stage,
          failed_reason: data.failed_reason,
        }}
      />
      <h4 style={{ fontSize: 13, margin: '12px 0 6px' }}>状态时间线</h4>
      <Table
        rows={data.status_log ?? []}
        rowKey={(r) => r.log_id ?? `${r.at}-${r.to_status}`}
        columns={[
          { key: 'at', title: '时间', render: (r) => <Time at={r.at} /> },
          { key: 'from_status', title: 'from' },
          { key: 'to_status', title: 'to' },
          { key: 'affected', title: 'affected' },
          { key: 'reason', title: 'reason' },
          { key: 'actor', title: 'actor' },
        ]}
        empty="没有状态变更"
      />
      <div style={{ marginTop: 10 }}>
        <button type="button" onClick={() => setShowChunks((v) => !v)}>
          {showChunks ? '收起块' : '查看块'}
        </button>
      </div>
      {showChunks ? <DocChunks id={data.doc_id} version={data.doc_version} /> : null}
      {data.report ? (
        <>
          <h4 style={{ fontSize: 13, margin: '12px 0 6px' }}>摄入报告</h4>
          <JsonBlock value={data.report} max={1500} />
        </>
      ) : null}
    </SectionCard>
  );
}

function DocsTab() {
  const [status, setStatus] = useState('');
  const [sel, setSel] = useState(null);
  const { data, loading, error, total, status: tabStatus, note } = useApi(
    `/library/docs?per_page=50${status ? `&status=${status}` : ''}`
  );
  return (
    <div>
      <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          {['', 'received', 'normalized', 'chunked', 'indexed', 'published', 'superseded', 'retired', 'failed'].map((s) => (
            <option key={s} value={s}>
              {s || '全部状态'}
            </option>
          ))}
        </select>
        <span style={{ fontSize: 12, color: '#666' }}>共 {total ?? '—'} 个文档版本</span>
      </div>
      <TabState status={tabStatus} note={note} />
      {loading ? (
        <Loading />
      ) : error ? (
        <ErrorState code={error.code} message={error.message} requestId={error.body?.request_id} />
      ) : (
        <>
          <Table
            rows={data ?? []}
            rowKey={(r) => `${r.doc_id}@${r.doc_version}`}
            onRowClick={(r) => setSel(r.doc_id)}
            columns={[
              { key: 'doc_id', title: 'doc_id' },
              { key: 'doc_version', title: '版本' },
              { key: 'title', title: '标题' },
              { key: 'status', title: '状态' },
              { key: 'tier', title: 'tier' },
              { key: 'authority', title: 'authority' },
              { key: 'conditions', title: '病种', render: (r) => (r.conditions ?? []).join('、') || '—' },
              { key: 'sections', title: '节' },
              { key: 'chunks', title: '块' },
              { key: 'registered_at', title: '登记', render: (r) => <Time at={r.registered_at} /> },
            ]}
            empty="知识库还没有文档"
          />
          {sel ? <DocDetail id={sel} /> : null}
        </>
      )}
    </div>
  );
}

function SourcesTab() {
  const { data, loading, error, total, status: tabStatus, note, raw, reload } = useApi('/library/sources');
  const [verify, setVerify] = useState(null);
  const [verifying, setVerifying] = useState(false);
  const doVerify = async (file) => {
    setVerifying(true);
    try {
      const body = await apiClient.request('/library/sources/verify', { method: 'POST', body: { file } });
      setVerify(body?.data ?? null);
    } catch (e) {
      setVerify({ error: e.message });
    } finally {
      setVerifying(false);
    }
  };
  return (
    <div>
      <TabState status={tabStatus} note={note} />
      {raw?.readiness ? (
        <div style={{ fontSize: 12, color: '#666', marginBottom: 8 }}>
          就绪：本地原件 {raw.readiness.local_file} · URL {raw.readiness.url} · anysearch {raw.readiness.anysearch}
        </div>
      ) : null}
      {loading ? (
        <Loading />
      ) : error ? (
        <ErrorState code={error.code} message={error.message} requestId={error.body?.request_id} />
      ) : (
        <>
          <Table
            rows={data ?? []}
            rowKey={(r) => `${r.kind}-${r.id}`}
            columns={[
              { key: 'kind', title: 'kind' },
              { key: 'id', title: '来源 id' },
              { key: 'title', title: '标题' },
              { key: 'source', title: '来源' },
              { key: 'fetched_at', title: '抓取日期' },
              { key: 'credibility', title: '可信度' },
              { key: 'status', title: '状态' },
              { key: 'doc_id', title: 'doc_id' },
              {
                key: 'actions',
                title: '动作',
                render: (r) =>
                  r.kind === 'local_file' ? (
                    <button type="button" disabled={verifying} onClick={() => doVerify(r.id)}>
                      校验 sha256
                    </button>
                  ) : (
                    <StatusBadge status="not_implemented" hint="确认 / 拒绝归 P3" />
                  ),
              },
            ]}
            empty="还没有登记任何来源"
          />
          <div style={{ fontSize: 12, color: '#666', marginTop: 6 }}>共 {total ?? '—'} 条来源</div>
          {verify ? (
            <SectionCard title="校验结果" status={verify.error ? 'error' : verify.match === false ? 'warn' : 'ok'}>
              <KeyValues value={verify} />
            </SectionCard>
          ) : null}
          <div style={{ marginTop: 8 }}>
            <button type="button" onClick={reload}>
              刷新
            </button>{' '}
            <StatusBadge status="not_implemented" hint="上传 / 摄入 / 预检归 admin-console-p2" />
          </div>
        </>
      )}
    </div>
  );
}

function VersionsTab() {
  const { data, loading, error, status: tabStatus, note } = useApi('/library/versions');
  if (loading) return <Loading />;
  if (error) return <ErrorState code={error.code} message={error.message} />;
  if (!data) return null;
  return (
    <div>
      <TabState status={tabStatus} note={note} />
      <SectionCard title="当前代" status={data.current ? 'ok' : 'not_ready'}>
        <KeyValues value={data.current} />
      </SectionCard>
      <SectionCard title="历史代" status={data.history?.length ? 'ok' : 'empty'}>
        <Table
          rows={data.history ?? []}
          rowKey={(r) => r.snapshot}
          columns={[
            { key: 'snapshot', title: 'index_snapshot' },
            { key: 'current', title: '当前', render: (r) => (r.current ? '是' : '') },
            { key: 'turns', title: '回合数' },
            { key: 'citations', title: '引用数' },
            { key: 'first_at', title: '首次', render: (r) => <Time at={r.first_at} /> },
            { key: 'last_at', title: '最近', render: (r) => <Time at={r.last_at} /> },
          ]}
          empty="还没有回合或证据记录"
        />
      </SectionCard>
      <SectionCard title="文档版本链" status={data.docs?.length ? 'ok' : 'empty'}>
        <Table
          rows={data.docs ?? []}
          rowKey={(r) => `${r.doc_id}@${r.doc_version}`}
          columns={[
            { key: 'doc_id', title: 'doc_id' },
            { key: 'doc_version', title: '版本' },
            { key: 'status', title: '状态' },
            { key: 'sha256', title: 'sha256' },
            { key: 'registered_at', title: '登记', render: (r) => <Time at={r.registered_at} /> },
          ]}
          empty="没有文档"
        />
      </SectionCard>
    </div>
  );
}

function JobsTab() {
  const [only, setOnly] = useState('active');
  const { data, loading, error, total, status: tabStatus, note } = useApi(`/library/ingest-jobs?only=${only}`);
  return (
    <div>
      <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
        {[
          ['active', '进行中'],
          ['failed', '失败'],
          ['resumable', '可续跑'],
          ['all', '全部'],
        ].map(([id, label]) => (
          <button key={id} type="button" onClick={() => setOnly(id)} style={{ fontWeight: only === id ? 700 : 400 }}>
            {label}
          </button>
        ))}
        <span style={{ fontSize: 12, color: '#666' }}>共 {total ?? '—'} 个作业（documents.status + status_log 的投影）</span>
      </div>
      <TabState status={tabStatus} note={note} />
      {loading ? (
        <Loading />
      ) : error ? (
        <ErrorState code={error.code} message={error.message} />
      ) : (
        <Table
          rows={data ?? []}
          rowKey={(r) => r.job_id}
          columns={[
            { key: 'job_id', title: '作业' },
            { key: 'title', title: '材料' },
            { key: 'status', title: '阶段' },
            { key: 'failed_stage', title: '失败段' },
            { key: 'resumable', title: '可续跑', render: (r) => (r.resumable ? '是' : '') },
            { key: 'updated_at', title: '最近变更', render: (r) => <Time at={r.updated_at} /> },
          ]}
          empty="当前筛选下没有作业"
        />
      )}
    </div>
  );
}

function TracesTab() {
  const { data, loading, error, total, status: tabStatus, note } = useApi('/library/traces?per_page=50');
  return (
    <div>
      <TabState status={tabStatus} note={note} />
      {loading ? (
        <Loading />
      ) : error ? (
        <ErrorState code={error.code} message={error.message} />
      ) : (
        <>
          <Table
            rows={data ?? []}
            rowKey={(r) => r.turn_id}
            columns={[
              { key: 'at', title: '时间', render: (r) => <Time at={r.at} /> },
              { key: 'session_id', title: '会话' },
              { key: 'patient_id', title: '患者' },
              { key: 'turn_no', title: '回合' },
              { key: 'verdict', title: '判决' },
              { key: 'index_snapshot', title: '快照' },
              { key: 'result_count', title: '结果数' },
              { key: 'latency_ms', title: '整回合 ms' },
            ]}
            empty="还没有带检索的回合"
          />
          <div style={{ fontSize: 12, color: '#666', marginTop: 6 }}>共 {total ?? '—'} 条（回合级摘要，查询原文未持久化）</div>
        </>
      )}
    </div>
  );
}

function CitationsTab() {
  const { data, loading, error, total, status: tabStatus, note } = useApi('/library/citations?per_page=50');
  return (
    <div>
      <TabState status={tabStatus} note={note} />
      {loading ? (
        <Loading />
      ) : error ? (
        <ErrorState code={error.code} message={error.message} />
      ) : (
        <>
          <Table
            rows={data ?? []}
            rowKey={(r) => r.id}
            columns={[
              { key: 'at', title: '时间', render: (r) => <Time at={r.at} /> },
              { key: 'session_id', title: '会话' },
              { key: 'turn_no', title: '回合' },
              { key: 'result_id', title: 'result_id' },
              { key: 'verdict', title: '判决' },
              { key: 'index_snapshot', title: '快照' },
              { key: 'citation', title: '当前解析', render: (r) => <JsonBlock value={r.citation} max={240} /> },
            ]}
            empty="还没有证据台账记录"
          />
          <div style={{ fontSize: 12, color: '#666', marginTop: 6 }}>共 {total ?? '—'} 条</div>
        </>
      )}
    </div>
  );
}

function DebugTab() {
  const [raw, setRaw] = useState('血压高怎么办');
  const [out, setOut] = useState(null);
  const [busy, setBusy] = useState(false);
  const gaps = useApi('/library/gaps?limit=50');
  const oov = useApi('/library/oov?limit=50');
  const run = async () => {
    setBusy(true);
    try {
      const body = await apiClient.request('/library/search', { method: 'POST', body: { raw } });
      setOut(body?.data ?? null);
    } catch (e) {
      setOut({ error: e.message, code: e.code });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <div style={{ padding: '8px 10px', background: '#fff5f2', borderLeft: '3px solid #cf5c46', marginBottom: 10, fontSize: 13 }}>
        检索调试不要输入患者原话；日志只记长度与 hash，本次调试不生成检索轨迹。
      </div>
      <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
        <input value={raw} onChange={(e) => setRaw(e.target.value)} style={{ flex: 1, padding: '4px 8px' }} />
        <button type="button" disabled={busy} onClick={run}>
          {busy ? '检索中…' : '检索'}
        </button>
      </div>
      {out ? (
        <SectionCard title="检索结果" status={out.error ? 'error' : 'ok'}>
          {out.error ? (
            <ErrorState code={out.code} message={out.error} />
          ) : (
            <>
              <KeyValues
                value={{
                  verdict: out.verdict,
                  reason: out.reason,
                  index_snapshot: out.index_snapshot,
                  pool_size: out.pool_size,
                  usable: out.usable,
                  result_count: out.result_count,
                  elapsed_ms: out.elapsed_ms,
                  note: out.note,
                }}
              />
              <JsonBlock value={out.results ?? []} max={2000} />
            </>
          )}
        </SectionCard>
      ) : null}
      <SectionCard title="检索缺口" status={gaps.raw?.status ?? 'unknown'} hint={gaps.raw?.note ?? ''}>
        <JsonBlock value={(gaps.data ?? []).slice(0, 20)} max={1200} />
      </SectionCard>
      <SectionCard title="未登录词" status={oov.raw?.status ?? 'unknown'} hint={oov.raw?.note ?? ''}>
        <Table
          rows={oov.data ?? []}
          rowKey={(r) => r.term}
          columns={[
            { key: 'term', title: '词' },
            { key: 'count', title: '次数' },
            { key: 'last_at', title: '最近一次' },
          ]}
          empty="还没有 OOV 记录"
        />
      </SectionCard>
    </div>
  );
}

export default function Library() {
  const [tab, setTab] = useState('docs');
  return (
    <div style={{ padding: 24 }}>
      <h2 style={{ fontSize: 18, margin: '0 0 8px' }}>资料中心</h2>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 12 }}>
        {TABS.map(([id, label]) => (
          <button key={id} type="button" onClick={() => setTab(id)} style={{ fontWeight: tab === id ? 700 : 400 }}>
            {label}
          </button>
        ))}
      </div>
      {tab === 'docs' ? <DocsTab /> : null}
      {tab === 'sources' ? <SourcesTab /> : null}
      {tab === 'versions' ? <VersionsTab /> : null}
      {tab === 'jobs' ? <JobsTab /> : null}
      {tab === 'traces' ? <TracesTab /> : null}
      {tab === 'citations' ? <CitationsTab /> : null}
      {tab === 'debug' ? <DebugTab /> : null}
      <div style={{ marginTop: 10 }}>
        <StatusBadge status="not_implemented" hint="上传 / 摄入 / 续跑 / 退役 / 取代 / 隔离归 admin-console-p2" />
      </div>
    </div>
  );
}
