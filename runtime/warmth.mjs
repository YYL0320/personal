// 温度估档与情绪线索（`M009` §5.9 / `M011` §6.7 的 v1 实现）。
//
// 三条纪律：
//   1. **程序定档，模型不参与**：温度只由本文件的规则算，模型不投票、不改档。
//   2. **温度只改表达**：本文件只产出 0–4 档与「这一档怎么说」的 TTS 指令，
//      不产出任何临床结论，也不写记忆表。
//   3. **不猜**：情绪线索缺失或互相冲突一律按 0 处理，档位回到 T1；
//      估档异常由调用方回 T1，不阻塞回合。
//
// 情绪是「听起来/看起来」，不是诊断（`M009` §5.8）。

export const WARMTH_MIN = 0;
export const WARMTH_MAX = 4;
export const WARMTH_DEFAULT = 1;

export const EMOTION_LABELS = Object.freeze(['平静', '焦虑', '害怕', '低落', '生气', '高兴', '疲惫', '说不清']);
export const EMOTION_INTENSITIES = Object.freeze(['轻', '中', '强']);

// 温度档的默认语气（人设降级、配置缺失时用它；与旧 `/api/tts` 硬编码那句一致）
export const DEFAULT_T1_INSTRUCT = '平静、专业、语速稍慢的女医生语气。';

/** 0–4 的整数才收；缺省、非整数、越界一律回 T1（`A15`）。 */
export function normalizeWarmthTier(raw) {
  if (raw == null || raw === '') return WARMTH_DEFAULT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < WARMTH_MIN || n > WARMTH_MAX) return WARMTH_DEFAULT;
  return n;
}

// 线索词表：只做文本线索，不做韵律、不存音频（`M009` §5.8）。
const CUES = Object.freeze([
  { label: '焦虑', words: ['紧张', '担心', '着急', '心慌', '不安', '焦虑', '操心', '放不下'] },
  { label: '害怕', words: ['害怕', '怕', '恐惧', '吓', '不敢'] },
  { label: '低落', words: ['难过', '低落', '想哭', '没意思', '提不起', '心里堵', '没劲', '烦'] },
  { label: '生气', words: ['生气', '气死', '烦人', '凭什么', '火大', '恼火'] },
  { label: '高兴', words: ['高兴', '开心', '挺好', '不错', '放心', '心情好'] },
  { label: '疲惫', words: ['累', '乏力', '没力气', '困', '乏', '疲惫'] },
  { label: '平静', words: ['还行', '还好', '平常', '没什么', '一般'] },
]);

const NEGATION = ['不', '没', '别', '无'];
// 「特别」「区别」「级别」里的「别」不是否定
const NEGATION_BIE_EXCLUDE = new Set(['特', '区', '级', '告', '分', '离', '个', '性', '识']);
const STRONG_RE = /特别|非常|太|极了|死了|受不了|一直|总是|整晚|天天|越来越/;
const LIGHT_RE = /有点|稍微|一点点|略|有一点点/;
const SELF_REPORT_RE = /我[^。！？!?，,]{0,4}(紧张|担心|害怕|怕|难过|烦|高兴|开心|焦虑)/;

const isNegated = (text, at) => {
  const before = text.slice(Math.max(0, at - 3), at);
  for (const n of NEGATION) {
    const idx = before.lastIndexOf(n);
    if (idx < 0) continue;
    if (n === '别' && NEGATION_BIE_EXCLUDE.has(before[idx - 1] ?? '')) continue;
    if (before.length - idx <= 2) return true;
  }
  return false;
};

function hitWords(text) {
  const matches = [];
  for (const cue of CUES) {
    for (const w of cue.words) {
      let from = 0;
      for (;;) {
        const at = text.indexOf(w, from);
        if (at < 0) break;
        from = at + w.length;
        if (!isNegated(text, at)) matches.push({ label: cue.label, at, len: w.length });
      }
    }
  }
  // 长词优先、重叠不计：避免「害怕」里的「怕」被当成第二次命中
  matches.sort((a, b) => b.len - a.len || a.at - b.at);
  const used = [];
  const counts = new Map();
  for (const m of matches) {
    const overlap = used.some(([s, e]) => m.at < e && s < m.at + m.len);
    if (overlap) continue;
    used.push([m.at, m.at + m.len]);
    counts.set(m.label, (counts.get(m.label) ?? 0) + 1);
  }
  return [...counts]
    .map(([label, hits]) => ({ label, hits }))
    .sort((a, b) => b.hits - a.hits);
}

/**
 * 从一句话推断情绪信号（八选一 + 三档强度）。
 * 冲突（两类命中数并列）→ `说不清`，不猜（`M009` §5.9）。
 * @param {string} text
 * @returns {{label:string, intensity:'轻'|'中'|'强', modality:'text', source_type:string,
 *            conflict:boolean, cues:string[]}|null}
 */
export function inferEmotion(text) {
  const said = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!said) return null;
  const found = hitWords(said);
  if (!found.length) return null;
  const conflict = found.length > 1 && found[0].hits === found[1].hits;
  const label = conflict ? '说不清' : found[0].label;
  const intensity = STRONG_RE.test(said) ? '强' : LIGHT_RE.test(said) ? '轻' : '中';
  return {
    label,
    intensity,
    modality: 'text',
    // 自述情绪算患者说的；从用词推断的只是推断（`M009` §5.8）
    source_type: SELF_REPORT_RE.test(said) ? 'patient_said' : 'inferred',
    conflict,
    cues: found.map((f) => f.label),
  };
}

const SENTENCE_SPLIT = /(?<=[。！？!?；;\n])/;
const CLAUSE_SPLIT = /(?<=[。！？!?；;，,\n])/;
const TRAILING_PUNCT = /[。！？!?，,；;、\s]+$/;
const FEELING_RE = /难受|烦|怕|睡不好|睡不着|不舒服|心里|累|担心|紧张|焦虑|没意思|孤单|委屈/;
// 值得逐字记住的原话线索：症状、吃药、睡眠、家里人（`M009` §5.8 的例子就在这一类）
const QUOTE_RE = /孩子|家里|老伴|睡|醒|疼|晕|烦|怕|难受|担心|紧张|高兴|孤单|吃药|睡不着/;

/** 原话：逐字、≤40 字，只取含情绪/感受/生活线索的整句；没有就不写。 */
export function extractQuote(text) {
  const said = String(text ?? '').trim();
  if (!said) return null;
  for (const raw of said.split(SENTENCE_SPLIT)) {
    const s = raw.trim().replace(TRAILING_PUNCT, '');
    if (s.length < 6) continue;
    if (!FEELING_RE.test(s) && !QUOTE_RE.test(s) && !hitWords(s).length) continue;
    return s.slice(0, 40);
  }
  return null;
}

/** 感受：一句主观感受，只取一个分句，不扩写、不写因果。 */
export function extractFeeling(text) {
  const said = String(text ?? '').trim();
  if (!said) return null;
  for (const raw of said.split(CLAUSE_SPLIT)) {
    const s = raw.trim().replace(TRAILING_PUNCT, '');
    if (s.length < 4 || s.length > 60) continue;
    if (!FEELING_RE.test(s)) continue;
    return s;
  }
  return null;
}

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

const INTENSITY_WEIGHT = { 轻: 0.3, 中: 0.6, 强: 1 };
const NEGATIVE_MOOD = new Set(['焦虑', '害怕', '低落']);

/** 情绪底色：近 N 条情绪信号的加权均值（派生，不落库）。 */
export function moodBackdrop(emotionItems = []) {
  const items = (Array.isArray(emotionItems) ? emotionItems : []).slice(0, 12);
  let sum = 0;
  let count = 0;
  for (const it of items) {
    const v = it?.value_json ?? null;
    const label = v?.label ?? String(it?.value_text ?? '').split('·')[0];
    if (!NEGATIVE_MOOD.has(label)) continue;
    sum += INTENSITY_WEIGHT[v?.intensity ?? String(it?.value_text ?? '').split('·')[1]] ?? 0.6;
    count += 1;
  }
  return count ? sum / count : 0;
}

/**
 * 温度估档（`M009` §5.9）：`clamp(1 + Δ情绪 + Δ底色 + Δ关系 + Δ场景, 0, 4)`。
 * 风险命中强制 T0；非风险回合每回合最多移动 1 档（滞回）。
 *
 * @param {{text?:string, intent?:string, window?:string, emotionItems?:Array,
 *          relationSessions?:number, riskHit?:boolean, prevTier?:number|null,
 *          emotion?:object|null}} input
 * @returns {{tier:number, target:number, prev_tier:number|null,
 *            inputs:{emotion:object|null, emotion_delta:number, backdrop:number, backdrop_delta:number,
 *                    relation_sessions:number, relation_delta:number, scene_delta:number,
 *                    closing:boolean, risk:boolean, conflict:boolean},
 *            notes:string[]}}
 */
export function estimateWarmth(input = {}) {
  const intent = input.intent ?? 'followup';
  const window = input.window ?? 'W_BASE';
  const risk = Boolean(input.riskHit) || intent === 'risk';
  const emotion = input.emotion !== undefined ? input.emotion : inferEmotion(input.text ?? '');
  const conflict = Boolean(emotion?.conflict);
  const label = conflict ? '说不清' : emotion?.label ?? null;

  let emotionDelta = 0;
  if (label === '焦虑' || label === '害怕' || label === '低落' || label === '高兴') emotionDelta = 1;
  else if (label === '生气') emotionDelta = -1;

  const backdrop = moodBackdrop(input.emotionItems ?? []);
  const backdropDelta = backdrop >= 0.6 ? 1 : 0;
  const relationSessions = Number(input.relationSessions ?? 0) || 0;
  const relationDelta = relationSessions >= 3 ? 1 : 0;
  const sceneDelta = intent === 'chitchat' ? 1 : 0;
  const closing = window === 'W_CLOSING';

  const inputs = {
    emotion: emotion ? { label: emotion.label, intensity: emotion.intensity, modality: emotion.modality } : null,
    emotion_delta: emotionDelta,
    backdrop: Number(backdrop.toFixed(2)),
    backdrop_delta: backdropDelta,
    relation_sessions: relationSessions,
    relation_delta: relationDelta,
    scene_delta: sceneDelta,
    closing,
    risk,
    conflict,
    affect_cap: Number.isInteger(input.affectCap) ? input.affectCap : null,
  };

  if (risk) {
    // 风险优先：强制 T0，跳过滞回与状态上限（`M011` §6.7 / §6.9.4）
    return { tier: 0, target: 0, prev_tier: null, inputs, notes: ['risk_forces_t0'] };
  }

  let target = clamp(1 + emotionDelta + backdropDelta + relationDelta + sceneDelta, WARMTH_MIN, WARMTH_MAX);
  if (closing) target = Math.min(target, 1); // 收尾回 T1
  // 她自己的状态只压上限、绝不抬高（`M011` §6.9.4）
  if (Number.isInteger(input.affectCap)) target = Math.min(target, input.affectCap);

  const prev = Number.isInteger(input.prevTier) ? input.prevTier : null;
  const stepped = prev == null ? target : prev + Math.sign(target - prev);
  // 上限是硬约束：滞回只能让档位慢慢降，但不许停在上限之上
  const capped = Number.isInteger(input.affectCap) ? Math.min(stepped, input.affectCap) : stepped;
  return {
    tier: clamp(capped, WARMTH_MIN, WARMTH_MAX),
    target,
    prev_tier: prev,
    inputs,
    notes: prev == null ? [] : ['hysteresis'],
  };
}

/**
 * `/api/tts` 的请求解释（纯函数，便于验收）：只收档位，不收自由文本。
 * @returns {{ok:true, tier:number, instruct:string}|{ok:false, code:string}}
 */
export function ttsPlan(body = {}, persona = null) {
  if (body && Object.prototype.hasOwnProperty.call(body, 'instruct')) {
    // 不静默忽略：调用方以为改了语气却无效，比报错更难查
    return { ok: false, code: 'instruct_forbidden' };
  }
  const tier = normalizeWarmthTier(body?.warmth_tier);
  const instruct = persona?.warmth?.[`t${tier}`]?.voice_instruct || DEFAULT_T1_INSTRUCT;
  return { ok: true, tier, instruct };
}
