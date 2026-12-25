// 数字人对话服务端：静态资源 + MiMo 三个接口的代理。
// Key 只在服务端，浏览器拿不到。SSE 直接透传，不做额外缓冲，避免加延迟。

import { createServer } from 'node:http';
import { readFile, stat, writeFile, unlink, mkdir } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join, extname, dirname, normalize, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKb } from '../kb/index.mjs';
import { createCiter } from '../retrieval/cite.mjs';
import { createMount } from './mount.mjs';
import { createAdmin } from './admin/index.mjs';
import { memoryView } from '../runtime/memory.mjs';
import { ttsPlan } from '../runtime/warmth.mjs';
import { loadConfig } from '../runtime/config.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(here, 'public');
const MODELS = join(here, '..', 'avatar', 'models');
const LIPSYNC = join(here, '..', 'avatar', 'lipsync');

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
// 默认只听回环：调试台里有重放入口，不能顺手暴露到局域网（`M007` §8 / tasks 5.2）
const HOST = process.env.HOST || '127.0.0.1';
// 重放端点只在开发模式开；没开时一律 404，连「有没有这个路由」都不告诉外部
const HARNESS_DEV = process.env.HARNESS_DEV === '1';
const PATIENT_DB = process.env.PATIENT_DB_PATH || join(here, '..', 'data', 'patient.sqlite');
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const isLocalReq = (req) => LOOPBACK.has(req.socket?.remoteAddress ?? '');

// 管理后台（`M012`）：同一 BFF、同一端口；凭据没配只关后台，不拦患者端。
// store / kb 用惰性 getter：后台请求才打开患者库，登录页与静态资源不产生副作用。
const STARTED_AT = Date.now();
let admin = null;

if (!KEY) {
  console.error('缺少 MIMO_API_KEY。在 app/.env 里写 MIMO_API_KEY=sk-xxx');
  process.exit(1);
}

const MODEL = {
  asr: 'mimo-v2.5-asr',
  llm: process.env.MIMO_LLM || 'mimo-v2.6-pro-ultraspeed',
  tts: 'mimo-v2.5-tts',
};

admin = createAdmin({
  env: process.env,
  isLocalReq,
  store: () => getMount().store,
  kb: () => kb,
  models: MODEL,
  replay: harnessReplay,
  uptime: () => Date.now() - STARTED_AT,
});

// 温度档 → TTS 语气（`M011` §6.7.1）：只认人设元数据里的 voice_instruct；
// 人设起不来或没这个字段时由 `ttsPlan` 回内置 T1，不影响出声。
let ttsPersona = null;
let ttsPersonaLoaded = false;
function personaForTts() {
  if (ttsPersonaLoaded) return ttsPersona;
  ttsPersonaLoaded = true;
  try {
    ttsPersona = loadConfig().persona ?? null;
  } catch (e) {
    console.error(`人设未就绪，TTS 回内置语气：${e?.message || e}`);
    ttsPersona = null;
  }
  return ttsPersona;
}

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
  '.mjs': 'text/javascript; charset=utf-8',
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

// ---------------------------------------------------------------- Agent harness 调试台（tasks 5.2）

const parseJson = (s) => {
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

/** 患者库按需打开：没跑过回合就不建库（调试台不该有副作用）。 */
let mountInstance = null;
/** 生产回合与调试台共用同一个 store 句柄：WAL 下两个写者会互相等锁。 */
function getMount() {
  if (!mountInstance) {
    mountInstance = createMount({ kb, log: (...a) => console.log('[mount]', ...a) });
  }
  return mountInstance;
}

async function withPatientStore(fn) {
  if (!mountInstance && !existsSync(PATIENT_DB)) return { ok: true, empty: true, note: '患者库还没建（先跑一回合）' };
  const pdb = await import('../runtime/db.mjs');
  const store = getMount().store;
  return fn({ pdb, h: store.db, store });
}

// 启动即建挂载：清扫 35 分钟硬断的残留会话（`M005` S8）；起不来不拦服务，端点回 503
try {
  getMount();
  console.log(`患者库就绪 → ${PATIENT_DB}`);
} catch (e) {
  console.error(`患者库未就绪：${e?.message || e}（/api/session/* 会返回 503）`);
}

async function harnessState(req) {
  const { replayTurn } = await import('../tools/replay.mjs');
  const { loadConfig } = await import('../runtime/config.mjs');
  const { createToolRunner } = await import('../runtime/tools.mjs');
  const config = loadConfig();

  return withPatientStore(async ({ pdb, h, store }) => {
    const turn = pdb.one(h, 'SELECT * FROM turns ORDER BY created_at DESC, turn_no DESC LIMIT 1');
    if (!turn) return { ok: true, empty: true, turn: null, note: '还没有落库的回合' };

    const session = store.getSession(turn.session_id);
    const rep = await replayTurn({ h, config, store, turn_id: turn.id });
    const runner = createToolRunner({ store, session_id: session.id, patient_id: session.patient_id });
    const windowName = rep.progress?.window ?? 'W_BASE';
    const isLegacy = String(rep.version ?? '').startsWith('legacy');
    const tools = isLegacy
      ? []
      : runner.visibleTools(windowName).map((t) => ({
          name: t.function.name,
          strict: t.function.strict === true,
          description: t.function.description,
        }));
    const calls = pdb.all(h, 'SELECT * FROM turn_tool_calls WHERE turn_id = ? ORDER BY seq', turn.id);

    return {
      ok: true,
      session: { id: session.id, patient_id: session.patient_id, status: session.status },
      turn: {
        id: turn.id,
        turn_no: turn.turn_no,
        pack_hash: turn.pack_hash,
        prompt_version: turn.prompt_version,
        latency_ms: turn.latency_ms,
        error_code: turn.error_code,
        verdict: turn.verdict,
        health: turn.health,
        committed_at: turn.committed_at,
        trace_id: turn.trace_id,
        usage: parseJson(turn.usage_json),
      },
      model: rep.model,
      tokens: rep.tokens,
      slots: rep.slots,
      progress: rep.progress,
      tools,
      tool_calls: calls.map((r) => ({
        seq: r.seq,
        actor: r.actor,
        tool: r.tool,
        code: r.code,
        ms: r.ms,
        window: r.window,
        partial: Boolean(r.partial),
        cached: Boolean(r.cached),
        finish_reason: r.finish_reason,
      })),
      // 只读展示「重算 hash 对不对」，不在这里触发任何写入
      hash: { match: rep.ok, legacy_limited: rep.legacy_limited, diff_slots: rep.diff_slots },
      replay: { dev: HARNESS_DEV, local: isLocalReq(req) },
    };
  });
}

/**
 * 重放上一回合：重算 pack 对 hash，并把该回合重新走一遍 `flow_commit_turn`。
 *
 * 为什么要走 ToolRunner：`M007` §10.1 第 5 条——重放不许新增绕过执行环的写入口；
 * 幂等键在 `(session_id, turn_no)` 上，点两次只落一条（未提交回合第一次补提交，第二次 duplicate）。
 */
async function harnessReplay(body) {
  const { replayTurn } = await import('../tools/replay.mjs');
  const { loadConfig } = await import('../runtime/config.mjs');
  const { createToolRunner } = await import('../runtime/tools.mjs');
  const config = loadConfig();
  const turnId = body?.turn_id ?? null;

  return withPatientStore(async ({ pdb, h, store }) => {
    const turn = turnId
      ? pdb.one(h, 'SELECT * FROM turns WHERE id = ?', turnId)
      : pdb.one(h, 'SELECT * FROM turns ORDER BY created_at DESC, turn_no DESC LIMIT 1');
    if (!turn) return { ok: false, status: 404, error: '找不到回合' };

    const rep = await replayTurn({ h, config, store, turn_id: turn.id });
    const runner = createToolRunner({ store, session_id: turn.session_id, patient_id: store.getSession(turn.session_id)?.patient_id });
    const env = await runner.call({
      name: 'flow_commit_turn',
      args: {
        session_id: turn.session_id,
        turn_no: turn.turn_no,
        turn_id: turn.id,
        spoken_text: turn.spoken_text,
        pack_hash: turn.pack_hash,
        prompt_version: turn.prompt_version,
        latency_ms: turn.latency_ms,
        error_code: turn.error_code,
        trace_id: turn.trace_id,
        retrieval: parseJson(turn.retrieval_json),
        usage: parseJson(turn.usage_json),
      },
      turn_id: turn.id,
    });

    return {
      ok: env.ok,
      status: env.ok ? 200 : 500,
      turn: { id: turn.id, turn_no: turn.turn_no },
      duplicate: Boolean(env.data?.duplicate),
      writes: env.ok && !env.data?.duplicate ? 1 : 0,
      replayed_hash: rep.replayed_hash,
      stored_hash: rep.stored_hash,
      hash_match: rep.ok,
      legacy_limited: rep.legacy_limited,
      diff_slots: rep.diff_slots,
      tool_calls: rep.tool_calls.length,
      code: env.code,
      message: env.message,
    };
  });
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
      let body = {};
      try {
        body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      } catch {
        return json(res, 400, { error: 'body 不是合法 JSON', code: 'bad_request' });
      }
      const text = String(body?.text ?? '');
      if (!text) return json(res, 400, { error: 'text required' });
      // 只收档位：语气指令由人设元数据映射，客户端不能自带文案（`M011` §6.7.1）
      const plan = ttsPlan(body, personaForTts());
      if (!plan.ok) {
        return json(res, 400, { error: 'instruct 已停用，请传 warmth_tier（0–4）', code: plan.code });
      }
      console.log(`[tts] warmth_tier=${plan.tier}`);
      return proxySSE(res, '/chat/completions', {
        model: MODEL.tts,
        stream: true,
        messages: [
          { role: 'user', content: plan.instruct },
          { role: 'assistant', content: text },
        ],
        audio: { format: 'pcm' },
      });
    }

    if (p === '/api/config') {
      return json(res, 200, { models: MODEL, tts: { sampleRate: 24000, channels: 1, bits: 16 } });
    }

    // ---------- 患者端会话（app-mount）：刷新/30 分钟内重连续上同一单元 ----------
    if (p === '/api/session/open' && req.method === 'POST') {
      let body = {};
      try {
        body = JSON.parse((await readBody(req, 16 * 1024)).toString('utf8') || '{}');
      } catch {
        return json(res, 400, { error: 'body 不是合法 JSON', code: 'bad_request' });
      }
      const patient_id = String(body?.patient_id ?? 'p_default').slice(0, 64);
      try {
        return json(res, 200, getMount().openForPatient(patient_id));
      } catch (e) {
        return json(res, 503, { error: String(e?.message || e), code: 'mount_unavailable' });
      }
    }

    if (p === '/api/session/turn' && req.method === 'POST') {
      let body = {};
      try {
        body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}');
      } catch {
        return json(res, 400, { error: 'body 不是合法 JSON', code: 'bad_request' });
      }
      const session_id = String(body?.session_id ?? '');
      const text = String(body?.text ?? '').trim();
      if (!session_id) return json(res, 400, { error: 'session_id required', code: 'bad_request' });
      if (!text) return json(res, 400, { error: 'text required', code: 'bad_request' });
      if (text.length > 500) return json(res, 400, { error: 'text 超过 500 字', code: 'bad_request' });

      // 打断：客户端断开即让循环看见 is_active=false（在途模型调用随之中止）
      let closed = false;
      res.on('close', () => {
        closed = true;
      });
      try {
        const out = await getMount().runTurn({ session_id, patient_text: text, is_active: () => !closed });
        return json(res, out.status ?? 200, out);
      } catch (e) {
        return json(res, 503, { error: String(e?.message || e), code: 'mount_unavailable' });
      }
    }

    // 打断取消（`M011` §6.10.4）：只丢该回合尚未提交的 outbox 条目，已落库的不回滚
    if (p === '/api/session/turn/cancel' && req.method === 'POST') {
      let body = {};
      try {
        body = JSON.parse((await readBody(req, 16 * 1024)).toString('utf8') || '{}');
      } catch {
        return json(res, 400, { error: 'body 不是合法 JSON', code: 'bad_request' });
      }
      const session_id = String(body?.session_id ?? '');
      if (!session_id) return json(res, 400, { error: 'session_id required', code: 'bad_request' });
      const turn_no = Number.isInteger(body?.turn_no) ? body.turn_no : null;
      try {
        return json(res, 200, getMount().cancelTurn({ session_id, turn_no }));
      } catch (e) {
        return json(res, 503, { error: String(e?.message || e), code: 'mount_unavailable' });
      }
    }

    if (p === '/api/session/close' && req.method === 'POST') {
      let body = {};
      try {
        body = JSON.parse((await readBody(req, 16 * 1024)).toString('utf8') || '{}');
      } catch {
        return json(res, 400, { error: 'body 不是合法 JSON', code: 'bad_request' });
      }
      const session_id = String(body?.session_id ?? '');
      if (!session_id) return json(res, 400, { error: 'session_id required', code: 'bad_request' });
      try {
        return json(res, 200, getMount().closeSession({ session_id, reason: 'user_closed' }));
      } catch (e) {
        return json(res, 503, { error: String(e?.message || e), code: 'mount_unavailable' });
      }
    }

    // ---------- 记忆治理页（memory-page）：可见 / 可删，本机核对用 ----------
    // 没有身份体系：与患者端一样靠默认 127.0.0.1 绑定，不在这里新增鉴权面。
    if (p === '/api/memory' && req.method === 'GET') {
      const patient_id = String(url.searchParams.get('patient_id') ?? '').trim().slice(0, 64);
      if (!patient_id) return json(res, 400, { error: 'patient_id required', code: 'bad_request' });
      const history = ['1', 'true', 'yes'].includes(String(url.searchParams.get('history') ?? '').toLowerCase());
      return withPatientStore(({ store }) => json(res, 200, memoryView({ store, patient_id, history }))).then((r) => {
        if (r && r.empty) {
          return json(res, 200, {
            ok: true,
            patient_id,
            history,
            empty: true,
            profile: [],
            memory: [],
            events: [],
            audit: [],
            counts: { profile: 0, memory: 0, events: 0, audit: 0 },
            note: r.note,
          });
        }
      });
    }

    if (p === '/api/memory/delete' && req.method === 'POST') {
      let body = {};
      try {
        body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}');
      } catch {
        return json(res, 400, { error: 'body 不是合法 JSON', code: 'bad_request' });
      }
      const patient_id = String(body?.patient_id ?? '').trim().slice(0, 64);
      const idList = (v) =>
        Array.isArray(v)
          ? [...new Set(v.map((x) => String(x ?? '').trim()).filter(Boolean))].slice(0, 200)
          : [];
      const profile_ids = idList(body?.profile_ids);
      const memory_ids = idList(body?.memory_ids);
      const event_ids = idList(body?.event_ids);
      const reason = String(body?.reason ?? 'patient_request').trim().slice(0, 200) || 'patient_request';
      if (!patient_id) return json(res, 400, { error: 'patient_id required', code: 'bad_request' });
      if (!profile_ids.length && !memory_ids.length && !event_ids.length) {
        return json(res, 400, { error: 'profile_ids / memory_ids / event_ids 至少给一类', code: 'bad_request' });
      }

      return withPatientStore(({ store }) => {
        const out = { ok: true, deleted: { profile: 0, memory: 0, events: 0, derived_events: 0 }, audit_ids: [] };
        const run = (kind, fn) => {
          try {
            const r = fn();
            if (!r || r.ok === false) {
              out.ok = false;
              out.errors = [...(out.errors ?? []), { kind, code: r?.error?.code ?? 'delete_failed', message: r?.error?.message ?? null }];
              return;
            }
            out.deleted[kind] = r.deleted ?? 0;
            if (r.derived_events) out.deleted.derived_events += r.derived_events;
            if (r.audit_id) out.audit_ids.push(r.audit_id);
          } catch (e) {
            out.ok = false;
            out.errors = [...(out.errors ?? []), { kind, message: String(e?.message || e) }];
          }
        };
        if (profile_ids.length) run('profile', () => store.deleteProfile({ patient_id, ids: profile_ids, reason }));
        if (memory_ids.length) run('memory', () => store.deleteMemory({ patient_id, ids: memory_ids, reason }));
        if (event_ids.length) run('events', () => store.deleteMemoryEvents({ patient_id, ids: event_ids, reason }));
        json(res, out.ok ? 200 : 500, out);
      }).then((r) => {
        if (r && r.empty) {
          return json(res, 200, {
            ok: true,
            empty: true,
            deleted: { profile: 0, memory: 0, events: 0, derived_events: 0 },
            audit_ids: [],
            note: r.note,
          });
        }
      });
    }

    // ---------- Agent harness 调试台（只读台 + 重放，`M007` §8 / tasks 5.2）----------
    if (p === '/api/harness/state' && req.method === 'GET') {
      const out = await harnessState(req);
      return json(res, 200, out);
    }

    if (p === '/api/harness/replay' && req.method === 'POST') {
      // 未开开发模式：404，与「没有这个路由」完全一样，连提示都不给
      if (!HARNESS_DEV) return json(res, 404, { error: 'not found' });
      if (!isLocalReq(req)) return json(res, 403, { error: 'local only' });
      let body = null;
      try {
        body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}');
      } catch {
        return json(res, 400, { error: 'body 不是合法 JSON' });
      }
      const out = await harnessReplay(body);
      return json(res, out.status ?? 200, out);
    }

    // 检索（M003）：同进程走 retrieval/query()，不经 HTTP。这里只收查询包，收字符串一律拒。
    // 返回最终批次（第二批，含语义增量 + 最终 verdict），并给每条结果附上引用解析。
    if (p === '/api/kb/search' && req.method === 'POST') {
      if (!kb) {
        return json(res, 503, {
          error: '知识库未就绪',
          code: 'kb_not_ready',
          failed_stage: 'startup',
          reason: '知识库模块没能初始化，/api/kb/* 全部不可用',
          retryable: true,
        });
      }
      let body;
      try {
        body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8'));
      } catch {
        return json(res, 400, { error: '请求体不是合法 JSON', code: 'bad_json', failed_stage: 'request' });
      }
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return json(res, 400, { error: '检索只收查询包对象', code: 'bad_package', failed_stage: 'request' });
      }

      const t0 = performance.now();
      const r = kb.retrieval();
      // 批数：query() 分两批 yield，最后一批是完整结果
      let final = null;
      const batches = [];
      try {
        for await (const out of r.search(body)) {
          batches.push(out);
          final = out;
        }
      } catch (e) {
        return json(res, 500, { error: String(e?.message || e), code: 'search_failed', failed_stage: 'search' });
      }

      // 引用解析：每条结果附 resolve + check 的结果，供前端展示「回指 + 基底三态」
      const citer = createCiter(final?.results ?? [], { dataDir: kb.info().dataDir });
      const results = (final?.results ?? []).map((it) => {
        const resv = citer.resolve(it.result_id);
        const chk = citer.check(it.result_id);
        return {
          result_id: it.result_id,
          chunk_id: it.chunk_id,
          doc_id: it.doc_id,
          doc_version: it.doc_version,
          tier: it.tier,
          authority: it.authority,
          evidence_grade: it.evidence_grade,
          matched_by: it.matched_by,
          fused_rank: it.fused_rank,
          support_count: it.support_count,
          title_path: it.title_path,
          text: it.text,
          text_chars: it.text.length,
          char_span: it.char_span,
          quote_ok: it.quote_ok,
          citation: {
            resolve: resv,
            check: chk,
          },
        };
      });

      return json(res, 200, {
        raw: body.raw ?? null,
        condition: body.condition ?? [],
        intent: body.intent ?? null,
        verdict: final?.verdict ?? null,
        reason: final?.reason ?? null,
        verdict_partial: false,
        index_snapshot: final?.index_snapshot ?? r.pool?.snapshot ?? null,
        pool_size: r.pool?.size ?? 0,
        usable: r.pool?.usableCount ?? 0,
        path_status: final?.path_status ?? {},
        codes: final?.codes ?? [],
        results,
        batches: batches.length,
        elapsed_ms: Math.round(performance.now() - t0),
      });
    }

    // 知识库只读概览。db 句柄不外泄，只用 createKb 给的 query / check / info。
    // 放在 /api/kb 前面，否则会被 kb.handle 当成未知路由回 404。
    if (p === '/api/kb/overview' && req.method === 'GET') {
      if (!kb) {
        return json(res, 503, {
          error: '知识库未就绪',
          code: 'kb_not_ready',
          failed_stage: 'startup',
          reason: '知识库模块没能初始化，/api/kb/* 全部不可用',
          retryable: true,
        });
      }
      const info = kb.info();
      const st = await stat(info.file).catch(() => null);
      let embed = null;
      try {
        embed = JSON.parse(readFileSync(join(here, '..', 'kb', 'embed', 'config.json'), 'utf8'));
      } catch {}
      const marked = Array.isArray(kb.check?.marked) ? kb.check.marked : [];
      // 检索（M003）已落地：报真实的池大小 + 词典版本 + 可检索块数，不编
      let retrieval = { implemented: false, ...kb.query.leakageReport() };
      try {
        const r = kb.retrieval();
        retrieval = {
          implemented: true,
          ...kb.query.leakageReport(),
          pool_size: r.pool?.size ?? 0,
          usable: r.pool?.usableCount ?? 0,
          lexicon_version: r.lexicon?.version ?? null,
          snapshot: r.pool?.snapshot ?? null,
        };
      } catch {}
      return json(res, 200, {
        file: info.file,
        dataDir: info.dataDir,
        model: info.model,
        dim: info.dim,
        bytes: st ? st.size : null,
        updatedAt: st ? st.mtimeMs : null,
        embed: embed
          ? { provider: embed.provider, model: embed.model, dim: embed.dim, batch: embed.batch, measured: embed.measured || null }
          : null,
        check: {
          checked: kb.check?.checked ?? 0,
          marked: marked.length,
          markedList: marked.slice(0, 20),
          error: kb.check?.error ?? null,
        },
        retrieval,
      });
    }

    // 本地上传：文件先落进 data/sources（白名单目录），再调 /api/kb/ingest。
    // 摄入全流程一条都不在这里重复，失败时把刚写的文件删掉，不留孤儿。
    // 文件名走 query（不吃 multipart），body 是裸字节，前端直接发 Uint8Array。
    if (p === '/api/kb/upload' && req.method === 'POST') {
      if (!kb) {
        return json(res, 503, {
          error: '知识库未就绪',
          code: 'kb_not_ready',
          failed_stage: 'startup',
          reason: '知识库模块没能初始化，/api/kb/* 全部不可用',
          retryable: true,
        });
      }
      const q = (k, d = '') => url.searchParams.get(k) ?? d;

      let name = '';
      try {
        name = basename(decodeURIComponent(q('name', ''))).trim();
      } catch {
        return json(res, 400, {
          error: '文件名不是合法 URL 编码',
          code: 'bad_name',
          failed_stage: 'request',
          reason: 'name 解析失败',
          retryable: false,
        });
      }
      name = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_');
      if (!name || name === '.' || name === '..') name = 'upload.md';
      if (!/\.(md|markdown|html|htm)$/i.test(name)) {
        return json(res, 400, {
          error: '只支持 .md / .markdown / .html / .htm',
          code: 'bad_extension',
          failed_stage: 'validate',
          reason: `文件名 ${name} 的后缀不在支持范围`,
          retryable: false,
        });
      }

      const buf = await readBody(req, 21 * 1024 * 1024);
      if (!buf.length) {
        return json(res, 400, {
          error: '上传内容为空',
          code: 'empty_upload',
          failed_stage: 'request',
          reason: 'body 长度为 0',
          retryable: false,
        });
      }
      if (buf.length > 20 * 1024 * 1024) {
        return json(res, 413, {
          error: '文件超过 20MB 上限',
          code: 'file_too_large',
          failed_stage: 'validate',
          reason: 'M002 规定单文件 20MB 上限',
          retryable: false,
        });
      }

      const dir = join(kb.info().dataDir, 'sources');
      await mkdir(dir, { recursive: true });
      const ext = extname(name);
      let dest = join(dir, name);
      for (let i = 2; existsSync(dest); i++) dest = join(dir, `${name.slice(0, name.length - ext.length)}-${i}${ext}`);

      await writeFile(dest, buf);

      const up = await fetch(`http://127.0.0.1:${PORT}/api/kb/ingest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: dest,
          tier: q('tier'),
          authority: q('authority'),
          origin: q('origin'),
          source_kind: 'human',            // 模型生成的一律不入库，这里不给传
          conditions: q('conditions')
            .split(/[,，、;；\s]+/)
            .map((s) => s.trim())
            .filter(Boolean),
          ...(q('as_new_version_of') ? { as_new_version_of: q('as_new_version_of') } : {}),
        }),
      });
      const text = await up.text();
      let payload;
      try { payload = JSON.parse(text); } catch { payload = { error: text.slice(0, 300) }; }

      if (!up.ok) {
        await unlink(dest).catch(() => {});
        return json(res, up.status, payload);
      }
      return json(res, 202, { ...payload, file: dest });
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

    // ---------- 管理后台（`M012`：同端口，静态与 /admin/api 都走这里） ----------
    if (await admin.handle(req, res, p)) return;

    // ---------- 静态 ----------
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method' });

    let root = PUBLIC;
    let rel = p;
    if (p.startsWith('/models/')) {
      root = MODELS;
      rel = p.slice('/models'.length);
    } else if (p.startsWith('/lipsync/')) {
      // 口型模块（引擎 / 播放适配 / 调试页 / 词典数据）：与 avatar/lipsync 同源，不另存副本
      root = LIPSYNC;
      rel = p.slice('/lipsync'.length);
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

server.listen(PORT, HOST, () => {
  console.log(`数字人 app  →  http://${HOST}:${PORT}`);
  console.log(`  LLM ${MODEL.llm} | ASR ${MODEL.asr} | TTS ${MODEL.tts}`);
  if (HOST !== '127.0.0.1' && HOST !== 'localhost') console.log(`  ⚠ 已绑定 ${HOST}：调试台重放端点会随 HOST 暴露（需 HARNESS_DEV=1 才真正开启）`);
});

// 给验收脚本用：`server.address().address` 是「默认只绑回环」的直接证据（tasks 5.2）
export { server };
