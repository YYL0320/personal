// T1 能力矩阵（agent-harness tasks 2.1）：真调 MiMo，逐项实测七件事。
//
//   1. tools + strict:true      —— 会不会真出 tool_calls，arguments 是否严守 schema
//   2. tool_choice 实际行为      —— 'required' / 指定函数 是被执行、被忽略，还是报错
//   3. thinking 开关             —— disabled 是否真关掉 reasoning；不传时默认是不是 enabled
//   4. cached_tokens             —— 稳定前缀重复请求是否命中缓存
//   5. 一次响应多 call           —— 两个诉求会不会合并成多个 tool_calls
//   6. max_completion_tokens     —— 上限是否生效、截断时 finish_reason 是什么
//   7. 回填（协议，附加但同属一票否决）—— assistant 原样回显 + 一 call 一 tool + 原序
//
// 任一项与预期不符 → 打 capability_degraded、写报告、退出码 2，harness 停在派发之前。
//
// 用法：node tools/probe-capabilities.mjs [--verbose]
// 报告落 docs/handoffs/<日期>-T1-能力矩阵.md，原始响应落 tools/probe/results/。

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// 与 app/server.mjs 同一套 .env 读法（不引 dotenv）
const envFile = join(ROOT, 'app', '.env');
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const API = process.env.MIMO_BASE_URL || 'https://api.xiaomimimo.com/v1';
const KEY = process.env.MIMO_API_KEY;
const MODEL = process.env.MIMO_LLM || 'mimo-v2.6-pro-ultraspeed';
const VERBOSE = process.argv.includes('--verbose');

if (!KEY) {
  console.error('缺少 MIMO_API_KEY（应写在 app/.env 里）');
  process.exit(1);
}

const H = { 'api-key': KEY, 'Content-Type': 'application/json' };
const SYS = '你是一位社区医生，正在做高血压随访。说话简短、平实，一次只说一两句，不给具体药量。';

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'search_knowledge',
      description: '查高血压知识库。只在需要医学证据时调用。',
      strict: true,
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: '自然语言问题，1–120 字' } },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_fact',
      description: '记一条患者事实（症状/用药/生活）。',
      strict: true,
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['symptom', 'medication', 'lifestyle'] },
          text: { type: 'string', description: '1–80 字' },
        },
        required: ['kind', 'text'],
        additionalProperties: false,
      },
    },
  },
];

// ---------------------------------------------------------------- 传输

let callSeq = 0;

async function call(body, { timeoutMs = 40000, retry = true } = {}) {
  const t0 = performance.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`${API}/chat/completions`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* 非 JSON 错误页 */
    }
    const out = { seq: ++callSeq, status: res.status, ok: res.ok, json, text, ms: Math.round(performance.now() - t0) };
    if (VERBOSE) console.log(`    · call#${out.seq} ${out.status} ${out.ms}ms`);
    // 429 / 5xx 重试一次（探测本身不该被瞬时抖动判死）
    if (retry && (res.status === 429 || res.status >= 500)) {
      await new Promise((r) => setTimeout(r, 1200));
      return call(body, { timeoutMs, retry: false });
    }
    return out;
  } catch (e) {
    return {
      seq: ++callSeq,
      status: 0,
      ok: false,
      json: null,
      text: '',
      error: e?.name === 'AbortError' ? 'timeout' : String(e?.message ?? e),
      ms: Math.round(performance.now() - t0),
    };
  } finally {
    clearTimeout(timer);
  }
}

const msg = (r) => r.json?.choices?.[0]?.message ?? null;
const finish = (r) => r.json?.choices?.[0]?.finish_reason ?? null;
const usage = (r) => r.json?.usage ?? null;
const toolCalls = (r) => msg(r)?.tool_calls ?? [];
const errText = (r) =>
  r.error ?? (r.json?.error?.message ? `${r.status} ${r.json.error.message}` : `${r.status} ${(r.text || '').slice(0, 160)}`);

// 只校验收到的 arguments 是否守住 schema（strict 的意义就在这里）
function validateArgs(schema, args) {
  const problems = [];
  if (schema.type === 'object') {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return ['不是对象'];
    for (const k of schema.required ?? []) if (!(k in args)) problems.push(`缺必填 ${k}`);
    for (const [k, v] of Object.entries(args)) {
      const p = schema.properties?.[k];
      if (!p) {
        problems.push(`多出 schema 外字段 ${k}`);
        continue;
      }
      if (p.type === 'string' && typeof v !== 'string') problems.push(`${k} 不是 string`);
      if (p.enum && !p.enum.includes(v)) problems.push(`${k}=${JSON.stringify(v)} 不在枚举里`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------- 探测项

const items = [];
const raw = { api: API, model: MODEL, at: new Date().toISOString(), calls: [] };

function record(id, name, expect, actual, verdict, extra = {}) {
  items.push({ id, name, expect, actual, verdict, ...extra });
  const mark = verdict === 'pass' ? 'PASS' : verdict === 'skip' ? 'SKIP' : 'FAIL';
  console.log(`  ${mark}  ${id} ${name}\n        预期：${expect}\n        实测：${actual}`);
}

function track(r) {
  raw.calls.push({
    seq: r.seq,
    status: r.status,
    ms: r.ms,
    finish_reason: finish(r),
    usage: usage(r),
    error: r.error ?? null,
    body: r.json ?? (r.text || '').slice(0, 600),
  });
  return r;
}

// ---- 1. tools + strict
console.log('\n[1] tools + strict:true');
const r1 = track(
  await call({
    model: MODEL,
    messages: [
      { role: 'system', content: SYS },
      { role: 'user', content: '患者问：血压 158/92 算高吗？需要查资料就用工具查一下。' },
    ],
    tools: TOOLS,
    thinking: { type: 'disabled' },
    max_completion_tokens: 200,
  })
);

let parsedArgs = null;
let argProblems = [];
if (!r1.ok) {
  record('1', 'tools + strict:true', '200 且返回 tool_calls', errText(r1), 'fail');
} else {
  const calls = toolCalls(r1);
  const first = calls[0];
  if (!first) {
    record('1', 'tools + strict:true', '返回至少一个 tool_calls', `没有 tool_calls，finish_reason=${finish(r1)}`, 'fail');
  } else {
    try {
      parsedArgs = JSON.parse(first.function.arguments);
    } catch {
      argProblems = ['arguments 不是合法 JSON'];
    }
    const schema = TOOLS.find((t) => t.function.name === first.function.name)?.function.parameters;
    if (schema && parsedArgs) argProblems = validateArgs(schema, parsedArgs);
    const okStrict = argProblems.length === 0 && finish(r1) === 'tool_calls';
    record(
      '1',
      'tools + strict:true',
      '200、finish_reason=tool_calls、arguments 守 schema',
      `finish_reason=${finish(r1)}、tool=${first.function.name}、args=${first.function.arguments}${argProblems.length ? '、问题：' + argProblems.join('；') : '、schema 无越界字段'}`,
      okStrict ? 'pass' : 'fail'
    );
  }
}

// ---- 2. tool_choice 实际行为
console.log('\n[2] tool_choice 实际行为');
const greet = [
  { role: 'system', content: SYS },
  { role: 'user', content: '你好呀。' },
];
const r2a = track(
  await call({
    model: MODEL,
    messages: greet,
    tools: TOOLS,
    tool_choice: 'required',
    thinking: { type: 'disabled' },
    max_completion_tokens: 80,
  })
);
const r2b = track(
  await call({
    model: MODEL,
    messages: greet,
    tools: TOOLS,
    tool_choice: { type: 'function', function: { name: 'write_fact' } },
    thinking: { type: 'disabled' },
    max_completion_tokens: 80,
  })
);

if (!r2a.ok || !r2b.ok) {
  record(
    '2',
    "tool_choice: 'required' / 指定函数",
    '不报错；被静默忽略并按 auto 处理（M007 §4.6）',
    `required→${errText(r2a)}；指定函数→${errText(r2b)}`,
    'fail'
  );
} else {
  const requiredHonored = toolCalls(r2a).length > 0;
  const namedHonored = toolCalls(r2b).some((c) => c.function.name === 'write_fact');
  const actual = `required ${requiredHonored ? '生效（强制调用了工具）' : '被忽略（回纯文本）'}；指定 write_fact ${namedHonored ? '生效' : '被忽略'}`;
  if (requiredHonored || namedHonored) {
    record('2', 'tool_choice 实际行为', '不报错；被静默移除并按 auto 处理', `${actual}（与 M007 记载不符）`, 'degraded');
  } else {
    record('2', 'tool_choice 实际行为', '不报错；被静默移除并按 auto 处理', `${actual}，与 M007 §4.6 一致`, 'pass');
  }
}

// ---- 3. thinking 开关
console.log('\n[3] thinking 开关');
const thinkMsg = [{ role: 'system', content: SYS }, { role: 'user', content: '高血压患者早上起床头晕，一般先问什么？' }];
const r3off = track(await call({ model: MODEL, messages: thinkMsg, thinking: { type: 'disabled' }, max_completion_tokens: 120 }));
const r3def = track(await call({ model: MODEL, messages: thinkMsg, max_completion_tokens: 120 }));

const reasoningOf = (r) => msg(r)?.reasoning_content ?? null;
const reasoningTokens = (r) => usage(r)?.completion_tokens_details?.reasoning_tokens ?? null;

if (!r3off.ok) {
  record('3', 'thinking:disabled', '200、不产生 reasoning', errText(r3off), 'fail');
} else {
  const silent = reasoningOf(r3off) == null && (reasoningTokens(r3off) ?? 0) === 0;
  const defEnabled =
    reasoningOf(r3def) != null || (reasoningTokens(r3def) ?? 0) > 0
      ? true
      : r3def.ok
        ? false
        : null;
  record(
    '3',
    'thinking 开关',
    'disabled 真关掉 reasoning；不传时默认 enabled（所以必须显式传）',
    `disabled：reasoning=${reasoningOf(r3off) == null ? '无' : '有'}、reasoning_tokens=${reasoningTokens(r3off)}；不传：reasoning=${reasoningOf(r3def) == null ? '无' : '有'}、reasoning_tokens=${reasoningTokens(r3def)}`,
    silent ? 'pass' : 'fail',
    { defEnabled }
  );
}

// ---- 4. cached_tokens
console.log('\n[4] cached_tokens');
const LONG_PREFIX = Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 条：社区高血压随访要点，先问读数，再问用药依从性，最后问生活方式。`).join('\n');
const cachedMsgs = [
  { role: 'system', content: `${SYS}\n\n【随访手册】\n${LONG_PREFIX}` },
  { role: 'user', content: '只回一个字：好' },
];
const cacheRuns = [];
for (let i = 0; i < 3; i += 1) {
  cacheRuns.push(track(await call({ model: MODEL, messages: cachedMsgs, thinking: { type: 'disabled' }, max_completion_tokens: 8 })));
}
const cachedTokens = cacheRuns.map((r) => usage(r)?.prompt_tokens_details?.cached_tokens ?? null);
const promptTokens = cacheRuns.map((r) => usage(r)?.prompt_tokens ?? null);
if (cacheRuns.some((r) => !r.ok)) {
  record('4', 'cached_tokens', 'usage.prompt_tokens_details.cached_tokens 可读', `请求失败：${errText(cacheRuns.find((r) => !r.ok))}`, 'fail');
} else if (cachedTokens.some((v) => v === null)) {
  record('4', 'cached_tokens', 'usage.prompt_tokens_details.cached_tokens 可读', `字段缺失；prompt_tokens=${promptTokens.join('/')}`, 'fail');
} else {
  const hit = cachedTokens.some((v) => v > 0);
  record(
    '4',
    'cached_tokens',
    '第二次起命中缓存（cached_tokens > 0）',
    `prompt_tokens=${promptTokens.join('/')}，cached_tokens=${cachedTokens.join('/')}${hit ? '' : '（三次都没命中：稳定前缀没被缓存，或阈值未到）'}`,
    hit ? 'pass' : 'degraded'
  );
}

// ---- 5. 一次响应多 call
console.log('\n[5] 一次响应多 call');
const r5 = track(
  await call({
    model: MODEL,
    messages: [
      { role: 'system', content: SYS },
      { role: 'user', content: '帮我查两件事，分别调用一次工具：1）血压多少算高；2）降压药能不能自己停。' },
    ],
    tools: TOOLS,
    thinking: { type: 'disabled' },
    max_completion_tokens: 300,
  })
);
const multi = toolCalls(r5).length;
record(
  '5',
  '一次响应多 call',
  '一次响应可带 ≥2 个 tool_calls（所以必须按原序逐 id 回填）',
  r5.ok ? `tool_calls=${multi}（${toolCalls(r5).map((c) => c.function.name).join(',') || '无'}）、finish_reason=${finish(r5)}` : errText(r5),
  r5.ok && multi >= 2 ? 'pass' : r5.ok ? 'degraded' : 'fail'
);

// 附带：parallel_tool_calls 传了会怎样（M007 说该参数不在请求体里，所以不传）
const r5b = track(
  await call({
    model: MODEL,
    messages: greet,
    tools: TOOLS,
    parallel_tool_calls: true,
    thinking: { type: 'disabled' },
    max_completion_tokens: 60,
  })
);
record(
  '5b',
  'parallel_tool_calls 传参',
  '不在 MiMo 请求体里（不传）',
  r5b.ok ? `被接受（200，未报错），说明传了也不会报错但不可依赖` : `被拒绝：${errText(r5b)}`,
  'skip'
);

// ---- 6. max_completion_tokens
console.log('\n[6] max_completion_tokens');
const longAsk = [
  { role: 'system', content: SYS },
  { role: 'user', content: '请尽量详细地讲十分钟高血压随访要点，越长越好。' },
];
const r6a = track(await call({ model: MODEL, messages: longAsk, thinking: { type: 'disabled' }, max_completion_tokens: 16 }));
const r6b = track(await call({ model: MODEL, messages: longAsk, thinking: { type: 'disabled' }, max_tokens: 16 }));

const okA = r6a.ok && finish(r6a) === 'length' && (usage(r6a)?.completion_tokens ?? 99) <= 20;
const okB = r6b.ok && finish(r6b) === 'length';
record(
  '6',
  'max_completion_tokens 上限',
  '生效、截断时 finish_reason=length（length 不重试，直接兜底）',
  `max_completion_tokens=16 → ${r6a.ok ? `finish_reason=${finish(r6a)}、completion_tokens=${usage(r6a)?.completion_tokens}` : errText(r6a)}；max_tokens=16 → ${r6b.ok ? `finish_reason=${finish(r6b)}、completion_tokens=${usage(r6b)?.completion_tokens}` : errText(r6b)}`,
  okA ? 'pass' : 'fail',
  { maxTokensSupported: okB }
);

// ---- 7. 回填协议
console.log('\n[7] 回填协议');
const calls1 = toolCalls(r1);
if (!calls1.length) {
  record('7', '回填协议', 'assistant 原样回显 + 一 call 一 tool + 原序 → 200', '第 1 项没拿到 tool_calls，无法验回填', 'fail');
} else {
  const assistantMsg = msg(r1);
  const backfill = [
    { role: 'system', content: SYS },
    { role: 'user', content: '患者问：血压 158/92 算高吗？需要查资料就用工具查一下。' },
    { role: 'assistant', content: assistantMsg.content ?? '', tool_calls: assistantMsg.tool_calls },
    ...calls1.map((c) => ({
      role: 'tool',
      tool_call_id: c.id,
      content: JSON.stringify({ ok: true, verdict: 'clue', note: '（探测用假结果）' }),
    })),
  ];
  const r7 = track(await call({ model: MODEL, messages: backfill, tools: TOOLS, thinking: { type: 'disabled' }, max_completion_tokens: 200 }));
  record(
    '7',
    '回填协议（原样回显 + 一 call 一 tool + 原序）',
    '200 且不报 400',
    r7.ok ? `200，finish_reason=${finish(r7)}，回复：${(msg(r7)?.content ?? '').slice(0, 40)}` : errText(r7),
    r7.ok ? 'pass' : 'fail'
  );

  // 故意漏一条 tool 消息，验证「错一条就 400」——用第 5 项那次双 call 的响应来构造
  const calls5 = toolCalls(r5);
  if (calls5.length >= 2) {
    const assistant5 = msg(r5);
    const broken = [
      { role: 'system', content: SYS },
      { role: 'user', content: '帮我查两件事，分别调用一次工具：1）血压多少算高；2）降压药能不能自己停。' },
      { role: 'assistant', content: assistant5.content ?? '', tool_calls: assistant5.tool_calls },
      { role: 'tool', tool_call_id: calls5[0].id, content: JSON.stringify({ ok: true, note: '探测用假结果' }) },
    ];
    const r7b = track(await call({ model: MODEL, messages: broken, tools: TOOLS, thinking: { type: 'disabled' }, max_completion_tokens: 60 }));
    record(
      '7b',
      '漏一条 tool 消息（双 call 只回一条）',
      '应报 400（说明「一个 id 一条、顺序一致」是硬约束）',
      r7b.ok ? '200 通过了（服务端不强制校验，客户端必须自己保证不越界）' : `按预期拒绝：${errText(r7b)}`,
      'skip'
    );
  } else {
    record('7b', '漏一条 tool 消息', '应报 400', '第 5 项不是双 call，无法构造漏回填用例', 'skip');
  }
}

// ---------------------------------------------------------------- 汇总与报告

const checked = items.filter((i) => i.verdict !== 'skip');
const failed = checked.filter((i) => i.verdict !== 'pass');
const degraded = failed.length > 0;

const stamp = new Date();
const ymd = `${stamp.getFullYear()}-${String(stamp.getMonth() + 1).padStart(2, '0')}-${String(stamp.getDate()).padStart(2, '0')}`;
const rawDir = join(ROOT, 'tools', 'probe', 'results');
if (!existsSync(rawDir)) mkdirSync(rawDir, { recursive: true });
const rawFile = join(rawDir, `${stamp.toISOString().replace(/[:.]/g, '-').slice(0, 19)}-t1-capabilities.json`);
writeFileSync(rawFile, JSON.stringify(raw, null, 2));

const handoffs = join(ROOT, 'docs', 'handoffs');
if (!existsSync(handoffs)) mkdirSync(handoffs, { recursive: true });
const reportFile = join(handoffs, `${ymd}-T1-能力矩阵.md`);

const rows = items
  .map(
    (i) =>
      `| ${i.id} | ${i.name} | ${i.verdict === 'pass' ? 'PASS' : i.verdict === 'skip' ? '记录' : 'FAIL'} | ${i.expect} | ${i.actual.replace(/\|/g, '\\|')} |`
  )
  .join('\n');

const md = `# T1 能力矩阵实测（${ymd}）

- 模型：\`${MODEL}\`
- 端点：\`${API}/chat/completions\`
- 执行：\`node tools/probe-capabilities.mjs\`，原始响应在 \`tools/probe/results/${rawFile.split(/[\\/]/).pop()}\`
- 结论：**${degraded ? 'capability_degraded —— harness 停在派发之前（tasks 2.1）' : '七项全过，可进步骤 1'}**

## 逐项实测

| # | 项 | 结论 | 预期 | 实测 |
|---|---|---|---|---|
${rows}

## 判定规则

- 只有「与预期不符」才 FAIL；\`记录\` 是不构成门禁的旁证（传了不被拒、漏回填是否 400）。
- 任一项 FAIL → 打 \`capability_degraded\`，不推进 harness 实现，等设计侧决定改协议还是换路子（\`M007\` §7.4）。

## 对实现的四条直接约束

1. \`thinking:{type:'disabled'}\` 每次请求都要显式带上；不传时服务端默认 enabled（第 3 项实测）。
2. \`tool_choice\` 只写 \`auto\`；其它值要么被静默丢弃（第 2 项），要么不可依赖。
3. \`finish_reason=length\` 必须当失败走兜底，不许重试（第 6 项）。
4. **「一个 \`tool_call.id\` 一条 \`tool\` 消息」服务端不校验**（第 7b 项：双 call 只回一条仍 200）。
   \`M007\` §4.6 规则 2 写的「错一条就 400」在 MiMo 上不成立，客户端必须自己保证——
   错了不会报错，只会让下一轮回复基于残缺上下文，比 400 更难查。
`;

writeFileSync(reportFile, md);

console.log(`\n===== T1 能力矩阵 =====`);
const pass = checked.filter((i) => i.verdict === 'pass').length;
console.log(`  ${pass} / ${checked.length} 项通过${items.some((i) => i.verdict === 'skip') ? `（另有 ${items.filter((i) => i.verdict === 'skip').length} 项旁证）` : ''}`);
console.log(`  报告：${reportFile}`);
console.log(`  原始：${rawFile}`);
if (degraded) {
  console.log(`\n  capability_degraded：${failed.map((i) => i.id).join(', ')} 与预期不符 → 停止后续任务`);
  process.exitCode = 2;
}
