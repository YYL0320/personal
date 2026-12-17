// 任务卡推进（`M009` §4.3 规则 2/3 / `task-flow-advance`）：证据满足即进下一问，
// 追问到 `stop_after` 记 missing 再进；全部问完置 done，不循环。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { open, close } from '../db.mjs';
import { createStore } from '../store.mjs';
import { loadConfig } from '../config.mjs';
import { askEvidenceKind, collectFilled, getFlowState, advanceFlow } from '../flow.mjs';

const cfg = loadConfig();
const ASK = cfg.condition.ask_sequence;
const T0 = 1_700_000_000_000;

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'flow-'));
  const h = open(join(dir, 'p.sqlite'), { snapshot_dir: join(dir, 'snap') });
  const now = () => T0;
  const store = createStore(h, { now });
  store.ensurePatient({ id: 'p1' });
  const session = store.openSession({ patient_id: 'p1' }).session;
  return {
    store,
    session,
    done: () => {
      close(h);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('任务卡推进：读数确认后立刻进第 2 问，已填进 slots', () => {
  const f = fresh();
  try {
    assert.equal(getFlowState(f.store, f.session.id).ask_no, 1);
    f.store.recordReading({ session_id: f.session.id, systolic: 150, diastolic: 95, confirmed: true });
    assert.deepEqual(collectFilled({ store: f.store, session_id: f.session.id, askSequence: ASK }), ['reading']);

    const out = advanceFlow({ store: f.store, session_id: f.session.id, askSequence: ASK, at: T0 });
    assert.equal(out.ask_no, 2);
    assert.equal(out.advanced, true);
    assert.deepEqual(out.filled, ['reading']);
    assert.equal(getFlowState(f.store, f.session.id).ask_no, 2, '状态要落 session_memory');
  } finally {
    f.done();
  }
});

test('任务卡推进：追问到 stop_after 记 missing 再进下一问，不循环', () => {
  const f = fresh();
  try {
    advanceFlow({ store: f.store, session_id: f.session.id, askSequence: ASK, at: T0 });
    let state = getFlowState(f.store, f.session.id);
    assert.equal(state.ask_no, 1, '第一次没答只记一次 missing');
    assert.equal(state.missing.reading, 1);

    const out = advanceFlow({ store: f.store, session_id: f.session.id, askSequence: ASK, at: T0 });
    assert.equal(out.ask_no, 2);
    assert.deepEqual(out.missing_now, ['reading']);
    state = getFlowState(f.store, f.session.id);
    assert.equal(state.missing_marks.length, 1);
    assert.equal(state.missing_marks[0].ask_id, 'reading');
  } finally {
    f.done();
  }
});

test('任务卡推进：四问都过完置 done，不再推进', () => {
  const f = fresh();
  try {
    for (let i = 0; i < 8; i += 1) {
      advanceFlow({ store: f.store, session_id: f.session.id, askSequence: ASK, at: T0 });
    }
    const state = getFlowState(f.store, f.session.id);
    assert.equal(state.done, true);
    assert.equal(state.ask_no, ASK.length);
    assert.equal(state.missing_marks.length, ASK.length);
    assert.equal(advanceFlow({ store: f.store, session_id: f.session.id, askSequence: ASK, at: T0 }).advanced, false);
  } finally {
    f.done();
  }
});

test('任务卡推进：证据按 facts 的 kind 判定，旧配置按 question 兜底', () => {
  const f = fresh();
  try {
    f.store.commitTurn({
      session_id: f.session.id,
      turn_no: 1,
      spoken_text: '好。',
      facts: [{ kind: 'medication', key: 'medication.name', text: '氨氯地平', source_type: 'patient_said' }],
    });
    const filled = collectFilled({ store: f.store, session_id: f.session.id, askSequence: ASK });
    assert.ok(filled.includes('medication'));

    assert.equal(askEvidenceKind({ id: 'reading' }), 'reading');
    assert.equal(askEvidenceKind({ id: 'x', question: '最近血压量了吗' }), 'reading');
    assert.equal(askEvidenceKind({ id: 'x', question: '吃药情况' }), 'medication');
    assert.equal(askEvidenceKind({ id: 'x', question: '今天天气' }), null);
  } finally {
    f.done();
  }
});
