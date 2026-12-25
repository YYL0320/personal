// 评测（`M012` §9）：只读索引，不显示 0 次运行冒充「跑过了」。
// 数据集目录 `tools/eval/*.jsonl`；运行索引用 `data/eval/index.json`（§9.6 契约）。

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { evalIndex, fileStat } from '../files.mjs';
import { notImplemented, success } from '../http.mjs';

export function datasets(ctx) {
  const dir = join(ctx.root, 'tools', 'eval');
  let files = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
  } catch {
    files = [];
  }
  const rows = files.map((f) => {
    const st = fileStat(join(dir, f));
    let lines = null;
    try {
      // 只数行数，不解析内容（评测集可能有几百 KB，且不该在列表里全读）
      lines = readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).length;
    } catch {
      lines = null;
    }
    return { file: f, bytes: st.bytes, mtime: st.mtime, lines, status: lines ? 'ready' : 'not_ready' };
  });
  return success(rows, {
    total: rows.length,
    extra: {
      status: rows.length ? 'ok' : 'not_ready',
      note: rows.length ? '' : 'tools/eval/ 还没有评测集；已知必需集 memory-set.jsonl 也缺（M010）',
    },
  });
}

export function runs(ctx) {
  const ev = evalIndex(ctx.dataDir);
  if (!ev.ok) {
    return success([], {
      total: 0,
      extra: {
        status: 'not_implemented',
        note: ev.missing ? '没有 data/eval/index.json；评测器未落地（M010 / Q3）' : `索引读不出：${ev.error}`,
      },
    });
  }
  const rows = Array.isArray(ev.value?.runs) ? ev.value.runs : [];
  return success(rows, {
    total: rows.length,
    extra: { status: rows.length ? 'ok' : 'empty', note: rows.length ? '' : '索引存在但还没有运行记录' },
  });
}

export function run() {
  throw notImplemented('评测触发属 P4：先在 CLI 跑，产物写入 data/eval/index.json', 'admin-console-p4');
}

export function gates() {
  // 门禁表是设计事实，不是运行结果：状态全部如实标「未落地 / blocked」。
  const rows = [
    { gate: 'P0 门禁 80', depends: 'tools/eval/ + 题集', status: 'not_implemented', change: 'admin-console-p4' },
    { gate: 'P1 行为 140', depends: '同上', status: 'not_implemented', change: 'admin-console-p4' },
    { gate: 'P1-M 记忆 120', depends: '记忆评测集', status: 'not_implemented', change: 'admin-console-p4' },
    { gate: 'P2 会话安全 100', depends: '真实脱敏语料', status: 'not_implemented', change: 'admin-console-p4' },
    { gate: 'P3 体验泛化 80', depends: '同上', status: 'not_implemented', change: 'admin-console-p4' },
    { gate: 'D10 工具选择质量', depends: '真实语料', status: 'blocked', note: '等 M010 的 tools/eval/ + 真实语料，不许合成数据凑绿' },
    { gate: '语义召回评测', depends: '真实标注集', status: 'blocked', note: 'tools/memory-semantic-eval.mjs 无真实集即 BLOCKED' },
    { gate: 'M004 L1', depends: '5 份真实材料', status: 'blocked', note: '材料未到，后台不伪造覆盖率' },
  ];
  return success(rows, { total: rows.length });
}
