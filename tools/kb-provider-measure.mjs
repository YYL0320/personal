// 向量 provider 实测：跑掉 `tasks.md` 1.1–1.4 那四条「只能靠真 key 才知道」的事。
//
//   node tools/kb-provider-measure.mjs [--write]
//
// 1.1 key 可用性        → 一次最小请求
// 1.2 响应里的 model 串 → provider 返回的 `model` 原值（版本串拿不到，探针基线靠它之外的信息）
// 1.3 单条 token 边界   → 逐步加长，找出被拒的长度，换算成保守上限
// 1.4 批大小            → 16 / 32 / 64 各跑一遍，看哪一档稳定
//
// `--write` 会把结果写回 `kb/embed/config.json` 的 `measured`，并按实测把 `batch` 定下来。
// 不带参数只打印，不改文件——先看数再决定，比改完再回滚便宜。
//
// 它会真的花钱（很便宜：几百分之一元）。不要把 `ZHIPU_API_KEY` 打进日志。

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createZhipuClient, loadConfig, EmbedError } from '../kb/embed/client.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONFIG = join(HERE, '..', 'kb', 'embed', 'config.json');
const WRITE = process.argv.includes('--write');

const key = process.env.ZHIPU_API_KEY;
if (!key) {
  console.error('缺少 ZHIPU_API_KEY。写进 app/.env 后：set -a; . app/.env; set +a');
  process.exit(2);
}

const config = loadConfig();
const client = createZhipuClient({ apiKey: key, baseUrl: config.base_url, timeoutMs: 60000 });

const filled = (n, seed = '高血压') => {
  const out = [];
  for (let i = 0; i < n; i++) out.push(`${seed}${i}：` + '基层高血压防治管理指南中的诊疗要点与随访要求。'.repeat(1));
  return out.join('');
};

/** 探一次长度：被拒就返回 provider 的原话，别自己猜原因。 */
async function probeLength(chars) {
  const text = filled(Math.ceil(chars / 26)).slice(0, chars);
  try {
    const r = await client.embed({ texts: [text], model: config.model, dim: config.dim });
    return { ok: true, chars: [...text].length, model: r.model, dim: r.vectors[0]?.length };
  } catch (e) {
    return { ok: false, chars: [...text].length, code: e.code, message: String(e.message).slice(0, 160) };
  }
}

async function probeBatch(size) {
  // 按 1.4 的口径，用约 800 字的真实块长度构造输入，而不是几十个字的短句——
  // 短句测出来的「稳定」在真实块长下不一定成立
  const texts = Array.from({ length: size }, (_, i) => filled(32, `第 ${i} 段`).slice(0, 800));
  const t0 = Date.now();
  try {
    const r = await client.embed({ texts, model: config.model, dim: config.dim });
    return {
      size,
      ok: true,
      ms: Date.now() - t0,
      returned: r.vectors.length,
      dim: r.vectors[0]?.length,
      tokens: r.usage?.total_tokens ?? null,
    };
  } catch (e) {
    return { size, ok: false, ms: Date.now() - t0, code: e.code, message: String(e.message).slice(0, 160) };
  }
}

async function main() {
  console.log(`provider=${config.provider} base=${config.base_url}\n`);

  // 1.1 + 1.2
  const one = await client.embed({ texts: ['高血压'], model: config.model, dim: config.dim });
  console.log(`1.1 key 可用：是`);
  console.log(`1.2 响应 model 串：${JSON.stringify(one.model)}（配置里写的是 ${JSON.stringify(config.model)}）`);
  console.log(`    维度：${one.vectors[0].length}（配置 dim=${config.dim}）`);
  const modelMatches = one.model === config.model;

  // 1.3 单条长度边界：先测设计说的 3072 token 附近，再往上
  console.log('\n1.3 单条长度边界：');
  const lengths = [800, 2500, 4000, 6000, 8000];
  const lenResults = [];
  let maxOk = 0;
  for (const n of lengths) {
    const r = await probeLength(n);
    lenResults.push({ chars: n, ok: r.ok, code: r.code, message: r.message });
    console.log(`    ${String(n).padStart(5)} 字 → ${r.ok ? '通过' : `失败 ${r.code}：${r.message}`}`);
    if (r.ok) maxOk = Math.max(maxOk, n);
    if (!r.ok && /长度|token|long|too/i.test(r.message || '')) break;
  }

  // 1.4 批大小
  console.log('\n1.4 批大小：');
  const batchResults = [];
  let maxBatchOk = 0;
  for (const size of [16, 32, 64]) {
    const r = await probeBatch(size);
    batchResults.push(r);
    console.log(`    batch ${String(size).padStart(3)} → ${r.ok ? `通过 ${r.ms}ms` : `失败 ${r.code}：${r.message}`}`);
    if (r.ok) maxBatchOk = Math.max(maxBatchOk, size);
  }

  const measured = {
    status: 'measured',
    at: new Date().toISOString().slice(0, 10),
    model_reported: one.model,
    model_matches_config: modelMatches,
    dim: one.vectors[0].length,
    batch: {
      tried: batchResults.map((r) => ({ size: r.size, ok: r.ok, ms: r.ms, code: r.code })),
      max_ok: maxBatchOk,
    },
    single_text: {
      tried: lenResults,
      max_ok_chars: maxOk,
    },
    note:
      'chars 是字符数不是 token 数。厂商 token 数拿不到，所以按「通过的最大字符数」记，' +
      '配置里取它的八成当保守上限。batch 取实测最大稳定值。',
  };

  console.log('\n结论：');
  console.log(`  单条最大通过 ${maxOk} 字；批最大通过 ${maxBatchOk}`);
  console.log(`  model 串${modelMatches ? '与配置一致' : '与配置不一致，需要改 config'}`);

  if (WRITE) {
    const cur = JSON.parse(readFileSync(CONFIG, 'utf8'));
    cur.batch = maxBatchOk || cur.batch;
    cur.measured = measured;
    writeFileSync(CONFIG, JSON.stringify(cur, null, 2) + '\n', 'utf8');
    console.log(`\n已写回 ${CONFIG}：batch=${cur.batch}`);
  } else {
    console.log('\n（未写文件。确认无误后加 --write）');
  }
}

main().catch((e) => {
  console.error(e instanceof EmbedError ? `[${e.code}] ${e.message}` : e);
  process.exit(1);
});
