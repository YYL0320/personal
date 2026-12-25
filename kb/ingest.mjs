// 流水线编排：① 收到 → ② 归一 → ③ 拆结构 → ④ 切块 → ⑤ 去重 → ⑥ 向量 → ⑦ 发布。
//
// 执行模型（design D3）：请求里只做 ① 收到 + ② 归一（为了判内容级重复），
// 立刻返 202；③~⑦ 在后台跑。进度就是 documents.status，不另建任务表——
// 两套状态机迟早不一致。
//
// 每段一个事务，产物提交后才推进状态（design D9）。所以「失败在哪一段」
// 是查出来的，不是记在变量里的。

import { readFileSync, statSync, mkdirSync } from 'node:fs';
import { join, dirname, basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import * as db from './db.mjs';
import * as state from './state.mjs';
import * as dedupe from './dedupe.mjs';
import * as basis from './basis.mjs';
import * as pub from './publish.mjs';
import { normalize, NormalizeError } from './normalize.mjs';
import { structure } from './structure.mjs';
import { chunk, assignIds, linkAdjacency } from './chunk.mjs';
import { validateRegistration, resolveSourcePath, kindOf, RegistrationError } from './registration.mjs';
import { createProbeGate, fingerprint } from './probe.mjs';
import { loadConfig, resolveClient, EmbedError } from './embed/client.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(HERE, '..');
export const MAX_BYTES = 20 * 1024 * 1024;

const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

export class IngestError extends Error {
  constructor(message, { code = 'ingest_failed', status = 500, retryable = false, detail } = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.detail = detail;
  }
}

// ---------------------------------------------------------------- context

export function createContext(opts = {}) {
  const config = opts.config ?? loadConfig();
  const dataDir = opts.dataDir ?? join(REPO_ROOT, 'data');
  const sourceDirs =
    opts.sourceDirs ??
    (process.env.KB_SOURCE_DIRS
      ? process.env.KB_SOURCE_DIRS.split(process.platform === 'win32' ? ';' : ':').filter(Boolean)
      : [join(dataDir, 'sources')]);
  const h = opts.h ?? db.open(opts.dbFile ?? join(dataDir, 'kb.sqlite'));
  // 白名单目录先建出来：空仓库里第一次跑，realpath 会因为目录不存在而报 404，
  // 那种错会让人以为是自己路径写错了
  for (const d of sourceDirs) {
    try {
      mkdirSync(d, { recursive: true });
    } catch {
      /* 不可写就交给后面报错 */
    }
  }
  const client = opts.client ?? resolveClient({ config });
  const probeGate =
    opts.probeGate ??
    createProbeGate({
      client,
      model: config.model,
      dim: config.dim,
      threshold: config.probe_threshold,
      batch: config.batch,
    });
  return { h, dataDir, sourceDirs, sources: sourceDirs[0], client, config, probeGate, probeResult: null, jobs: new Map() };
}

export function modelVersionOf(h, model) {
  const b = db.getProbeBaseline(h, model);
  return b ? fingerprint(b) : null;
}

// ---------------------------------------------------------------- 重试

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 同一次摄入内部复用探针结果的时间窗。跨请求（比如几小时后续跑）必须重跑。 */
const PROBE_REUSE_MS = 60_000;

/** 可重试失败指数退避，上限 3 次（M002 §13.1）。不可重试的一律立即抛。 */
export async function withRetry(fn, { attempts = 3, baseMs = 200, isRetryable = (e) => e?.retryable === true } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn(i);
    } catch (e) {
      lastErr = e;
      if (!isRetryable(e) || i === attempts - 1) throw e;
      await sleep(baseMs * 2 ** i);
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------- ① 收到

/**
 * 触发一次摄入。返 202 的语义：doc 行已落库、状态已是 normalized，
 * ③~⑦ 在后台。
 *
 * @returns {{doc_id, doc_version, status, job: Promise}}
 */
export async function startIngest(ctx, body) {
  const params = validateRegistration(body);

  // 模型生成文本一个字都不进库（M002 §2.2 / design D13）。
  // 这一步必须在任何写库动作之前，否则「拒收但留了半个记录」就成立了。
  if (params.source_kind === 'model') {
    throw new IngestError('模型生成或改写的文本不入库', { code: 'model_generated_rejected', status: 400 });
  }

  const { path: realPath, size } = resolveSourcePath(params.path, ctx.sourceDirs);
  if (size > MAX_BYTES) {
    throw new IngestError(`文件 ${(size / 1024 / 1024).toFixed(1)}MB 超过 20MB 上限`, {
      code: 'file_too_large',
      status: 413,
    });
  }
  const kind = kindOf(realPath);
  const buf = readFileSync(realPath);
  const sha256_original = createHash('sha256').update(buf).digest('hex');

  // ① 文件级去重（不进流水线，先挡）
  const byFile = db.findDocumentBySha(ctx.h, sha256_original);
  if (byFile) {
    throw new IngestError('同一份原件已经入过库', {
      code: 'duplicate_file',
      status: 409,
      detail: { doc_id: byFile.doc_id, doc_version: byFile.doc_version },
    });
  }

  // ② 归一（内容级去重要靠它，所以放在请求里做）
  let norm;
  try {
    norm = normalize(buf, kind);
  } catch (e) {
    if (e instanceof NormalizeError) {
      throw new IngestError(e.message, { code: e.code, status: 400, retryable: e.retryable });
    }
    throw e;
  }
  const content_hash = sha256(norm.text);
  if (!norm.text.trim()) {
    throw new IngestError('归一后没有正文', { code: 'empty_document', status: 400 });
  }

  const planInfo = dedupe.plan(ctx.h, {
    as_new_version_of: params.as_new_version_of,
    sha256_original,
    content_hash,
  });
  if (planInfo.mode === 'duplicate_content') {
    throw new IngestError('内容与已入库材料相同（换了封装但正文没变）', {
      code: 'duplicate_content',
      status: 409,
      detail: { doc_id: planInfo.doc_id, doc_version: planInfo.doc_version },
    });
  }
  if (planInfo.mode === 'unchanged') {
    throw new IngestError('与上一版内容完全相同，不产生新版本', {
      code: 'unchanged',
      status: 409,
      detail: { doc_id: planInfo.doc_id, doc_version: planInfo.doc_version },
    });
  }
  if (planInfo.mode === 'missing_base') {
    throw new IngestError('as_new_version_of 指向的文档不存在', { code: 'base_version_missing', status: 404 });
  }

  // 探针在写入之前跑：漂移时一行 Document 都不许写（design D8）
  const probe = await ctx.probeGate.check(ctx.h);
  if (!probe.ok) {
    throw new IngestError(`向量基底已变化：${probe.reason}`, {
      code: probe.reason || 'substrate_changed',
      status: 409,
      retryable: false,
      detail: { drift: probe.drift, detail: probe.detail },
    });
  }
  ctx.probeResult = { ...probe, at: Date.now() };

  const { doc_id, doc_version } = planInfo;
  // 标题是「文档」的属性，不是「文件」的属性：新版本换了文件名（notes-v2.md）
  // 也得沿用原来的标题，否则 title_path 全变，差量一个节都复用不上。
  const existing = db.getDocument(ctx.h, doc_id);
  const title = existing ? existing.title : basename(realPath, extname(realPath));
  basis.writeBase(ctx.dataDir, doc_id, doc_version, norm.text);

  try {
    db.tx(ctx.h, () => {
      db.insertDocument(ctx.h, {
        doc_id,
        doc_version,
        sha256_original,
        content_hash,
        title,
        kind,
        source_path: realPath,
        tier: params.tier,
        origin: params.origin,
        authority: params.authority,
        conditions: params.conditions,
        status: 'received',
        created_at: Date.now(),
        registered_at: Date.now(),
      });
      state.transition(ctx.h, {
        doc_id,
        doc_version,
        to: 'normalized',
        actor: 'pipeline',
        reason: 'request_stage',
      });
    });
  } catch (e) {
    // 并发下唯一约束会在这里兜底：另一个请求刚插进去同 sha 的行
    if (/UNIQUE/i.test(String(e?.message))) {
      throw new IngestError('同一份材料正在被另一次请求登记', { code: 'duplicate_race', status: 409 });
    }
    throw e;
  }

  basis.writeReport(ctx.dataDir, doc_id, doc_version, {
    doc_id,
    doc_version,
    title,
    kind,
    source_path: realPath,
    normalize: { warnings: norm.warnings, droppedTags: norm.droppedTags },
    droppedSections: [],
    chunk: null,
    probe: { fingerprint: probe.fingerprint, registered: probe.registered, min: probe.min },
    gate: null,
  });

  const job = runBackground(ctx, { doc_id, doc_version });
  return { doc_id, doc_version, status: 'normalized', job };
}

function runBackground(ctx, key) {
  const k = `${key.doc_id}@${key.doc_version}`;
  if (ctx.jobs.has(k)) return ctx.jobs.get(k);
  const p = (async () => {
    try {
      return await continueIngest(ctx, key);
    } finally {
      // 留住结果给测试读，但不再挡住下一次 resume
      setTimeout(() => ctx.jobs.delete(k), 0).unref?.();
    }
  })();
  ctx.jobs.set(k, p);
  return p;
}

// ---------------------------------------------------------------- ③~⑦

function groupBy(list, key) {
  const m = new Map();
  for (const it of list) {
    const k = it[key];
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(it);
  }
  return m;
}

function prevVersionWithSections(h, doc_id, doc_version) {
  const versions = db.listDocumentVersions(h, doc_id).filter((d) => d.doc_version < doc_version);
  for (let i = versions.length - 1; i >= 0; i--) {
    if (db.countSections(h, doc_id, versions[i].doc_version) > 0) return versions[i].doc_version;
  }
  return null;
}

/**
 * 从当前状态接着往下跑。可以被 startIngest 调度，也可以被 resume 直接调。
 * 已经做过的段不重做：靠"库里有没有产物"判断，不靠内存里的阶段变量。
 */
export async function continueIngest(ctx, { doc_id, doc_version }) {
  const { h } = ctx;
  const started = Date.now();
  let doc = db.getDocument(h, doc_id, doc_version);
  if (!doc) throw new IngestError('文档不存在', { code: 'not_found', status: 404 });

  if (doc.status === 'published' || doc.status === 'superseded') {
    return { doc_id, doc_version, status: doc.status, skipped: true };
  }
  if (doc.status === 'failed') {
    state.transition(h, { doc_id, doc_version, to: 'received', actor: 'pipeline', reason: 'resume' });
    doc = db.getDocument(h, doc_id, doc_version);
  }

  const fail = (stage, reason, retryable = false) => {
    state.transition(h, {
      doc_id,
      doc_version,
      to: 'failed',
      actor: 'pipeline',
      failed_stage: stage,
      reason,
      retryable,
    });
    return { doc_id, doc_version, status: 'failed', failed_stage: stage, reason, retryable };
  };

  // ---- 基底
  const baseRec = basis.readBase(ctx.dataDir, doc_id, doc_version);
  if (!baseRec) return fail('normalize', 'basis_missing', false);
  if (baseRec.hash !== doc.content_hash) return fail('normalize', 'basis_changed', false);
  const base = baseRec.text;

  if (doc.status === 'received') {
    // ② 已经在请求里做完了，这里只是把状态补上（resume 路径靠这条跳过归一）
    state.transition(h, { doc_id, doc_version, to: 'normalized', actor: 'pipeline', reason: 'basis_reused' });
    doc = db.getDocument(h, doc_id, doc_version);
  }

  // ---- ③ 拆结构
  const report = basis.readReport(ctx.dataDir, doc_id, doc_version) || {
    doc_id,
    doc_version,
    title: doc.title,
    warnings: [],
    droppedSections: [],
  };
  report.warnings = [...(report.normalize?.warnings ?? []), ...(report.structureWarnings ?? [])];

  if (db.countSections(h, doc_id, doc_version) === 0) {
    const st = structure(base, { title: doc.title });
    if (st.sections.length === 0) {
      basis.writeReport(ctx.dataDir, doc_id, doc_version, { ...report, structure: st });
      return fail('structure', 'no_usable_sections', false);
    }
    db.tx(h, () => {
      for (const s of st.sections) db.insertSection(h, { ...s, doc_id, doc_version });
    });
    report.structureWarnings = st.warnings;
    report.warnings = [...(report.normalize?.warnings ?? []), ...st.warnings];
    report.droppedSections = st.droppedSections;
    report.droppedRanges = st.droppedRanges;
    report.structure = {
      sections: st.sections.length,
      declared_levels: st.sections.map((s) => s.declared_level),
      effective_levels: st.sections.map((s) => s.effective_level),
    };
    basis.writeReport(ctx.dataDir, doc_id, doc_version, report);
  }
  const sections = db.listSections(h, doc_id, doc_version);

  // ---- ④⑤ 切块 + 差量
  if (db.countChunks(h, doc_id, doc_version) === 0) {
    const prevVersion = prevVersionWithSections(h, doc_id, doc_version);
    let reusedChunks = [];
    let freshSections = sections;
    let diff = null;

    if (prevVersion) {
      const prevSections = db.listSections(h, doc_id, prevVersion);
      const d = dedupe.diffSections(prevSections, sections);
      diff = { prevVersion, reused: d.reused.length, added: d.added.length, removed: d.removed.length };
      const prevChunks = groupBy(db.listChunks(h, doc_id, prevVersion), 'section_id');
      for (const { old, next, delta } of d.reused) {
        for (const c of prevChunks.get(old.section_id) ?? []) {
          reusedChunks.push({
            ...c,
            doc_version,
            section_id: next.section_id,
            title_path: next.title_path,
            span: { start: c.span.start + delta, end: c.span.end + delta },
            content_start: c.span.start + c.overlap_prefix_len + delta,
            text: base.slice(c.span.start + delta, c.span.end + delta),
            dup_of: c.dup_of,
          });
        }
      }
      freshSections = d.added;
    }

    const fresh = chunk(base, freshSections, { exclude: report.droppedRanges ?? [] });
    const freshBySection = groupBy(fresh.chunks, 'section_id');
    const reusedBySection = groupBy(reusedChunks, 'section_id');

    const ordered = [];
    for (const s of sections) {
      const part = reusedBySection.get(s.section_id) ?? freshBySection.get(s.section_id) ?? [];
      ordered.push(...part);
    }

    const ided = assignIds(ordered, doc_id);
    const ordered2 = ided.chunks;
    linkAdjacency(ordered2);
    for (const c of ordered2) {
      c.dup_of = dedupe.markDuplicate(h, { text_hash: c.text_hash, doc_id });
      c.section_first_sentence = c.section_first_sentence || '';
    }
    // 同一标题路径下完全相同的文本会被 assignIds 丢掉后一份（块标识不含序号）
    const idDropped = ided.dropped.map((d) => ({
      reason: d.reason,
      title_path: d.title_path,
      span: d.span,
      detail: '同一标题路径下有一段完全相同的文本，已丢弃后面的那份',
    }));

    db.tx(h, () => {
      for (const c of ordered2) {
        db.insertChunk(h, {
          chunk_id: c.chunk_id,
          doc_version,
          section_id: c.section_id,
          doc_id,
          seq: c.seq,
          span: c.span,
          overlap_prefix_len: c.overlap_prefix_len,
          text: c.text,
          text_hash: c.text_hash,
          adjacent_prev: c.adjacent_prev,
          adjacent_next: c.adjacent_next,
          dup_of: c.dup_of,
          section_first_sentence: c.section_first_sentence,
          status: 'active',
        });
      }
    });

    report.chunk = {
      chunks: ordered2.length,
      reused: reusedChunks.length,
      fresh: fresh.chunks.length,
      diff,
      stats: fresh.stats,
      warnings: [...fresh.warnings, ...idDropped],
      orphans: fresh.orphans,
    };
    basis.writeReport(ctx.dataDir, doc_id, doc_version, report);

    if (fresh.orphans.length) {
      state.transition(h, { doc_id, doc_version, to: 'chunked', actor: 'pipeline', reason: 'chunks_persisted' });
      // 该块不入库、整篇不发布，其余块保留（任务 5.5 的第三档）
      return fail('chunk', `orphan_unmerged:${fresh.orphans.length}`, false);
    }
  }

  if (doc.status === 'normalized') {
    state.transition(h, { doc_id, doc_version, to: 'chunked', actor: 'pipeline', reason: 'chunks_persisted' });
    doc = db.getDocument(h, doc_id, doc_version);
  }

  // ---- ⑥ 向量
  // resume 也是写入型摄入：一批向量要写给 provider，进来时没跑过探针（或跑过但已经
  // 过了一分钟）就补跑一次。spec 要求「每次写入型摄入开始前 MUST 重嵌探针」，
  // 同一任务内复用同一次结果不算违反——那不是「上一次摄入」。
  if (!ctx.probeResult?.ok || Date.now() - (ctx.probeResult.at ?? 0) > PROBE_REUSE_MS) {
    const p = await ctx.probeGate.check(ctx.h);
    if (!p.ok) return fail('probe', p.reason || 'substrate_changed', false);
    ctx.probeResult = { ...p, at: Date.now() };
  }

  const modelVersion = ctx.probeResult?.fingerprint ?? modelVersionOf(h, ctx.config.model);
  if (!modelVersion) return fail('probe', 'probe_baseline_missing', false);

  const deadline = started + Number(ctx.config.job_timeout_ms || 600000);
  let embedded = 0;
  for (;;) {
    const missing = db.listMissingVectorChunks(h, doc_id, doc_version, modelVersion);
    if (missing.length === 0) break;
    if (Date.now() > deadline) return fail('embed', 'job_timeout', true);
    const batch = missing.slice(0, ctx.config.batch);
    let vectors;
    try {
      const r = await withRetry(
        () => ctx.client.embed({ texts: batch.map((c) => c.text), model: ctx.config.model, dim: ctx.config.dim }),
        { attempts: 3, baseMs: 100 }
      );
      vectors = r.vectors;
    } catch (e) {
      const retryable = e instanceof EmbedError ? e.retryable : false;
      return fail('embed', e?.code || 'embed_failed', retryable);
    }
    db.tx(h, () => {
      for (let i = 0; i < batch.length; i++) {
        db.insertVector(h, {
          chunk_id: batch[i].chunk_id,
          model: ctx.config.model,
          model_version: modelVersion,
          dim: ctx.config.dim,
          vec: vectors[i],
        });
      }
    });
    embedded += batch.length;
  }

  if (doc.status === 'chunked') {
    state.transition(h, { doc_id, doc_version, to: 'indexed', actor: 'pipeline', reason: `${embedded} vectors` });
    doc = db.getDocument(h, doc_id, doc_version);
  }

  // ---- ⑦ 发布门槛
  const g = pub.gate(h, { doc_id, doc_version, model_version: modelVersion });
  report.gate = g;
  report.embedding = { model: ctx.config.model, model_version: modelVersion, dim: ctx.config.dim, embedded };
  report.elapsed_ms = Date.now() - started;
  basis.writeReport(ctx.dataDir, doc_id, doc_version, report);

  if (!g.ok) return fail('publish', `gate:${g.reasons.join(',')}`, false);

  const r = pub.publish(h, { doc_id, doc_version });
  return { doc_id, doc_version, status: 'published', superseded: r.superseded, report };
}

// ---------------------------------------------------------------- 运维读接口

/** 能否续跑：失败在「可重来」的段上，且基底还在。 */
export function isResumable(h, ctx, doc) {
  if (doc.status !== 'failed') return false;
  if (!['structure', 'chunk', 'embed', 'publish', 'probe'].includes(doc.failed_stage)) return false;
  return !!basis.readBase(ctx.dataDir, doc.doc_id, doc.doc_version);
}

export function listDocs(h) {
  return db.listDocuments(h).map((d) => ({
    doc_id: d.doc_id,
    doc_version: d.doc_version,
    title: d.title,
    status: d.status,
    tier: d.tier,
    authority: d.authority,
    origin: d.origin,
    kind: d.kind,
    source_path: d.source_path,
    sha256_original: d.sha256_original,
    content_hash: d.content_hash,
    conditions: d.conditions,
    chunks: db.countChunks(h, d.doc_id, d.doc_version),
    sections: db.countSections(h, d.doc_id, d.doc_version),
    failed_stage: d.failed_stage,
    failed_reason: d.failed_reason,
    retryable: d.retryable,
    created_at: d.created_at,
    registered_at: d.registered_at,
  }));
}

export function docDetail(ctx, doc_id, doc_version) {
  const { h } = ctx;
  const doc = db.getDocument(h, doc_id, doc_version);
  if (!doc) return null;
  return {
    ...doc,
    counts: {
      sections: db.countSections(h, doc_id, doc.doc_version),
      chunks: db.countChunks(h, doc_id, doc.doc_version),
      vectors: db.countVectorsForVersion(h, doc_id, doc.doc_version, modelVersionOf(h, ctx.config.model)),
    },
    resumable: isResumable(h, ctx, doc),
    report: basis.readReport(ctx.dataDir, doc_id, doc.doc_version),
    status_log: db.listStatusLog(h, doc_id, doc.doc_version),
  };
}

/** 只做三层预检，不入库、不写文件。 */
export function dedupeCheck(ctx, body) {
  const { path: realPath, size } = resolveSourcePath(body?.path, ctx.sourceDirs);
  if (size > MAX_BYTES) throw new IngestError('文件超过 20MB 上限', { code: 'file_too_large', status: 413 });
  const kind = kindOf(realPath);
  const buf = readFileSync(realPath);
  const sha = createHash('sha256').update(buf).digest('hex');
  const byFile = db.findDocumentBySha(ctx.h, sha);
  if (byFile) {
    return { decision: 'duplicate_file', doc_id: byFile.doc_id, doc_version: byFile.doc_version };
  }
  const norm = normalize(buf, kind);
  if (!norm.text.trim()) return { decision: 'empty' };
  const byContent = db.findDocumentByContentHash(ctx.h, sha256(norm.text));
  if (byContent) {
    return { decision: 'duplicate_content', doc_id: byContent.doc_id, doc_version: byContent.doc_version };
  }
  return { decision: 'new', sections: null, warnings: norm.warnings };
}

/**
 * 启动一致性检查（design D3 / task 8.8）。
 * 状态前进了但产物缺 → 标 failed(permanent, inconsistent)，不自动续跑。
 * 不自动续跑的理由：改十次代码就重启十次，自动续跑等于打十轮 provider。
 */
export function consistencyCheck(ctx) {
  const { h } = ctx;
  const marked = [];
  for (const doc of db.listInFlightVersions(h)) {
    const mv = modelVersionOf(h, ctx.config.model);
    let why = null;
    const sections = db.countSections(h, doc.doc_id, doc.doc_version);
    const chunks = db.countChunks(h, doc.doc_id, doc.doc_version);
    const base = basis.readBase(ctx.dataDir, doc.doc_id, doc.doc_version);

    if (doc.status === 'received' && !base) why = 'no_basis';
    else if (doc.status === 'normalized' && sections === 0) why = 'no_sections';
    else if (doc.status === 'chunked' && chunks === 0) why = 'no_chunks';
    else if (doc.status === 'indexed' && mv && db.countVectorsForVersion(h, doc.doc_id, doc.doc_version, mv) < chunks) {
      why = 'vectors_incomplete';
    }
    if (!why) continue;

    state.transition(h, {
      doc_id: doc.doc_id,
      doc_version: doc.doc_version,
      to: 'failed',
      actor: 'system',
      failed_stage: 'consistency',
      reason: `inconsistent:${why}`,
      retryable: false,
    });
    marked.push({ doc_id: doc.doc_id, doc_version: doc.doc_version, why });
  }
  return { checked: db.listInFlightVersions(h).length, marked };
}

/**
 * 待退回清单（design D14）：只对 tier=base 的已发布材料，逐节看有没有
 * 至少一个可判定的断言。只告警，不拦入库——工具不替人下判决。
 */
const ASSERTION_RULES = [
  { name: '数字加单位', re: /\d+(?:\.\d+)?\s*(?:g|mg|kg|ml|mL|L|mmHg|cm|m|%|℃|°C|次|片|粒|单位|U|mmol|μmol|umol|小时|分钟|天|周|月|年|岁)/ },
  { name: '阈值或区间', re: /[<>≤≥]\s*\d|\d+\s*[~～-]\s*\d+/ },
  { name: '剂量频次', re: /每(?:日|天|周|月|次|晚|早|小时)\s*\d|\d+\s*次\s*\/\s*(?:日|天|周)|一日\s*\d/ },
  { name: '条件连词', re: /(若|如果|当|除非|一旦)[^。；]{0,40}(则|应|需|可|不)/ },
];

export function reviewQueue(h, { doc_id = null } = {}) {
  const docs = db.listDocuments(h).filter((d) => d.tier === 'base' && d.status === 'published');
  const out = [];
  for (const d of docs) {
    if (doc_id && d.doc_id !== doc_id) continue;
    const chunks = db.listChunks(h, d.doc_id, d.doc_version);
    const sections = db.listSections(h, d.doc_id, d.doc_version);
    for (const s of sections) {
      const texts = chunks.filter((c) => c.section_id === s.section_id).map((c) => c.text);
      const joined = texts.join('\n');
      const hit = ASSERTION_RULES.find((r) => r.re.test(joined));
      if (!hit) {
        out.push({
          doc_id: d.doc_id,
          doc_version: d.doc_version,
          section_id: s.section_id,
          title_path: s.title_path,
          span: s.span,
          reason: 'no_decidable_assertion',
          chars: joined.length,
        });
      }
    }
  }
  return out;
}
