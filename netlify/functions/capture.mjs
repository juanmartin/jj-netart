// POST /api/capture — receives one capture from the installation's browser,
// stores it in Netlify Blobs and emails it to the visitor.
//
// Body: multipart/form-data with id, email, name, lang and image (a JPEG).
// Header: Authorization: Bearer <KIOSK_TOKEN>.
//
// A 2xx answer means "the server has it": the browser then drops its copy.
// Whether the mail went out already is in `status` ("sent" or "stored");
// stored captures are sent later by the sweep or the owner endpoint.

import {
  MAX_IMAGE_BYTES, ID_PATTERN, bearerMatches, capturesStore, cleanEmail, cleanName,
  deliver, idDate, imgKey, isJpeg, json, pendingKey, recKey,
} from '../lib/captures.mjs';
import { mailConfigured } from '../lib/mailer.mjs';

const DAY = 24 * 60 * 60 * 1000;

export default async (req, context) => {
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });

  // Fail closed: whatever this accepts is mailed from the show's mailbox.
  const expected = process.env.KIOSK_TOKEN;
  if (!expected) return json(503, { error: 'not_configured' });
  if (!bearerMatches(req, expected)) return json(401, { error: 'bad_token' });

  if (Number(req.headers.get('content-length') || 0) > MAX_IMAGE_BYTES + 64 * 1024) {
    return json(413, { error: 'too_large' });
  }

  let form;
  try {
    form = await req.formData();
  } catch {
    return json(400, { error: 'bad_form' });
  }

  const id = String(form.get('id') || '');
  const when = idDate(id);
  if (!ID_PATTERN.test(id) || when === null || when > Date.now() + 2 * DAY) return json(400, { error: 'bad_id' });

  const email = cleanEmail(form.get('email'));
  if (!email) return json(400, { error: 'bad_email' });
  const name = cleanName(form.get('name'));
  const lang = form.get('lang') === 'zh' ? 'zh' : 'en';

  const file = form.get('image');
  if (!file || typeof file === 'string') return json(400, { error: 'no_image' });
  if (file.size > MAX_IMAGE_BYTES) return json(413, { error: 'too_large' });
  const bytes = await file.arrayBuffer();
  if (!isJpeg(bytes)) return json(400, { error: 'not_jpeg' });

  const store = capturesStore(context);

  // A retried upload must never produce a second email.
  const existing = await store.get(recKey(id), { type: 'json' });
  if (existing) return json(200, { id, status: existing.status === 'sent' ? 'sent' : 'stored', duplicate: true });

  const now = Date.now();
  const canSend = mailConfigured();
  const rec = {
    id, email, name, lang,
    createdAt: new Date(now).toISOString(),
    bytes: bytes.byteLength,
    status: 'pending',
    attempts: 0,
    // The claim on sending. While it is fresh nothing else sends this capture.
    sendingAt: canSend ? now : null,
    sentAt: null,
    error: null,
  };

  await store.set(imgKey(id), bytes);
  const created = await store.setJSON(recKey(id), rec, { onlyIfNew: true });
  // Two copies of the same upload raced: the other one owns the send.
  if (!created.modified) return json(200, { id, status: 'stored', duplicate: true });
  await store.set(pendingKey(id), '1');

  if (!canSend) return json(200, { id, status: 'stored' });

  // Wait for the send before answering: nothing guarantees a function keeps
  // running after its response.
  const outcome = await deliver(store, rec, bytes, now);
  return json(200, { id, status: outcome.sent ? 'sent' : 'stored' });
};

export const config = {
  path: '/api/capture',
  method: 'POST',
  // One kiosk sends from one address; this only stops a flood.
  rateLimit: { windowLimit: 30, windowSize: 60, aggregateBy: ['ip', 'domain'] },
};
