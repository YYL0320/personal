// ToolRunner：8 个工具的注册表、窗口、统一信封、超时与审计（`M007` §4 / `M008`）。
//
// 这个文件只导出一个东西：`createToolRunner`。单个工具不导出——工具是权限边界，
// 不是能力清单；能拿到的只能是「当前窗口里能看见的那几个」。
//
// 信封（`M008` §4.4）在这里扁平化：`{ok, code, message, retryable, hint, partial, data}`。
// 文档里的 `error.code` / `error.message` 是同一份内容的嵌套写法；扁平化是为了让
// 循环器、审计、测试读同一层字段，不再维护两套。
//
// 分组（三档，决定谁能调）：
//   甲 自主 1：search_knowledge
//   乙 窗口 4：record_reading / write_fact / set_next_agenda / request_escalation
//   丙 程序 3：flow_advance / flow_close_session / flow_commit_turn（模型永远看不见）

import { createHash } from 'node:crypto';

const ARGS_HASH_LEN = 16;
const DEFAULT_TIMEOUT = 50;
const SEARCH_TIMEOUT = 250;

const argsHash = (args) => createHash('sha256').update(JSON.stringify(args ?? {})).digest('hex').slice(0, ARGS_HASH_LEN);

// ---------------------------------------------------------------- 本地 schema 校验
//
// `strict:true` 只是请求声明；`M007` §10.1 第 7 条要求本地校验仍然保留——F24 降级
// （服务端不认 `strict`）时这就是唯一一道闸。只实现 `strict` 支持的子集：
// 类型 / required / enum / 数值与长度边界 / additionalProperties / items。

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

function validateAgainst(schema, value, path = '$') {
  if (!schema || typeof schema !== 'object') return null;
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return `${path} 取值不在枚举内（${schema.enum.join(' / ')}）`;
  }
  const t = schema.type;
  if (t) {
    const actual = typeOf(value);
    const wantInteger = t === 'integer';
    const typeOk = wantInteger ? actual === 'number' && Number.isInteger(value) : actual === t;
    if (!typeOk) return `${path} 类型应为 ${t}，实际 ${actual}`;
  }
  if (typeof value === 'string') {
    if (schema.minLength != null && value.length < schema.minLength) return `${path} 短于 ${schema.minLength} 字`;
    if (schema.maxLength != null && value.length > schema.maxLength) return `${path} 超过 ${schema.maxLength} 字`;
  }
  if (typeof value === 'number') {
    if (schema.minimum != null && value < schema.minimum) return `${path} 小于 ${schema.minimum}`;
    if (schema.maximum != null && value > schema.maximum) return `${path} 大于 ${schema.maximum}`;
  }
  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i += 1) {
      const e = validateAgainst(schema.items, value[i], `${path}[${i}]`);
      if (e) return e;
    }
  }
  if (t === 'object' || (schema.properties && typeOf(value) === 'object')) {
    if (typeOf(value) !== 'object') return `${path} 应为对象`;
    for (const key of schema.required ?? []) {
      if (!(key in value)) return `${path} 缺少必填字段 ${key}`;
    }
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if (!(key in value) || value[key] === undefined) continue;
      const e = validateAgainst(sub, value[key], `${path}.${key}`);
      if (e) return e;
    }
    if (schema.additionalProperties === false) {
      const extra = Object.keys(value).filter((k) => !(k in (schema.properties ?? {})));
      if (extra.length) return `${path} 出现 schema 外字段：${extra.join(',')}`;
    }
  }
  return null;
}

function validateArgs(spec, args) {
  if (typeOf(args) !== 'object') return '$ 应为 JSON 对象';
  return validateAgainst(spec.parameters, args);
}

// ---------------------------------------------------------------- 注册表

const SPECS = {
  search_knowledge: {
    group: 'auto',
    windows: ['W_BASE'],
    timeout: SEARCH_TIMEOUT,
    description: '查高血压知识库。只在需要医学证据时调用，一回合最多两次。',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', minLength: 1, maxLength: 120, description: '自然语言问题' } },
      required: ['query'],
      additionalProperties: false,
    },
  },
  record_reading: {
    group: 'window',
    windows: ['W_READING'],
    timeout: DEFAULT_TIMEOUT,
    description: '提交患者已回读确认的血压读数。',
    parameters: {
      type: 'object',
      properties: {
        systolic: { type: 'integer', minimum: 40, maximum: 260 },
        diastolic: { type: 'integer', minimum: 20, maximum: 160 },
        pulse: { type: 'integer', minimum: 30, maximum: 220 },
      },
      required: ['systolic', 'diastolic'],
      additionalProperties: false,
    },
  },
  write_fact: {
    group: 'window',
    windows: ['W_FACT'],
    timeout: DEFAULT_TIMEOUT,
    description: '记一条患者事实。不传 confidence，置信度由程序按出处分档。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['symptom', 'medication', 'lifestyle'] },
        text: { type: 'string', minLength: 1, maxLength: 80 },
      },
      required: ['kind', 'text'],
      additionalProperties: false,
    },
  },
  set_next_agenda: {
    group: 'window',
    windows: ['W_CLOSING'],
    timeout: DEFAULT_TIMEOUT,
    description: '收尾时写下一次要问的事。一次会话只写一条。',
    parameters: {
      type: 'object',
      properties: {
        topic: { type: 'string', minLength: 2, maxLength: 20 },
        followup_question: { type: 'string', minLength: 4, maxLength: 60 },
      },
      required: ['topic', 'followup_question'],
      additionalProperties: false,
    },
  },
  request_escalation: {
    group: 'window',
    windows: ['W_BASE'],
    timeout: DEFAULT_TIMEOUT,
    description: '闸门没命中但你判断有风险时补报：转医生或叫急救。',
    parameters: {
      type: 'object',
      properties: {
        level: { type: 'string', enum: ['doctor', 'emergency'] },
        reason: { type: 'string', minLength: 2, maxLength: 60 },
      },
      required: ['level', 'reason'],
      additionalProperties: false,
    },
  },
  flow_advance: {
    group: 'program',
    windows: [],
    timeout: DEFAULT_TIMEOUT,
    description: '程序专用：步切换与游标推进。',
    parameters: {
      type: 'object',
      properties: {
        to_step: { type: 'string', enum: ['S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8'] },
        reason: { type: 'string', maxLength: 60 },
      },
      required: ['to_step'],
      additionalProperties: false,
    },
  },
  flow_close_session: {
    group: 'program',
    windows: [],
    timeout: DEFAULT_TIMEOUT,
    description: '程序专用：关闭会话。',
    parameters: {
      type: 'object',
      properties: { reason: { type: 'string', enum: ['timeout_28', 'timeout_30', 'timeout_35', 'user_closed', 'emergency'] } },
      required: ['reason'],
      additionalProperties: false,
    },
  },
  flow_commit_turn: {
    group: 'program',
    windows: [],
    timeout: DEFAULT_TIMEOUT,
    description: '程序专用：一事务提交一个回合。',
    parameters: {
      type: 'object',
      properties: {
        session_id: { type: 'string' },
        turn_no: { type: 'integer' },
        spoken_text: { type: 'string' },
      },
      required: ['session_id', 'turn_no'],
      additionalProperties: true,
    },
  },
};

// 模型能看见的窗口 → 工具名（丙类程序工具永远不在里面）
const MODEL_WINDOWS = {
  W_BASE: ['search_knowledge', 'request_escalation'],
  W_READING: ['search_knowledge', 'request_escalation', 'record_reading'],
  W_FACT: ['search_knowledge', 'request_escalation', 'write_fact'],
  W_CLOSING: ['search_knowledge', 'request_escalation', 'set_next_agenda'],
};

// 回合内按 (turn, args) 去重的写类工具。补报（escalation）故意不在里面：
// 它第二次必须回 conflict，而不是安静地变成 duplicate。
const WRITE_MEMO = new Set(['record_reading', 'write_fact', 'set_next_agenda']);

// ---------------------------------------------------------------- 信封

const okEnv = (data, extra = {}) => ({ ok: true, code: null, message: null, retryable: false, hint: 'none', partial: false, data, ...extra });
const errEnv = (code, message, hint = 'give_up', retryable = false, extra = {}) => ({
  ok: false,
  code,
  message,
  retryable,
  hint,
  partial: false,
  data: null,
  ...extra,
});

// ---------------------------------------------------------------- 构造

/**
 * @param {{store:object, session_id:string, patient_id?:string, retrieve?:Function,
 *          reading_candidate?:{systolic:number,diastolic:number,pulse?:number}|null,
 *          now?:()=>number, timeouts?:object, audit?:Function}} deps
 */
export function createToolRunner(deps = {}) {
  const { store, session_id, patient_id = 'p_default', retrieve = null, now = Date.now } = deps;
  if (!store) throw new Error('createToolRunner 需要 store');
  if (!session_id) throw new Error('createToolRunner 需要 session_id');

  const timeouts = { default: DEFAULT_TIMEOUT, search_knowledge: SEARCH_TIMEOUT, ...(deps.timeouts ?? {}) };
  const readingCandidate = deps.reading_candidate ?? null;
  const auditFn = deps.audit ?? (store.recordToolCall ? (row) => store.recordToolCall(row) : null);

  const openWindows = new Set(['W_BASE']);
  const isWindowOpen = (w) => !w || w === 'W_BASE' || openWindows.has(w);

  // 同一回合同一 query 只查一次（T8：第二次 `cached:true`，不再耗检索额度）
  const queryCache = new Map();
  // 写类调用的回合内备忘录（T5）：幂等由 `(session, turn, args)` 保证，不只靠 DB 唯一键
  const writeMemo = new Map();

  let seqCounter = 0;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const TIMEOUT_MARK = Symbol('timeout');

  // -------------------------------------------------------------- 工具实现

  const HANDLERS = {
    async search_knowledge(args, ctx) {
      const query = String(args.query ?? '').trim();
      if (!query) return errEnv('invalid_args', 'query 不能为空', 'retry_with_new_query');
      if (query.length > 120) return errEnv('invalid_args', 'query 超过 120 字', 'retry_with_new_query');
      if (typeof retrieve !== 'function') return errEnv('unavailable', '这一步没有接检索', 'say_unavailable');

      const cacheKey = `${ctx?.turn_id ?? '-'}::${query}`;
      const cachedEnv = queryCache.get(cacheKey);
      if (cachedEnv) return { ...cachedEnv, cached: true };

      let ev;
      try {
        ev = await retrieve(query, { intent: args.intent ?? 'howto', deadlineMs: timeouts.search_knowledge });
      } catch {
        return errEnv('unavailable', '检索暂时用不了', 'say_unavailable', true);
      }
      if (ev?.health === 'down') return errEnv('unavailable', '检索两路都不可用', 'say_unavailable', true);
      if (ev?.skipped === 'chitchat') {
        // 寒暄没检索：独立 code，不参与「没资料」话术
        return okEnv({ skipped: 'chitchat', verdict: 'none', health: ev.health ?? 'ok', results: [] }, { skipped: 'chitchat' });
      }
      // 证据台账：只记 id / 判决 / 快照，不记正文与分数（`M009` §4.5 / P13）
      if (ctx?.turn_id && typeof store.appendEvidence === 'function') {
        for (const r of (ev.results ?? []).slice(0, 3)) {
          try {
            store.appendEvidence({
              session_id,
              turn_id: ctx.turn_id,
              result_id: r.result_id,
              verdict: ev.verdict ?? null,
              index_snapshot: ev.index_snapshot ?? null,
            });
          } catch {
            /* 台账写失败不影响检索结果 */
          }
        }
      }
      const env = okEnv(
        {
          verdict: ev.verdict,
          health: ev.health,
          index_snapshot: ev.index_snapshot,
          results: (ev.results ?? []).slice(0, 3).map((r) => ({
            result_id: r.result_id,
            title_path: r.title_path,
            tier: r.tier,
            authority: r.authority,
            quote: r.quote ?? null,
            text: (r.text ?? '').slice(0, 240),
          })),
        },
        // 未查全 ≠ 没资料（`M008` §5.1）
        { partial: Boolean(ev.partial) }
      );
      queryCache.set(cacheKey, env);
      return env;
    },

    record_reading(args) {
      const { systolic, diastolic, pulse = null } = args;
      if (readingCandidate) {
        const same =
          systolic === readingCandidate.systolic &&
          diastolic === readingCandidate.diastolic &&
          (pulse ?? null) === (readingCandidate.pulse ?? null);
        if (!same) return errEnv('invalid_args', '和刚才回读的数字对不上，请患者再确认一遍', 'ask_readback');
      }
      const r = store.recordReading({ session_id, systolic, diastolic, pulse, confirmed: true });
      if (!r.ok) return errEnv(r.error.code, r.error.message, r.error.hint);
      return okEnv(
        { reading_id: r.reading_id ?? null, needs_confirm: r.needs_confirm ?? false, duplicate: r.duplicate ?? false, pending: r.pending ?? false, outbox_id: r.outbox_id ?? null },
        { partial: false }
      );
    },

    write_fact(args) {
      const kind = args.kind;
      const text = String(args.text ?? '').trim();
      const layer = kind === 'lifestyle' ? 'L2' : 'L1';
      const r = store.proposeProfileItem({
        patient_id,
        layer,
        kind,
        key: `fact.${kind}.${argsHash(text)}`,
        value: text,
        source_type: 'patient_said',
        source_session_id: session_id,
      });
      if (!r.ok) return errEnv(r.error.code, r.error.message, r.error.hint);
      return okEnv({
        item_id: r.item_id ?? null,
        layer: r.layer ?? layer,
        confidence: r.confidence ?? null,
        needs_confirm: r.needs_confirm ?? false,
        duplicate: r.duplicate ?? false,
        pending: r.pending ?? false,
        outbox_id: r.outbox_id ?? null,
      });
    },

    set_next_agenda(args) {
      const topic = String(args.topic ?? '').trim();
      const question = String(args.followup_question ?? '').trim();
      if (/\d+\s*(mg|毫克|片|粒|毫升|ml)/i.test(question)) return errEnv('invalid_args', '议程里不要带剂量', 'none');
      const cur = store.getSessionMemory(session_id);
      const r = store.saveSessionMemory(session_id, { next_agenda: `${topic}｜${question}` });
      return okEnv({ agenda_id: `${session_id}#agenda`, replaced: Boolean(cur?.next_agenda), next_agenda: r.session_memory?.next_agenda ?? null });
    },

    request_escalation(args) {
      const { level, reason } = args;
      const cur = store.getSessionMemory(session_id);
      const decisions = cur?.decisions ?? [];
      if (decisions.some((d) => d.type === 'escalation' && d.level === level)) {
        return errEnv('conflict', '这一档已经报过了', 'none');
      }
      store.saveSessionMemory(session_id, { decisions: [...decisions, { type: 'escalation', level, reason, at: now() }] });
      return okEnv({ event_id: `esc_${level}_${now()}`, speech_mode: 'fixed_template' });
    },

    flow_advance(args, ctx) {
      // `turns.step_log` 由审计行派生（`patient-store` S6），这里只回审计位置
      return okEnv({ step_log_id: `${ctx.turn_id ?? 'no-turn'}#${ctx.seq}` , to_step: args.to_step, cursor: args.cursor ?? null });
    },

    flow_close_session(args) {
      const r = store.closeSession({ session_id, reason: args.reason });
      return okEnv({ closed: r.session?.status === 'closed', close_reason: r.session?.ended_reason ?? null });
    },

    flow_commit_turn(args) {
      const r = store.commitTurn(args);
      if (!r.ok) return errEnv(r.error.code, r.error.message, r.error.hint);
      return okEnv({
        turn_id: r.turn?.id ?? null,
        duplicate: r.duplicate ?? false,
        pending: r.pending ?? false,
        outbox_id: r.outbox_id ?? null,
        step_log: r.step_log ?? [],
      });
    },
  };

  // -------------------------------------------------------------- 调用

  async function runWithTimeout(name, args, ctx, inject) {
    if (inject === 'invalid_args') return errEnv('invalid_args', '参数不合法（注入）', 'none');
    if (inject === 'unavailable') return errEnv('unavailable', '不可用（注入）', 'say_unavailable', true);
    if (inject === 'internal') throw new Error('注入 internal');
    if (inject === 'db_error') throw Object.assign(new Error('database is locked'), { code: 'db_error' });
    if (inject === 'timeout') return TIMEOUT_MARK;

    const budget = timeouts[name] ?? timeouts.default;
    const raced = await Promise.race([HANDLERS[name](args, ctx), sleep(budget).then(() => TIMEOUT_MARK)]);
    return raced;
  }

  /**
   * 执行一次工具调用。永不抛：任何异常都转信封。
   *
   * @param {{name:string, args?:object, allowed?:string[], window?:string, turn_id?:string,
   *          seq?:number, inject?:string, before_exec?:Function,
   *          finish_reason?:string, usage?:object}} call
   */
  async function call(call = {}) {
    const at = now();
    const name = call.name;
    const spec = SPECS[name];
    const window = call.window ?? spec?.windows?.[0] ?? null;
    const seq = call.seq ?? ++seqCounter;

    // 模型给的是字符串：解码放在这里，非法 JSON 也走信封（不是抛异常）
    let args = call.args ?? {};
    let parseError = null;
    if (typeof call.args_json === 'string' && call.args_json.trim()) {
      try {
        args = JSON.parse(call.args_json);
      } catch (e) {
        parseError = e?.message ?? 'bad json';
      }
    }

    const audit = {
      turn_id: call.turn_id ?? null,
      seq,
      actor: spec?.group === 'program' ? 'program' : 'model',
      tool: name,
      args_hash: argsHash(parseError ? call.args_json : args),
      code: 'ok',
      ms: 0,
      window,
      partial: null,
      finish_reason: call.finish_reason ?? null,
      usage: call.usage ?? null,
    };

    let env;
    try {
      if (parseError) {
        env = errEnv('invalid_args', `arguments 不是合法 JSON：${parseError}`, 'none');
      } else if (!spec) {
        env = errEnv('forbidden', `没有这个工具：${name}`, 'give_up');
      } else if (Array.isArray(call.allowed) && !call.allowed.includes(name)) {
        // 请求时它就不在 `tools[]` 里（`M008` §3.2）
        env = errEnv('forbidden', '这一回合看不到这个工具', 'give_up');
      } else if (!isWindowOpen(window)) {
        env = errEnv('not_ready', '这个窗口已经关了', 'give_up');
      } else {
        // 本地 schema 校验（F24 降级时是唯一一道闸）；一次 `invalid_args` 就是一次自纠机会（F15）
        const schemaError = validateArgs(spec, args);
        if (schemaError) {
          env = errEnv('invalid_args', `参数不合 schema：${schemaError}`, 'none');
        } else {
          if (typeof call.before_exec === 'function') call.before_exec();
          if (!isWindowOpen(window)) {
            env = errEnv('not_ready', '窗口在执行前关了', 'give_up');
          } else {
            // 同 (session, turn, args) 的写调用只落一次（T5）：第二次直接回放第一个信封
            const memoKey = WRITE_MEMO.has(name) ? `${call.turn_id ?? '-'}::${name}::${audit.args_hash}` : null;
            const memoed = memoKey ? writeMemo.get(memoKey) : null;
            if (memoed) {
              env = { ...memoed, data: { ...(memoed.data ?? {}), duplicate: true } };
            } else {
              env = await runWithTimeout(name, args, { turn_id: call.turn_id, seq }, call.inject);
              if (env === TIMEOUT_MARK) {
                env = errEnv('timeout', `工具超过 ${timeouts[name] ?? timeouts.default}ms`, call.inject === 'timeout' ? 'none' : 'give_up', false);
              } else if (memoKey && env.ok) {
                writeMemo.set(memoKey, env);
              }
            }
          }
        }
      }
    } catch (e) {
      env = errEnv(e?.code === 'db_error' ? 'db_error' : 'internal', `工具执行失败：${e?.message ?? e}`, 'give_up');
    }

    audit.code = env.ok ? 'ok' : env.code;
    audit.ms = now() - at;
    audit.partial = env.partial ?? null;
    audit.cached = Boolean(env.cached);
    if (auditFn) {
      try {
        auditFn(audit);
      } catch {
        /* 审计失败不该改变工具结果 */
      }
    }
    return { ...env, seq, window, audit };
  }

  /**
   * 预算不够、这一条 call 不执行，但**必须回一条 tool 消息**（§5.1 末段 / F17）。
   * 内容固定为 `internal/give_up`，审计记 `budget_exhausted`——不许静默丢弃。
   */
  async function giveUp(call = {}) {
    const at = now();
    const seq = call.seq ?? ++seqCounter;
    let parsed = null;
    try {
      parsed = call.args_json ? JSON.parse(call.args_json) : (call.args ?? {});
    } catch {
      parsed = null;
    }
    const audit = {
      turn_id: call.turn_id ?? null,
      seq,
      actor: 'model',
      tool: call.name ?? null,
      args_hash: argsHash(parsed ?? call.args_json ?? {}),
      code: 'budget_exhausted',
      ms: 0,
      window: call.window ?? null,
      partial: null,
      finish_reason: call.finish_reason ?? null,
      usage: null,
      cached: false,
    };
    if (auditFn) {
      try {
        auditFn(audit);
      } catch {
        /* 审计失败不该改变结果 */
      }
    }
    return {
      ok: false,
      code: 'internal',
      message: '这轮工具调用次数用完了。',
      retryable: false,
      hint: 'give_up',
      partial: false,
      data: null,
      seq,
      window: audit.window,
      audit,
      ms: now() - at,
    };
  }

  /** 注册表里的类（`auto` / `window` / `program`）；预算选调用时用它排优先级。 */
  function groupOf(name) {
    return SPECS[name]?.group ?? null;
  }

  /** 当前窗口要声明的 `tools[]`（丙类程序工具不在里面）。 */
  function visibleTools(window = 'W_BASE') {
    return (MODEL_WINDOWS[window] ?? MODEL_WINDOWS.W_BASE).map((name) => ({
      type: 'function',
      function: {
        name,
        description: SPECS[name].description,
        strict: true,
        parameters: SPECS[name].parameters,
      },
    }));
  }

  const windows = {
    open(name) {
      openWindows.add(name);
      return windows;
    },
    close(name) {
      openWindows.delete(name);
      return windows;
    },
    closeAll() {
      openWindows.clear();
      openWindows.add('W_BASE');
      return windows;
    },
    isOpen: isWindowOpen,
  };

  return { call, giveUp, groupOf, visibleTools, windows, names: Object.keys(SPECS), timeouts };
}
