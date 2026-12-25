// 回放（tasks 3.6）：拿一个回合的 `pack_hash`，从库里重算一遍，能对上才叫可回放。
//
//   node tools/replay.mjs <turn_id> [--db data/patient.sqlite] [--json]
//
// 重算口径：只把「库里没有的东西」（进度、压缩标记、分钟数、模型 ID）从
// `context_manifest.dropped_json` 取回来，其余（最近 6 轮、患者原话、画像、议程、配置）
// 全部从库里重新读。拿存下来的快照直接比 hash 是作弊，那样永远对得上。
//
// legacy 回合（`prompt_version=legacy-1`）也能回放：步骤 0 留下的回合不该变成孤儿。

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

import { DEFAULT_PERSONA_VERSIONS_DIR, loadPersonaSnapshot } from '../runtime/persona.mjs';

export async function replayTurn({ h, config, store, turn_id }) {
  const db = await import('../runtime/db.mjs');
  const { buildV2Pack, buildLegacyPack } = await import('../runtime/prompt.mjs');
  const { createToolRunner } = await import('../runtime/tools.mjs');

  const turn = db.one(h, 'SELECT * FROM turns WHERE id = ?', turn_id);
  if (!turn) throw new Error(`找不到回合：${turn_id}`);
  const session = store.getSession(turn.session_id);
  if (!session) throw new Error(`回合 ${turn_id} 的会话不存在`);

  const manifest = db.one(h, 'SELECT * FROM context_manifest WHERE turn_id = ? ORDER BY at DESC LIMIT 1', turn_id);
  let dropped = null;
  try {
    dropped = manifest?.dropped_json ? JSON.parse(manifest.dropped_json) : null;
  } catch {
    dropped = null;
  }

  const transcript = store.getTranscript(session.id);
  const turns = store
    .recentTurns(session.id, 6, { before_turn_no: turn.turn_no })
    .map((t) => ({ ...t, patient_text: transcript.find((x) => x.turn_no === t.turn_no)?.patient_text ?? null }));
  const profileAll = store.listProfile(session.patient_id, { limit: 200 });
  // 回合内写过画像时，重放不能拿「现在的画像」——用 A7 组装时落进 manifest 的快照过滤（D6）
  const profileIds = Array.isArray(dropped?.profile_ids) ? new Set(dropped.profile_ids) : null;
  const profile = profileIds ? profileAll.filter((p) => profileIds.has(p.id)) : profileAll;
  const sm = store.getSessionMemory(session.id);
  // P10 的时间基准取回合创建时刻（`turns.created_at`），不是「现在」——否则重放必然不同
  const now = turn.created_at ?? session.started_at;

  let pack;
  let personaSnapshotMissing = false;
  if (String(turn.prompt_version ?? '').startsWith('legacy')) {
    pack = buildLegacyPack({
      session,
      turns,
      profile,
      summary: session.summary_text,
      agenda: { next_agenda: sm?.next_agenda, pending: profile.filter((p) => p.needs_confirm) },
      now,
    });
  } else {
    const progress = dropped?.progress ?? { window: 'W_BASE' };
    const runner = createToolRunner({ store, session_id: session.id, patient_id: session.patient_id });
    // 人设按 manifest 的版本取快照（`M011` §6.5）：人设改了，旧回合也要按旧材料重建
    const wantedVersion = dropped?.persona_version ?? null;
    let persona = config?.persona;
    if (wantedVersion && persona?.version !== wantedVersion) {
      const snapshot = loadPersonaSnapshot(wantedVersion, { rootDir: DEFAULT_PERSONA_VERSIONS_DIR });
      if (snapshot) persona = snapshot;
      else personaSnapshotMissing = true;
    }
    // P12 的召回内容按回合当时的清单回放：记忆后面会变，只按 id 重查会漂移（M009 §6.5）
    const mem = dropped?.memory ?? null;
    pack = buildV2Pack({
      persona,
      warmth_tier: dropped?.warmth_tier ?? 1,
      // 状态按当时记录回放（`M011` §6.9.5）：旧回合没有该字段则回基础态
      affect: dropped?.affect_before ?? undefined,
      affect_version: dropped?.affect_version ?? null,
      guardrails: config?.guardrails,
      condition: config?.condition,
      session,
      // 有快照就用快照（哪怕是 null）；旧回合没有该字段才回退到当前摘要
      summary: dropped && 'summary' in dropped ? dropped.summary : (sm?.rolling_summary ?? session.summary_text ?? null),
      turns,
      profile,
      agenda: { next_agenda: sm?.next_agenda, pending: profile.filter((p) => p.needs_confirm) },
      progress,
      tools: runner.visibleTools(progress.window ?? 'W_BASE'),
      // P13 用与实时相同的口径重建：只取被回放回合之前的台账（不可变行，无需快照）
      evidence: store.listEvidence(session.id, { before_turn_no: turn.turn_no, limit: 12 }),
      memory: mem?.items ?? [],
      memory_ids: mem?.recalled_ids ?? [],
      memory_snapshot_version: mem?.snapshot ?? null,
      memory_policy_version: mem?.policy_version ?? null,
      model: dropped?.model ?? null,
      registry_version: dropped?.registry_version ?? null,
      compaction: dropped?.compaction ?? [],
      minutes: dropped?.minutes ?? 30,
      now,
    });
  }

  const toolCalls = db.all(h, 'SELECT * FROM turn_tool_calls WHERE turn_id = ? ORDER BY seq', turn_id);
  const isLegacy = String(turn.prompt_version ?? '').startsWith('legacy');
  // legacy 的 P9 证据原文当时在提示词里、没有单独落库，所以它的 hash 重算不出来；
  // 这是回滚路径的已知边界，明说而不是静默判失败。
  const legacyLimited = isLegacy;
  const diff = pack.pack_hash === turn.pack_hash ? [] : pack.slots.map((s) => s.id);

  return {
    ok: pack.pack_hash === turn.pack_hash,
    legacy_limited: legacyLimited,
    reason: legacyLimited
      ? 'legacy 回合的 P9 证据原文没落库（当时在提示词里，不在 tool 消息里），只能按 retrieval_json.result_ids 追溯'
      : null,
    turn_id,
    version: pack.version,
    stored_hash: turn.pack_hash,
    replayed_hash: pack.pack_hash,
    diff_slots: diff,
    tokens: pack.tokens,
    persona_snapshot_missing: personaSnapshotMissing,
    // 调试台（`app/public/harness.html`）要看到「模型当时看到什么」：槽内容与进度快照都带出来
    progress: dropped?.progress ?? null,
    model: dropped?.model ?? null,
    slots: pack.slots.map((s) => ({
      id: s.id,
      title: s.title,
      budget: s.budget,
      tokens: s.tokens,
      content: s.content,
      chars: s.content.length,
    })),
    tool_calls: toolCalls.map((r) => ({ seq: r.seq, tool: r.tool, code: r.code, args_hash: r.args_hash })),
  };
}

// ---------------------------------------------------------------- CLI

const isMain = process.argv[1] && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href;

if (isMain) {
  const turnId = process.argv[2];
  const asJson = process.argv.includes('--json');
  const dbIdx = process.argv.indexOf('--db');
  const file = dbIdx > -1 ? process.argv[dbIdx + 1] : join(ROOT, 'data', 'patient.sqlite');

  if (!turnId) {
    console.log('用法：node tools/replay.mjs <turn_id> [--db <path>] [--json]');
    process.exitCode = 1;
  } else {
    const db = await import('../runtime/db.mjs');
    const { createStore } = await import('../runtime/store.mjs');
    const { loadConfig } = await import('../runtime/config.mjs');
    const h = db.open(file, { snapshot_dir: join(ROOT, 'data', 'snapshots') });
    const store = createStore(h);
    try {
      const out = await replayTurn({ h, config: loadConfig(), store, turn_id: turnId });
      if (asJson) console.log(JSON.stringify(out, null, 2));
      else {
        console.log(`回合 ${out.turn_id}（${out.version}）`);
        console.log(`  存的 hash：${out.stored_hash}`);
        console.log(`  重算 hash：${out.replayed_hash}`);
        if (out.ok) console.log('  结论：一致');
        else if (out.legacy_limited) console.log(`  结论：部分可回放——${out.reason}`);
        else console.log(`  结论：不一致（槽 ${out.diff_slots.join(',')}）`);
        console.log(`  工具往返：${out.tool_calls.map((c) => `#${c.seq} ${c.tool}/${c.code}`).join('，') || '无'}`);
      }
      const strict = process.argv.includes('--strict');
      if (!out.ok && (!out.legacy_limited || strict)) process.exitCode = 1;
    } finally {
      db.close(h);
    }
  }
}
