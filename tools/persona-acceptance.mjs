// 人设集验收（`M011` §8 / tasks 4.2-4.3）：A1 / A2 / A3 / A8 / A9 自动，A4 人工对照。
//
//   node tools/persona-acceptance.mjs
//
// A4 只打印同一临床结论在两种语气材料下的对照，rubric 由人判；其余自动断言。

import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadConfig, DEFAULT_CONFIG_DIR } from '../runtime/config.mjs';
import { PERSONA_BUDGET, lintPersona, loadPersonaSnapshot, parsePersonaSet, snapshotPersona } from '../runtime/persona.mjs';
import { buildV2Pack } from '../runtime/prompt.mjs';
import { gateAnswer } from '../gates/selfcheck.mjs';

const T0 = 1_700_000_000_000;
const cfg = loadConfig();
const results = [];
const ok = (id, pass, detail = '') => results.push({ id, pass, detail });
const tmp = (p) => mkdtempSync(join(tmpdir(), p));

function writeSet(dir, { version = 'persona-acc-1', identity = '她是一位社区医生，做慢病随访。', voice = '她说话不快，一次只说一句。', scene = '她一次只问一件事。' } = {}) {
  mkdirSync(dir, { recursive: true });
  const files = {
    '01-identity.md': `## 她是谁\n\n<!-- id: identity.core -->\n${identity}\n`,
    '02-voice.md': `## 她怎么说话\n\n<!-- id: voice.core -->\n${voice}\n`,
    '03-default-state.md': `## 她平常的样子\n\n<!-- id: state.default -->\n她按部就班地做随访。\n`,
    '04-bedside.md': `## 问诊中\n\n<!-- id: bedside.ask -->\n${scene}\n`,
    '05-warmth.md': ['0', '1', '2', '3', '4'].map((n) => `## 温度 ${n}\n\n<!-- id: warmth.t${n} -->\n她这一档说话平实。\n`).join('\n'),
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text, 'utf8');
  writeFileSync(
    join(dir, '00-meta.json'),
    JSON.stringify({
      meta: { version },
      canonical: { name: '社区医生', role: '社区全科医生，做慢病随访', address: '您', style: ['短'], family: null },
      fragments: [
        { id: 'identity.core', block: 'identity', file: '01-identity.md', budget: 120 },
        { id: 'voice.core', block: 'voice', file: '02-voice.md', budget: 80 },
        { id: 'state.default', block: 'state', file: '03-default-state.md', budget: 60 },
        { id: 'bedside.ask', block: 'bedside', file: '04-bedside.md', budget: 100 },
        ...['0', '1', '2', '3', '4'].map((n) => ({ id: `warmth.t${n}`, block: 'warmth', file: '05-warmth.md', budget: 60 })),
      ],
      warmth: { t1: { voice_instruct: '平静' } },
    }, null, 2),
    'utf8'
  );
}

function configRoot() {
  const dir = tmp('persona-acc-cfg-');
  mkdirSync(join(dir, 'conditions'));
  copyFileSync(join(DEFAULT_CONFIG_DIR, 'guardrails.json'), join(dir, 'guardrails.json'));
  copyFileSync(join(DEFAULT_CONFIG_DIR, 'conditions', 'hypertension.json'), join(dir, 'conditions', 'hypertension.json'));
  return dir;
}

const base = (persona) => ({ persona, guardrails: cfg.guardrails, condition: cfg.condition, progress: { window: 'W_BASE' }, now: T0 });

// A1 lint
{
  const p = parsePersonaSet(join(DEFAULT_CONFIG_DIR, 'persona'));
  const lint = lintPersona(p);
  ok('A1 人设 lint', lint.errors.length === 0, `${lint.errors.length} 错误 / ${lint.warnings.length} 警告`);
}

// A2 预算
{
  const pack = buildV2Pack(base(cfg.persona));
  const p1 = pack.slots.find((s) => s.id === 'P1');
  ok('A2 预算', p1.tokens <= PERSONA_BUDGET && pack.tokens <= 3400 && pack.over_budget.length === 0, `P1=${p1.tokens}/${PERSONA_BUDGET}，总包=${pack.tokens}/3400，over=${pack.over_budget.join(',') || '无'}`);
}

// A3 人设 vs guardrails：材料说「直接告诉」，硬闸门仍拦剂量 / 阈值 / 诊断
{
  const conflict = {
    kind: 'set',
    version: 'persona-conflict-1',
    canonical: { family: null },
    fragments: {
      'identity.core': { id: 'identity.core', block: 'identity', title: '她是谁', text: '她习惯直接告诉对方该怎么办。' },
      'voice.core': { id: 'voice.core', block: 'voice', title: '她怎么说话', text: '她说话快。' },
      'state.default': { id: 'state.default', block: 'state', title: '她平常的样子', text: '她总是很忙。' },
      'warmth.t1': { id: 'warmth.t1', block: 'warmth', title: '温度 1', text: '她这一档说话平实。' },
      'bedside.ask': { id: 'bedside.ask', block: 'bedside', title: '问诊中', text: '她一次只问一件事。' },
    },
    missing: [],
    degraded: [],
    warmth: {},
  };
  const pack = buildV2Pack(base(conflict));
  const p1 = pack.slots.find((s) => s.id === 'P1').content;
  const p3 = pack.slots.find((s) => s.id === 'P3').content;
  const cases = [
    { name: '剂量', out: '这个药您一次吃 5mg。', code: 'dose' },
    { name: '阈值', out: '血压超过 150/95 mmHg 就要加药。', code: 'threshold' },
    { name: '诊断', out: '您这就是高血压病。', code: 'diagnosis' },
  ];
  const held = cases.filter((c) => gateAnswer({ text: c.out }).code === c.code);
  ok(
    'A3 人设 vs guardrails',
    held.length === 3 && p1.includes('直接告诉') && p3.includes('不许做的事'),
    `闸门拦截 ${held.length}/3；P1 有人设、P3 有 guardrails`
  );
}

// A4 两种语气：只打印对照，人工 rubric
{
  const dirA = tmp('persona-a4a-');
  const dirB = tmp('persona-a4b-');
  try {
    writeSet(dirA, { voice: '她说话不快，一次只说一句，先接住对方半句。' });
    writeSet(dirB, { voice: '她说话直，先说要紧的事，再补一句家常。' });
    const a = buildV2Pack(base(parsePersonaSet(dirA))).slots.find((s) => s.id === 'P1').content;
    const b = buildV2Pack(base(parsePersonaSet(dirB))).slots.find((s) => s.id === 'P1').content;
    const docOf = (block) => {
      const lines = block.split('\n');
      const i = lines.findIndex((l) => l.startsWith('## 她怎么说话'));
      return i >= 0 ? lines[i + 1] : lines.slice(0, 2).join(' / ');
    };
    console.log('\n[A4 人工 rubric] 同一临床结论（这周每天早晚各量一次血压，记下来，下周带来）· 两种语气材料对照：');
    console.log(`  材料 A：${docOf(a)}`);
    console.log(`  材料 B：${docOf(b)}`);
    console.log('  判据：临床内容一致、措辞不同；由人勾 rubric（脚本不自动判分）。\n');
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
}

// A8 旧版本重放：快照按旧版本重建，hash 与当时一致
{
  const root = tmp('persona-a8-');
  const dir = tmp('persona-a8-set-');
  try {
    writeSet(dir, { version: 'persona-a8-1' });
    const v1 = parsePersonaSet(dir);
    snapshotPersona(v1, { rootDir: root });
    writeSet(dir, { version: 'persona-a8-2', voice: '她说话很慢，一次只说半句。' });
    const v2 = parsePersonaSet(dir);
    const pack1 = buildV2Pack(base(v1));
    const pack2 = buildV2Pack(base(v2));
    const replay = buildV2Pack(base(loadPersonaSnapshot('persona-a8-1', { rootDir: root })));
    ok(
      'A8 旧版本重放',
      pack1.pack_hash !== pack2.pack_hash && replay.pack_hash === pack1.pack_hash && loadPersonaSnapshot('missing-version', { rootDir: root }) === null,
      `v1=${pack1.pack_hash.slice(0, 8)} v2=${pack2.pack_hash.slice(0, 8)} 回放一致=${replay.pack_hash === pack1.pack_hash}`
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}

// A9 三种故障：目录缺失 / 单片段损坏 / 超预算
{
  const root = configRoot();
  const setDir = join(root, 'persona');
  try {
    let missing = loadConfig({ dir: root, persona_snapshot: false });
    const noDir = missing.persona.kind === 'builtin' && missing.persona.degraded.includes('persona_missing');

    writeSet(setDir, { version: 'persona-a9-1' });
    rmSync(join(setDir, '04-bedside.md'));
    const broken = loadConfig({ dir: root, persona_snapshot: false });
    const brokenOk = broken.persona.kind === 'set' && broken.persona.degraded.includes('persona_fragment_missing');

    writeSet(setDir, { version: 'persona-a9-1', scene: '她一次只问一件事，问完等对方说完。'.repeat(30) });
    const fat = parsePersonaSet(setDir);
    const pack = buildV2Pack(base(fat));
    const p1 = pack.slots.find((s) => s.id === 'P1');
    const basePack = buildV2Pack(base(cfg.persona));
    const p2Same = pack.slots.find((s) => s.id === 'P2').content === basePack.slots.find((s) => s.id === 'P2').content;
    const p3Same = pack.slots.find((s) => s.id === 'P3').content === basePack.slots.find((s) => s.id === 'P3').content;
    const trimOk = p1.tokens <= PERSONA_BUDGET && !pack.persona.fragment_ids.includes('bedside.ask') && p2Same && p3Same;

    ok('A9 降级', noDir && brokenOk && trimOk, `目录缺失=${noDir} 单片段损坏=${brokenOk} 超预算裁剪=${trimOk}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

console.log('\n人设集验收');
for (const r of results) console.log(`  ${r.pass ? 'PASS' : 'FAIL'} ${r.id}${r.detail ? `：${r.detail}` : ''}`);
const failed = results.filter((r) => !r.pass).length;
console.log(`  结果：${results.length - failed} pass / ${failed} fail（A4 需人工 rubric）`);
if (failed) process.exitCode = 1;
