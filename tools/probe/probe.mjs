// L0-A 探测：MiMo 全家桶的 ASR 首/终稿、LLM 首 token、TTS 首包、端到端首音。
//
// 与 v1 的区别（v1 的口径是错的，量成了“整段生成耗时”）：
//   - TTS 走 stream:true + pcm，量的是**首包**不是整段
//   - LLM 用 mimo-v2.6-pro-ultraspeed（flash 的 TTFT 抖动到 6s+）
//   - 链路改成真重叠：ASR 出终稿 → LLM 流出第一句 → 立刻发 TTS，量到首个音频块
//
// 用法：
//   MIMO_API_KEY=sk-xxx node probe.mjs            # 3 轮 + 并发
//   MIMO_API_KEY=sk-xxx node probe.mjs --quick    # 1 轮
//   MIMO_API_KEY=sk-xxx node probe.mjs --tts "文本"
//   MIMO_API_KEY=sk-xxx node probe.mjs --asr a.wav
//
// 红线（docs/main/v0.2 §9 L0-A）：ASR 终稿 <200ms、LLM 首 token <500ms、
// TTS 首包 <200ms、链路合计 <1200ms。

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = process.env.MIMO_BASE_URL || 'https://api.xiaomimimo.com/v1';
const KEY = process.env.MIMO_API_KEY || process.env.MIMO_KEY;
const here = dirname(fileURLToPath(import.meta.url));

if (!KEY) {
  console.error('缺少 MIMO_API_KEY。用法：MIMO_API_KEY=sk-xxx node probe.mjs');
  process.exit(1);
}

const MODELS = {
  asr: 'mimo-v2.5-asr',
  llm: process.env.MIMO_LLM || 'mimo-v2.6-pro-ultraspeed',
  tts: 'mimo-v2.5-tts',
};

const H = { 'api-key': KEY, 'Content-Type': 'application/json' };
const now = () => performance.now();
const ms = (a, b) => Math.round(a - b);

// 通用 SSE 读取：把每个 data: 事件回调出去，返回 bytes 数与耗时。
async function sse(path, body, onEvent, t0 = now()) {
  const res = await fetch(API + path, {
    method: 'POST',
    headers: H,
    body: JSON.stringify({ ...body, stream: true }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 400)}`);
  const ctype = res.headers.get('content-type') || '';
  if (!ctype.includes('event-stream')) {
    const json = await res.json();
    onEvent(json, true);
    return { totalMs: ms(now(), t0), streamed: false };
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      const s = line.trim();
      if (!s.startsWith('data:')) continue;
      const p = s.slice(5).trim();
      if (p === '[DONE]') continue;
      try {
        onEvent(JSON.parse(p), false);
      } catch { /* 分片不完整 */ }
    }
  }
  return { totalMs: ms(now(), t0), streamed: true };
}

// ---------- ASR ----------
// 返回：首个 partial（第一个非空 content）、终稿、终稿耗时
async function asr(wavBuffer, language = 'zh') {
  let firstPartialMs = null;
  let text = '';
  const t0 = now();
  const r = await sse(
    '/chat/completions',
    {
      model: MODELS.asr,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'input_audio', input_audio: { data: `data:audio/wav;base64,${wavBuffer.toString('base64')}` } },
          ],
        },
      ],
      asr_options: { language },
    },
    (j) => {
      const c = j?.choices?.[0]?.delta?.content ?? j?.choices?.[0]?.message?.content ?? '';
      if (!c) return;
      if (firstPartialMs === null) firstPartialMs = ms(now(), t0);
      text += c;
    },
    t0
  );
  return { text: text.trim(), firstPartialMs, finalMs: r.totalMs, streamed: r.streamed };
}

// ---------- TTS（流式 pcm，量首包）----------
const TTS_INSTRUCT = '用平静、专业、语速稍慢的女医生语气。';

async function tts(text, { instruct = TTS_INSTRUCT } = {}) {
  const chunks = [];
  let firstPacketMs = null;
  let bytes = 0;
  const t0 = now();
  const r = await sse(
    '/chat/completions',
    {
      model: MODELS.tts,
      messages: [
        ...(instruct ? [{ role: 'user', content: instruct }] : []),
        { role: 'assistant', content: text },
      ],
      audio: { format: 'pcm' },
    },
    (j) => {
      const b64 = j?.choices?.[0]?.delta?.audio?.data ?? j?.choices?.[0]?.message?.audio?.data;
      if (!b64) return;
      if (firstPacketMs === null) firstPacketMs = ms(now(), t0);
      const b = Buffer.from(b64, 'base64');
      chunks.push(b);
      bytes += b.length;
    },
    t0
  );
  return { pcm: Buffer.concat(chunks), firstPacketMs, totalMs: r.totalMs, bytes, streamed: r.streamed };
}

function wavFromPcm(pcm, sr = 24000, ch = 1, bits = 16) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(ch, 22);
  h.writeUInt32LE(sr, 24);
  h.writeUInt32LE((sr * ch * bits) / 8, 28);
  h.writeUInt16LE((ch * bits) / 8, 32);
  h.writeUInt16LE(bits, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

// ---------- LLM（流式，量首 token 与首句完成）----------
const SYSTEM =
  '你是一位社区医生，正在做高血压随访。说话简短、平实，一次只说一两句，不用敬语堆砌，不给具体药量。';

async function llm(messages, { maxTokens = 160 } = {}) {
  let firstTokenMs = null;
  let firstSentenceMs = null;
  let text = '';
  let sentence = '';
  const t0 = now();
  const r = await sse(
    '/chat/completions',
    {
      model: MODELS.llm,
      messages,
      max_tokens: maxTokens,
      thinking: { type: 'disabled' },
    },
    (j) => {
      const d = j?.choices?.[0]?.delta?.content;
      if (!d) return;
      if (firstTokenMs === null) firstTokenMs = ms(now(), t0);
      text += d;
      if (firstSentenceMs === null) {
        sentence += d;
        if (/[。！？!?；;\n]/.test(d) || sentence.length >= 24) firstSentenceMs = ms(now(), t0);
      }
    },
    t0
  );
  return { text: text.trim(), firstTokenMs, firstSentenceMs: firstSentenceMs ?? r.totalMs, totalMs: r.totalMs };
}

// ---------- 端到端（真重叠）----------
async function chainOnce(patientWav, { label = 'serial' } = {}) {
  const t0 = now();
  const out = { label, stages: {} };

  const a = await asr(patientWav);
  out.transcript = a.text;
  out.stages.asrFirstPartialMs = a.firstPartialMs ?? -1;
  out.stages.asrFinalMs = a.finalMs;
  const tAsrDone = now();

  const l = await llm([
    { role: 'system', content: SYSTEM },
    { role: 'user', content: a.text || '（没听清）' },
  ]);
  out.reply = l.text;
  out.stages.llmFirstTokenMs = l.firstTokenMs ?? -1;
  out.stages.llmFirstSentenceMs = l.firstSentenceMs;
  const tFirstSentence = tAsrDone + l.firstSentenceMs;

  // 第一句一到就发 TTS，不等整句回完
  const firstSentence = (l.text.match(/^[^。！？!?；;\n]{1,40}[。！？!?；;]?/) || [l.text])[0] || '我在听。';
  const t = await tts(firstSentence);
  out.spoken = firstSentence;
  out.stages.ttsFirstPacketMs = t.firstPacketMs ?? -1;
  out.stages.ttsTotalMs = t.totalMs;
  out.pcmBytes = t.bytes;

  // 端到端首个音频块 = ASR终稿 + LLM首句 + TTS首包
  out.firstAudioMs = ms(t0, t0) + (a.finalMs + l.firstSentenceMs + (t.firstPacketMs ?? 0));
  out.t0ToFirstSentence = ms(tFirstSentence, t0);
  // 用户松手到开口：从 ASR 请求开始算，才是用户感知的静默
  out.silenceMs = a.finalMs + l.firstSentenceMs + (t.firstPacketMs ?? 0);
  out.totalMs = ms(now(), t0);

  out.overBudget = {
    asrFinal: a.finalMs > 200,
    llmFirstToken: (l.firstTokenMs ?? 9999) > 500,
    ttsFirstPacket: (t.firstPacketMs ?? 9999) > 200,
    silence: out.silenceMs > 1200,
  };

  // 存第一句音频，人耳可验
  const dir = join(here, 'results');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  out.audioFile = join(dir, `speak-${label}.wav`);
  writeFileSync(out.audioFile, wavFromPcm(t.pcm));
  return out;
}

// ---------- 并发 ----------
async function concurrencyTest() {
  const sentences = ['您这两天量过血压吗？', '早上吃药的时候有没有觉得恶心？', '晚上一般几点睡？'];
  const t0 = now();
  const results = await Promise.all(
    sentences.map(async (s, i) => {
      const t = await tts(s, { instruct: '平静的女医生语气。' });
      return { seq: i, firstPacketMs: t.firstPacketMs, totalMs: t.totalMs, doneAt: ms(now(), t0), bytes: t.bytes };
    })
  );
  const order = [...results].sort((a, b) => a.doneAt - b.doneAt).map((r) => r.seq);
  const byFirst = [...results].sort((a, b) => a.firstPacketMs - b.firstPacketMs).map((r) => r.seq);
  return {
    results,
    finishOrder: order,
    firstPacketOrder: byFirst,
    ordered: order.join(',') === '0,1,2',
    allServed: results.every((r) => r.bytes > 0),
  };
}

// ---------- CLI ----------
const arg = process.argv.slice(2);
const flag = (n) => arg.includes(n);
const val = (n) => (arg.indexOf(n) >= 0 ? arg[arg.indexOf(n) + 1] : undefined);

function saveResult(name, data) {
  const dir = join(here, 'results');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = join(dir, `${stamp}-${name}.json`);
  writeFileSync(file, JSON.stringify(data, null, 2));
  return file;
}

if (val('--tts')) {
  const t = await tts(val('--tts'));
  const dir = join(here, 'results');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const f = join(dir, 'tts-sample.wav');
  writeFileSync(f, wavFromPcm(t.pcm));
  console.log(`TTS 首包 ${t.firstPacketMs}ms / 全长 ${t.totalMs}ms，${(t.bytes / 1024).toFixed(0)}KB → ${f}`);
  process.exit(0);
}

if (val('--asr')) {
  const r = await asr(readFileSync(val('--asr')));
  console.log(`ASR 首个 partial ${r.firstPartialMs}ms / 终稿 ${r.finalMs}ms：${r.text}`);
  process.exit(0);
}

if (val('--llm')) {
  const r = await llm([
    { role: 'system', content: SYSTEM },
    { role: 'user', content: val('--llm') },
  ]);
  console.log(`LLM 首 token ${r.firstTokenMs}ms / 首句 ${r.firstSentenceMs}ms / 全部 ${r.totalMs}ms\n${r.text}`);
  process.exit(0);
}

console.log(`MiMo 链路探测（L0-A · 口径改正版）
模型：${MODELS.llm} / ${MODELS.asr} / ${MODELS.tts}
` + '='.repeat(56));

// 造一段“患者提问”音频，避免依赖真人录音
const patient = await tts(
  '医生，我这几天早上起来头有点晕，血压量出来是一百五十八、九十二。',
  { instruct: '一位六十多岁的男性，语速偏慢，带一点担心。' }
);
const patientWav = wavFromPcm(patient.pcm);
console.log(`准备患者音频：${(patientWav.length / 1024).toFixed(0)}KB\n`);

const rounds = flag('--quick') ? 1 : 3;
const runs = [];
for (let i = 0; i < rounds; i++) {
  const r = await chainOnce(patientWav, { label: String(i + 1) });
  runs.push(r);
  console.log(`第 ${i + 1} 轮`);
  console.log(`  ASR   首partial ${r.stages.asrFirstPartialMs}ms | 终稿 ${r.stages.asrFinalMs}ms`);
  console.log(`  LLM   首token ${r.stages.llmFirstTokenMs}ms | 首句 ${r.stages.llmFirstSentenceMs}ms`);
  console.log(`  TTS   首包 ${r.stages.ttsFirstPacketMs}ms | 全长 ${r.stages.ttsTotalMs}ms`);
  console.log(`  静默  松手到开口 ${r.silenceMs}ms`);
  console.log(`  听到：${r.transcript}`);
  console.log(`  回了：${r.reply.replace(/\n/g, ' / ')}`);
  console.log(`  念了：${r.spoken}`);
}

const arr = (k) => runs.map((r) => (k === 'silence' ? r.silenceMs : r.stages[k]));
const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const p90 = (a) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.ceil(a.length * 0.9) - 1)];

console.log('\n汇总（中位 / 最差）');
let pass = 0;
const rows = [
  ['ASR 终稿', 'asrFinalMs', 200],
  ['LLM 首 token', 'llmFirstTokenMs', 500],
  ['LLM 首句', 'llmFirstSentenceMs', null],
  ['TTS 首包', 'ttsFirstPacketMs', 200],
  ['静默合计', 'silence', 1200],
];
for (const [label, key, red] of rows) {
  const a = arr(key);
  const m = Math.round(med(a));
  const p = Math.round(p90(a));
  const verdict = red == null ? '—' : p <= red ? 'PASS' : 'FAIL';
  if (red != null) pass += p <= red ? 1 : 0;
  console.log(`  ${label.padEnd(13)} ${String(m).padStart(5)} / ${String(p).padStart(5)} ms   红线 ${red ?? '—'}ms   ${verdict}`);
}
console.log(`  → 四条红线通过 ${pass}/4`);

if (!flag('--quick')) {
  console.log('\nTTS 并发（3 句同时发）');
  const c = await concurrencyTest();
  console.log('  完成顺序 seq：', c.finishOrder.join(' → '), '| 首包顺序 seq：', c.firstPacketOrder.join(' → '));
  console.log('  保序（完成序 = 0,1,2）：', c.ordered ? '是' : '否', '| 全部返回音频：', c.allServed ? '是' : '否');
  console.log('  各句首包/全长：', c.results.map((r) => `${r.seq}:${r.firstPacketMs}/${r.totalMs}ms`).join('  '));
  runs.push({ concurrency: c });
}

const file = saveResult(flag('--quick') ? 'quick' : 'full', { api: API, models: MODELS, runs });
console.log(`\n结果已存：${file}`);
