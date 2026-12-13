// 词典加载器：config/lexicon/*.json → 可查表 + 内容版本号
//
// 设计依据：docs/design/M003-知识检索-v0.1.md §3.2（词面召回率 = 词典覆盖率）、
//          openspec/changes/archive/2026-12-13-knowledge-retrieval/design.md D1（切词层）、D3（版本号进 index_snapshot）
//
// 三条纪律：
//   1. 词典错了不许静默。任何一条冲突（同一写法指向两个规范词、含空白、版本号对不上）
//      都直接抛错——M003 §6.1 故障 3 说得很清楚：词典坏了的失败方式是"返回一堆看起来
//      正常的结果"，靠人眼看日志发现不了，只能靠加载期自检。
//   2. 版本号由内容算，不手填。重排条目、调换别名顺序不算改内容，版本不变；
//      改一个字或加减一条，版本就变。
//   3. 单位不进倒排，只给 normalizeDose 用。`U`、`次`、`度` 这类单字/单字母进了倒排，
//      会在英文串和普通量词里误匹配（把 "amlodipine" 里的 u 当单位）。

import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

/** 词典目录。测试可传自己的目录，默认取仓库根的 config/lexicon/。 */
export const DEFAULT_DIR = join(HERE, '..', 'config', 'lexicon');

/** 三类词表文件，缺一个就抛错——少一类都是"词面路悄悄变差"，不是可以容忍的退化。 */
export const CATEGORIES = ['drugs', 'colloquial', 'units'];

/**
 * 第四份表，形状与其他三份不同：`words` 是纯字符串列表，没有 canonical/alias。
 * 停用词不是医学概念，它只参与切词（切断未登录词连续串、在最长匹配里让位给真词），
 * **不进倒排、不进覆盖率分母**。
 *
 * 为什么必须放在 `config/lexicon/` 而不是代码常量里：它改变切词结果，就必须改变
 * `index_snapshot`（design D3）。写成常量会出现"改了停用词、索引语义变了、快照没变"，
 * 而快照的全部意义就是"同快照 ⇒ 同结果"。
 */
export const STOPWORDS_FILE = 'stopwords';

/** 单位不进倒排（见文件头第 3 条），所以不做"最短 2 字"限制。 */
const CATEGORIES_WITHOUT_MIN_LEN = new Set(['units']);

/** §3.2：单字不进核心词集。收进词典也没用，还会在切词时制造噪声。 */
const MIN_SURFACE_LEN = 2;

const VERSION_LEN = 12;

/** 没写 kind 时的默认值。drugs 必须显式声明（药品/类名两回事，猜不得）。 */
const DEFAULT_KIND = { colloquial: 'concept', units: 'unit', drugs: null };

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    const body = keys.filter((k) => value[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stable(value[k])}`);
    return `{${body.join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha12(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, VERSION_LEN);
}

/**
 * 内容指纹。只吃语义字段：canonical / kind / class / dimension / factor / aliases（别名排序）。
 * 不含 meta 描述与条目顺序——改注释不该让 index_snapshot 变化，那样每次改文档都得重算快照。
 */
function fingerprint(terms) {
  const norm = terms
    .map((t) => ({
      canonical: t.canonical,
      kind: t.kind ?? null,
      class: t.class ?? null,
      dimension: t.dimension ?? null,
      factor: t.factor ?? null,
      aliases: [...(t.aliases ?? [])].sort(),
    }))
    .sort((a, b) => (a.canonical < b.canonical ? -1 : a.canonical > b.canonical ? 1 : 0));
  return sha12(stable(norm));
}

function fail(category, where, message) {
  throw new Error(`词典 ${category}.json ${where}：${message}`);
}

function readCategory(dir, category) {
  const path = join(dir, `${category}.json`);
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`词典 ${category}.json 读不出或不是合法 JSON（${path}）：${err.message}`);
  }

  if (raw?.meta?.category !== category) {
    fail(category, 'meta.category', `必须等于 "${category}"，实际是 ${JSON.stringify(raw?.meta?.category)}`);
  }
  if (!Array.isArray(raw.terms) || raw.terms.length === 0) {
    fail(category, 'terms', '必须是非空数组');
  }

  const checkLen = !CATEGORIES_WITHOUT_MIN_LEN.has(category);

  for (const [i, t] of raw.terms.entries()) {
    const where = `terms[${i}]`;
    if (typeof t?.canonical !== 'string' || t.canonical.trim() === '') {
      fail(category, where, 'canonical 必须是非空字符串');
    }
    if (t.canonical !== t.canonical.trim()) {
      fail(category, where, `canonical "${t.canonical}" 首尾有空白`);
    }
    if (t.aliases != null && !Array.isArray(t.aliases)) {
      fail(category, `${where}(${t.canonical})`, 'aliases 必须是数组');
    }
    if (checkLen && t.canonical.length < MIN_SURFACE_LEN) {
      fail(category, `${where}(${t.canonical})`, `canonical 少于 ${MIN_SURFACE_LEN} 字，按 §3.2 不进核心词集`);
    }

    for (const alias of t.aliases ?? []) {
      if (typeof alias !== 'string' || alias.trim() === '') {
        fail(category, `${where}(${t.canonical})`, `aliases 里含空值：${JSON.stringify(alias)}`);
      }
      if (alias !== alias.trim()) {
        fail(category, `${where}(${t.canonical})`, `别名 "${alias}" 首尾有空白`);
      }
      // 切词永远切不出带空白的串，带空白的别名等于永远命中不了，是数据错误而不是宽容项
      if (/\s/.test(alias)) {
        fail(category, `${where}(${t.canonical})`, `别名 "${alias}" 含空白，切词切不出来`);
      }
      if (checkLen && alias.length < MIN_SURFACE_LEN) {
        fail(category, `${where}(${t.canonical})`, `别名 "${alias}" 少于 ${MIN_SURFACE_LEN} 字，按 §3.2 不进核心词集`);
      }
    }
  }

  const declared = raw.meta?.version;
  const computed = fingerprint(raw.terms);
  if (declared != null && declared !== computed) {
    fail(
      category,
      'meta.version',
      `手填的版本号 ${declared} 与内容哈希 ${computed} 不符。版本由加载器算，不要手填`,
    );
  }

  return { category, terms: raw.terms, version: computed, description: raw.meta?.description ?? '' };
}

function toHalfWidth(text) {
  return text.replace(/[\uFF10-\uFF19\uFF0E\uFF0F]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

function trimNumber(text) {
  const n = Number(text);
  return Number.isFinite(n) ? String(n) : text;
}

/**
 * 裸比值 → 血压读数（`150/90`）。患者说血压时几乎不带单位。
 *
 * 只在**分子大于分母**时认：这是血压的固定形状（收缩压 > 舒张压）。`1/2`（半片）
 * 分子小于分母，仍走"数字+单位"那条路，不会被误当成血压读数——那是唯一一处
 * 可能被这个形状误伤的地方，用一条不等式就挡住了。
 */
function readBareRatio(s) {
  const m = /^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(s);
  if (!m) return null;
  if (!(Number(m[1]) > Number(m[2]))) return null;
  const value = `${trimNumber(m[1])}/${trimNumber(m[2])}`;
  return { value, unit: null, dimension: 'pressure', factor: null, term: value };
}

function readStopwords(dir) {
  const path = join(dir, `${STOPWORDS_FILE}.json`);
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`词典 ${STOPWORDS_FILE}.json 读不出或不是合法 JSON（${path}）：${err.message}`);
  }

  if (raw?.meta?.category !== STOPWORDS_FILE) {
    fail(STOPWORDS_FILE, 'meta.category', `必须等于 "${STOPWORDS_FILE}"，实际是 ${JSON.stringify(raw?.meta?.category)}`);
  }
  if (!Array.isArray(raw.words) || raw.words.length === 0) {
    fail(STOPWORDS_FILE, 'words', '必须是非空数组');
  }

  const seen = new Set();
  for (const [i, word] of raw.words.entries()) {
    if (typeof word !== 'string' || word.trim() === '') {
      fail(STOPWORDS_FILE, `words[${i}]`, `必须是非空字符串，实际是 ${JSON.stringify(word)}`);
    }
    if (word !== word.trim()) fail(STOPWORDS_FILE, `words[${i}]`, `"${word}" 首尾有空白`);
    // 单字停用词是正常的（我/的/了），所以这里**不**套 MIN_SURFACE_LEN
    if (/\s/.test(word)) fail(STOPWORDS_FILE, `words[${i}]`, `"${word}" 含空白，切词切不出来`);
    const key = word.toLowerCase();
    if (seen.has(key)) fail(STOPWORDS_FILE, `words[${i}]`, `"${word}" 重复`);
    seen.add(key);
  }

  const declared = raw.meta?.version;
  const computed = sha12(stable([...seen].sort()));
  if (declared != null && declared !== computed) {
    fail(
      STOPWORDS_FILE,
      'meta.version',
      `手填的版本号 ${declared} 与内容哈希 ${computed} 不符。版本由加载器算，不要手填`,
    );
  }

  return { category: STOPWORDS_FILE, words: raw.words, version: computed, description: raw.meta?.description ?? '' };
}

/**
 * 加载并校验词典。
 * @param {string} [dir] 词典目录，默认 config/lexicon/
 */
export function loadLexicon(dir = DEFAULT_DIR) {
  const perCategory = {};
  const termByCanonical = new Map(); // canonical → 合并后的条目
  const surfaceToCanonical = new Map(); // 小写写法 → canonical
  const unitBySurface = new Map(); // 单位写法（小写）→ 单位条目
  const categoryCounts = {};
  let maxSurfaceLength = 0;

  for (const category of CATEGORIES) {
    const file = readCategory(dir, category);
    perCategory[category] = file;

    let aliases = 0;
    for (const rawTerm of file.terms) {
      const canonical = rawTerm.canonical;
      const surfaces = [canonical, ...(rawTerm.aliases ?? [])];

      const existing = termByCanonical.get(canonical);
      if (existing) {
        // 同一规范词出现在多个文件里是允许的（如 二甲双胍 既在 drugs 又在 colloquial）。
        // 规则：一方没写就继承另一方的；两边都写了且不一致才报错——否则"这个药属于哪一类"
        // 会随加载顺序变。colloquial.json 通常只补别名，不重复声明 kind/class。
        for (const field of ['kind', 'class', 'dimension', 'factor']) {
          const a = existing.entry[field] ?? null;
          const b = rawTerm[field] ?? null;
          if (a !== null && b !== null && a !== b) {
            fail(
              category,
              `terms(${canonical})`,
              `${field} 与另一文件里的同名条目冲突：${JSON.stringify(a)} vs ${JSON.stringify(b)}`,
            );
          }
          if (a === null && b !== null) existing.entry[field] = b;
        }
        existing.entry.categories.add(category);
      } else {
        termByCanonical.set(canonical, {
          entry: {
            canonical,
            kind: rawTerm.kind ?? DEFAULT_KIND[category] ?? null,
            class: rawTerm.class ?? null,
            dimension: rawTerm.dimension ?? null,
            factor: rawTerm.factor ?? null,
            aliases: new Set(),
            categories: new Set([category]),
          },
        });
      }

      const entry = termByCanonical.get(canonical).entry;
      for (const surface of surfaces) {
        if (surface !== canonical) aliases += 1;
        entry.aliases.add(surface);

        const key = surface.toLowerCase();
        maxSurfaceLength = Math.max(maxSurfaceLength, surface.length);

        if (category === 'units') {
          const prev = unitBySurface.get(key);
          if (prev && prev.canonical !== canonical) {
            fail(category, `terms(${canonical})`, `单位写法 "${surface}" 已被 "${prev.canonical}" 占用`);
          }
          if (!prev) {
            unitBySurface.set(key, {
              canonical,
              dimension: rawTerm.dimension ?? null,
              factor: rawTerm.factor ?? null,
            });
          }
          continue;
        }

        const prev = surfaceToCanonical.get(key);
        if (prev && prev !== canonical) {
          fail(category, `terms(${canonical})`, `写法 "${surface}" 已指向 "${prev}"，同一写法不许指向两个规范词`);
        }
        if (!prev) surfaceToCanonical.set(key, canonical);
      }
    }

    categoryCounts[category] = { terms: file.terms.length, aliases, version: file.version };
  }

  const stopwordFile = readStopwords(dir);
  const stopwordSet = new Set(stopwordFile.words.map((w) => w.toLowerCase()));

  // 停用词与词表写法撞车必须报错，不能"谁赢看顺序"。
  // 撞车一般是真错：要么这个词被错收进词表，要么它被错当成填充词。
  for (const key of stopwordSet) {
    const canonical = surfaceToCanonical.get(key);
    if (canonical) {
      fail(
        STOPWORDS_FILE,
        `words(${key})`,
        `同时也是一条医学词的写法（→ ${canonical}）。这两个身份不能共存，得先定它算哪边`,
      );
    }
  }

  const version = sha12(
    [...CATEGORIES.map((c) => `${c}:${perCategory[c].version}`), `${STOPWORDS_FILE}:${stopwordFile.version}`].join('|'),
  );

  const lexicon = {
    dir,
    version,
    /** 各类文件的条数与版本，加载器自检与 tools/probe 用 */
    categories: categoryCounts,
    /** 单字长度上限，最长匹配切词要它 */
    maxSurfaceLength,

    /** 精确查一个写法（大小写不敏感）。切词器负责把文本切成候选串再逐个问这里。 */
    lookup(surface) {
      if (typeof surface !== 'string' || surface === '') return null;
      const canonical = surfaceToCanonical.get(surface.toLowerCase());
      if (!canonical) return null;
      const { entry } = termByCanonical.get(canonical);
      return {
        canonical: entry.canonical,
        kind: entry.kind,
        class: entry.class,
        categories: [...entry.categories],
      };
    },

    /** 一跳同义：给一个规范词，回到它的全部写法（含规范词自身）。查询改写用，不做多跳。 */
    expand(canonical) {
      const found = termByCanonical.get(canonical);
      return found ? [...found.entry.aliases] : [];
    },

    /** 规范词的属性（kind / class / factor…），未知时 null */
    term(canonical) {
      const found = termByCanonical.get(canonical);
      return found ? { ...found.entry, aliases: [...found.entry.aliases], categories: [...found.entry.categories] } : null;
    },

    has(surface) {
      return surfaceToCanonical.has(String(surface).toLowerCase());
    },

    /**
     * 全部可以被最长匹配到的写法（小写，含 canonical 自身）。
     * 切词器拿它建前缀树——不要在每个字符位置上试遍所有长度，那样每块文本是几千次查表。
     * 不含单位写法（单位不进倒排，见文件头第 3 条）。
     */
    surfaces() {
      return [...surfaceToCanonical.keys()];
    },

    /** 是不是填充词。切词时它不算词，只用来切断未登录词的连续串。 */
    isStopword(surface) {
      return stopwordSet.has(String(surface).toLowerCase());
    },

    /** 全部停用词（小写）。切词器建前缀树时与 surfaces() 合成一棵。 */
    stopwords() {
      return [...stopwordSet];
    },

    /**
     * 数字 + 单位归一。
     * 5mg → "5mg"，5 克 → "5g"，80 次/分 → "80次/分"。
     * 单位的规范形参与 term，所以 5g 与 5mg 永远是两个 term——归到一起就是吃错药级错误。
     * 单位不认识时返回 null（由调用方当 OOV 处理，不许猜）。
     *
     * **血压是唯一的例外，单位归一掉**：比值 + 压力单位（`150/90mmHg`、`150/90 毫米汞柱`）
     * 与裸比值（`150/90`）归到同一个 term `150/90`。理由不是"血压特殊"，是"惯例不写单位"：
     * 患者只说数字，材料里可能写 `140/90mmHg` 也可能写 `140/90`，两串不归一就等于同一个
     * 概念在索引里有两套写法，患者说数字那侧永远不命中。血压只有 mmHg 这一种读法
     * （kPa 换算后不会用斜杠写），所以去掉单位不丢信息。
     */
    normalizeDose(input) {
      if (typeof input !== 'string') return null;
      const s = toHalfWidth(input).replace(/\s+/g, '').trim();

      // 裸比值先试：`150/90` 整串都是数字与斜杠，下面那条正则的 `(\D.*)` 会在 `/` 处回溯，
      // 匹配出 `m[2] = "/90"` 这种假单位。先认掉比值，下面的路就只剩"真带单位"的串。
      const bare = readBareRatio(s);
      if (bare) return bare;

      const m = /^(\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)?)(\D.*)$/.exec(s);
      if (!m) return null;

      const unit = unitBySurface.get(m[2].toLowerCase());
      if (!unit) return null;

      const value = m[1].split('/').map(trimNumber).join('/');
      // 比值 + 压力单位 = 血压读数 → 单位不进 term（见上面那段理由）
      const isBloodPressure = value.includes('/') && unit.dimension === 'pressure';
      return {
        value,
        unit: isBloodPressure ? null : unit.canonical,
        dimension: unit.dimension,
        factor: unit.factor,
        term: isBloodPressure ? value : `${value}${unit.canonical}`,
      };
    },

    /** 单位写法 → { canonical, dimension, factor }，不认识返回 null */
    unitOf(surface) {
      const unit = unitBySurface.get(String(surface).toLowerCase());
      return unit ? { ...unit } : null;
    },

    stats() {
      const kinds = {};
      const surfaces = new Set(); // 大小写不敏感，ml / mL 算一种写法
      for (const { entry } of termByCanonical.values()) {
        const kind = entry.kind ?? '(none)';
        kinds[kind] = (kinds[kind] ?? 0) + 1;
        for (const surface of entry.aliases) surfaces.add(surface.toLowerCase());
      }
      return {
        version,
        categories: categoryCounts,
        terms: termByCanonical.size,
        surfaces: surfaces.size,
        stopwords: stopwordSet.size,
        kinds,
        maxSurfaceLength,
      };
    },
  };

  return lexicon;
}

const cache = new Map();

/** 进程内单例。词典是只读的，重建一次就够。 */
export function getLexicon(dir = DEFAULT_DIR) {
  if (!cache.has(dir)) cache.set(dir, loadLexicon(dir));
  return cache.get(dir);
}
