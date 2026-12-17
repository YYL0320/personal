// 记忆核对页：只读列表 + 按条目删除（memory-page）。
// 没有鉴权：服务默认只绑 127.0.0.1，本页与患者端同一暴露面。

const PATIENT_KEY = 'memory.patient_id';
const SOURCE_LABEL = { patient_said: '患者说', inferred: '推断', document: '资料', system: '系统' };
const STATUS_LABEL = {
  active: '',
  pending_confirm: '待确认',
  superseded: '已取代',
  deleted: '已删除',
  disputed: '有争议',
};

const $ = (id) => document.getElementById(id);
const pidInput = $('pid');
const historyBox = $('history');
let state = { patient_id: '', history: false, view: null };

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function day(ts) {
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), 2200);
}

function statusTag(status) {
  const label = STATUS_LABEL[status];
  if (!label) return '';
  return `<span class="tag ${status === 'deleted' ? 'warn' : 'mute'}">${esc(label)}</span>`;
}

function row({ id, kind, html, meta, disabled = false }) {
  return `<li>
    <input type="checkbox" data-kind="${esc(kind)}" value="${esc(id)}" ${disabled ? 'disabled' : ''} />
    <div class="main"><div class="t">${html}</div><div class="m">${esc(meta)}</div></div>
  </li>`;
}

function renderProfile(items = []) {
  const box = $('profile');
  box.innerHTML = items.length
    ? items
        .map((p) =>
          row({
            id: p.id,
            kind: 'profile',
            disabled: p.status === 'deleted',
            html: `<b>[${esc(p.layer)}]</b> ${esc(p.kind)}.${esc(p.key)} = ${esc(p.value ?? '—')}
              ${p.needs_confirm ? '<span class="tag">待确认</span>' : ''}${statusTag(p.status)}`,
            meta: `${SOURCE_LABEL[p.source_type] ?? '记录'} · ${day(p.valid_from ?? p.created_at)} · ${p.id}`,
          })
        )
        .join('')
    : '<div class="empty">没有画像条目。</div>';
}

function renderMemory(items = []) {
  const box = $('memory');
  box.innerHTML = items.length
    ? items
        .map((m) =>
          row({
            id: m.id,
            kind: 'memory',
            disabled: m.status === 'deleted',
            html: `<b>${esc(m.kind)}</b> · ${esc(m.key)} = ${esc(m.value_text ?? '—')}
              ${m.needs_confirm ? '<span class="tag">待确认</span>' : ''}${statusTag(m.status)}
              ${m.decay_at ? '<span class="tag mute">已归档</span>' : ''}`,
            meta: `${SOURCE_LABEL[m.source_type] ?? '记录'} · ${day(m.valid_from ?? m.created_at)} · ${m.id}${m.decay_at ? ` · 归档 ${day(m.decay_at)}` : ''}`,
          })
        )
        .join('')
    : '<div class="empty">没有长期记忆条目。</div>';
}

function renderEvents(items = []) {
  const box = $('events');
  box.innerHTML = items.length
    ? items
        .map((e) =>
          row({
            id: e.id,
            kind: 'events',
            html: `<b>${esc(e.event_type)}</b> · ${esc(e.title)}${e.summary ? ` — ${esc(e.summary)}` : ''}
              ${e.sensitivity && e.sensitivity !== 'S1' ? `<span class="tag warn">${esc(e.sensitivity)}</span>` : ''}
              ${e.decay_at && e.decay_at <= Date.now() ? '<span class="tag mute">已归档</span>' : ''}`,
            meta: `${day(e.occurred_at)} · ${e.id}${e.decay_at ? ` · 归档 ${day(e.decay_at)}` : ''}`,
          })
        )
        .join('')
    : '<div class="empty">还没有情节。</div>';
}

function renderAudit(items = []) {
  const box = $('audit');
  box.innerHTML = items.length
    ? items
        .map((a) => {
          const ids = Array.isArray(a.memory_ids) ? a.memory_ids : [];
          return `<li><div class="main">
            <div class="t"><b>${esc(a.action)}</b>${a.reason ? ` · ${esc(a.reason)}` : ''}</div>
            <div class="m">${day(a.at)} · ${ids.map(esc).join('、') || '—'}</div>
          </div></li>`;
        })
        .join('')
    : '<div class="empty">没有删除记录。</div>';
}

function renderCounts(counts = {}) {
  $('counts').innerHTML = [
    ['画像', counts.profile ?? 0],
    ['记忆', counts.memory ?? 0],
    ['情节', counts.events ?? 0],
    ['审计', counts.audit ?? 0],
  ]
    .map(([k, v]) => `<span class="chip">${k} ${v}</span>`)
    .join('');
}

function syncButtons() {
  for (const btn of document.querySelectorAll('.foot button[data-kind]')) {
    const kind = btn.dataset.kind;
    const n = document.querySelectorAll(`input[type="checkbox"][data-kind="${kind}"]:checked:not(:disabled)`).length;
    btn.disabled = n === 0;
    const label = { profile: '删除选中画像', memory: '删除选中记忆', events: '删除选中情节' }[kind] ?? '删除选中';
    btn.textContent = n ? `${label}（${n}）` : label;
  }
}

async function load() {
  const patient_id = pidInput.value.trim();
  if (!patient_id) return toast('先填患者 id');
  const history = historyBox.checked;
  try {
    const res = await fetch(`/api/memory?patient_id=${encodeURIComponent(patient_id)}${history ? '&history=1' : ''}`);
    const j = await res.json();
    if (!res.ok) throw new Error(j?.error || `HTTP ${res.status}`);
    state = { patient_id, history, view: j };
    localStorage.setItem(PATIENT_KEY, patient_id);
    renderCounts(j.counts);
    renderProfile(j.profile);
    renderMemory(j.memory);
    renderEvents(j.events);
    renderAudit(j.audit);
    syncButtons();
    if (j.empty) toast(j.note || '患者库还没建，先跑一回合');
  } catch (e) {
    toast(`加载失败：${e.message}`);
  }
}

async function removeSelected(kind) {
  const ids = [...document.querySelectorAll(`input[type="checkbox"][data-kind="${kind}"]:checked:not(:disabled)`)].map((i) => i.value);
  if (!ids.length) return;
  const label = { profile: '画像', memory: '记忆', events: '情节' }[kind] ?? kind;
  if (!confirm(`删除这 ${ids.length} 条${label}？删除后不再被召回。`)) return;
  const body = { patient_id: state.patient_id, reason: 'patient_request' };
  if (kind === 'events') body.event_ids = ids;
  else body[`${kind}_ids`] = ids;
  try {
    const res = await fetch('/api/memory/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await res.json();
    if (!res.ok || !j.ok) throw new Error(j?.errors?.[0]?.message || j?.error || `HTTP ${res.status}`);
    const d = j.deleted ?? {};
    toast(`已删除 ${d[kind] ?? 0} 条${d.derived_events ? `，连带派生情节 ${d.derived_events} 条` : ''}`);
    await load();
  } catch (e) {
    toast(`删除失败：${e.message}`);
  }
}

pidInput.value = localStorage.getItem(PATIENT_KEY) || 'p_default';
$('reload').addEventListener('click', load);
historyBox.addEventListener('change', load);
pidInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') load();
});
document.addEventListener('change', (e) => {
  if (e.target.matches('input[type="checkbox"][data-kind]')) syncButtons();
});
for (const btn of document.querySelectorAll('.foot button[data-kind]')) {
  btn.addEventListener('click', () => removeSelected(btn.dataset.kind));
}
load();
