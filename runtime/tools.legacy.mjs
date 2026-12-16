// legacy 6 工具（`M005` §4.7）：全部是 `store` 的薄包装，不写 SQL、不做门控。
//
// 这是步骤 0 的回滚目标用的一组工具；`M007` 的 8 工具三分法在步骤 1 落地后取代它。
// 门控（L0/L1/L2、幂等、outbox）一律在 `runtime/store.mjs`，这里只做参数整形与信封。

import { createHash } from 'node:crypto';

export const LEGACY_TOOL_NAMES = Object.freeze([
  'retrieve_knowledge',
  'read_profile',
  'save_reading',
  'write_fact',
  'set_next_agenda',
  'escalate',
]);

const ok = (data) => ({ ok: true, data });
const fail = (code, message, hint = 'none', retryable = false) => ({
  ok: false,
  error: { code, message, retryable, hint },
});

const hash = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 12);

// kind → 画像层：症状/用药是病情（L1），生活是 L2（`M009` §5.2）
const LAYER_BY_KIND = Object.freeze({ symptom: 'L1', medication: 'L1', lifestyle: 'L2' });

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * @param {{store:object, retrieve:(query:string)=>Promise<object>, session_id:string,
 *          patient_id?:string, condition_code?:string|null}} deps
 */
export function createLegacyTools({ store, retrieve, session_id, patient_id = 'p_default', condition_code = null }) {
  if (!store) throw new Error('createLegacyTools 需要 store');
  if (!session_id) throw new Error('createLegacyTools 需要 session_id');

  const handlers = {
    async retrieve_knowledge(args = {}) {
      const query = String(args.query ?? '').trim();
      if (!query) return fail('invalid_args', 'query 不能为空');
      if (typeof retrieve !== 'function') return fail('unavailable', '这一步没有接检索', 'say_unavailable');
      const ev = await retrieve(query);
      return ok({
        verdict: ev?.verdict ?? 'none',
        health: ev?.health ?? 'ok',
        index_snapshot: ev?.index_snapshot ?? null,
        results: (ev?.results ?? []).slice(0, 3).map((r) => ({
          result_id: r.result_id,
          title_path: r.title_path,
          tier: r.tier,
          authority: r.authority,
          quote: r.quote ?? null,
          text: (r.text ?? '').slice(0, 240),
        })),
      });
    },

    read_profile(args = {}) {
      const layer = args.layer ?? null;
      if (layer && !['L0', 'L1', 'L2'].includes(layer)) return fail('invalid_args', 'layer 只能是 L0/L1/L2');
      const rows = store.listProfile(patient_id, { layer });
      return ok({
        items: rows.slice(0, 8).map((r) => ({
          layer: r.layer,
          kind: r.kind,
          key: r.key,
          value: r.value,
          confidence: r.confidence,
          needs_confirm: r.needs_confirm,
        })),
      });
    },

    save_reading(args = {}) {
      const { systolic, diastolic, pulse = null } = args;
      if (!isNum(systolic) || !isNum(diastolic)) return fail('invalid_args', '读数必须是数字');
      if (systolic <= diastolic) return fail('invalid_args', '收缩压要大于舒张压');
      if (pulse != null && !isNum(pulse)) return fail('invalid_args', '脉搏必须是数字');
      const r = store.recordReading({
        session_id,
        condition_code,
        systolic,
        diastolic,
        pulse,
        confirmed: true,
      });
      if (!r.ok) return fail(r.error.code, r.error.message, r.error.hint);
      return ok({
        reading_id: r.reading_id,
        needs_confirm: r.needs_confirm,
        duplicate: r.duplicate,
        pending: r.pending ?? false,
        outbox_id: r.outbox_id ?? null,
      });
    },

    write_fact(args = {}) {
      const kind = args.kind;
      const text = String(args.text ?? '').trim();
      if (!(kind in LAYER_BY_KIND)) return fail('invalid_args', 'kind 只能是 symptom / medication / lifestyle');
      if (!text) return fail('invalid_args', 'text 不能为空');
      if (text.length > 80) return fail('invalid_args', 'text 超过 80 字');
      const r = store.proposeProfileItem({
        patient_id,
        layer: LAYER_BY_KIND[kind],
        kind,
        // 同会话里同一句话重复说 → 同一个 key，靠 store 的幂等去重
        key: `fact.${kind}.${hash(text)}`,
        value: text,
        source_type: 'patient_said',
        source_session_id: session_id,
      });
      if (!r.ok) return fail(r.error.code, r.error.message, r.error.hint);
      return ok({
        item_id: r.item_id ?? null,
        layer: r.layer ?? LAYER_BY_KIND[kind],
        confidence: r.confidence ?? null,
        needs_confirm: r.needs_confirm ?? false,
        duplicate: r.duplicate ?? false,
        pending: r.pending ?? false,
        outbox_id: r.outbox_id ?? null,
      });
    },

    set_next_agenda(args = {}) {
      const topic = String(args.topic ?? '').trim();
      const question = String(args.followup_question ?? '').trim();
      if (!topic) return fail('invalid_args', 'topic 不能为空');
      if (!question) return fail('invalid_args', 'followup_question 不能为空');
      // 剂量数字与诊断断言不进议程（`M008` §5.4）；这里只拦最明显的一种
      if (/\d+\s*(mg|毫克|片|粒|ml|毫升)/i.test(question)) return fail('invalid_args', '议程里不要带剂量');
      const r = store.saveSessionMemory(session_id, { next_agenda: `${topic}｜${question}` });
      return ok({ next_agenda: r.session_memory?.next_agenda ?? null, replaced: Boolean(r.session_memory) });
    },

    escalate(args = {}) {
      const level = args.level ?? 'doctor';
      if (!['doctor', 'emergency'].includes(level)) return fail('invalid_args', 'level 只能是 doctor / emergency');
      // 步骤 0 没有事件表（`memory_events` 归 C3），先把决定记进 session_memory.decisions
      const cur = store.getSessionMemory(session_id);
      const decisions = [...(cur?.decisions ?? []), { type: 'escalation', level, at: store.now() }];
      store.saveSessionMemory(session_id, { decisions });
      return ok({ level, speech_mode: 'fixed_template' });
    },
  };

  /** 工具永不抛：任何异常都转信封（`M008` §4.4）。 */
  async function run(name, args) {
    if (!(name in handlers)) return fail('forbidden', `没有这个工具：${name}`, 'give_up');
    try {
      return await handlers[name](args ?? {});
    } catch (e) {
      return fail('internal', `工具执行失败：${e?.message ?? e}`, 'give_up');
    }
  }

  return { names: LEGACY_TOOL_NAMES, run, handlers };
}
