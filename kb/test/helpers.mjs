// 测试脚手架：每个用例一个临时 data 目录 + mock 向量 client。
//
// 不用 jest/vitest：项目零 npm 依赖是硬约束，node --test 够用。

import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createContext, startIngest } from '../ingest.mjs';
import { createMockClient, loadConfig } from '../embed/client.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const FIXTURES = join(HERE, 'fixtures');

export function tempRoot(prefix = 'kb-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(root, 'sources'), { recursive: true });
  return root;
}

/**
 * @param {{batch?:number, client?:object, config?:object, root?:string}} [opts]
 */
export function makeCtx(opts = {}) {
  const root = opts.root ?? tempRoot();
  const dataDir = join(root, 'data');
  const sources = join(root, 'sources');
  mkdirSync(sources, { recursive: true });
  const config = { ...loadConfig(), batch: opts.batch ?? 3, ...(opts.config ?? {}) };
  const client = opts.client ?? createMockClient({ model: config.model, dim: config.dim });
  const ctx = createContext({ dataDir, sourceDirs: [sources], client, config });
  ctx.root = root;
  ctx.sources = sources;
  return ctx;
}

export function putFixture(ctx, name, as = null) {
  const dest = join(ctx.sources, as ?? name);
  copyFileSync(join(FIXTURES, name), dest);
  return dest;
}

export function putText(ctx, name, text) {
  const dest = join(ctx.sources, name);
  writeFileSync(dest, text, 'utf8');
  return dest;
}

export function baseBody(path, extra = {}) {
  return {
    path,
    tier: 'base',
    origin: 'external',
    authority: 'guideline',
    conditions: ['hypertension'],
    source_kind: 'human',
    ...extra,
  };
}

/** 跑完整篇：startIngest + 等后台跑完。 */
export async function ingestFixture(ctx, name, extra = {}) {
  const path = putFixture(ctx, name);
  const r = await startIngest(ctx, baseBody(path, extra));
  const done = await r.job;
  return { ...r, done };
}

export async function ingestText(ctx, name, text, extra = {}) {
  const path = putText(ctx, name, text);
  const r = await startIngest(ctx, baseBody(path, extra));
  const done = await r.job;
  return { ...r, done };
}
