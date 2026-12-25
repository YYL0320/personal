// 设置（`M012` §11.5 / §12）：账号、运行开关、版本、数据，全部只读；危险操作没有。
// 密钥只报存在性；改开关必须改 .env 并重启。

import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { LEGACY_VERSION, V2_VERSION } from '../../../runtime/prompt.mjs';
import { loadConfig } from '../../../runtime/config.mjs';
import { fileStat } from '../files.mjs';
import { success } from '../http.mjs';

const pick = (env, keys) =>
  keys.map((k) => ({
    key: k,
    value: k.startsWith('ADMIN_') && k !== 'ADMIN_USER' ? (env[k] ? '已配置' : '未配置') : env[k] ?? null,
    set: env[k] != null && env[k] !== '',
  }));

export function get(ctx) {
  const env = ctx.env;
  const summary = ctx.adminSummary?.() ?? {};

  let config = null;
  let configError = null;
  try {
    const cfg = loadConfig({ persona_snapshot: false });
    config = {
      version: cfg.version,
      persona: { version: cfg.persona?.version ?? null, degraded: cfg.persona?.degraded ?? [] },
      guardrails: cfg.guardrails?.version ?? null,
      affect: cfg.affect?.version ?? null,
      condition: { file: cfg.condition?.file ?? null, version: cfg.condition?.version ?? null },
      conditions: cfg.conditions ?? [],
      prompt_version: V2_VERSION,
      prompt_legacy_version: LEGACY_VERSION,
    };
  } catch (e) {
    configError = String(e?.message || e);
  }

  const patient = ctx.store
    ? (() => {
        try {
          const h = ctx.store.dbHealth();
          return { file: h.file, bytes: h.bytes, schema_version: h.schema_version, latest_version: h.latest_version };
        } catch (e) {
          return { error: String(e?.message || e) };
        }
      })()
    : { not_ready: true };

  const kb = ctx.kb
    ? (() => {
        const info = ctx.kb.info();
        const st = fileStat(info.file);
        return { file: info.file, bytes: st.bytes, model: info.model, dim: info.dim };
      })()
    : { not_ready: true };

  let snapshots = [];
  try {
    snapshots = readdirSync(join(ctx.dataDir, 'snapshots')).map((f) => {
      const st = fileStat(join(ctx.dataDir, 'snapshots', f));
      return { file: f, bytes: st.bytes, mtime: st.mtime };
    });
  } catch {
    snapshots = [];
  }

  let sourcesCount = 0;
  try {
    sourcesCount = readdirSync(join(ctx.dataDir, 'sources')).length;
  } catch {
    sourcesCount = 0;
  }

  return success({
    account: {
      user: summary.user ?? null,
      configured: Boolean(summary.configured),
      ttl_ms: summary.ttl_ms ?? null,
      sessions: ctx.sessionCount ?? null,
      last_login: null,
      last_login_note: '登录审计属 admin-console-p2（admin_audit）',
    },
    switches: pick(env, [
      'MEMORY_RECALL',
      'MEMORY_SEMANTIC',
      'MEMORY_SEMANTIC_CLIENT',
      'HARNESS_TOOL_LOOP',
      'HARNESS_DEV',
      'HOST',
      'PORT',
      'ADMIN_USER',
      'ADMIN_PASSWORD_HASH',
      'ADMIN_SESSION_TTL_MS',
    ]),
    versions: {
      config,
      config_error: configError,
      lexicon: ctx.kb ? ctx.kb.admin.currentIndexGeneration().lexicon_version : null,
      index_snapshot: ctx.kb ? ctx.kb.admin.currentIndexGeneration().index_snapshot : null,
      admin_build: fileStat(join(ctx.distDir, 'index.html')),
    },
    data: {
      patient,
      kb,
      snapshots,
      sources_count: sourcesCount,
      data_dir: ctx.dataDir,
    },
    note: '改开关必须改 .env 并重启服务；config 版本号是内容哈希，后台不提供编辑',
  });
}
