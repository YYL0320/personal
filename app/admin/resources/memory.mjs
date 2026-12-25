// 记忆治理（`M012` §7）：读取复用 `runtime/memory.mjs` 的 `memoryView`；删除属 P2。

import { memoryView } from '../../../runtime/memory.mjs';
import { boolParam, invalidArgs, notImplemented, requireStore, success } from '../http.mjs';

export function get(ctx) {
  const store = requireStore(ctx);
  const patient_id = (ctx.query.get('patient_id') || '').trim();
  if (!patient_id) throw invalidArgs('patient_id required', 'patient_id');
  const history = boolParam(ctx.query, 'history') === true;
  return success(memoryView({ store, patient_id, history }));
}

export function remove() {
  throw notImplemented('记忆删除属写动作，归 admin-console-p2；先用 memory.html 核对', 'admin-console-p2');
}
