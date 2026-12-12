// 数字人对话服务端：静态资源 + MiMo 三个接口的代理。
// Key 只在服务端，浏览器拿不到。SSE 直接透传，不做额外缓冲，避免加延迟。

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join, extname, dirname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKb } from '../kb/index.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(here, 'public');
const MODELS = join(here, '..', 'avatar', 'models');

// 读 .env（可选的 MIMO_API_KEY / MIMO_BASE_URL / PORT）
const envFile = join(here, '.env');
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const API = process.env.MIMO_BASE_URL || 'https://api.xiaomimimo.com/v1';
const KEY = process.env.MIMO_API_KEY;
const PORT = Number(process.env.PORT || 5180);

if (!KEY) {
  console.error('缺少 MIMO_API_KEY。在 app/.env 里写 MIMO_API_KEY=sk-xxx');
  process.exit(1);
}

const MODEL = {
  asr: 'mimo-v2.5-asr',
  llm: process.env.MIMO_LLM || 'mimo-v2.6-pro-ultraspeed',
  tts: 'mimo-v2.5-tts',
};

// 知识库（摄入是离线批处理，跟对话链路互不依赖；起不来也不该拦服务）
let kb = null;
try {
  kb = createKb();
  const m = kb.check.marked?.length || 0;
  console.log(`知识库就绪 → ${kb.info().file}${m ? `（启动检查标了 ${m} 篇不一致）` : ''}`);
} catch (e) {
  console.error(`知识库未就绪：${e?.message || e}（/api/kb/* 会返回 503）`);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.vrm': 'application/octet-stream',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
};

function json(res, code, obj) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': b.length });
  res.end(b);
}

async function readBody(req, limit = 24 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new Error('body too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

// 把 MiMo 的 SSE 原样转发给浏览器，边到边发
async function proxySSE(res, path, body) {
  const upstream = await fetch(API + path, {
    method: 'POST',
    headers: { 'api-key': KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!upstream.ok) {
    const t = await upstream.text();
    return json(res, upstream.status, { error: t.slice(0, 500) });
  }
  const ctype = upstream.headers.get('content-type') || '';
  const headers = {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  };
  if (!ctype.includes('event-stream')) {
    // 上游没按流式回，整体转发，客户端会当成单事件处理
    const j = await upstream.json();
    return json(res, 200, { nonStream: true, data: j });
  }
  res.writeHead(200, headers);
  const reader = upstream.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      res.write(value);
    }
  } catch {
    /* 客户端断开 */
  }
  res.end();
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = decodeURIComponent(url.pathname);

  try {
    // ---------- API ----------
    if (p === '/api/asr' && req.method === 'POST') {
      const { wavBase64, language = 'zh' } = JSON.parse((await readBody(req)).toString('utf8'));
      if (!wavBase64) return json(res, 400, { error: 'wavBase64 required' });
      const t0 = performance.now();
      const up = await fetch(API + '/chat/completions', {
        method: 'POST',
        headers: { 'api-key': KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: MODEL.asr,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'input_audio', input_audio: { data: `data:audio/wav;base64,${wavBase64}` } },
              ],
            },
          ],
          asr_options: { language },
        }),
      });
      const j = await up.json();
      if (!up.ok) return json(res, up.status, { error: JSON.stringify(j).slice(0, 400) });
      const text = j?.choices?.[0]?.message?.content?.trim?.() ?? '';
      return json(res, 200, { text, ms: Math.round(performance.now() - t0) });
    }

    if (p === '/api/chat' && req.method === 'POST') {
      const { messages, maxTokens = 160 } = JSON.parse((await readBody(req)).toString('utf8'));
      return proxySSE(res, '/chat/completions', {
        model: MODEL.llm,
        messages,
        max_tokens: maxTokens,
        stream: true,
        thinking: { type: 'disabled' },
      });
    }

    if (p === '/api/tts' && req.method === 'POST') {
      const { text, instruct } = JSON.parse((await readBody(req)).toString('utf8'));
      if (!text) return json(res, 400, { error: 'text required' });
      return proxySSE(res, '/chat/completions', {
        model: MODEL.tts,
        stream: true,
        messages: [
          { role: 'user', content: instruct || '用平静、专业、语速稍慢的女医生语气。' },
          { role: 'assistant', content: text },
        ],
        audio: { format: 'pcm' },
      });
    }

    if (p === '/api/config') {
      return json(res, 200, { models: MODEL, tts: { sampleRate: 24000, channels: 1, bits: 16 } });
    }

    if (p.startsWith('/api/kb')) {
      if (!kb) {
        // 跟 kb/http.mjs 的 fail() 保持同一套诊断三项：调用方不该因为「服务还没起」
        // 就得换一条解析分支
        return json(res, 503, {
          error: '知识库未就绪',
          code: 'kb_not_ready',
          failed_stage: 'startup',
          reason: '知识库模块没能初始化，/api/kb/* 全部不可用',
          retryable: true,
        });
      }
      const handled = await kb.handle(req, res, p);
      if (handled) return;
    }

    // ---------- 静态 ----------
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method' });

    let root = PUBLIC;
    let rel = p;
    if (p.startsWith('/models/')) {
      root = MODELS;
      rel = p.slice('/models'.length);
    }
    if (rel === '/' || rel === '') rel = '/index.html';

    const file = normalize(join(root, rel));
    if (!file.startsWith(normalize(root))) return json(res, 403, { error: 'forbidden' });

    const st = await stat(file).catch(() => null);
    if (!st || !st.isFile()) return json(res, 404, { error: 'not found' });

    const buf = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': buf.length,
      'Cache-Control': extname(file) === '.vrm' ? 'public, max-age=86400' : 'no-store',
    });
    res.end(buf);
  } catch (e) {
    json(res, 500, { error: String(e?.message || e) });
  }
});

server.listen(PORT, () => {
  console.log(`数字人 app  →  http://localhost:${PORT}`);
  console.log(`  LLM ${MODEL.llm} | ASR ${MODEL.asr} | TTS ${MODEL.tts}`);
});
