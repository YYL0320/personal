// 人格系统（`M012` §10）：设计态 / 实现态矩阵。
//
// 硬规矩：只显示「设计有 / 代码有 / 未实现」与证据（文件、版本、lint），
// 不把 `M011` 的示例文案当成当前值，也不编造素材或情绪数值（Q9 / A17）。

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../../../runtime/config.mjs';
import { fileStat } from '../files.mjs';
import { success } from '../http.mjs';

const row = (block, design, code, status, change, evidence) => ({ block, design, code, status, change, evidence });

export function get(ctx) {
  const root = ctx.root;
  const has = (rel) => existsSync(join(root, rel));
  const dirCount = (rel) => {
    try {
      return readdirSync(join(root, rel)).filter((f) => f.endsWith('.json') || f.endsWith('.md')).length;
    } catch {
      return 0;
    }
  };

  let persona = null;
  let configError = null;
  try {
    persona = loadConfig({ persona_snapshot: false }).persona ?? null;
  } catch (e) {
    configError = String(e?.message || e);
  }

  const fragments = dirCount('config/persona');
  const hasMeta = has('config/persona/00-meta.json');
  const lifePool = fileStat(join(root, 'data', 'persona', 'life-pool.jsonl'));
  const applied = (() => {
    try {
      return (ctx.store?.dbHealth().applied ?? []).map((m) => m.name);
    } catch {
      return [];
    }
  })();

  const rows = [
    row(
      '人设集五块',
      'M011 §3.1',
      hasMeta ? `config/persona/（${fragments} 个文件，00-meta.json 已建）` : '只有 config/persona.json 或都没有',
      hasMeta ? 'ok' : 'not_implemented',
      hasMeta ? '' : 'persona-system',
      persona ? `人设版本 ${persona.version ?? '未知'}` : `配置读取失败：${configError ?? '未知'}`
    ),
    row(
      '片段与版本',
      'M011 §3.4–§3.5',
      has('runtime/persona.mjs') ? 'runtime/persona.mjs（解析 / 选材 / 快照 / 降级）' : '无',
      has('runtime/persona.mjs') && hasMeta ? 'ok' : 'not_implemented',
      'persona-system',
      hasMeta ? '快照写在 data/persona/versions/<version>/' : '片段目录未建'
    ),
    row(
      'lint L1–L8',
      'M011 §3.6',
      has('tools/persona-lint.mjs') ? 'tools/persona-lint.mjs + runtime/persona.mjs 的 lintPersona' : '无',
      has('tools/persona-lint.mjs') ? 'ok' : 'not_implemented',
      'persona-system',
      persona?.lint ? `lint 错误 ${persona.lint.errors?.length ?? 0} 条` : '未运行'
    ),
    row(
      '温度 T0–T4 与声音',
      'M011 §6.7',
      has('runtime/warmth.mjs') ? 'runtime/warmth.mjs（estimateWarmth / ttsPlan）+ session_memory.warmth_tier' : '无',
      has('runtime/warmth.mjs') ? 'ok' : 'not_implemented',
      'memory-warmth',
      '`/api/tts` 只收 warmth_tier，instruct 一律 400'
    ),
    row(
      '生活素材池',
      'M011 §5',
      lifePool.exists ? `data/persona/life-pool.jsonl（${lifePool.bytes} 字节）` : 'data/persona/life-pool.jsonl 不存在',
      lifePool.exists ? 'ok' : 'not_implemented',
      'persona-life-pool',
      lifePool.exists ? '只读列表，v1 不做编辑 UI' : '不提供「生成素材」按钮'
    ),
    row(
      '情绪状态',
      'M011 §6.9',
      applied.includes('affect-state-v1') ? 'runtime/affect.mjs + affect_state 表 + P14' : '无',
      applied.includes('affect-state-v1') ? 'ok' : 'not_implemented',
      'affect-state',
      '两维：舒服度 / 精力；读时半衰回落，不写库'
    ),
    row(
      '单回合编排',
      'M011 §6.10',
      has('runtime/orchestrate.mjs') ? 'runtime/orchestrate.mjs（一次快照 + 并行取数）+ runtime/outbox.mjs' : '无',
      has('runtime/orchestrate.mjs') ? 'ok' : 'not_implemented',
      'turn-orchestration',
      '真实链路以会话详情的 timings / step_log 为准'
    ),
  ];

  return success({
    rows,
    persona: persona
      ? {
          name: persona.name ?? null,
          role: persona.role ?? null,
          address: persona.address ?? null,
          style: persona.style ?? null,
          version: persona.version ?? null,
          kind: persona.kind ?? 'set',
          degraded: persona.degraded ?? [],
          lint_errors: persona.lint?.errors?.length ?? null,
        }
      : null,
    config_error: configError,
    note: '未实现项显示 not_implemented，不显示 0 值或样例文案（M012 §10.7）',
    count: rows.length,
  });
}
