// 人设集 lint CLI（`M011` §3.6 / tasks 4.1）。
//
//   node tools/persona-lint.mjs [--dir config/persona] [--json]
//
// 退出码：0 = 无错误（警告照列）；1 = 有错误或目录不可用。

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePersonaSet, lintPersona, PersonaError } from '../runtime/persona.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const args = process.argv.slice(2);
const dirIdx = args.indexOf('--dir');
const dir = dirIdx > -1 ? args[dirIdx + 1] : join(ROOT, 'config', 'persona');
const asJson = args.includes('--json');

try {
  const persona = parsePersonaSet(dir);
  const lint = lintPersona(persona);
  if (asJson) {
    console.log(JSON.stringify({ dir, version: persona.version, fragments: Object.keys(persona.fragments).length, ...lint }, null, 2));
  } else {
    console.log(`人设集 ${persona.version}（${Object.keys(persona.fragments).length} 个片段，缺失 ${persona.missing.length}）`);
    for (const w of lint.warnings) console.log(`  警告 ${w.rule} ${w.id}：${w.message}`);
    for (const e of lint.errors) console.log(`  错误 ${e.rule} ${e.id}：${e.message}`);
    console.log(lint.errors.length ? `结论：${lint.errors.length} 个错误` : '结论：0 错误');
  }
  if (lint.errors.length) process.exitCode = 1;
} catch (e) {
  const message = e instanceof PersonaError ? `${e.code}：${e.message}` : String(e?.message ?? e);
  console.error(`人设集不可用：${message}`);
  process.exitCode = 1;
}
