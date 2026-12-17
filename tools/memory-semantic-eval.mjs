// 语义召回离线评估（`M009` Phase 4）：词面 vs 语义 的 recall@8 对照。
//
// 纪律：**没有真实标注集就 blocked，不造合成数据凑绿**（与 `acceptance.mjs` D10 同口径）。
// 评测集：`tools/eval/memory-set.jsonl`，一行一例：
//   {"id":"c1","patient_id":"p1","query":"上次说的口味还重吗",
//    "memories":[{"kind":"lifestyle","key":"lifestyle.diet.salt","text":"吃饭口重",
//                 "source_type":"patient_said","confirmed":true,"sensitivity":"S1"}],
//    "expected_keys":["lifestyle.diet.salt"]}
//
// 跑法：
//   node tools/memory-semantic-eval.mjs                # 默认读 tools/eval/memory-set.jsonl
//   node tools/memory-semantic-eval.mjs --set <path>    # 指定别的标注集
// 需要 `app/.env` 里的 ZHIPU_API_KEY（真实 embedding）；缺 key 同样 blocked。

import { existsSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// 与 app/server.mjs 同一套 .env 读取（不引依赖）
for (const rel of ['app/.env', '.env']) {
  const f = join(ROOT, rel);
  if (!existsSync(f)) continue;
  for (const line of readFileSync(f, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const argSet = (() => {
  const i = process.argv.indexOf('--set');
  return i >= 0 ? process.argv[i + 1] : null;
})();
const SET = argSet ?? join(ROOT, 'tools', 'eval', 'memory-set.jsonl');

function blocked(reason) {
  console.log(`BLOCKED  ${reason}`);
  console.log('  语义召回保持关闭（`MEMORY_SEMANTIC` 默认 off）；等真实标注集到了再跑本脚本。');
  process.exit(0);
}

if (!existsSync(SET)) blocked(`缺标注集 ${SET}（真实脱敏会话，不许合成）`);

const cases = readFileSync(SET, 'utf8')
  .split('\n')
  .map((l) => l.trim())
  .filter((l) => l && !l.startsWith('//'))
  .map((l, i) => {
    try {
      return JSON.parse(l);
    } catch (e) {
      throw new Error(`第 ${i + 1} 行不是合法 JSON：${e.message}`);
    }
  });
if (!cases.length) blocked(`${SET} 里没有用例`);

const { open, close } = await import('../runtime/db.mjs');
const { createStore } = await import('../runtime/store.mjs');
const { recallMemory, recallMemorySemantic, SEMANTIC_FLOOR } = await import('../runtime/memory.mjs');
const { resolveClient, loadConfig } = await import('../kb/embed/client.mjs');

let embedder = null;
try {
  const cfg = loadConfig();
  const client = resolveClient();
  embedder = {
    model: cfg.model,
    dim: cfg.dim,
    embed: ({ texts }) => client.embed({ texts, model: cfg.model, dim: cfg.dim }),
  };
} catch (e) {
  blocked(`拿不到 embedding 客户端：${e?.message || e}（需要 ZHIPU_API_KEY）`);
}

const recallAt8 = (out, expected) => {
  const got = new Set(out.recalled.map((r) => r.key));
  const hit = expected.filter((k) => got.has(k)).length;
  return expected.length ? hit / expected.length : 1;
};

const rows = [];
for (const [i, c] of cases.entries()) {
  const expected = Array.isArray(c.expected_keys) ? c.expected_keys : [];
  const dir = mkdtempSync(join(tmpdir(), 'memory-sem-eval-'));
  const h = open(join(dir, 'patient.sqlite'), { snapshot_dir: join(dir, 'snap') });
  const clock = { t: 1_700_000_000_000 + i * 60_000 };
  const store = createStore(h, { now: () => clock.t });
  try {
    const patient = String(c.patient_id ?? `p_eval_${i}`);
    store.ensurePatient({ id: patient });
    const session = store.openSession({ patient_id: patient }).session;
    for (const m of c.memories ?? []) {
      store.proposeMemory({
        patient_id: patient,
        kind: m.kind,
        key: m.key,
        value_text: m.text,
        source_type: m.source_type ?? 'patient_said',
        confirmed: m.confirmed === true,
        sensitivity: m.sensitivity,
        importance: m.importance,
        source_session_id: session.id,
      });
    }

    const opts = { store, patient_id: patient, text: String(c.query ?? ''), turn_no: 2, now: () => clock.t };
    const lexical = recallMemory(opts);
    const semantic = await recallMemorySemantic({ ...opts, embedder });
    rows.push({
      id: c.id ?? i + 1,
      expected: expected.length,
      lexical: recallAt8(lexical, expected),
      semantic: recallAt8(semantic, expected),
      gate: semantic.gate.pass,
      semantic_enabled: semantic.semantic?.enabled ?? false,
      semantic_error: semantic.semantic?.error ?? null,
    });
  } finally {
    try {
      close(h);
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
}

const mean = (k) => rows.reduce((n, r) => n + r[k], 0) / rows.length;
const lx = mean('lexical');
const sm = mean('semantic');
const errors = rows.filter((r) => r.semantic_error).length;

console.log(`语义召回离线评估：${rows.length} 例，floor=${SEMANTIC_FLOOR}，嵌入模型=${embedder.model}`);
for (const r of rows) {
  console.log(
    `  ${String(r.id).padEnd(8)} 期望 ${r.expected} 条 | 词面 ${(r.lexical * 100).toFixed(0)}% | 语义 ${(r.semantic * 100).toFixed(0)}%` +
      (r.semantic_error ? `（语义失败：${r.semantic_error}）` : '')
  );
}
console.log(`  汇总：词面 recall@8 = ${(lx * 100).toFixed(1)}% / 语义 recall@8 = ${(sm * 100).toFixed(1)}% / 语义失败 ${errors} 例`);
console.log(
  lx > 0 && sm >= lx
    ? '  → 语义不劣于词面；是否开 `MEMORY_SEMANTIC` 仍需隐私评审（`M009` Phase 4 退出条件）。'
    : '  → 词面基线更高或没有证据支持语义；保持关闭。'
);

process.exit(errors === rows.length ? 1 : 0);
