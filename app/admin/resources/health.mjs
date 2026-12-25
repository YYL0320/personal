// 健康状况（`M012` §11.3）：九类卡片，每张给状态 + 证据 + 修复入口。
//
// 三条硬规矩：
//   1. 拿不到证据就是 `unknown`，不许显示 `ok`；
//   2. 文件不存在是 `not_ready` / `not_implemented`，不是 0；
//   3. 全部只读，不提供「一键修复」，也不自动重试。

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../../../runtime/config.mjs';
import { evalIndex, fileStat, readJson, retrievalHealth } from '../files.mjs';
import { success } from '../http.mjs';

const card = (id, title, status, evidence, fix) => ({ id, title, status, evidence, fix });

const mb = (bytes) => (bytes == null ? null : Math.round((bytes / 1024 / 1024) * 10) / 10);

export function get(ctx) {
  const now = ctx.now();
  const cards = [];

  // 1) 服务
  const host = ctx.env.HOST || '127.0.0.1';
  const port = ctx.env.PORT || '5180';
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(host);
  cards.push(
    card(
      'service',
      '服务',
      loopback ? 'ok' : 'warn',
      `Node ${process.version} · ${host}:${port} · 已运行 ${Math.round((ctx.uptime ?? 0) / 60000)} 分钟 · HARNESS_DEV=${ctx.env.HARNESS_DEV === '1' ? '1' : '0'}`,
      loopback ? '' : '绑定非回环地址：后台仍只接受本机请求（M012 §3.6）'
    )
  );

  // 2) 患者库
  if (!ctx.store) {
    cards.push(card('patient_db', '患者库', 'not_ready', '患者库还没建（先跑一回合）', 'node app/server.mjs 后打开患者端说一句'));
  } else {
    try {
      const h = ctx.store.dbHealth();
      const behind = h.schema_version < h.latest_version;
      cards.push(
        card(
          'patient_db',
          '患者库',
          behind || h.fk_violations ? 'warn' : 'ok',
          `${h.file} · ${mb(h.bytes)}MB · schema v${h.schema_version}/${h.latest_version} · 外键违规 ${h.fk_violations}`,
          behind ? '迁移落后：重启服务会自动前进（先快照）' : h.fk_violations ? '外键有违规行，先查数据来源' : ''
        )
      );
    } catch (e) {
      cards.push(card('patient_db', '患者库', 'error', String(e?.message || e), '检查 PATIENT_DB_PATH 与文件权限'));
    }
  }

  // 3) 知识库
  if (!ctx.kb) {
    cards.push(card('kb', '知识库', 'not_ready', '知识库模块没能初始化，/api/kb/* 返回 503', '看服务启动日志里的「知识库未就绪」'));
  } else {
    const info = ctx.kb.info();
    const st = fileStat(info.file);
    const marked = ctx.kb.check?.marked?.length ?? 0;
    const checkError = ctx.kb.check?.error ?? null;
    cards.push(
      card(
        'kb',
        '知识库',
        checkError ? 'error' : marked ? 'warn' : 'ok',
        `${info.file} · ${mb(st.bytes)}MB · 启动检查 ${ctx.kb.check?.checked ?? 0} 篇，标记 ${marked} 篇${checkError ? ` · ${checkError}` : ''}`,
        marked ? '标记行说明产物缺件：看资料中心「摄入作业」后决定是否续跑' : ''
      )
    );
  }

  // 4) 检索
  const rh = retrievalHealth(ctx.dataDir);
  if (!rh.ok) {
    cards.push(
      card('retrieval', '检索', 'unknown', rh.missing ? '没有 data/retrieval-health.json' : rh.error, '跑一次检索后生成本地健康快照')
    );
  } else if (!Number.isFinite(rh.at)) {
    cards.push(card('retrieval', '检索', 'unknown', '健康快照没有可解析的 checked_at', '重跑一次检索'));
  } else {
    const ageH = Math.round(((now - rh.at) / 3600000) * 10) / 10;
    const lexical = rh.path_status?.lexical?.status ?? 'unknown';
    const semantic = rh.path_status?.semantic?.status ?? 'unknown';
    const bothDown = lexical === 'down' && semantic === 'down';
    let status = 'ok';
    if (ageH > 24) status = 'unknown';
    else if (bothDown) status = 'error';
    else if (rh.verdict_cap && rh.verdict_cap !== 'full') status = 'warn';
    cards.push(
      card(
        'retrieval',
        '检索',
        status,
        `快照 ${new Date(rh.at).toISOString()}（${ageH} 小时前）· 词面 ${lexical} / 语义 ${semantic} · verdict_cap=${rh.verdict_cap ?? 'unknown'} · 池 ${rh.pool_size ?? '?'} 块`,
        status === 'unknown' ? '快照超过 24 小时，只能标未知' : status === 'warn' ? '有未校准阈值，判决上限受限' : ''
      )
    );
  }

  // 5) 模型与密钥
  const m = ctx.models ?? {};
  const mimo = Boolean(ctx.env.MIMO_API_KEY);
  const zhipu = Boolean(ctx.env.ZHIPU_API_KEY);
  const missing = [];
  if (!m.llm) missing.push('对话模型');
  if (!m.asr) missing.push('ASR 模型');
  if (!m.tts) missing.push('TTS 模型');
  if (!mimo) missing.push('MIMO_API_KEY');
  cards.push(
    card(
      'models',
      '模型',
      missing.length ? 'error' : 'ok',
      `对话 ${m.llm ?? '未配置'} · ASR ${m.asr ?? '未配置'} · TTS ${m.tts ?? '未配置'} · MIMO_API_KEY ${mimo ? '已配置' : '缺失'} · ZHIPU_API_KEY ${zhipu ? '已配置' : '缺失'}`,
      missing.length ? `缺：${missing.join(' / ')}（只报存在性，不回显值）` : ''
    )
  );

  // 6) 评测
  const ev = evalIndex(ctx.dataDir);
  if (!ev.ok) {
    cards.push(
      card('eval', '评测', 'not_implemented', ev.missing ? '没有 data/eval/index.json' : ev.error, '评测器未落地，见 M010；先在 CLI 跑并写索引')
    );
  } else {
    const runs = Array.isArray(ev.value?.runs) ? ev.value.runs : [];
    const latest = runs[runs.length - 1] ?? null;
    cards.push(
      card(
        'eval',
        '评测',
        latest ? 'ok' : 'empty',
        latest ? `${runs.length} 次运行 · 最近 ${latest.run_id} ${latest.verdict ?? ''}` : '索引存在但还没有运行记录',
        ''
      )
    );
  }

  // 7) 人格
  const personaDir = join(ctx.root, 'config', 'persona');
  try {
    const cfg = loadConfig({ persona_snapshot: false });
    const p = cfg.persona ?? {};
    const degraded = Array.isArray(p.degraded) ? p.degraded : [];
    const lintErrors = p.lint?.errors?.length ?? 0;
    const setExists = existsSync(join(personaDir, '00-meta.json'));
    const status = lintErrors ? 'error' : degraded.length || !setExists ? 'warn' : 'ok';
    cards.push(
      card(
        'persona',
        '人格',
        status,
        `config/persona/ ${setExists ? '已建' : '未建'} · 人设版本 ${p.version ?? '未知'} · lint 错误 ${lintErrors} · 降级 ${degraded.join(',') || '无'}`,
        status === 'ok' ? '' : '看人格页的设计态 / 实现态矩阵'
      )
    );
  } catch (e) {
    cards.push(card('persona', '人格', 'error', String(e?.message || e), 'config 校验失败会拦住启动，先修配置'));
  }

  // 8) 形象资产
  const modelDir = join(ctx.root, 'avatar', 'models');
  let vrms = [];
  try {
    vrms = readdirSync(modelDir).filter((f) => f.endsWith('.vrm'));
  } catch {
    vrms = [];
  }
  const cal = readJson(join(ctx.root, 'avatar', 'lipsync', 'calibration.json'));
  const calibrated = cal.ok ? cal.value?.meta?.calibrated === true : null;
  cards.push(
    card(
      'avatar',
      '形象资产',
      !vrms.length ? 'error' : calibrated === false ? 'warn' : calibrated === null ? 'unknown' : 'ok',
      `${vrms.length} 个 VRM · 口型标定 calibrated=${calibrated === null ? 'unknown' : calibrated}`,
      calibrated === false ? '均衡 / 微笑系数仍是初始值（L0-B 主观标定未做）' : ''
    )
  );

  // 9) 后台
  const dist = fileStat(join(ctx.distDir, 'index.html'));
  const admin = ctx.adminSummary?.() ?? {};
  cards.push(
    card(
      'admin',
      '后台',
      !dist.exists ? 'not_ready' : admin.configured ? 'ok' : 'warn',
      `dist ${dist.exists ? new Date(dist.mtime).toISOString() : '缺失'} · 管理员 ${admin.configured ? '已配置' : '未配置'} · 仅回环`,
      !dist.exists ? 'npm --prefix admin run build' : admin.configured ? '' : '配 ADMIN_USER / ADMIN_PASSWORD_HASH'
    )
  );

  const summary = cards.reduce((acc, c) => {
    acc[c.status] = (acc[c.status] || 0) + 1;
    return acc;
  }, {});
  return success({ cards, summary, checked_at: now });
}
