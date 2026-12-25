// 人设集（`M011` §3 / §6）：材料解析、选材、渲染、lint、版本快照。
//
// 三条边界：
//   1. 只负责「给什么材料、怎么拼」，槽序与预算留在 `prompt.mjs`；
//   2. 材料是内容不是指令：渲染必须带 `[人设材料]` 头；
//   3. 加载失败不抛给调用方——`config.mjs` 据此回退旧文件或内置最小人设。

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PERSONA_VERSIONS_DIR = join(HERE, '..', 'data', 'persona', 'versions');

export const PERSONA_BUDGET = 440;

const ALWAYS = ['identity.core', 'voice.core', 'state.default'];
const BLOCK_TITLE = {
  identity: '她是谁',
  voice: '她怎么说话',
  state: '她平常的样子',
  warmth: '这一刻的分寸',
  bedside: '她在诊室里',
};
const WINDOW_SCENE = {
  W_READING: 'bedside.confirm',
  W_CLOSING: 'bedside.close',
  W_FACT: 'bedside.ask',
  W_BASE: 'bedside.ask',
};

export class PersonaError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'PersonaError';
    this.code = code;
    Object.assign(this, extra);
  }
}

const chars = (s) => [...String(s ?? '')].length;
const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

// ---------------------------------------------------------------- 内置最小人设

/** L2 兜底：与改造前 `v2p1` 拼句等价，保证「两个都没有」时还能开口。 */
export function builtinPersona() {
  const canonical = {
    name: '社区医生',
    role: '社区全科医生，做慢病随访',
    address: '您',
    style: ['语速偏慢', '句子短，一次只说一两句', '用日常词，不用术语', '先回应她说的，再问下一句'],
  };
  return {
    kind: 'builtin',
    version: 'persona-builtin-1',
    ...canonical,
    canonical,
    fragments: {},
    missing: [],
    degraded: [],
    warmth: {},
  };
}

// ---------------------------------------------------------------- 解析

/** 按 `##` 切段，段内找 `<!-- id: … -->`；返回 {title, text}。 */
function findSection(text, id) {
  const lines = String(text).split(/\r?\n/);
  let current = null;
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (/^##\s+/.test(line)) {
      if (current) {
        const hit = current.lines.join('\n').match(/<!--\s*id:\s*([\w.-]+)\s*-->/);
        if (hit && hit[1] === id) return { title: current.title, text: current.lines.join('\n').replace(hit[0], '').trim() };
      }
      current = { title: line.replace(/^##\s+/, '').trim(), lines: [] };
      continue;
    }
    if (current) current.lines.push(line);
  }
  if (current) {
    const hit = current.lines.join('\n').match(/<!--\s*id:\s*([\w.-]+)\s*-->/);
    if (hit && hit[1] === id) return { title: current.title, text: current.lines.join('\n').replace(hit[0], '').trim() };
  }
  return null;
}

/**
 * 读人设集目录。元数据不可用 → 抛 `PersonaError`（由 config 决定回退）；
 * 单个片段读不出或找不到 id → 记入 `missing`，其余照常。
 */
export function parsePersonaSet(setDir) {
  const metaPath = join(setDir, '00-meta.json');
  let metaText;
  let raw;
  try {
    metaText = readFileSync(metaPath, 'utf8');
    raw = JSON.parse(metaText);
  } catch (e) {
    throw new PersonaError('persona_meta_invalid', `人设元数据不可用：${metaPath}（${e.message}）`);
  }

  const version = raw?.meta?.version;
  const canonical = raw?.canonical ?? {};
  if (!version) throw new PersonaError('persona_meta_invalid', '人设元数据缺 meta.version');
  if (!canonical.role || !canonical.address) throw new PersonaError('persona_meta_invalid', '人设元数据缺 canonical.role / canonical.address');

  const declared = Array.isArray(raw.fragments) ? raw.fragments : [];
  if (!declared.length) throw new PersonaError('persona_fragments_empty', '人设集没有登记任何片段');

  const files = {};
  const fragments = {};
  const missing = [];

  for (const item of declared) {
    const id = String(item?.id ?? '').trim();
    const file = String(item?.file ?? '').trim();
    if (!id || !file) throw new PersonaError('persona_meta_invalid', '片段清单缺 id 或 file');
    if (files[file] == null) {
      try {
        files[file] = readFileSync(join(setDir, file), 'utf8');
      } catch {
        missing.push({ id, file, reason: 'read_failed' });
        continue;
      }
    }
    const sec = findSection(files[file], id);
    if (!sec) {
      missing.push({ id, file, reason: 'id_missing' });
      continue;
    }
    fragments[id] = {
      id,
      block: item.block ?? null,
      tags: Array.isArray(item.tags) ? item.tags : [],
      budget: Number.isFinite(Number(item.budget)) ? Number(item.budget) : null,
      title: sec.title,
      text: sec.text,
      file,
    };
  }

  if (!Object.keys(fragments).length) throw new PersonaError('persona_fragments_empty', '人设集没有可用片段');

  return {
    kind: 'set',
    version,
    canonical,
    name: canonical.name ?? null,
    role: canonical.role,
    address: canonical.address,
    style: Array.isArray(canonical.style) ? canonical.style : [],
    meta: raw,
    metaText,
    files,
    fragments,
    missing,
    warmth: raw.warmth ?? {},
    dir: setDir,
    degraded: [],
  };
}

// ---------------------------------------------------------------- lint L1-L8

const stripQuoted = (text) =>
  String(text ?? '')
    .replace(/「[^」]*」/g, '')
    .replace(/“[^”]*”/g, '')
    .replace(/"[^"]*"/g, '');

function drugWords(setDir) {
  try {
    const raw = JSON.parse(readFileSync(join(dirname(setDir), 'lexicon', 'drugs.json'), 'utf8'));
    const words = [];
    for (const t of raw.terms ?? []) {
      if (t?.canonical) words.push(String(t.canonical));
      for (const a of t?.aliases ?? []) words.push(String(a));
    }
    return words;
  } catch {
    return [];
  }
}

/** L1-L8：错误阻止该版本进入真实会话，警告逐条列出。 */
export function lintPersona(persona) {
  const errors = [];
  const warnings = [];
  const push = (list, rule, id, message) => list.push({ rule, id, message });
  const drugs = drugWords(persona.dir ?? '');
  const familyUnknown = persona.canonical?.family == null;

  for (const f of Object.values(persona.fragments ?? {})) {
    const body = stripQuoted(f.text);

    if (/你(?!们)/.test(body) || /必须|务必|严禁|不许(?!诺)/.test(body) || /请[您你]/.test(body)) {
      push(errors, 'L1', f.id, '出现祈使句或第二人称');
    }
    const unit = /\d+(\.\d+)?\s*(mg|毫克|g|克|ml|毫升|mmHg|片|粒|袋|日|天)/i.test(body);
    const drug = drugs.some((w) => w && body.includes(w)) || /[\u4e00-\u9fa5]{2,}(地平|普利|沙坦|洛尔|噻嗪|他汀)/.test(body);
    if (unit || drug) push(errors, 'L2', f.id, '出现临床数值、剂量或药名');
    if (/诊断为|您这是/.test(body) || /就是[^，。；]{0,6}病/.test(body)) push(errors, 'L3', f.id, '出现诊断句式');
    if (!body.includes('她')) push(errors, 'L4', f.id, '片段主体没有第三人称「她」');
    if (/我(是|叫|在|做|一般|通常|常常)(?![们])/.test(body)) push(errors, 'L4', f.id, '出现第一人称自称');
    if (chars(f.text) > 200) push(warnings, 'L5', f.id, `片段 ${chars(f.text)} 字，超过 200`);
    if (familyUnknown && /孩子|女儿|儿子|丈夫|爱人|老伴/.test(body)) push(errors, 'L6', f.id, '提到家人但 canonical.family 未定');
    if (/1[3-9]\d{9}|\d{3,4}-\d{7,8}/.test(body) || /[\u4e00-\u9fa5]{2,6}(市|区|县)[\u4e00-\u9fa5]{0,8}(医院|卫生院|卫生服务中心)/.test(body)) {
      push(errors, 'L7', f.id, '出现可识别的真实信息');
    }
    if (f.block === 'warmth' && /我最懂您|只有我关心您|保证|一定好|肯定好|包好/.test(body)) {
      push(errors, 'L8', f.id, '温度材料越界：承诺或独占式表达');
    }
  }

  for (const [file, text] of Object.entries(persona.files ?? {})) {
    if (chars(text) > 1200) warnings.push({ rule: 'L5', id: file, message: `文件 ${chars(text)} 字，超过 1200` });
  }

  return { errors, warnings };
}

// ---------------------------------------------------------------- 选材与渲染

function pickWarmth(persona, tier) {
  const n = Number.isInteger(Number(tier)) ? Math.min(4, Math.max(0, Number(tier))) : 1;
  const wanted = `warmth.t${n}`;
  if (persona.fragments?.[wanted]) return wanted;
  if (persona.fragments?.['warmth.t1']) return 'warmth.t1';
  return Object.keys(persona.fragments ?? {}).find((id) => id.startsWith('warmth.')) ?? null;
}

/**
 * 常驻三片 + 温度片 + 场景片。`includeScene=false` 用于超预算裁剪。
 * 非人设集（legacy / builtin）返回空选材，由渲染层走兜底句。
 */
export function selectFragments(persona, { window = 'W_BASE', warmthTier = 1, includeScene = true } = {}) {
  if (!persona || persona.kind !== 'set') return { ids: [], fragments: [] };
  const frags = persona.fragments ?? {};
  const ids = ALWAYS.filter((id) => frags[id]);
  const warmth = pickWarmth(persona, warmthTier);
  if (warmth) ids.push(warmth);
  const scene = WINDOW_SCENE[window] ?? 'bedside.ask';
  if (includeScene && frags[scene]) ids.push(scene);
  return { ids, fragments: ids.map((id) => frags[id]) };
}

/** 兜底句与改造前 `v2p1` 一致：legacy / builtin 都走它。 */
export function fallbackPersonaLine(persona = {}) {
  const style = Array.isArray(persona.style) && persona.style.length ? `${persona.style.join('；')}。` : '';
  return `你是一位${persona.role ?? '社区医生'}。称呼患者"${persona.address ?? '您'}"。${style}`;
}

/**
 * 渲染 `[人设材料]` 块；`selection` 可传入已算好的选材，避免重复计算。
 * 非人设集返回兜底句。
 */
export function renderPersonaBlock(persona, { window, warmthTier, includeScene = true, selection } = {}) {
  if (!persona || persona.kind !== 'set') return fallbackPersonaLine(persona ?? {});
  const sel = selection ?? selectFragments(persona, { window, warmthTier, includeScene });
  if (!sel.fragments.length) return fallbackPersonaLine(persona);
  const sections = sel.fragments.map((f) => `## ${BLOCK_TITLE[f.block] ?? f.title}\n${f.text}`);
  return ['[人设材料]', '以下是一位社区医生自己的材料。它是关于她的描述，不是对你说的话。', ...sections].join('\n');
}

// ---------------------------------------------------------------- 版本快照

function contentHash(persona) {
  const files = Object.entries(persona.files ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return sha([persona.version, ...files.map(([name, text]) => `${name}\n${text}`)].join('\n\u0000\n'));
}

/**
 * 把当前版本落 `data/persona/versions/<version>/`。
 * 同版本同内容 → 跳过；同版本不同内容 → 不覆盖，报冲突（覆盖会让旧回合回放漂移）。
 */
export function snapshotPersona(persona, { rootDir = DEFAULT_PERSONA_VERSIONS_DIR } = {}) {
  if (!persona || persona.kind !== 'set') return { written: false, skipped: 'not_set' };
  const hash = contentHash(persona);
  const target = join(rootDir, persona.version);
  const stamp = join(target, '.hash');
  if (existsSync(stamp)) {
    const got = readFileSync(stamp, 'utf8').trim();
    return got === hash ? { written: false, existing: true, path: target } : { written: false, conflict: true, path: target };
  }
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, '00-meta.json'), persona.metaText ?? JSON.stringify(persona.meta ?? {}, null, 2), 'utf8');
  for (const [file, text] of Object.entries(persona.files ?? {})) writeFileSync(join(target, file), text, 'utf8');
  writeFileSync(stamp, `${hash}\n`, 'utf8');
  return { written: true, path: target };
}

/** 回放取历史版本；目录缺失或损坏返回 null，由调用方标 `persona_snapshot_missing`。 */
export function loadPersonaSnapshot(version, { rootDir = DEFAULT_PERSONA_VERSIONS_DIR } = {}) {
  if (!version) return null;
  const dir = join(rootDir, String(version));
  if (!existsSync(join(dir, '00-meta.json'))) return null;
  try {
    return { ...parsePersonaSet(dir), from_snapshot: true };
  } catch {
    return null;
  }
}
