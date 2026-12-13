// 骨架与配置验收：tasks 3.1 / 3.2

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import * as index from '../index.mjs';
import { MODULES, query } from '../index.mjs';
import { loadConfig, DEFAULT_CONFIG_PATH } from '../config.mjs';

const HERE = fileURLToPath(new URL('..', import.meta.url));

test('3.1 十一块骨架都在，且能各自 import', async () => {
  assert.equal(MODULES.length, 11, `MODULES 列了 ${MODULES.length} 块`);
  assert.equal(new Set(MODULES).size, 11, 'MODULES 里有重名');

  for (const name of MODULES) {
    const mod = await import(new URL(`../${name}.mjs`, import.meta.url));
    assert.ok(Object.keys(mod).length > 0, `${name}.mjs 没有任何导出`);
  }

  // index 是入口，能加载不抛错；顺手确认它把该转的都转了
  for (const name of ['getLexicon', 'loadConfig', 'normalizeQuery', 'buildPool', 'indexSnapshot']) {
    assert.equal(typeof index[name], 'function', `index 没转出 ${name}`);
  }
});

test('3.1 query() 按 ADR 0003 是 async generator，缺 pool/db 时报明确错误', async () => {
  const it = query({});
  assert.equal(typeof it.next, 'function', 'query() 必须返回异步迭代器，不是 Promise');
  assert.equal(typeof it[Symbol.asyncIterator], 'function');

  // 已实现（第 9 组）。缺 pool 且缺 db 时，不该静默建空池或抛含糊的 TypeError，
  // 而该点明"要检索就得有池或库"。
  await assert.rejects(
    async () => {
      // eslint-disable-next-line no-unused-vars
      for await (const _ of it) break;
    },
    /检索需要.*池|pool|db/i,
  );
});

test('3.2 配置每项都带 calibrated，且阈值类都没校准', () => {
  const cfg = loadConfig({ env: {} });

  for (const item of cfg.all()) {
    assert.equal(typeof item.calibrated, 'boolean', `${item.key} 的 calibrated 不是布尔`);
  }

  const uncalibrated = cfg.uncalibrated();
  for (const key of ['floor', 'min_coverage', 'semantic_margin', 'overlap_merge', 'near_duplicate']) {
    assert.ok(uncalibrated.includes(key), `${key} 必须在未校准清单里——校准集还不存在`);
  }
  assert.equal(cfg.fullyCalibrated(), false);
  assert.equal(cfg.get('rrf_k'), 60);
  assert.equal(cfg.get('privacy'), 'derived');
});

test('3.2 删掉某一项的 calibrated 就报错，不取默认值', () => {
  const dir = mkdtempSync(join(tmpdir(), 'retrieval-config-'));
  const file = join(dir, 'config.json');
  try {
    const raw = JSON.parse(readFileSync(DEFAULT_CONFIG_PATH, 'utf8'));
    delete raw.items.floor.calibrated;
    writeFileSync(file, JSON.stringify(raw), 'utf8');

    assert.throws(() => loadConfig({ file, env: {} }), /floor 缺 calibrated/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3.2 环境变量能改值，但改不动 calibrated', () => {
  const cfg = loadConfig({ env: { RETRIEVAL_FLOOR: '0.71', RETRIEVAL_PRIVACY: 'off' } });
  assert.equal(cfg.get('floor'), 0.71);
  assert.equal(cfg.entry('floor').source, 'env');
  assert.equal(cfg.entry('floor').calibrated, false, '覆盖一个值不等于把它校准了');

  assert.equal(cfg.get('privacy'), 'off');
  assert.ok(cfg.uncalibrated().includes('privacy'));
});

test('3.2 取值类型跟声明走：数值项收到非数字就报错', () => {
  assert.throws(() => loadConfig({ env: { RETRIEVAL_FLOOR: '高一点' } }), /不是数字/);
});

test('3.2 没配过的 key 抛错，不返回 undefined', () => {
  const cfg = loadConfig({ env: {} });
  assert.throws(() => cfg.get('不存在的项'), /没有 不存在的项/);
  assert.equal(cfg.has('floor'), true);
  assert.equal(cfg.has('nope'), false);
});

test('3.2 配置里不留 time 依赖：加载器是纯函数', () => {
  const src = readFileSync(join(HERE, 'config.mjs'), 'utf8');
  assert.doesNotMatch(src, /Date\.now|new Date\(/, '配置加载不许读时钟');
});
