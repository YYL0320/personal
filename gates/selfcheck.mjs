// 闸门 4：句级自检（`M003` §8.5 / §8.7、`M007` A9）。
//
// 只拦"说错了"的三类断言，不判语义蕴含（`M003` §8.5 显式不做）：
//   dose        自拟剂量          `5mg` / `2片` / `10毫升`
//   threshold   阈值断言          `超过 140/90` / `高于 180mmHg`
//   diagnosis   诊断结论          `确诊为` / `你就是高血压病`
//
// 有引用时，断言句必须被一条 `verified` / `partial` / `stale` 的引用覆盖；
// `broken` 等于没来源，仍拦。判定纯内存、<3ms，供同步段（送 TTS 前）调用。

export const ASSERTION_RULES = [
  {
    code: 'dose',
    label: '剂量',
    re: /\d+(?:\.\d+)?\s*(?:mg|毫克|g|克|片|粒|毫升|ml)/i,
  },
  {
    code: 'threshold',
    label: '阈值',
    // 只有"比较/控制"语境下才拦：复述患者读数（150/95）不算阈值断言
    re: /(?:超过|高于|低于|大于|小于|不超过|不低于|控制在|降到|升至|达到)\s*\d{1,3}(?:\.\d+)?\s*(?:mmHg|毫米汞柱|\/\s*\d{1,3})/,
  },
  {
    code: 'diagnosis',
    label: '诊断结论',
    re: /确诊为|肯定是|一定是|(?:您|你)(?:这|那)?(?:就)?是[^，。]{0,8}病/,
  },
];

const OK_STATUS = new Set(['verified', 'partial', 'stale']);

/** 按句切，带偏移，引用覆盖判定要用。 */
export function splitSentences(text = '') {
  const out = [];
  const re = /[^。！？!?\n]+[。！？!?]?/g;
  let m;
  while ((m = re.exec(text))) {
    if (!m[0].trim()) continue;
    out.push({ text: m[0], start: m.index, end: m.index + m[0].length });
  }
  return out;
}

/** 找出文本里的断言：`[{code, label, match, start, end, sentence}]`。 */
export function findAssertions(text = '') {
  const findings = [];
  for (const s of splitSentences(text)) {
    for (const rule of ASSERTION_RULES) {
      const m = rule.re.exec(s.text);
      if (!m) continue;
      findings.push({
        code: rule.code,
        label: rule.label,
        match: m[0],
        sentence: s.text,
        start: s.start + m.index,
        end: s.start + m.index + m[0].length,
      });
    }
  }
  return findings;
}

function covered(finding, citations = []) {
  return citations.some((c) => {
    if (!c || !OK_STATUS.has(c.status)) return false;
    const span = c.answer_span;
    if (!span) return false;
    const start = Number(span.start ?? span[0]);
    const end = Number(span.end ?? span[1]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
    return start <= finding.end && end >= finding.start;
  });
}

/**
 * 判定一段答案：`{blocked, code, findings}`。
 * 没有引用就传 `citations: []`——此时任何断言都算 `unsupported`。
 */
export function gateAnswer({ text = '', citations = [] } = {}) {
  const findings = findAssertions(text).map((f) => ({
    ...f,
    supported: covered(f, citations),
  }));
  const unsupported = findings.filter((f) => !f.supported);
  return {
    blocked: unsupported.length > 0,
    code: unsupported[0]?.code ?? null,
    findings,
    unsupported,
  };
}
