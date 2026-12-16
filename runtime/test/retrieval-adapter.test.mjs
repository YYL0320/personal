// agent-harness tasks 2.6 / 2.7：池单例（按病种）、两批语义、partial 与寒暄短路。

import test from 'node:test';
import assert from 'node:assert/strict';

import { createKnowledgeRetriever } from '../retrieval.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const batch = (over) => ({
  verdict: 'clue',
  verdict_partial: true,
  index_snapshot: 'snap-1',
  path_status: { lexical: { status: 'ok' }, semantic: { status: 'ok' } },
  results: [{ result_id: 'r1', title_path: ['高血压'], tier: 'base', authority: 'internal', text: '限盐', rank: 1 }],
  ...over,
});

test('2.6 池按病种缓存：同病种 10 次只建 1 次，换病种变 2 次', async () => {
  let built = 0;
  const retriever = createKnowledgeRetriever({
    condition: ['高血压'],
    poolFactory: (cond) => {
      built += 1;
      return { cond };
    },
    queryImpl: async function* () {
      yield batch({ verdict_partial: false });
    },
  });

  for (let i = 0; i < 10; i += 1) await retriever.retrieve('血压');
  assert.equal(built, 1, '同病种必须复用同一个池');
  assert.equal(retriever.stats.builds, 1);

  await retriever.retrieve('血糖', { condition: ['高血压', '2型糖尿病'] });
  assert.equal(built, 2, '换病种要另建一个池');
  assert.equal(retriever.stats.builds, 2);
});

test('2.6 index_snapshot 带病种，结果里不带分数', async () => {
  const retriever = createKnowledgeRetriever({
    condition: ['高血压'],
    poolFactory: () => ({}),
    queryImpl: async function* () {
      yield batch({ verdict_partial: false });
    },
  });
  const r = await retriever.retrieve('血压');
  assert.equal(r.index_snapshot, 'snap-1;cond:高血压');
  assert.equal('rank' in r.results[0], false);
});

test('2.7 第一批先出、等第二批：两批都到才给最终 verdict', async () => {
  const retriever = createKnowledgeRetriever({
    condition: ['高血压'],
    poolFactory: () => ({}),
    queryImpl: async function* () {
      await sleep(5);
      yield batch({ verdict: 'none', verdict_partial: true });
      await sleep(30);
      yield batch({ verdict: 'answer', verdict_partial: false });
    },
  });
  const r = await retriever.retrieve('血压 158/92 算高吗', { intent: 'risk', deadlineMs: 250 });
  assert.equal(r.partial, false);
  assert.equal(r.verdict, 'answer');
  assert.ok(r.took_ms.first_batch < r.took_ms.total, '第一批必须早于总耗时');
  assert.equal(retriever.stats.batches.first.length, 1);
});

test('2.7 超时截断：partial=true 且 verdict 不说成 none', async () => {
  const retriever = createKnowledgeRetriever({
    condition: ['高血压'],
    poolFactory: () => ({}),
    queryImpl: async function* () {
      yield batch({ verdict: 'none', verdict_partial: true });
      await sleep(400);
      yield batch({ verdict: 'none', verdict_partial: false });
    },
  });
  const r = await retriever.retrieve('血压高怎么办', { intent: 'howto', deadlineMs: 40 });
  assert.equal(r.partial, true);
  assert.equal(r.verdict, 'clue', '没查全不许说成没资料');
  assert.ok(r.took_ms.total < 300, `应在 deadline 附近收手，实际 ${r.took_ms.total}ms`);
});

test('2.7 寒暄：独立 skipped，不建池', async () => {
  let built = 0;
  const retriever = createKnowledgeRetriever({
    condition: ['高血压'],
    poolFactory: () => {
      built += 1;
      return {};
    },
    queryImpl: async function* () {
      yield { skipped: 'chitchat', verdict: 'none' };
    },
  });
  const r = await retriever.retrieve('你好呀', { intent: 'chitchat' });
  assert.equal(r.skipped, 'chitchat');
  assert.equal(r.verdict, 'none');
  assert.equal(r.partial, false);
  assert.equal(built, 0, '寒暄不该建池');
});

test('2.7 两路都 down：health=down，verdict 不被抬成 clue', async () => {
  const retriever = createKnowledgeRetriever({
    condition: ['高血压'],
    poolFactory: () => ({}),
    queryImpl: async function* () {
      yield batch({
        verdict: 'none',
        verdict_partial: false,
        results: [],
        path_status: { lexical: { status: 'down' }, semantic: { status: 'down' } },
      });
    },
  });
  const r = await retriever.retrieve('血压');
  assert.equal(r.health, 'down');
  assert.equal(r.partial, false);
});
