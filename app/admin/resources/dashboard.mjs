// 仪表盘卡片（`M012` §5）：每张卡独立请求，一张失败不拖垮整页。
// 口径、分母与来源都由 `runtime/admin.mjs` 给；这里只做参数与快照注入。

import { DASHBOARD_CARDS, dashboardCard } from '../../../runtime/admin.mjs';
import { retrievalHealth } from '../files.mjs';
import { invalidArgs, success } from '../http.mjs';

export function get(ctx) {
  const window = ctx.query.get('window') || '7d';
  const card = ctx.query.get('card');
  if (card && !DASHBOARD_CARDS.includes(card)) {
    throw invalidArgs(`card 只接受 ${DASHBOARD_CARDS.join(' / ')}`, 'card');
  }
  const h = retrievalHealth(ctx.dataDir);
  const health = h.ok ? h : null;
  const make = (c) =>
    dashboardCard({
      store: ctx.store,
      kb: ctx.kb,
      health,
      card: c,
      window,
      now: ctx.now(),
    });

  if (card) {
    const body = make(card);
    return success(body, { extra: { card, window: body.window } });
  }
  const cards = DASHBOARD_CARDS.map(make);
  return success({ cards, health_missing: !h.ok });
}
