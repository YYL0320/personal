// 知识库看板：只读展示 + 续跑 + 文件预检。
// 全部走现有 HTTP：/api/kb/overview（本页新增）、/api/kb/docs、/api/kb/docs/:id、/api/kb/dedupe-check。

const $ = (s) => document.querySelector(s);
const el = {
  path: $('#path'), stamp: $('#stamp'), cards: $('#cards'),
  pipe: $('#pipe'), pipeTip: $('#pipeTip'),
  docs: $('#docs'), docTip: $('#docTip'),
  checkPath: $('#checkPath'), checkBtn: $('#checkBtn'), checkOut: $('#checkOut'),
  drawer: $('#drawer'), drawerClose: $('#drawerClose'),
  dTitle: $('#dTitle'), dMeta: $('#dMeta'), dKv: $('#dKv'), dLog: $('#dLog'),
  refresh: $('#refresh'),
  drop: $('#drop'), file: $('#file'), picked: $('#picked'),
  tier: $('#tier'), authority: $('#authority'), origin: $('#origin'), conditions: $('#conditions'),
  uploadBtn: $('#uploadBtn'), runDoc: $('#runDoc'), runStages: $('#runStages'), runIssues: $('#runIssues'),
  qRaw: $('#qRaw'), qIntent: $('#qIntent'), qCond: $('#qCond'), searchBtn: $('#searchBtn'), sResult: $('#sResult'),
};

const STATUS_ORDER = ['received', 'normalized', 'chunked', 'indexed', 'published', 'superseded', 'retired', 'failed'];
const STATUS_ZH = {
  received: '已登记', normalized: '已清洗', chunked: '已切块', indexed: '已向量化',
  published: '已发布', superseded: '已被替代', retired: '已下架', failed: '失败',
};
const DECISION_ZH = {
  new: '新文件，可以摄入',
  duplicate_file: '同一文件已摄入过',
  duplicate_content: '内容重复（换了文件壳）',
  empty: '清洗后为空，不能摄入',
  unchanged: '与上次相比没有变化',
};

const fmtBytes = (n) => {
  if (n == null) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
};

const fmtTime = (ms) => {
  if (!ms) return '—';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

async function api(path, opts) {
  const res = await fetch(path, opts);
  let j = null;
  try { j = await res.json(); } catch {}
  if (!res.ok) {
    const msg = j?.error || `HTTP ${res.status}`;
    const err = new Error(msg);
    err.stage = j?.failed_stage;
    err.code = j?.code;
    throw err;
  }
  return j;
}

function card(title, value, unit, sub, cls = '') {
  const d = document.createElement('div');
  d.className = 'card ' + cls;
  const hd = document.createElement('div');
  hd.className = 'hd';
  hd.textContent = title;
  const v = document.createElement('div');
  v.className = 'v';
  v.textContent = value;
  if (unit) {
    const s = document.createElement('small');
    s.textContent = unit;
    v.appendChild(s);
  }
  const sb = document.createElement('div');
  sb.className = 'sub';
  sb.innerHTML = sub;   // 只放本文件里写死的片段，不拼远端字符串
  d.append(hd, v, sb);
  return d;
}

function renderCards(ov, docs) {
  el.cards.textContent = '';
  const m = ov.embed?.measured;
  const bits = [];
  if (ov.embed) {
    bits.push(`provider <b>${ov.embed.provider}</b>`);
    if (ov.embed.batch) bits.push(`batch 上限 <b>${ov.embed.batch}</b>`);
    if (m?.at) bits.push(`实测 ${m.at}`);
  } else {
    bits.push('配置读不到');
  }

  const r = ov.retrieval || {};
  const chk = ov.check || {};
  const byStatus = countByStatus(docs);

  el.cards.append(
    card('库文件', fmtBytes(ov.bytes), '', `更新 ${fmtTime(ov.updatedAt)}<br />${esc(ov.dataDir || '')}`),
    card('向量模型', ov.model || '—', ov.dim ? `${ov.dim} 维` : '', bits.join(' · ')),
    card('可检索块', String(r.inView ?? 0), '块', `池 ${r.pool_size ?? '—'} 块 · 可用 ${r.usable ?? '—'} · 泄漏 <b>${r.leaked ?? 0}</b>`),
    card(
      '启动一致性',
      `${chk.checked ?? 0} 篇`,
      chk.marked ? `标了 ${chk.marked}` : '无误标',
      chk.error ? `检查本身出错：${esc(chk.error)}` : (chk.marked ? '状态前进了但产物缺，已标 failed（不自动续跑）' : `文档 ${docs.length} 篇 · 失败 ${byStatus.failed || 0} 篇`),
      chk.marked || chk.error ? 'warn' : '',
    ),
  );
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function countByStatus(docs) {
  const m = {};
  for (const d of docs) m[d.status] = (m[d.status] || 0) + 1;
  return m;
}

function renderPipe(docs) {
  const by = countByStatus(docs);
  el.pipe.textContent = '';
  const stages = ['received', 'normalized', 'chunked', 'indexed', 'published'];
  stages.forEach((s, i) => {
    const step = document.createElement('div');
    step.className = 'step' + (by[s] ? '' : ' empty');
    const label = document.createElement('span');
    label.textContent = `${i + 1}. ${STATUS_ZH[s]}`;
    const n = document.createElement('span');
    n.className = 'n';
    n.textContent = by[s] || 0;
    step.append(label, n);
    el.pipe.appendChild(step);
  });

  for (const s of ['failed', 'superseded', 'retired']) {
    if (!by[s]) continue;
    const step = document.createElement('div');
    step.className = 'step failed';
    const label = document.createElement('span');
    label.textContent = STATUS_ZH[s];
    const n = document.createElement('span');
    n.className = 'n';
    n.textContent = by[s];
    step.append(label, n);
    el.pipe.appendChild(step);
  }

  const na = document.createElement('div');
  na.className = 'step na';
  const r = el._retrieval || {};
  if (r.implemented) {
    na.textContent = `6. 检索（M003）池 ${r.pool_size ?? 0} 块`;
  } else {
    na.textContent = '6. 检索（M003）未就绪';
  }
  el.pipe.appendChild(na);

  el.pipeTip.textContent = docs.length ? `共 ${docs.length} 篇；计数按文档当前状态，不是历史流水` : '还没有任何文档';
}

function statusTag(s) {
  const t = document.createElement('span');
  const cls = s === 'published' ? 'ok' : s === 'failed' ? 'bad' : 'dim';
  t.className = 'tag ' + cls;
  t.textContent = STATUS_ZH[s] || s;
  return t;
}

function renderDocs(docs) {
  el.docs.textContent = '';
  el.docTip.textContent = docs.length ? '点一行看细节（状态流水、验收门、丢弃章节）' : '';

  if (!docs.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 6;
    td.className = 'empty-row';
    td.textContent = '还没有摄入文档。用 POST /api/kb/ingest 摄入第一份材料。';
    tr.appendChild(td);
    el.docs.appendChild(tr);
    return;
  }

  for (const d of docs) {
    const tr = document.createElement('tr');

    const tdTitle = document.createElement('td');
    tdTitle.className = 'title';
    tdTitle.textContent = d.title || d.doc_id;

    const tdStatus = document.createElement('td');
    tdStatus.appendChild(statusTag(d.status));

    const tdTier = document.createElement('td');
    tdTier.textContent = `${d.tier} / ${d.authority}`;
    if (d.conditions?.length) tdTier.textContent += ` · ${d.conditions.join('、')}`;

    const tdSec = document.createElement('td');
    tdSec.className = 'num';
    tdSec.textContent = d.sections ?? '—';

    const tdChunk = document.createElement('td');
    tdChunk.className = 'num';
    tdChunk.textContent = d.chunks ?? '—';

    const tdAct = document.createElement('td');
    if (d.resumable) {
      const b = document.createElement('button');
      b.textContent = '续跑';
      b.addEventListener('click', (e) => { e.stopPropagation(); resume(d, b); });
      tdAct.appendChild(b);
    } else if (d.failed_stage) {
      const t = document.createElement('span');
      t.className = 'tag warn';
      t.textContent = d.failed_stage;
      tdAct.appendChild(t);
    }

    tr.append(tdTitle, tdStatus, tdTier, tdSec, tdChunk, tdAct);
    tr.addEventListener('click', () => openDoc(d.doc_id));
    el.docs.appendChild(tr);
  }
}

async function resume(d, btn) {
  btn.disabled = true;
  btn.textContent = '续跑中…';
  try {
    await api(`/api/kb/docs/${encodeURIComponent(d.doc_id)}/resume`, { method: 'POST' });
    await new Promise((r) => setTimeout(r, 600));
    await load();
  } catch (e) {
    btn.disabled = false;
    btn.textContent = '续跑';
    alert(`续跑失败（${e.stage || 'request'}）：${e.message}`);
  }
}

function kvRows(pairs) {
  el.dKv.textContent = '';
  for (const [k, v] of pairs) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v == null || v === '' ? '—' : String(v);
    el.dKv.append(dt, dd);
  }
}

async function openDoc(docId) {
  el.drawer.classList.add('show');
  el.dTitle.textContent = '读取中…';
  el.dMeta.textContent = docId;
  el.dKv.textContent = '';
  el.dLog.textContent = '';

  try {
    const d = await api(`/api/kb/docs/${encodeURIComponent(docId)}`);
    el.dTitle.textContent = d.title || d.doc_id;
    el.dMeta.textContent = `${d.doc_id} · v${d.doc_version} · ${d.sha256_original?.slice(0, 16) || ''}`;

    const gate = d.report?.gate;
    const drops = d.report?.droppedSections || [];
    const chunkWarn = d.report?.chunk?.warnings || [];

    kvRows([
      ['状态', STATUS_ZH[d.status] || d.status],
      ['登记时间', fmtTime(d.registered_at || d.created_at)],
      ['类型', d.kind],
      ['层级 / 依据', `${d.tier} / ${d.authority}`],
      ['来源', d.origin],
      ['条件', (d.conditions || []).join('、')],
      ['章节 / 块 / 向量', `${d.counts?.sections ?? 0} / ${d.counts?.chunks ?? 0} / ${d.counts?.vectors ?? 0}`],
      ['验收门', gate ? (gate.ok ? '通过' : `未通过：${(gate.reasons || []).join('、')}`) : '—'],
      ['丢弃章节', drops.length ? drops.map((s) => `${(s.title_path || []).join(' › ')}（${s.reason}）`).join('；') : '无'],
      ['切分告警', chunkWarn.length ? chunkWarn.join('；') : '无'],
      ['源文件', d.source_path],
      ['失败', d.failed_stage ? `${d.failed_stage}：${d.failed_reason || ''}` : '无'],
      ['可续跑', d.resumable ? '是' : '否'],
    ]);

    const log = d.status_log || [];
    for (const it of log) {
      const row = document.createElement('div');
      row.className = 'item';
      const t = document.createElement('div');
      t.className = 't';
      t.textContent = fmtTime(it.at);
      const m = document.createElement('div');
      m.className = 'm';
      m.innerHTML = `${esc(STATUS_ZH[it.from_status] || it.from_status)} → <b>${esc(STATUS_ZH[it.to_status] || it.to_status)}</b><br /><i>${esc(it.actor || '')} · ${esc(it.reason || '')} · 影响 ${esc(it.affected ?? 1)}</i>`;
      row.append(t, m);
      el.dLog.appendChild(row);
    }
  } catch (e) {
    el.dTitle.textContent = '读取失败';
    el.dMeta.textContent = `${e.stage || ''} ${e.message}`;
  }
}

async function load() {
  el.refresh.disabled = true;
  try {
    const [ov, docList] = await Promise.all([
      api('/api/kb/overview').catch((e) => ({ __error: e })),
      api('/api/kb/docs').then((j) => j.docs || []).catch(() => []),
    ]);

    if (ov.__error) {
      el.path.textContent = `知识库未就绪：${ov.__error.message}`;
      el.cards.textContent = '';
      el.cards.appendChild(card('知识库', '未就绪', '', 'kb 模块初始化失败，/api/kb/* 全部不可用', 'warn'));
      el.pipe.textContent = '';
      renderDocs([]);
      return;
    }

    el.path.textContent = `${ov.file} · ${fmtBytes(ov.bytes)}`;
    el.stamp.textContent = '读取于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });
    el._retrieval = ov.retrieval || {};
    renderCards(ov, docList);
    renderPipe(docList);
    renderDocs(docList);
  } catch (e) {
    // 渲染出错时别留白页，把原因写在路径那行
    el.path.textContent = `渲染出错：${e.message}`;
  } finally {
    el.refresh.disabled = false;
  }
}

el.refresh.addEventListener('click', load);
el.drawerClose.addEventListener('click', () => el.drawer.classList.remove('show'));
addEventListener('keydown', (e) => { if (e.key === 'Escape') el.drawer.classList.remove('show'); });

// ---------- 上传摄入 + 运行观察 ----------
const STAGES = [
  ['received', '登记'],
  ['normalized', '清洗归一'],
  ['chunked', '拆结构 + 切块'],
  ['indexed', '向量化'],
  ['published', '发布到可检索视图'],
];
const TERMINAL = ['published', 'failed', 'retired', 'superseded'];

let pickedFile = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmtClock = (ms) => {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

function setPicked(f) {
  pickedFile = f;
  el.uploadBtn.disabled = !f;
  if (!f) {
    el.picked.hidden = true;
    el.picked.textContent = '';
    return;
  }
  el.picked.hidden = false;
  el.picked.textContent = f.name + ' ';
  const s = document.createElement('small');
  s.textContent = fmtBytes(f.size);
  el.picked.appendChild(s);
}

// 点整个拖拽区都算选文件；但要放过 input 自己的 click，否则 file.click() 冒泡回来会死循环
el.drop.addEventListener('click', (e) => {
  if (e.target === el.file) return;
  el.file.click();
});
el.file.addEventListener('change', () => setPicked(el.file.files?.[0] || null));
el.drop.addEventListener('dragover', (e) => { e.preventDefault(); el.drop.classList.add('over'); });
el.drop.addEventListener('dragleave', () => el.drop.classList.remove('over'));
el.drop.addEventListener('drop', (e) => {
  e.preventDefault();
  el.drop.classList.remove('over');
  const f = e.dataTransfer?.files?.[0];
  if (f) setPicked(f);
});

function stageEl(label, meta, cls = '') {
  const row = document.createElement('div');
  row.className = 'stage ' + cls;
  const dot = document.createElement('span');
  dot.className = 'dot';
  const name = document.createElement('span');
  name.textContent = label;
  const m = document.createElement('span');
  m.className = 'meta';
  m.textContent = meta || '';
  row.append(dot, name, m);
  return row;
}

function renderStages(d) {
  el.runStages.textContent = '';
  const log = d?.status_log || [];
  const byTo = new Map();
  for (const it of log) if (!byTo.has(it.to_status)) byTo.set(it.to_status, it);
  // ① 登记没有自己的 status_log（日志从 received→normalized 开始记），
  // 所以只要有任何一条，就说明登记已经过去了
  if (log.length && !byTo.has('received')) byTo.set('received', { at: log[0].at });
  const t0 = log[0]?.at ?? 0;

  STAGES.forEach(([key, label], i) => {
    const it = byTo.get(key);
    if (it) {
      el.runStages.appendChild(stageEl(`${i + 1}. ${label}`, `${fmtClock(it.at)}${t0 ? ` +${it.at - t0}ms` : ''}`, 'done'));
    } else if (d && d.status === key) {
      el.runStages.appendChild(stageEl(`${i + 1}. ${label}`, '进行中…', 'live'));
    } else {
      el.runStages.appendChild(stageEl(`${i + 1}. ${label}`, '—'));
    }
  });

  if (d && d.status === 'failed') {
    el.runStages.appendChild(stageEl(`✗ ${d.failed_stage || '未知阶段'} 失败`, d.retryable ? '可续跑' : '不可自动续跑', 'fail'));
  }
}

function issue(kind, label, text) {
  const row = document.createElement('div');
  row.className = 'issue ' + kind;
  const ic = document.createElement('span');
  ic.className = 'ic';
  ic.textContent = kind === 'ok' ? '✓' : kind === 'bad' ? '✗' : '!';
  const body = document.createElement('span');
  const b = document.createElement('b');
  b.textContent = label + '：';
  body.append(b, document.createTextNode(text));
  row.append(ic, body);
  el.runIssues.appendChild(row);
}

function renderIssues(d) {
  el.runIssues.textContent = '';
  const counts = d.counts || {};
  const gate = d.report?.gate;
  const drops = d.report?.droppedSections || [];
  const normWarn = d.report?.normalize?.warnings || [];
  const chunkWarn = d.report?.chunk?.warnings || [];

  if (d.status === 'published') {
    issue('ok', '发布', `已进可检索视图 · ${counts.sections ?? 0} 节 / ${counts.chunks ?? 0} 块 / ${counts.vectors ?? 0} 向量`);
  } else if (d.status === 'failed') {
    issue('bad', '失败', `${d.failed_stage || '未知阶段'}：${d.failed_reason || '无原因记录'}`);
    if (d.resumable) {
      const row = document.createElement('div');
      row.className = 'issue warn';
      const ic = document.createElement('span');
      ic.className = 'ic';
      ic.textContent = '!';
      const body = document.createElement('span');
      body.textContent = '可从断点续跑：';
      const btn = document.createElement('button');
      btn.textContent = '续跑';
      btn.style.marginLeft = '6px';
      btn.style.padding = '2px 10px';
      btn.addEventListener('click', () => resume({ doc_id: d.doc_id }, btn));
      body.appendChild(btn);
      row.append(ic, body);
      el.runIssues.appendChild(row);
    }
  } else {
    issue('warn', '状态', `还在跑：${STATUS_ZH[d.status] || d.status}`);
  }

  issue(gate?.ok ? 'ok' : 'warn', '验收门', gate ? (gate.ok ? '通过' : '未通过：' + (gate.reasons || []).join('、')) : '还没跑到');
  issue(drops.length ? 'warn' : 'ok', '丢弃章节', drops.length ? drops.map((s) => `${(s.title_path || []).join(' › ')}（${s.reason}）`).join('；') : '无');
  issue(chunkWarn.length ? 'warn' : 'ok', '切分告警', chunkWarn.length ? chunkWarn.join('；') : '无');
  if (normWarn.length) issue('warn', '清洗告警', normWarn.join('；'));
}

function renderUploadError(j) {
  el.runIssues.textContent = '';
  const detail = j?.detail?.doc_id ? `（已入过库：${j.detail.doc_id}）` : '';
  issue('bad', '没进流水线', `${j?.failed_stage || 'request'}：${j?.error || j?.reason || '上传失败'}${detail}`);
}

async function track(docId) {
  el.runDoc.textContent = docId;
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    let d = null;
    try {
      d = await api(`/api/kb/docs/${encodeURIComponent(docId)}`);
    } catch (e) {
      // 文档行还没落库时 404，等一下再试；其它错误直接摊出来
      if (e.code !== 'not_found') { renderUploadError({ failed_stage: e.stage, error: e.message }); return null; }
    }
    if (d) {
      renderStages(d);
      if (TERMINAL.includes(d.status)) {
        renderIssues(d);
        await load();
        return d;
      }
    }
    await sleep(700);
  }
  issue('warn', '超时', '三分钟还没跑完，去文档表里点开看当前状态');
  return null;
}

el.uploadBtn.addEventListener('click', async () => {
  if (!pickedFile) return;
  el.uploadBtn.disabled = true;
  el.uploadBtn.textContent = '上传中…';
  el.runDoc.textContent = '';
  el.runIssues.textContent = '';
  el.runStages.textContent = '';
  el.runStages.appendChild(stageEl('0. 写入 data/sources', '上传中…', 'live'));

  try {
    const qs = new URLSearchParams({
      name: pickedFile.name,
      tier: el.tier.value,
      authority: el.authority.value,
      origin: el.origin.value,
      conditions: el.conditions.value.trim(),
    });
    const res = await fetch('/api/kb/upload?' + qs.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: pickedFile,
    });
    let j = {};
    try { j = await res.json(); } catch {}
    if (!res.ok) {
      renderUploadError(j);
      return;
    }
    el.runDoc.textContent = `${j.doc_id} v${j.doc_version}`;
    await track(j.doc_id);
    setPicked(null);
    el.file.value = '';
  } catch (e) {
    renderUploadError({ failed_stage: 'network', error: e.message });
  } finally {
    el.uploadBtn.textContent = '上传并摄入';
    el.uploadBtn.disabled = !pickedFile;
  }
});

// ---------- 预检 ----------
el.checkBtn.addEventListener('click', async () => {
  const path = el.checkPath.value.trim();
  if (!path) return;
  el.checkBtn.disabled = true;
  el.checkOut.className = 'result';
  el.checkOut.textContent = '预检中…';
  try {
    const r = await api('/api/kb/dedupe-check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path }),
    });
    const zh = DECISION_ZH[r.decision] || r.decision;
    let text = `结论：${zh}`;
    if (r.doc_id) text += `（已有文档 ${r.doc_id} v${r.doc_version ?? ''}）`;
    if (r.sections) text += ` · 章节 ${r.sections}`;
    el.checkOut.textContent = text;
    if (r.warnings?.length) {
      const w = document.createElement('div');
      w.className = 'err';
      w.textContent = '告警：' + r.warnings.join('；');
      el.checkOut.appendChild(w);
    }
  } catch (e) {
    el.checkOut.textContent = `预检失败（${e.stage || e.code || 'request'}）：${e.message}`;
    el.checkOut.className = 'result err';
  } finally {
    el.checkBtn.disabled = false;
  }
});

// ---------- 检索调试 ----------
const VERDICT_ZH = {
  answer: '可答', clue: '线索', no_hit: '无命中', below_floor: '低于门槛', unavailable: '不可用', none: '无',
};
const PATH_ZH = { ok: '正常', degraded: '降级', unavailable: '不可用', pending: '待定', off: '关闭', unknown: '未知' };

function verdictEl(v) {
  const d = document.createElement('span');
  d.className = 'verdict ' + (v || 'none');
  d.textContent = VERDICT_ZH[v] || v || '—';
  return d;
}

function pathEl(name, st) {
  const d = document.createElement('span');
  d.className = 'pathc ' + (st?.status || '');
  const dot = document.createElement('span');
  dot.className = 'dot';
  const label = document.createElement('span');
  label.textContent = `${name} · ${PATH_ZH[st?.status] || st?.status || '—'}`;
  if (st?.status === 'ok' && typeof st.aboveFloor === 'number') {
    label.textContent += ` · 过线 ${st.aboveFloor}`;
  }
  if (typeof st?.coverage === 'number') {
    label.textContent += ` · 覆盖 ${(st.coverage * 100).toFixed(0)}%`;
  }
  d.append(dot, label);
  return d;
}

function hitEl(it) {
  const d = document.createElement('div');
  d.className = 'hit';

  const row = document.createElement('div');
  row.className = 'hrow';

  const rid = document.createElement('span');
  rid.className = 'rid';
  rid.textContent = `${it.result_id} · ${it.fused_rank ?? ''}`;

  const grade = document.createElement('span');
  grade.className = 'grade ' + (it.evidence_grade || '');
  grade.textContent = it.evidence_grade || '—';

  const by = document.createElement('span');
  by.className = 'by';
  by.textContent = `命中 [${(it.matched_by || []).join(', ') || '—'}] · 支持 ${it.support_count ?? 0}`;

  const cite = document.createElement('span');
  const st = it.citation?.check?.status;
  cite.className = 'cite ' + (st || '');
  cite.textContent = { verified: '引用·verified', stale: '引用·stale', broken: '引用·broken' }[st] || '引用·—';

  row.append(rid, grade, by, cite);

  const tp = document.createElement('div');
  tp.className = 'tp';
  tp.textContent = (it.title_path || []).join(' › ');

  const text = document.createElement('div');
  text.className = 'text';
  text.textContent = it.text || '';

  const meta = document.createElement('div');
  meta.className = 'meta';
  const span = it.char_span ? `${it.char_span.start}..${it.char_span.end}` : '—';
  meta.textContent = `${it.chunk_id} · ${it.doc_id} v${it.doc_version} · ${it.tier}/${it.authority} · span ${span} · quote ${it.quote_ok ? 'ok' : 'fail'}`;

  d.append(row, tp, text, meta);
  return d;
}

async function doSearch() {
  const raw = el.qRaw.value.trim();
  if (!raw) return;
  el.searchBtn.disabled = true;
  el.sResult.textContent = '';
  el.sResult.appendChild(document.createTextNode('检索中…'));

  const condition = el.qCond.value.split(/[,，、;；\s]+/).map((s) => s.trim()).filter(Boolean);
  const intent = el.qIntent.value;

  try {
    const r = await api('/api/kb/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw, condition, intent }),
    });

    el.sResult.textContent = '';

    const head = document.createElement('div');
    head.className = 'head';
    head.appendChild(verdictEl(r.verdict));
    const meta = document.createElement('span');
    meta.className = 'smeta';
    meta.textContent = `池 ${r.pool_size} 块 · 可用 ${r.usable} · 两批共 ${r.batches} · ${r.elapsed_ms}ms · snapshot ${r.index_snapshot?.slice(0, 8) || '—'}`;
    if (r.reason) meta.textContent += ` · ${r.reason}`;
    head.appendChild(meta);

    const paths = document.createElement('div');
    paths.className = 'paths';
    paths.appendChild(pathEl('词面', r.path_status?.lexical));
    paths.appendChild(pathEl('语义', r.path_status?.semantic));

    el.sResult.append(head, paths);

    if (r.codes?.length) {
      const codes = document.createElement('div');
      codes.className = 'codes';
      for (const c of r.codes) {
        const code = document.createElement('code');
        code.textContent = c.code + (c.detail ? `：${c.detail}` : '');
        codes.appendChild(code);
        codes.appendChild(document.createElement('br'));
      }
      el.sResult.appendChild(codes);
    }

    if (!r.results?.length) {
      const empty = document.createElement('div');
      empty.className = 'sempty';
      empty.textContent = '没有返回结果（可能 no_hit / below_floor / chitchat 短路）。';
      el.sResult.appendChild(empty);
      return;
    }

    const hits = document.createElement('div');
    hits.className = 'hits';
    for (const it of r.results) hits.appendChild(hitEl(it));
    el.sResult.appendChild(hits);
  } catch (e) {
    el.sResult.textContent = '';
    const err = document.createElement('div');
    err.className = 'sempty';
    err.style.color = 'var(--bad)';
    err.textContent = `检索失败（${e.stage || e.code || 'request'}）：${e.message}`;
    el.sResult.appendChild(err);
  } finally {
    el.searchBtn.disabled = false;
  }
}

el.searchBtn.addEventListener('click', doSearch);
el.qRaw.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });

load();
