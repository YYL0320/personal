// turn-orchestration：一次快照、并行取数、缓存断点与回合后 outbox。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as db from '../db.mjs';
import { createStore } from '../store.mjs';
import { loadConfig } from '../config.mjs';
import { takeTurnSnapshot, prefetchTurnContext } from '../orchestrate.mjs';
import { createOutbox, registerPostTurnHandlers } from '../outbox.mjs';
import { buildV2Pack } from '../prompt.mjs';

const cfg = loadConfig();
const T0 = 1_700_000_000_000;

function freshStore() {
  const dir = mkdtempSync(join(tmpdir(), 'orch-test-'));
  const h = db.open(join(dir, 'patient.sqlite'), { snapshot_dir: join(dir, 'snap') });
  const store = createStore(h, { now: () => T0 });
  const { session } = store.openSession({ patient_id: 'p1', intent: 'followup' });
  return { dir, handle: h, store, session };
}

/** 记录每个方法被调了几次：快照「只读一次」就靠它验。 */
function countingStore(store, throws = {}) {
  const counts = {};
  const proxy = new Proxy(store, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== 'function') return value;
      return (...args) => {
        counts[prop] = (counts[prop] ?? 0) + 1;
        if (throws[prop]) throw new Error(`${String(prop)} boom`);
        return value.apply(target, args);
      };
    },
  });
  return { proxy, counts };
}

test('1.1 快照：每路只读一次，单路失败只留空', () => {
  const { dir, handle, store, session } = freshStore();
  try {
    const { proxy, counts } = countingStore(store);
    const snap = takeTurnSnapshot({ store: proxy, session, sessionRow: store.getSession(session.id), turnNo: 1 });
    assert.deepEqual(Object.values(snap.reads), Object.values(snap.reads).map(() => 1), '每路读取次数必须为 1');
    assert.equal(Object.keys(snap.reads).length, 10);
    assert.equal(counts.getTranscript, 1);
    assert.equal(counts.listProfile, 1);
    assert.equal(counts.getAffect, 1);

    const broken = countingStore(store, { getAffect: true });
    const snap2 = takeTurnSnapshot({
      store: broken.proxy,
      session,
      sessionRow: store.getSession(session.id),
      turnNo: 2,
    });
    assert.deepEqual(snap2.failures, ['affect']);
    assert.equal(snap2.affectRow, null, '读失败留空，不抛');
  } finally {
    db.close(handle);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('1.2 并行取数：路由、素材不注入、失败隔离、温度仍出档', async () => {
  const { dir, handle, store, session } = freshStore();
  try {
    const sessionRow = store.getSession(session.id);
    const snap = takeTurnSnapshot({ store, session, sessionRow, turnNo: 1 });
    const got = await prefetchTurnContext({
      store,
      snapshot: snap,
      patient_text: '我最近有点担心',
      intent: 'followup',
      window: 'W_BASE',
      config: cfg,
      now: () => T0,
      recall: { enabled: true, patient_id: 'p1', turn_no: 1 },
    });
    assert.equal(got.routes.memory, 'prefetch');
    assert.equal(got.routes.warmth, 'prefetch_join');
    assert.equal(got.routes.life_pool, 'skipped');
    assert.equal(got.lifePool.injected, false, 'v1 素材不注入');
    assert.deepEqual(got.failures, []);
    assert.ok(Number.isInteger(got.warmth.tier));

    // 记忆坏：空召回 + failures 记 memory，温度照算
    const broken = countingStore(store, { listMemoryItems: true, listMemoryEvents: true });
    const memFail = await prefetchTurnContext({
      store: broken.proxy,
      snapshot: snap,
      patient_text: '我最近有点担心',
      intent: 'followup',
      window: 'W_BASE',
      config: cfg,
      now: () => T0,
      recall: { enabled: true, patient_id: 'p1', turn_no: 1 },
    });
    assert.deepEqual(memFail.failures, ['memory']);
    assert.deepEqual(memFail.memory.recalled, []);
    assert.ok(Number.isInteger(memFail.warmth.tier));

    // 状态读坏：回中间态（不是基础态），档位仍出
    const snapThrows = {
      ...snap,
      get affectRow() {
        throw new Error('affect boom');
      },
    };
    const affFail = await prefetchTurnContext({
      store,
      snapshot: snapThrows,
      patient_text: '今天还好',
      intent: 'followup',
      window: 'W_BASE',
      config: cfg,
      now: () => T0,
      recall: { enabled: false },
    });
    assert.ok(affFail.failures.includes('affect'));
    assert.equal(affFail.affect.energy, 0.5, '读不到状态用中间态');
    assert.equal(affFail.routes.memory, 'disabled');
  } finally {
    db.close(handle);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('2.1 缓存断点：变量槽不影响前缀，稳定槽一变就变', () => {
  const base = {
    persona: cfg.persona,
    guardrails: cfg.guardrails,
    condition: cfg.condition,
    session: { started_at: T0 },
    profile: [],
    agenda: { next_agenda: null, pending: [] },
    progress: { window: 'W_BASE', intent: 'followup', step: 'S4', ask_no: 1 },
    tools: [],
    memory: [],
    now: T0,
  };
  const a = buildV2Pack({ ...base, affect: { comfort: 0.2, energy: 0.8 }, warmth_tier: 1, turns: [] });
  const b = buildV2Pack({
    ...base,
    affect: { comfort: -0.5, energy: 0.3 },
    warmth_tier: 1,
    turns: [{ turn_no: 1, patient_text: '嗯', spoken_text: '好的。' }],
    now: T0 + 60_000,
  });
  assert.equal(a.cache_breakpoint.after, 'P13');
  assert.equal(a.cache_breakpoint.supported, false);
  assert.equal(a.cache_breakpoint.prefix_hash, b.cache_breakpoint.prefix_hash, 'P14/P6/P10 不该动前缀');

  const c = buildV2Pack({ ...base, summary: '换了一句摘要' });
  assert.notEqual(a.cache_breakpoint.prefix_hash, c.cache_breakpoint.prefix_hash, '稳定槽变化必须打碎前缀');

  // 代价写清楚：温度片在 P1 里，换档就是换前缀（`M011` §6.10.3 可接受的代价）
  const warm = buildV2Pack({ ...base, warmth_tier: 3 });
  assert.notEqual(a.cache_breakpoint.prefix_hash, warm.cache_breakpoint.prefix_hash, '温度片属于 P1，换档打碎前缀');
});

test('3.1 outbox：先落库再写、失败重试 3 次记 failed、取消丢未提交', () => {
  const { dir, handle, store } = freshStore();
  try {
    let calls = 0;
    const box = createOutbox({ store, now: () => T0, maxAttempts: 3 });
    box.register('flaky', () => {
      calls += 1;
      throw new Error('nope');
    });
    box.register('ok', () => {});
    box.register('flaky2', () => {
      calls += 1;
      throw new Error('nope');
    });

    const first = box.enqueue({ session_id: 's1', turn_no: 1, kind: 'ok', payload: { a: 1 } });
    assert.ok(first.ok && first.outbox_id);
    assert.equal(store.listOutbox('pending').length, 1, '入队即落持久记录');
    box.flush();
    assert.equal(store.listOutbox('landed').length, 1);

    box.enqueue({ session_id: 's1', turn_no: 2, kind: 'flaky', payload: {} });
    box.flush();
    assert.equal(calls, 3, '失败重试 3 次');
    assert.equal(store.listOutbox('failed').length, 1, '第 3 次后记 failed');

    box.enqueue({ session_id: 's1', turn_no: 3, kind: 'flaky2', payload: {} });
    assert.equal(box.pending(), 1);
    assert.equal(box.cancelTurn({ session_id: 's1', turn_no: 3 }), 1);
    assert.equal(box.pending(), 0);
    assert.equal(store.listOutbox('pending').length, 0, '取消后不残留 pending');

    // 进程重启：库里的 pending 能被新实例捡回并落库
    box.enqueue({ session_id: 's1', turn_no: 4, kind: 'ok2', payload: {} });
    assert.equal(store.listOutbox('pending').length, 1);
    const box2 = createOutbox({ store, now: () => T0 });
    box2.register('ok2', () => {});
    assert.equal(box2.recover(), 1);
    box2.flush();
    assert.equal(store.listOutbox('pending').length, 0, '重启后没落库');
  } finally {
    db.close(handle);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3.2 人情味记忆走 outbox：重放幂等', () => {
  const { dir, handle, store, session } = freshStore();
  try {
    const box = createOutbox({ store, now: () => T0 });
    registerPostTurnHandlers(box, { store, now: () => T0 });
    const payload = {
      patient_id: 'p1',
      session_id: session.id,
      turn_id: 't1',
      text: '我最近特别担心，整晚没睡好',
      at: T0,
    };
    box.enqueue({ session_id: session.id, turn_no: 1, kind: 'humane_memory', payload });
    box.flush();
    const first = store.listMemoryItems('p1', { kinds: ['quote', 'feeling', 'emotion'] }).length;
    box.enqueue({ session_id: session.id, turn_no: 2, kind: 'humane_memory', payload });
    box.flush();
    const second = store.listMemoryItems('p1', { kinds: ['quote', 'feeling', 'emotion'] }).length;
    assert.ok(first > 0);
    assert.equal(second, first, '同 payload 重放不产生第二条');
    assert.equal(store.listOutbox('landed').length, 2);
  } finally {
    db.close(handle);
    rmSync(dir, { recursive: true, force: true });
  }
});

