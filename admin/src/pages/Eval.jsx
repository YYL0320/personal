// 评测（`M012` §9）：数据集 / 运行记录 / 门禁只读；触发返回 501，不显示 0 次运行。

import { useApi } from '../hooks/useApi.js';
import { ErrorState, Loading, SectionCard, StatusBadge, Table, Time } from '../components/ui.jsx';

function Wrapper({ children, api }) {
  if (api.loading) return <Loading />;
  if (api.error) return <ErrorState code={api.error.code} message={api.error.message} requestId={api.error.body?.request_id} />;
  return children;
}

export default function Eval() {
  const datasets = useApi('/eval/datasets');
  const runs = useApi('/eval/runs');
  const gates = useApi('/eval/gates');

  return (
    <div style={{ padding: 24 }}>
      <h2 style={{ fontSize: 18, margin: '0 0 8px' }}>评测</h2>

      <SectionCard title="数据集" status={datasets.raw?.status ?? 'unknown'} hint={datasets.raw?.note ?? ''}>
        <Wrapper api={datasets}>
          <Table
            rows={datasets.data ?? []}
            rowKey={(r) => r.file}
            columns={[
              { key: 'file', title: '文件' },
              { key: 'lines', title: '行数' },
              { key: 'bytes', title: '字节' },
              { key: 'mtime', title: '修改时间', render: (r) => <Time at={r.mtime} /> },
              { key: 'status', title: '状态', render: (r) => <StatusBadge status={r.status} /> },
            ]}
            empty="tools/eval/ 还没有评测集"
          />
        </Wrapper>
      </SectionCard>

      <SectionCard title="运行记录" status={runs.raw?.status ?? 'unknown'} hint={runs.raw?.note ?? ''}>
        <Wrapper api={runs}>
          <Table
            rows={runs.data ?? []}
            rowKey={(r) => r.run_id}
            columns={[
              { key: 'run_id', title: 'run_id' },
              { key: 'suite', title: '套件' },
              { key: 'started_at', title: '开始', render: (r) => <Time at={r.started_at} /> },
              { key: 'finished_at', title: '结束', render: (r) => <Time at={r.finished_at} /> },
              { key: 'verdict', title: '判定' },
              { key: 'status', title: '状态' },
            ]}
            empty="索引存在但还没有运行记录"
          />
        </Wrapper>
      </SectionCard>

      <SectionCard title="门禁" status="warn" hint="门禁是设计事实，不是运行结果">
        <Wrapper api={gates}>
          <Table
            rows={gates.data ?? []}
            rowKey={(r) => r.gate}
            columns={[
              { key: 'gate', title: '门禁' },
              { key: 'depends', title: '依赖' },
              { key: 'status', title: '状态', render: (r) => <StatusBadge status={r.status} /> },
              { key: 'note', title: '说明' },
              { key: 'change', title: '变更单' },
            ]}
            empty="没有门禁定义"
          />
        </Wrapper>
      </SectionCard>

      <div style={{ marginTop: 10 }}>
        <StatusBadge status="not_implemented" hint="一键跑评测 / 进度条 / 子进程不在第一版（Q12）" />
      </div>
    </div>
  );
}
