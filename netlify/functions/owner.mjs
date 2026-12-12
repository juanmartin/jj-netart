// /api/owner — the owner's back door to the stored captures.
// Header: Authorization: Bearer <OWNER_TOKEN>. Everything is refused without it.
//
//   GET  ?action=status            what is configured, how many captures
//   GET  ?action=list              every record (id, name, email, status…)
//   GET  ?action=image&id=<id>     one image
//   POST ?action=send              send what is waiting (what the sweep does)
//   POST ?action=purge&confirm=yes delete every capture in this deploy context

import {
  ID_PATTERN, bearerMatches, capturesStore, imgKey, json, recKey, sendPending, storeName,
} from '../lib/captures.mjs';
import { mailConfigured } from '../lib/mailer.mjs';

export default async (req, context) => {
  const expected = process.env.OWNER_TOKEN;
  if (!expected) return json(503, { error: 'not_configured' });
  if (!bearerMatches(req, expected)) return json(401, { error: 'bad_token' });

  const url = new URL(req.url);
  const action = url.searchParams.get('action') || 'status';
  const store = capturesStore(context);

  if (req.method === 'GET' && action === 'status') {
    const [records, pending] = await Promise.all([
      store.list({ prefix: 'rec/' }),
      store.list({ prefix: 'pending/' }),
    ]);
    return json(200, {
      store: storeName(context),
      mailConfigured: mailConfigured(),
      kioskTokenSet: Boolean(process.env.KIOSK_TOKEN),
      captures: records.blobs.length,
      waiting: pending.blobs.length,
    });
  }

  if (req.method === 'GET' && action === 'list') {
    const { blobs } = await store.list({ prefix: 'rec/' });
    const started = Date.now();
    const records = [];
    let truncated = false;
    for (const { key } of blobs) {
      if (Date.now() - started > 20000) { truncated = true; break; }
      const rec = await store.get(key, { type: 'json' });
      if (rec) records.push(rec);
    }
    return json(200, { store: storeName(context), total: blobs.length, truncated, records });
  }

  if (req.method === 'GET' && action === 'image') {
    const id = url.searchParams.get('id') || '';
    if (!ID_PATTERN.test(id)) return json(400, { error: 'bad_id' });
    const image = await store.get(imgKey(id), { type: 'arrayBuffer' });
    if (!image) return json(404, { error: 'not_found' });
    return new Response(image, {
      headers: {
        'content-type': 'image/jpeg',
        'content-disposition': `attachment; filename="netart-${id}.jpg"`,
        'cache-control': 'private, no-store',
        'x-robots-tag': 'noindex',
      },
    });
  }

  if (req.method === 'POST' && action === 'send') {
    return json(200, await sendPending(store, { budgetMs: 20000 }));
  }

  if (req.method === 'POST' && action === 'purge') {
    if (url.searchParams.get('confirm') !== 'yes') return json(400, { error: 'confirm_required' });
    const started = Date.now();
    let deleted = 0;
    let remaining = 0;
    const { blobs } = await store.list();
    for (const { key } of blobs) {
      if (Date.now() - started > 20000) { remaining++; continue; }
      await store.delete(key);
      deleted++;
    }
    return json(200, { store: storeName(context), deleted, remaining });
  }

  return json(400, { error: 'unknown_action' });
};

export const config = {
  path: '/api/owner',
  // Slows down guessing the owner token.
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ['ip', 'domain'] },
};
