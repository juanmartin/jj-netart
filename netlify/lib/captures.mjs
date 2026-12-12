// Shared by the capture functions: where captures live in Netlify Blobs,
// request checks, and the one place that sends mail (`deliver` /
// `sendPending`). See docs/capture-email-strategies.md.
//
// Privacy rule for everything here: a visitor's name and address live only
// in the record body. Never in a key, a URL or a log line.

import { createHash, timingSafeEqual } from 'node:crypto';
import { getStore } from '@netlify/blobs';
import { mailConfigured, sendCaptureMail } from './mailer.mjs';

export const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // function bodies stop near 4.5 MB of binary
export const ID_PATTERN = /^(\d{4})(\d{2})(\d{2})-(\d{6})-([A-HJ-NP-Z2-9]{6})$/;
const EMAIL_PATTERN = /^[a-z0-9._%+-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
const RESEND_AFTER_MS = 5 * 60 * 1000; // a send that has been "in progress" this long is retried
const MAX_ATTEMPTS = 10;
// nodemailer's codes for "this one message was refused" (a bad recipient, a
// rejected body). Every other failure — sign-in refused, no connection, a
// timeout — is the mailbox's problem, not the capture's.
const MESSAGE_ERRORS = new Set(['EENVELOPE', 'EMESSAGE']);

export const recKey = (id) => `rec/${id}`;
export const imgKey = (id) => `img/${id}`;
export const pendingKey = (id) => `pending/${id}`;

// Site-wide stores are shared by every deploy of the site, previews included,
// so each deploy context gets its own store: a test on a preview can never
// mail, list or purge the show's real captures.
// If the context is ever missing, the name falls back to a store of its own
// rather than to the production one.
export function storeName(context) {
  const ctx = String(context?.deploy?.context || 'unknown').toLowerCase().replace(/[^a-z0-9-]/g, '-');
  return ctx === 'production' ? 'captures' : `captures-${ctx}`.slice(0, 60);
}

export function capturesStore(context) {
  // Strong consistency: the duplicate check and the sweep must see a record
  // the moment it was written, not up to a minute later.
  return getStore({ name: storeName(context), consistency: 'strong' });
}

export function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

// Compares digests so the comparison takes the same time whatever was sent.
export function bearerMatches(req, expected) {
  const header = req.headers.get('authorization') || '';
  const given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!given || !expected) return false;
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(String(expected).trim()).digest();
  return timingSafeEqual(a, b);
}

export function cleanEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  if (email.length > 254 || !EMAIL_PATTERN.test(email) || email.includes('..')) return null;
  return email;
}

// Names can be in any script. Control characters and line breaks are removed
// (a line break would be a header injection in the greeting), the rest kept.
export function cleanName(value) {
  // Cc = control characters, Zl / Zp = the Unicode line and paragraph separators.
  return Array.from(String(value || '').replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim())
    .slice(0, 60).join('');
}

export function isJpeg(bytes) {
  const b = new Uint8Array(bytes, 0, Math.min(3, bytes.byteLength));
  return b.length === 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
}

// The id starts with the capture's date, which the retention purge relies on.
export function idDate(id) {
  const m = ID_PATTERN.exec(id);
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(t) ? null : t;
}

const dayKey = (now) => `meta/sent-${new Date(now).toISOString().slice(0, 10)}`;

function dailyCap() {
  const n = Number(process.env.MAIL_DAILY_CAP);
  return Number.isFinite(n) && n > 0 ? n : 450; // Gmail allows 500 a day
}

async function sentToday(store, now) {
  const counter = await store.get(dayKey(now), { type: 'json' });
  return counter?.n || 0;
}

// Sends one capture and writes the outcome to its record. The caller must
// already hold the record's claim (`sendingAt`). Never throws.
export async function deliver(store, rec, imageBytes, now = Date.now()) {
  if (!mailConfigured()) return { sent: false, reason: 'mail_not_configured' };
  if ((await sentToday(store, now)) >= dailyCap()) return { sent: false, reason: 'daily_cap' };

  const attempts = (rec.attempts || 0) + 1;
  try {
    await sendCaptureMail(rec, imageBytes);
  } catch (err) {
    // Only the error class is kept: SMTP replies can echo the address.
    const reason = String(err?.code || err?.responseCode || 'send_failed').slice(0, 40);
    // A capture uses up one of its attempts only when the message itself was
    // refused. While the mailbox is unreachable or refuses the sign-in, every
    // capture stays fully retryable, for as long as it takes to fix.
    const mailboxDown = !MESSAGE_ERRORS.has(reason);
    await store.setJSON(recKey(rec.id), {
      ...rec, attempts: mailboxDown ? rec.attempts || 0 : attempts, sendingAt: now, error: reason,
    });
    console.warn(`[capture] send failed id=${rec.id} reason=${reason}`);
    return { sent: false, reason, mailboxDown };
  }
  await store.setJSON(recKey(rec.id), {
    ...rec, status: 'sent', attempts, sendingAt: null, sentAt: new Date(now).toISOString(), error: null,
  });
  await store.delete(pendingKey(rec.id));
  await store.setJSON(dayKey(now), { n: (await sentToday(store, now)) + 1 });
  return { sent: true };
}

// Sends what is still waiting: captures stored before the mailbox existed,
// and sends that failed. Used by the scheduled sweep and the owner endpoint.
export async function sendPending(store, { budgetMs = 20000, now = Date.now() } = {}) {
  const result = { sent: 0, failed: 0, waiting: 0, skipped: 0, reason: null };
  if (!mailConfigured()) {
    const { blobs } = await store.list({ prefix: 'pending/' });
    return { ...result, waiting: blobs.length, reason: 'mail_not_configured' };
  }
  const started = Date.now();
  const { blobs } = await store.list({ prefix: 'pending/' });
  for (const { key } of blobs) {
    const id = key.slice('pending/'.length);
    if (Date.now() - started > budgetMs) { result.waiting++; result.reason = result.reason || 'time_budget'; continue; }

    const entry = await store.getWithMetadata(recKey(id), { type: 'json' });
    if (!entry?.data || entry.data.status === 'sent') { await store.delete(key); continue; }
    const rec = entry.data;
    if (rec.sendingAt && now - rec.sendingAt < RESEND_AFTER_MS) { result.skipped++; continue; }
    if ((rec.attempts || 0) >= MAX_ATTEMPTS) { result.failed++; continue; }

    // Claim it: if another invocation got there first the write is refused.
    const claimed = { ...rec, sendingAt: Date.now() };
    const claim = await store.setJSON(recKey(id), claimed, { onlyIfMatch: entry.etag });
    if (!claim.modified) { result.skipped++; continue; }

    const image = await store.get(imgKey(id), { type: 'arrayBuffer' });
    if (!image) {
      await store.setJSON(recKey(id), { ...claimed, error: 'image_missing', attempts: MAX_ATTEMPTS });
      result.failed++;
      continue;
    }
    const outcome = await deliver(store, claimed, image);
    if (outcome.sent) result.sent++;
    else if (outcome.reason === 'daily_cap' || outcome.mailboxDown) {
      // No point trying the rest in this run: they would fail the same way.
      result.waiting++;
      result.reason = outcome.mailboxDown ? `mailbox_${outcome.reason}` : 'daily_cap';
      break;
    } else result.failed++;
  }
  return result;
}

// Deletes captures older than the retention period (image, record, marker).
export async function purgeOld(store, { days, budgetMs = 8000, now = Date.now() } = {}) {
  const keepMs = days * 24 * 60 * 60 * 1000;
  const started = Date.now();
  let deleted = 0;
  const { blobs } = await store.list({ prefix: 'rec/' });
  for (const { key } of blobs) {
    if (Date.now() - started > budgetMs) break;
    const id = key.slice('rec/'.length);
    const t = idDate(id);
    if (t === null || now - t <= keepMs) continue;
    await store.delete(imgKey(id));
    await store.delete(pendingKey(id));
    await store.delete(key);
    deleted++;
  }
  return deleted;
}

export function retentionDays() {
  const n = Number(process.env.RETENTION_DAYS);
  return Number.isFinite(n) && n > 0 ? n : 30;
}
