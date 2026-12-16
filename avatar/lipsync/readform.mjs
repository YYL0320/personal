// 读法归一化（M006 §5.1）：把屏幕上的原文转成「TTS 念的 = 口型拆的」同一份 read-form。
// 硬约束：同一个函数产出的文本同时喂 /api/tts 与口型引擎；两边文本一不同步，音节数就对不上。
// 缺失读法时引擎降级到频谱兜底，不许在这里硬猜（异常往上抛或返回空串，由引擎判级）。

const CN_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
const CN_UNITS = ['', '十', '百', '千'];
const CN_GROUP_UNITS = ['', '万', '亿', '万亿'];

// 英文缩写逐字母读：借常见中文读音，TTS 与拼音拆解都吃这一套。
export const LETTER_NAMES = {
  A: '诶', B: '必', C: '西', D: '迪', E: '伊', F: '艾弗', G: '吉',
  H: '艾尺', I: '爱', J: '杰', K: '凯', L: '艾勒', M: '艾姆', N: '恩',
  O: '欧', P: '皮', Q: '丘', R: '阿尔', S: '艾斯', T: '提', U: '优',
  V: '维', W: '达不溜', X: '艾克斯', Y: '歪', Z: '泽',
};

// 单位 → 中文读法。先比长串（mmol/L 在 mg 之前），再看边界。
export const UNIT_WORDS = {
  'mmol/l': '毫摩尔每升',
  'μmol/l': '微摩尔每升',
  'mg/dl': '毫克每分升',
  'mmhg': '毫米汞柱',
  'mmol': '毫摩尔',
  'μmol': '微摩尔',
  'kg': '千克',
  'mg': '毫克',
  'μg': '微克',
  'mcg': '微克',
  'ug': '微克',
  'ml': '毫升',
  'cc': '毫升',
  'cm': '厘米',
  'mm': '毫米',
  'km': '千米',
  'bpm': '次每分',
  'l': '升',
  'g': '克',
};

// 情绪 / 手势 / 舞台标签：整段剥掉，不进 TTS 也不进音节。
const STAGE_WORDS = '微笑|笑|轻笑|点头|点头致意|摇头|叹气|叹息|停顿|沉默|手势|摆手|皱眉|轻声|严肃|温和|思考|思索|低头|抬头|摊手|看向|语气|旁白|动作|表情';
const PAREN_STAGE_RE = new RegExp(`^[（(]\\s*(?:${STAGE_WORDS})[^（）()]{0,10}[）)]$`);
const PAREN_INNER_RE = new RegExp(`^\\s*(?:${STAGE_WORDS})[^（）()]{0,10}\\s*$`);

function readFourDigits(s) {
  let out = '';
  let pendingZero = false;
  for (let i = 0; i < s.length; i++) {
    const d = Number(s[i]);
    const unit = CN_UNITS[s.length - 1 - i];
    if (d === 0) {
      if (out) pendingZero = true;
      continue;
    }
    if (pendingZero) { out += '零'; pendingZero = false; }
    out += CN_DIGITS[d] + unit;
  }
  return out;
}

/** 整数 → 中文读法（0..万亿级；超长号码退化为逐位读）。 */
export function integerToChinese(raw) {
  let s = String(raw).replace(/^0+(?=\d)/, '');
  if (!s) return '零';
  if (s === '0') return '零';
  if (s.length > 12) return [...s].map((c) => CN_DIGITS[Number(c)] ?? c).join('');

  const groups = [];
  while (s.length > 4) {
    groups.unshift(s.slice(-4));
    s = s.slice(0, -4);
  }
  groups.unshift(s);

  let out = '';
  let needZero = false;
  for (let g = 0; g < groups.length; g++) {
    const grp = groups[g];
    const val = Number(grp);
    const unit = CN_GROUP_UNITS[groups.length - 1 - g] ?? '';
    if (val === 0) { needZero = out !== ''; continue; }
    if (out && (needZero || grp.length < 4 || Number(grp) < 1000)) out += '零';
    out += readFourDigits(grp) + unit;
    needZero = false;
  }
  // 十位起头：一十 → 十（十一、十万），但 110 的 一百一十 不动
  if (out.startsWith('一十')) out = out.slice(1);
  return out;
}

/** 阿拉伯数字（可带小数）→ 中文读法。 */
export function numberToChinese(raw) {
  const s = String(raw).trim();
  if (!s) return '';
  const neg = s.startsWith('-');
  const body = neg ? s.slice(1) : s;
  const [intPart, decPart] = body.split('.');
  let out = integerToChinese(intPart);
  if (decPart !== undefined) {
    out += '点' + [...decPart].map((c) => CN_DIGITS[Number(c)] ?? c).join('');
  }
  return neg ? '负' + out : out;
}

export function stripStageTags(text) {
  return text
    .replace(/<[^>\n]{1,40}>/g, '')
    .replace(/\[[^\]\n]{1,40}\]/g, '')
    .replace(/【[^】\n]{1,40}】/g, '')
    .replace(/\*[^*\n]{1,40}\*/g, '')
    .replace(/[（(][^（）()\n]{1,16}[）)]/g, (m) => {
      const inner = m.slice(1, -1);
      return PAREN_INNER_RE.test(inner) ? '' : inner;
    });
}

// 把非单位的连续拉丁串逐字母读掉（RAG → 阿尔诶吉）；保留空白。
function spellLatinToken(tok) {
  return [...tok].map((ch) => LETTER_NAMES[ch.toUpperCase()] ?? ch).join('');
}

function replaceUnits(text) {
  // 拉丁/希腊字母 token（可带 / 与数字，如 mmol/L、mg/dL）。只替换单位表里有的写法。
  return text.replace(/[A-Za-zμ]+(?:\/[A-Za-z]+)?/g, (tok, offset, whole) => {
    const lower = tok.toLowerCase();
    const word = UNIT_WORDS[lower];
    const single = tok.length === 1;
    if (word) {
      // 单字母单位（g / L）：只有全小写，或前面紧挨数字时才认，别把 RAG 的 G 当成克
      if (!single) return word;
      if (/[gl]/.test(tok)) return word;
      if (/[GL]/.test(tok)) {
        const before = whole.slice(0, offset);
        if (/\d\s*$/.test(before)) return word;
      }
    }
    return spellLatinToken(tok);
  });
}

/**
 * 原文 → read-form。
 * 处理顺序有讲究：标签 → 血压读法模板 → 范围符 → 百分号 → 单位 → 数字 → 缩写逐字母。
 * 血压模板必须早于普通数字与斜杠处理，否则 150/90 会被读成分数。
 */
export function normalizeReadForm(input) {
  if (typeof input !== 'string') throw new TypeError('normalizeReadForm 只收字符串');
  let text = stripStageTags(input);
  if (!text.trim()) return '';

  // 1) 血压读数模板（v0.3 §4.4 口径）：收缩压/舒张压 → 「一百三十五和八十五」
  text = text.replace(/(\d{2,3})\s*[\/／]\s*(\d{2,3})(?!\d)/g, (m, a, b) => {
    const sys = Number(a), dia = Number(b);
    if (!(sys > dia && dia >= 30 && sys <= 300)) return m;
    return `${integerToChinese(a)}和${integerToChinese(b)}`;
  });

  // 2) 数值范围：3~5 / 3～5 / 3-5 → 三到五
  text = text.replace(/(\d+(?:\.\d+)?)\s*[~～\-—至到]\s*(\d+(?:\.\d+)?)/g, '$1到$2');

  // 3) 百分号：95% → 百分之九十五；3.5% → 百分之三点五
  text = text.replace(/(\d+(?:\.\d+)?)\s*[%％]/g, (m, n) => '百分之' + numberToChinese(n));
  text = text.replace(/[%％]/g, '百分之');

  // 4) 单位与英文缩写（先单位后数字；数字覆盖不了拉丁字母）
  text = replaceUnits(text);

  // 5) 阿拉伯数字（含小数）
  text = text.replace(/(?<![\d.])\d+(?:\.\d+)?/g, (m) => numberToChinese(m));

  // 6) 比较符号与常见符号
  text = text
    .replace(/≥/g, '大于等于')
    .replace(/≤/g, '小于等于')
    .replace(/>/g, '大于')
    .replace(/</g, '小于')
    .replace(/=/g, '等于')
    .replace(/\+/g, '加');

  // 7) 折叠空白（保留标点与停顿标记）
  text = text.replace(/\s+/g, ' ').trim();
  return text;
}

export default normalizeReadForm;
