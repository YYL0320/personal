// 词典最小集验收：tasks 2.1–2.5
//
// 这一组测的不是"代码能跑"，而是"词典够不够格当词面路的地基"。
// 依据：docs/design/M003-知识检索-v0.1.md §3.2（词面召回率 = 词典覆盖率）、§12.4（类别门槛）

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, cpSync, mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { loadLexicon, getLexicon, DEFAULT_DIR, CATEGORIES } from '../lexicon.mjs';

const lx = getLexicon();

/** 复制一份真词典到临时目录，改坏了也不影响仓库里的。 */
function scratch(mutate) {
  const dir = mkdtempSync(join(tmpdir(), 'lexicon-'));
  cpSync(DEFAULT_DIR, dir, { recursive: true });
  try {
    if (mutate) mutate(dir);
    return loadLexicon(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function patch(dir, category, fn) {
  const path = join(dir, `${category}.json`);
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  fn(raw);
  writeFileSync(path, JSON.stringify(raw, null, 2), 'utf8');
}

const surfacesOf = (category) => {
  const raw = JSON.parse(readFileSync(join(DEFAULT_DIR, `${category}.json`), 'utf8'));
  const out = [];
  for (const t of raw.terms) out.push(t.canonical, ...(t.aliases ?? []));
  return out;
};

test('2.1 三个类别文件都在，版本号是内容哈希而非手填', () => {
  const stats = lx.stats();
  for (const category of CATEGORIES) {
    assert.ok(stats.categories[category], `缺 ${category} 类`);
    assert.match(stats.categories[category].version, /^[0-9a-f]{12}$/, `${category} 版本号形状不对`);
  }
  assert.match(stats.version, /^[0-9a-f]{12}$/);
  assert.equal(lx.version, getLexicon().version, '同内容两次加载版本必须一致');
});

test('2.1 改一个别名版本就变，重排条目顺序版本不变', () => {
  const base = lx.version;

  const reordered = scratch((dir) => {
    patch(dir, 'drugs', (raw) => raw.terms.reverse());
    patch(dir, 'colloquial', (raw) => {
      for (const t of raw.terms) t.aliases?.reverse();
    });
  });
  assert.equal(reordered.version, base, '重排条目或别名顺序不是改内容，版本不许变');

  const edited = scratch((dir) => {
    patch(dir, 'drugs', (raw) => raw.terms[0].aliases.push('测试别名甲'));
  });
  assert.notEqual(edited.version, base, '加一个别名必须让版本变，否则 index_snapshot 追不到词典换代');
});

test('2.1 缺类别文件、写法冲突、别名含空白、手填版本不符，四种都抛错', () => {
  assert.throws(
    () =>
      scratch((dir) => {
        unlinkSync(join(dir, 'units.json'));
      }),
    /units\.json/,
    '缺一类必须抛错——少一类是词面路悄悄变差，不是可容忍的退化',
  );

  assert.throws(
    () =>
      scratch((dir) => {
        patch(dir, 'drugs', (raw) => {
          raw.terms.push({ canonical: '测试药甲', kind: 'drug', class: 'CCB', aliases: ['代文'] });
        });
      }),
    /已指向/,
    '同一写法指向两个规范词必须抛错（代文 已经是 缬沙坦）',
  );

  assert.throws(
    () =>
      scratch((dir) => {
        patch(dir, 'colloquial', (raw) => {
          raw.terms[0].aliases.push('测试 别名');
        });
      }),
    /含空白/,
  );

  assert.throws(
    () =>
      scratch((dir) => {
        patch(dir, 'drugs', (raw) => {
          raw.meta.version = 'deadbeef0000';
        });
      }),
    /内容哈希/,
  );
});

test('2.1 别名必须 ≥2 字：单字进不了核心词集，收进来只会制造噪声', () => {
  assert.throws(
    () =>
      scratch((dir) => {
        patch(dir, 'colloquial', (raw) => {
          raw.terms[0].aliases.push('咸');
        });
      }),
    /少于 2 字/,
  );
});

test('2.2 药名与别名：99 条，五大类齐，通用名不少于 60 条', () => {
  const drugs = lx.stats().categories.drugs;
  assert.ok(drugs.terms >= 60, `药名条目只有 ${drugs.terms} 条，门槛 60`);

  const classes = new Set();
  for (const raw of JSON.parse(readFileSync(join(DEFAULT_DIR, 'drugs.json'), 'utf8')).terms) {
    if (raw.kind === 'drug') classes.add(raw.class);
  }
  for (const need of ['ACEI', 'ARB', 'CCB', 'DIURETIC', 'BETA']) {
    assert.ok(classes.has(need), `五大类缺 ${need}`);
  }
});

test('2.2 缩写归一到规范词：HCTZ / ASA / CCB 三条', () => {
  assert.equal(lx.lookup('HCTZ').canonical, '氢氯噻嗪');
  assert.equal(lx.lookup('hctz').canonical, '氢氯噻嗪', '英文缩写大小写不敏感');
  assert.equal(lx.lookup('ASA').canonical, '阿司匹林');
  assert.equal(lx.lookup('CCB').canonical, 'CCB', '类名缩写归到类名，不许归到某个具体药');
  assert.equal(lx.lookup('ARB').canonical, 'ARB');
  assert.equal(lx.lookup('血管紧张素Ⅱ受体拮抗剂').canonical, 'ARB');
});

test('2.2 商品名归一到通用名：四条', () => {
  assert.equal(lx.lookup('络活喜').canonical, '氨氯地平');
  assert.equal(lx.lookup('代文').canonical, '缬沙坦');
  assert.equal(lx.lookup('倍他乐克').canonical, '美托洛尔');
  assert.equal(lx.lookup('格华止').canonical, '二甲双胍');
  assert.equal(lx.lookup('北京降压0号').canonical, '复方利血平氨苯蝶啶片');
});

test('2.3 5g 与 5mg 绝不归一（归到一起就是吃错药级错误）', () => {
  const fiveG = lx.normalizeDose('5g');
  const fiveMg = lx.normalizeDose('5mg');
  assert.equal(fiveG.term, '5g');
  assert.equal(fiveMg.term, '5mg');
  assert.notEqual(fiveG.term, fiveMg.term, '5g 与 5mg 归一到同一个 term 会让"5g 是多少"命中 5mg 的材料');
  assert.equal(fiveG.factor, 1);
  assert.equal(fiveMg.factor, 0.001);
});

test('2.3 同一剂量的不同写法归一到同一 term', () => {
  assert.equal(lx.normalizeDose('5 克').term, lx.normalizeDose('5g').term);
  assert.equal(lx.normalizeDose('5 毫克').term, lx.normalizeDose('5mg').term);
  assert.equal(lx.normalizeDose('5.0mg').term, '5mg', '5.0 与 5 是同一剂量');
  assert.equal(lx.normalizeDose('120/80 mmHg').term, '120/80', '血压是斜杠量，且单位归一掉');
  assert.equal(lx.normalizeDose('80 次/分').term, '80次/分');
  assert.equal(lx.normalizeDose('10单位').term, '10U');
  assert.equal(lx.normalizeDose('２片').term, '2片', '全角数字要认');
});

test('2.3 血压：带不带单位、有没有空格，都是同一个 term', () => {
  // 患者几乎只说数字。不归一的话，材料写 `140/90mmHg`、患者说 `140/90`，词面路永远 0 命中。
  const forms = ['150/90', '150/90mmHg', '150/90 mmhg', '150 / 90', '150/90 毫米汞柱', '１５０／９０'];
  for (const form of forms) {
    const d = lx.normalizeDose(form);
    assert.ok(d, `"${form}" 应该被认成血压读数`);
    assert.equal(d.term, '150/90', `"${form}" 应归一到 150/90，实际 ${d.term}`);
    assert.equal(d.dimension, 'pressure');
    assert.equal(d.unit, null, '血压的单位不进 term，所以 unit 也置空');
  }
});

test('2.3 血压只认"分子大于分母"，别把 1/2 片吃成血压', () => {
  assert.equal(lx.normalizeDose('1/2'), null, '1/2 是半片，不是血压读数');
  assert.equal(lx.normalizeDose('1/2片').term, '1/2片', '带单位的分数仍走剂量路');
  assert.equal(lx.normalizeDose('1/2片').dimension, 'count');
  assert.equal(lx.normalizeDose('90/60').term, '90/60', '低血压也是血压，一样认');
  assert.equal(lx.normalizeDose('120'), null, '单个数字不是剂量，也不是血压');
});

test('2.3 单位不认识时返回 null，不许猜', () => {
  assert.equal(lx.normalizeDose('5公斤每斤'), null);
  assert.equal(lx.normalizeDose('不知道'), null);
  assert.equal(lx.normalizeDose('mg'), null, '只有单位没有数字不是剂量');
});

test('2.3 单位不进倒排，只走 unitOf / normalizeDose', () => {
  assert.equal(lx.has('U'), false, '单字母 U 进倒排会在英文串里误匹配');
  assert.equal(lx.has('次'), false);
  assert.equal(lx.unitOf('U').canonical, 'U');
  assert.equal(lx.unitOf('毫米汞柱').canonical, 'mmHg');
});

test('2.4 口语不少于 40 条', () => {
  const colloquial = lx.stats().categories.colloquial;
  assert.ok(colloquial.terms >= 40, `口语条目只有 ${colloquial.terms} 条，门槛 40`);
});

test('2.4 §3.1 表里五个例子都能归一或扩展出正确 term', () => {
  // 患者说"5g 是多少" → 剂量归一，与 5mg 分开（见 2.3）
  assert.equal(lx.normalizeDose('5g').term, '5g');
  // 患者说"口重" → 高盐方向的概念词，材料里写的是"钠盐摄入"
  assert.equal(lx.lookup('口重').canonical, '钠盐摄入');
  assert.equal(lx.lookup('吃咸了').canonical, '钠盐摄入');
  // ASR 把"二甲双胍"识别成"二甲双瓜"
  assert.equal(lx.lookup('二甲双瓜').canonical, '二甲双胍');
  assert.equal(lx.lookup('二甲双呱').canonical, '二甲双胍');
  // 药名缩写
  assert.equal(lx.lookup('CCB').canonical, 'CCB');
  // 心里发慌
  assert.equal(lx.lookup('心里发慌').canonical, '心悸');
});

test('2.4 长写法与短写法指向不同概念：切词必须最长匹配', () => {
  assert.equal(lx.lookup('心慌').canonical, '心悸');
  assert.equal(lx.lookup('心慌出冷汗').canonical, '低血糖', '"心慌出冷汗"整串优先于"心慌"，否则低血糖会被读成心悸');
  assert.ok(lx.maxSurfaceLength >= '心慌出冷汗'.length);
});

test('2.5 README 写清三类必填、类别门槛与 oov_log 反哺入口', () => {
  const readme = readFileSync(join(DEFAULT_DIR, 'README.md'), 'utf8');
  assert.match(readme, /oov-log/, '反哺来源必须写 oov_log，不是 gap_log');
  for (const word of ['药名', '单位', '口语']) {
    assert.ok(readme.includes(word), `README 没提"${word}"这一类`);
  }
  assert.match(readme, /版本/);
});

test('2.5 全量自检：去重后的写法数等于加载器数出来的，且都能查回原规范词', () => {
  // 同名条目跨文件出现（降压药、二甲双胍）会被合并成一个写法，所以要按集合去重后比
  const distinct = new Set();
  for (const category of CATEGORIES) {
    for (const surface of surfacesOf(category)) distinct.add(surface.toLowerCase());
  }
  assert.equal(
    lx.stats().surfaces,
    distinct.size,
    '加载器数出来的写法数必须等于三个文件去重后的写法数',
  );

  for (const raw of JSON.parse(readFileSync(join(DEFAULT_DIR, 'colloquial.json'), 'utf8')).terms) {
    for (const surface of [raw.canonical, ...(raw.aliases ?? [])]) {
      const hit = lx.lookup(surface);
      assert.ok(hit, `"${surface}" 查不回来`);
      assert.equal(hit.canonical, raw.canonical, `"${surface}" 指向了 ${hit.canonical}`);
    }
  }
});
