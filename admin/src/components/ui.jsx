// 通用小组件：只做展示，不取数（`M012` §4.3 / §4.4）。
// 状态词只认八个：ok / warn / error / empty / not_ready / not_implemented / blocked / unknown。

const COLORS = {
  ok: '#237a62',
  warn: '#b7791f',
  error: '#cf5c46',
  empty: '#8a8a8a',
  not_ready: '#8a8a8a',
  not_implemented: '#8a8a8a',
  blocked: '#c05621',
  unknown: '#8a8a8a',
};

const LABELS = {
  ok: '正常',
  warn: '降级',
  error: '失败',
  empty: '空',
  not_ready: '未就绪',
  not_implemented: '未实现',
  blocked: '受阻',
  unknown: '未知',
};

export function StatusBadge({ status = 'unknown', hint = '' }) {
  const color = COLORS[status] ?? COLORS.unknown;
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        border: `1px solid ${color}`,
        color,
        borderRadius: 999,
        padding: '2px 10px',
        fontSize: 12,
        lineHeight: 1.6,
      }}
    >
      <b style={{ fontWeight: 600 }}>{LABELS[status] ?? status}</b>
      {hint ? <span style={{ color: '#555' }}>{hint}</span> : null}
    </span>
  );
}

export function EmptyState({ title = '这里还没有内容', hint = '', change = '' }) {
  return (
    <div style={{ padding: '32px 8px', color: '#555', maxWidth: 640 }}>
      <div style={{ fontSize: 16, fontWeight: 600, color: '#222', marginBottom: 8 }}>{title}</div>
      {hint ? <div style={{ lineHeight: 1.8 }}>{hint}</div> : null}
      {change ? (
        <div style={{ marginTop: 12 }}>
          <StatusBadge status="not_implemented" hint={`变更单：${change}`} />
        </div>
      ) : null}
    </div>
  );
}

export function ErrorState({ code = '', message = '', requestId = '' }) {
  return (
    <div style={{ padding: 16, borderLeft: '3px solid #cf5c46', background: '#fff5f2', color: '#7a2d1f' }}>
      <div style={{ fontWeight: 600 }}>{message || '请求失败'}</div>
      <div style={{ fontSize: 12, marginTop: 4 }}>
        {code ? `错误码：${code}` : ''} {requestId ? `请求 id：${requestId}` : ''}
      </div>
    </div>
  );
}

export function JsonBlock({ value, max = 4000 }) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  const shown = text.length > max ? `${text.slice(0, max)}\n…（已截断）` : text;
  return (
    <pre style={{ font: '12px/1.6 ui-monospace, SFMono-Regular, Menlo, monospace', background: '#f6f4ef', padding: 12, overflow: 'auto' }}>
      {shown}
    </pre>
  );
}

export function SectionCard({ title, status = 'unknown', hint = '', children }) {
  return (
    <section style={{ background: '#fff', border: '1px solid #e7e2d8', borderRadius: 8, padding: 16, marginBottom: 16 }}>
      <header style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 8 }}>
        <h3 style={{ margin: 0, fontSize: 15 }}>{title}</h3>
        <StatusBadge status={status} hint={hint} />
      </header>
      {children}
    </section>
  );
}

/** 二次确认 + reason（P2 的写动作才用；P0 只留骨架，不接任何按钮）。 */
export function ConfirmAction({ label = '执行', disabled = true, onConfirm }) {
  return (
    <button type="button" disabled={disabled} onClick={onConfirm} title="P2 才开放">
      {label}
    </button>
  );
}

/** 键值表：标量直接显示，对象/数组折成 JSON。 */
export function KeyValues({ value, max = 1200 }) {
  if (!value || typeof value !== 'object') return <div style={{ color: '#777' }}>—</div>;
  return (
    <dl style={{ display: 'grid', gridTemplateColumns: '160px 1fr', gap: '6px 12px', margin: 0 }}>
      {Object.entries(value).map(([k, v]) => (
        <div key={k} style={{ display: 'contents' }}>
          <dt style={{ color: '#666', fontSize: 12, paddingTop: 2 }}>{k}</dt>
          <dd style={{ margin: 0, fontSize: 13, wordBreak: 'break-all' }}>
            {v == null ? (
              <span style={{ color: '#999' }}>—</span>
            ) : typeof v === 'object' ? (
              <JsonBlock value={v} max={max} />
            ) : typeof v === 'boolean' ? (
              v ? '是' : '否'
            ) : (
              String(v)
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** 通用表格：columns = [{ key, title, render }]。 */
export function Table({ columns = [], rows = [], rowKey = (r, i) => r?.id ?? i, onRowClick = null, empty = '没有数据' }) {
  if (!rows || !rows.length) return <EmptyState title={empty} />;
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 13 }}>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} style={{ textAlign: 'left', padding: '6px 10px', borderBottom: '1px solid #e7e2d8', color: '#555', fontWeight: 600, whiteSpace: 'nowrap' }}>
                {c.title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr
              key={rowKey(r, i)}
              onClick={onRowClick ? () => onRowClick(r) : undefined}
              style={{ cursor: onRowClick ? 'pointer' : 'default' }}
            >
              {columns.map((c) => (
                <td key={c.key} style={{ padding: '6px 10px', borderBottom: '1px solid #f0ece4', verticalAlign: 'top' }}>
                  {c.render ? c.render(r) : r?.[c.key] == null ? '—' : String(r[c.key])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** 时间格式化：Asia/Shanghai；空值给「—」。 */
export function Time({ at }) {
  if (at == null) return <span style={{ color: '#999' }}>—</span>;
  const d = new Date(Number(at));
  if (Number.isNaN(d.getTime())) return <span style={{ color: '#999' }}>—</span>;
  return (
    <span title={d.toISOString()}>
      {d.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}
    </span>
  );
}

export function Loading({ text = '加载中…' }) {
  return <div style={{ padding: 16, color: '#777' }}>{text}</div>;
}
