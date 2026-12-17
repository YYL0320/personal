// 衰减批处理（`M009` §5.6 / `memory-decay-merge`）：离线每周跑，**不在回合路径**。
//
// 两件事：
//   1. 记忆条目：`importance × 0.5^(age/half_life) < 0.15`、`use_count=0`、非豁免 → 置 `decay_at`（软归档，不删行）；
//   2. 情节：`decay_at` 为空的按 `occurred_at + half_life` 回填（巩固时已写的新数据会跳过）。
//
// 跑法：node tools/memory-decay.mjs
// 审计：归档走 `memory_audit(action='update', reason='decay')`，只记 id 与原因。

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DB = process.env.PATIENT_DB_PATH || join(ROOT, 'data', 'patient.sqlite');

const { open, close } = await import('../runtime/db.mjs');
const { createStore } = await import('../runtime/store.mjs');
const { decayScore, decayAtOf, isDecayExempt, DECAY_ARCHIVE_FLOOR } = await import('../runtime/memory.mjs');

if (!existsSync(DB)) {
  console.log(`跳过：患者库不存在 ${DB}`);
  process.exit(0);
}

const now = Date.now();
const h = open(DB);
const store = createStore(h);
let archived = 0;
let marked = 0;

for (const patient_id of store.listPatients()) {
  const items = store.listMemoryItems(patient_id, { limit: 2000 }).filter((r) => r.decay_at == null);
  const victims = items.filter(
    (r) => !isDecayExempt(r) && (r.use_count ?? 0) === 0 && decayScore(r, now) < DECAY_ARCHIVE_FLOOR
  );
  if (victims.length) {
    const r = store.archiveMemory({ patient_id, ids: victims.map((v) => v.id), at: now });
    archived += r.archived ?? 0;
  }

  for (const ev of store.listMemoryEvents(patient_id, { limit: 2000 })) {
    if (ev.decay_at != null) continue;
    const at = decayAtOf(ev.event_type, ev.occurred_at);
    if (at == null) continue;
    const r = store.markEventDecay({ patient_id, ids: [ev.id], decay_at: at });
    marked += r.marked ?? 0;
  }
}

close(h);
console.log(`衰减完成：归档记忆 ${archived} 条，回填情节归档时间 ${marked} 条（阈值 ${DECAY_ARCHIVE_FLOOR}）`);
