// 回合后异步写入队列（`M011` §6.10.5 / 变更单 `turn-orchestration`）。
//
// 一条纪律：**先落 outbox，再写库**。`enqueue` 先把 payload 写成 `outbox` 表一行，
// 再进内存队列；写失败重试，超过次数记 `failed`（下一回合 `P11.unlanded_writes` 可见）。
//
// 三条边界：
//   1. 写失败不回滚已提交回合、不改已发出的回复；
//   2. handler 必须幂等（同 payload 重放不产生第二条记忆）；
//   3. 打断只丢弃「尚未提交」的条目，已 `landed` 的保持。

import { writeHumaneMemories } from './memory.mjs';

export const OUTBOX_KINDS = Object.freeze(['humane_memory', 'affect_state', 'warmth_tier']);

/**
 * @param {{store:object, now?:()=>number, log?:Function, maxAttempts?:number}} opts
 */
export function createOutbox({ store, now = () => Date.now(), log = () => {}, maxAttempts = 3 } = {}) {
  if (!store) throw new Error('createOutbox 需要 store');
  const handlers = new Map();
  const queue = [];
  const stats = { queued: 0, landed: 0, failed: 0, dropped: 0 };
  let draining = false;

  function register(kind, handler) {
    if (!kind || typeof handler !== 'function') throw new Error('register 需要 kind 与 handler');
    handlers.set(kind, handler);
    return outbox;
  }

  function enqueue({ session_id = null, turn_no = null, kind, payload = null } = {}) {
    if (!kind) return { ok: false, code: 'invalid_args' };
    // 先落持久记录：进程挂了也有据可查（`M005` D9 的那张表，不为编排再建一张）
    const id = store.enqueueOutbox({ session_id, turn_no, kind, payload });
    queue.push({ id, kind, payload, session_id, turn_no });
    stats.queued += 1;
    return { ok: true, outbox_id: id };
  }

  /** handler 同步执行；失败按次重试，超过 `maxAttempts` 记 failed。 */
  function drain() {
    if (draining) return { processed: 0, busy: true };
    draining = true;
    let processed = 0;
    try {
      while (queue.length) {
        const entry = queue[0];
        const handler = handlers.get(entry.kind);
        if (typeof handler !== 'function') {
          // 没有 handler 说明这一版不认这个 kind：留在队列里等上层注册后再写
          log('outbox_unhandled', { kind: entry.kind, id: entry.id });
          break;
        }
        let lastError = null;
        let ok = false;
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
          try {
            handler(entry.payload);
            ok = true;
            break;
          } catch (e) {
            lastError = e;
            log('outbox_write_failed', {
              kind: entry.kind,
              id: entry.id,
              attempt: attempt + 1,
              message: e?.message ?? String(e),
            });
          }
        }
        queue.shift();
        processed += 1;
        if (ok) {
          store.landOutbox?.(entry.id);
          stats.landed += 1;
        } else {
          store.failOutbox?.(entry.id, lastError, maxAttempts, maxAttempts);
          stats.failed += 1;
        }
      }
    } finally {
      draining = false;
    }
    return { processed, busy: false };
  }

  /** 进程重启后把库里还 `pending` 的条目捡回内存队列（只捡已注册 kind）。 */
  function recover() {
    const rows = typeof store.listOutbox === 'function' ? store.listOutbox('pending') : [];
    const known = new Set(queue.map((e) => e.id));
    let added = 0;
    for (const row of rows) {
      if (known.has(row.id) || !handlers.has(row.kind)) continue;
      let payload = null;
      try {
        payload = row.payload_json == null ? null : JSON.parse(row.payload_json);
      } catch {
        payload = null;
      }
      queue.push({ id: row.id, kind: row.kind, payload, session_id: row.session_id, turn_no: row.turn_no });
      added += 1;
    }
    if (added) log('outbox_recovered', { added });
    return added;
  }

  /** 写口：本地库毫秒级，调用方 `await` 它只是为了让下一回合召回看得到本回合写入。 */
  function flush() {
    drain();
    return { ...stats };
  }

  /** 打断取消：丢未提交，返回丢了几条。 */
  function cancelTurn({ session_id = null, turn_no = null } = {}) {
    if (!session_id) return 0;
    let dropped = 0;
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      const e = queue[i];
      if (e.session_id !== session_id) continue;
      if (turn_no != null && e.turn_no !== turn_no) continue;
      queue.splice(i, 1);
      dropped += 1;
    }
    const removed = store.dropOutboxTurn?.({ session_id, turn_no }) ?? dropped;
    stats.dropped += removed;
    if (removed) log('outbox_cancelled', { session_id, turn_no, dropped: removed });
    return removed;
  }

  const outbox = {
    register,
    enqueue,
    drain,
    flush,
    recover,
    cancelTurn,
    stats: () => ({ ...stats, pending: queue.length }),
    pending: () => queue.length,
  };
  return outbox;
}

/**
 * 回合后默认 handler（幂等）：人情味记忆 / 状态写回 / 温度档。
 * `app/mount.mjs` 与 `runtime/loop.mjs` 都可调用；重复注册覆盖同一个 kind，不产生副作用。
 */
export function registerPostTurnHandlers(outbox, { store, now = () => Date.now(), log = () => {} } = {}) {
  if (!outbox) throw new Error('registerPostTurnHandlers 需要 outbox');
  outbox.register('humane_memory', (payload = {}) => {
    const r = writeHumaneMemories({
      store,
      patient_id: payload.patient_id,
      session_id: payload.session_id,
      turn_id: payload.turn_id ?? null,
      text: payload.text ?? '',
      at: payload.at ?? now(),
    });
    if (r?.failed?.length) {
      log('humane_memory_error', { failed: r.failed });
      throw new Error(`人情味记忆写入失败：${r.failed.map((f) => f.kind).join(',')}`);
    }
  });
  outbox.register('affect_state', (payload = {}) => {
    const saved = store.saveAffect?.({
      patient_id: payload.patient_id,
      comfort: payload.comfort,
      energy: payload.energy,
      turn_id: payload.turn_id ?? null,
      reason: payload.reason ?? 'affect_adjust',
      at: payload.at ?? now(),
    });
    if (saved && saved.ok === false) throw new Error(saved.message ?? 'affect 写入失败');
  });
  outbox.register('warmth_tier', (payload = {}) => {
    store.saveSessionMemory?.(payload.session_id, { warmth_tier: payload.warmth_tier });
  });
  return outbox;
}
