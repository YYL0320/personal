// persona-system：人设集解析、lint、选材、渲染、降级、快照与 P1 预算。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  parsePersonaSet,
  lintPersona,
  selectFragments,
  renderPersonaBlock,
  builtinPersona,
  snapshotPersona,
  loadPersonaSnapshot,
  PersonaError,
  PERSONA_BUDGET,
} from '../persona.mjs';
import { loadConfig, ConfigError, DEFAULT_CONFIG_DIR } from '../config.mjs';
import { buildV2Pack } from '../prompt.mjs';

const T0 = 1_700_000_000_000;
const cfg = loadConfig();

/** 造一个最小人设集目录；片段必须含「她」才能过 L4。 */
function writeSet(dir, { version = 'persona-test-1', identity = '她是一位社区医生，做慢病随访。', voice = '她说话不快。', state = '她按部就班地做随访。', scene = '她一次只问一件事。', file = '04-bedside.md', extraFragments = [], meta = {} } = {}) {
  mkdirSync(dir, { recursive: true });
  const files = {
    '01-identity.md': `## 她是谁\n\n<!-- id: identity.core -->\n${identity}\n`,
    '02-voice.md': `## 她怎么说话\n\n<!-- id: voice.core -->\n${voice}\n`,
    '03-default-state.md': `## 她平常的样子\n\n<!-- id: state.default -->\n${state}\n`,
    [file]: `## 问诊中\n\n<!-- id: bedside.ask -->\n${scene}\n`,
    '05-warmth.md': ['0', '1', '2', '3', '4']
      .map((n) => `## 温度 ${n}\n\n<!-- id: warmth.t${n} -->\n她这一档说话平实。\n`)
      .join('\n'),
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text, 'utf8');
  const raw = {
    meta: { version },
    canonical: { name: '社区医生', role: '社区全科医生，做慢病随访', address: '您', style: ['短'], family: null },
    fragments: [
      { id: 'identity.core', block: 'identity', file: '01-identity.md', budget: 120 },
      { id: 'voice.core', block: 'voice', file: '02-voice.md', budget: 80 },
      { id: 'state.default', block: 'state', file: '03-default-state.md', budget: 60 },
      { id: 'bedside.ask', block: 'bedside', file, budget: 100 },
      { id: 'warmth.t0', block: 'warmth', file: '05-warmth.md', budget: 60 },
      { id: 'warmth.t1', block: 'warmth', file: '05-warmth.md', budget: 60 },
      { id: 'warmth.t2', block: 'warmth', file: '05-warmth.md', budget: 60 },
      { id: 'warmth.t3', block: 'warmth', file: '05-warmth.md', budget: 60 },
      { id: 'warmth.t4', block: 'warmth', file: '05-warmth.md', budget: 60 },
      ...extraFragments,
    ],
    warmth: { t1: { voice_instruct: '平静' } },
    ...meta,
  };
  writeFileSync(join(dir, '00-meta.json'), JSON.stringify(raw, null, 2), 'utf8');
  return dir;
}

function tmp(prefix = 'persona-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** 只测 lint 的合成人设。 */
function lintOf(text, block = 'identity') {
  return lintPersona({
    dir: '',
    canonical: { family: null },
    files: {},
    fragments: { x: { id: 'x', block, text } },
  });
}

test('1.2 解析：仓库人设集片段齐全、无缺失', () => {
  const p = parsePersonaSet(join(DEFAULT_CONFIG_DIR, 'persona'));
  assert.equal(p.kind, 'set');
  assert.equal(p.version, 'persona-2');
  assert.equal(p.missing.length, 0);
  for (const id of ['identity.core', 'voice.core', 'state.default', 'bedside.ask', 'bedside.confirm', 'bedside.close', 'warmth.t0', 'warmth.t4']) {
    assert.ok(p.fragments[id], `缺片段 ${id}`);
  }
});

test('1.2 解析：缺 id 记 missing，元数据坏抛 PersonaError', () => {
  const dir = tmp();
  try {
    writeSet(dir);
    writeFileSync(join(dir, '04-bedside.md'), '## 问诊中\n\n没有 id 注释\n', 'utf8');
    const p = parsePersonaSet(dir);
    assert.equal(p.fragments['bedside.ask'], undefined);
    assert.equal(p.missing.some((m) => m.id === 'bedside.ask'), true);

    writeFileSync(join(dir, '00-meta.json'), '{坏 json', 'utf8');
    assert.throws(() => parsePersonaSet(dir), (e) => e instanceof PersonaError && e.code === 'persona_meta_invalid');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('4.1 lint L1-L8：每条规则各一例', () => {
  const has = (got, rule) => got.errors.some((e) => e.rule === rule);
  assert.equal(has(lintOf('你必须一次只问一件事。'), 'L1'), true);
  assert.equal(has(lintOf('她一般开 5mg。'), 'L2'), true);
  assert.equal(has(lintOf('她诊断为高血压。'), 'L3'), true);
  assert.equal(has(lintOf('说话不快，一次一句。'), 'L4'), true);
  assert.equal(has(lintOf('她孩子上高中。'), 'L6'), true);
  assert.equal(has(lintOf('她在北京市第一人民医院上班。'), 'L7'), true);
  assert.equal(has(lintOf('她保证会好的。', 'warmth'), 'L8'), true);

  const long = `她${'很稳'.repeat(101)}。`;
  assert.equal(lintPersona({ dir: '', canonical: {}, files: {}, fragments: { x: { id: 'x', block: 'identity', text: long } } }).warnings.some((w) => w.rule === 'L5'), true);
});

test('2.1 选材：常驻三片 + 温度片 + 窗口场景片；裁剪时去掉场景片', () => {
  const p = parsePersonaSet(join(DEFAULT_CONFIG_DIR, 'persona'));
  const ask = selectFragments(p, { window: 'W_BASE', warmthTier: 1 });
  assert.deepEqual(ask.ids, ['identity.core', 'voice.core', 'state.default', 'warmth.t1', 'bedside.ask']);

  const confirm = selectFragments(p, { window: 'W_READING', warmthTier: 2 });
  assert.equal(confirm.ids.at(-1), 'bedside.confirm');
  assert.equal(confirm.ids.includes('warmth.t2'), true);

  const close = selectFragments(p, { window: 'W_CLOSING', warmthTier: 4 });
  assert.equal(close.ids.at(-1), 'bedside.close');

  const noScene = selectFragments(p, { window: 'W_READING', warmthTier: 1, includeScene: false });
  assert.equal(noScene.ids.includes('bedside.confirm'), false);

  const a = selectFragments(p, { window: 'W_BASE', warmthTier: 1 });
  const b = selectFragments(p, { window: 'W_BASE', warmthTier: 1 });
  assert.equal(renderPersonaBlock(p, { selection: a }), renderPersonaBlock(p, { selection: b }));
});

test('2.1 渲染：带 [人设材料] 头；非人设集走兜底句', () => {
  const p = parsePersonaSet(join(DEFAULT_CONFIG_DIR, 'persona'));
  const block = renderPersonaBlock(p, { window: 'W_BASE', warmthTier: 1 });
  assert.match(block, /^\[人设材料\]/);
  assert.match(block, /## 她是谁/);
  assert.match(block, /## 这一刻的分寸/);
  assert.match(block, /## 她在诊室里/);

  const line = renderPersonaBlock(builtinPersona(), {});
  assert.match(line, /^你是一位社区全科医生/);
  assert.equal(line.includes('[人设材料]'), false);
});

test('1.3 / 1.4 config：目录优先、persona.json 回退、内置兜底、guardrails 仍硬报错', () => {
  const dir = tmp('cfg-persona-');
  try {
    mkdirSync(join(dir, 'conditions'));
    copyFileSync(join(DEFAULT_CONFIG_DIR, 'guardrails.json'), join(dir, 'guardrails.json'));
    copyFileSync(join(DEFAULT_CONFIG_DIR, 'conditions', 'hypertension.json'), join(dir, 'conditions', 'hypertension.json'));

    // 都没有 → 内置最小人设
    let got = loadConfig({ dir, persona_snapshot: false });
    assert.equal(got.persona.kind, 'builtin');
    assert.deepEqual(got.persona.degraded, ['persona_missing']);

    // 人设集在 → set
    writeSet(join(dir, 'persona'));
    got = loadConfig({ dir, persona_snapshot: false });
    assert.equal(got.persona.kind, 'set');
    assert.equal(got.persona.version, 'persona-test-1');

    // 元数据坏 → 内置 + 记原因
    writeFileSync(join(dir, 'persona', '00-meta.json'), '{坏', 'utf8');
    got = loadConfig({ dir, persona_snapshot: false });
    assert.equal(got.persona.kind, 'builtin');
    assert.ok(got.persona.degraded.includes('persona_meta_invalid'));

    // 目录撤掉、persona.json 在 → legacy
    rmSync(join(dir, 'persona'), { recursive: true, force: true });
    writeFileSync(join(dir, 'persona.json'), JSON.stringify({ name: 'x', role: 'y', address: '您', style: ['短'] }), 'utf8');
    got = loadConfig({ dir, persona_snapshot: false });
    assert.equal(got.persona.kind, 'legacy');

    // guardrails 缺 → 仍然报错
    rmSync(join(dir, 'guardrails.json'));
    assert.throws(() => loadConfig({ dir, persona_snapshot: false }), (e) => e instanceof ConfigError && /guardrails\.json/.test(e.message));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3.1 快照：首写、幂等、同版本不同内容报冲突', () => {
  const root = tmp('persona-snap-');
  try {
    const p = parsePersonaSet(join(DEFAULT_CONFIG_DIR, 'persona'));
    const first = snapshotPersona(p, { rootDir: root });
    assert.equal(first.written, true);
    const again = snapshotPersona(p, { rootDir: root });
    assert.equal(again.written, false);
    assert.equal(again.existing, true);

    const copy = { ...p, files: { ...p.files, '01-identity.md': `${p.files['01-identity.md']}\n她多了一句。` } };
    const conflict = snapshotPersona(copy, { rootDir: root });
    assert.equal(conflict.conflict, true);
    assert.equal(readFileSync(join(root, p.version, '01-identity.md'), 'utf8').includes('她多了一句。'), false, '冲突时不许覆盖');

    const loaded = loadPersonaSnapshot(p.version, { rootDir: root });
    assert.equal(loaded.kind, 'set');
    assert.equal(loaded.version, p.version);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2.2 / 3.2 P1：人设材料进槽、超 440 先裁场景片、版本与片段进 hash', () => {
  const base = {
    persona: cfg.persona,
    guardrails: cfg.guardrails,
    condition: cfg.condition,
    progress: { window: 'W_BASE' },
    now: T0,
  };
  const pack = buildV2Pack(base);
  const p1 = pack.slots.find((s) => s.id === 'P1');
  assert.match(p1.content, /^\[人设材料\]/);
  assert.ok(p1.tokens <= PERSONA_BUDGET, `P1 ${p1.tokens} 超预算`);
  assert.deepEqual(pack.over_budget, []);
  assert.equal(pack.persona.version, cfg.persona.version);
  assert.deepEqual(pack.persona.fragment_ids, ['identity.core', 'voice.core', 'state.default', 'warmth.t1', 'bedside.ask']);

  assert.notEqual(pack.pack_hash, buildV2Pack({ ...base, warmth_tier: 0 }).pack_hash, '温度片变了 hash 要变');
  assert.notEqual(pack.pack_hash, buildV2Pack({ ...base, progress: { window: 'W_READING' } }).pack_hash, '场景片变了 hash 要变');

  const dir = tmp();
  try {
    const long = '她一次只问一件事，问完等对方说完。'.repeat(30);
    writeSet(dir, { scene: long });
    const fat = parsePersonaSet(dir);
    const trimmed = buildV2Pack({ ...base, persona: fat });
    const trimmedP1 = trimmed.slots.find((s) => s.id === 'P1');
    assert.ok(trimmedP1.tokens <= PERSONA_BUDGET, `裁剪后仍超：${trimmedP1.tokens}`);
    assert.equal(trimmed.persona.fragment_ids.includes('bedside.ask'), false, '超预算先裁场景片');
    assert.deepEqual(trimmed.over_budget, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
