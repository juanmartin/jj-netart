// Scheduled: sends captures that are still waiting (stored before the mailbox
// existed, or a send that failed) and deletes captures past the retention
// period. Netlify runs schedules on the published production deploy only —
// on a deploy preview use POST /api/owner?action=send instead.

import { capturesStore, purgeOld, retentionDays, sendPending } from '../lib/captures.mjs';

export default async (req, context) => {
  const store = capturesStore(context);
  // Scheduled functions stop after 30 s: 18 s to send, the rest to purge.
  const sent = await sendPending(store, { budgetMs: 18000 });
  const deleted = await purgeOld(store, { days: retentionDays(), budgetMs: 6000 });
  console.log(`[capture-sweep] sent=${sent.sent} failed=${sent.failed} waiting=${sent.waiting} deleted=${deleted}${sent.reason ? ` reason=${sent.reason}` : ''}`);
};

export const config = { schedule: '*/15 * * * *' };
