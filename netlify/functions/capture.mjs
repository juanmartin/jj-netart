// POST /api/capture — emails one capture to the visitor, right now.
//
// Nothing is stored: no database, no queue, no log of who asked. The answer is
// the real outcome of the send, and the form shows it to the visitor, who can
// try again. Body: multipart/form-data with email, name, lang and image (JPEG).
//
// There is no access key, so anyone can call this. What keeps it from being a
// useful spam tool: the text of the email is fixed, the only free text is a
// short name that cannot hold a link, browsers on other sites are refused,
// calls are rate limited, and the mailbox's own daily limit is the ceiling. To
// switch it off (after the show), delete GMAIL_APP_PASSWORD in Netlify.

import { mailConfigured, sendCaptureMail } from '../lib/mailer.mjs';

const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // function bodies stop near 4.5 MB of binary
const EMAIL_PATTERN = /^[a-z0-9._%+-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

// Browsers always send Origin on a POST. A script can fake it, so this only
// stops other websites from using the endpoint through their visitors.
function sameOrigin(req) {
  try {
    const host = new URL(req.headers.get('origin')).host;
    return host === new URL(req.url).host || host === req.headers.get('host');
  } catch {
    return false;
  }
}

function cleanEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  if (email.length > 254 || !EMAIL_PATTERN.test(email) || email.includes('..')) return null;
  return email;
}

// Letters of any script, digits, spaces and . ' - only. A dot survives only
// before a space or at the end ("J. R."), so a name can never read as a link.
function cleanName(value) {
  const name = String(value || '')
    .replace(/[^\p{L}\p{M}\p{N}.'\- ]/gu, ' ')
    .replace(/\.(?=\S)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(name).slice(0, 40).join('');
}

function isJpeg(bytes) {
  const b = new Uint8Array(bytes);
  return b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
}

export default async (req) => {
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });
  if (!sameOrigin(req)) return json(403, { error: 'wrong_origin' });
  if (!mailConfigured()) return json(503, { error: 'mail_not_configured' });
  if (Number(req.headers.get('content-length') || 0) > MAX_IMAGE_BYTES + 64 * 1024) {
    return json(413, { error: 'too_large' });
  }

  let form;
  try {
    form = await req.formData();
  } catch {
    return json(400, { error: 'bad_form' });
  }

  const email = cleanEmail(form.get('email'));
  if (!email) return json(400, { error: 'bad_email' });
  const file = form.get('image');
  if (!file || typeof file === 'string') return json(400, { error: 'no_image' });
  if (file.size > MAX_IMAGE_BYTES) return json(413, { error: 'too_large' });
  const bytes = await file.arrayBuffer();
  if (!isJpeg(bytes)) return json(400, { error: 'not_jpeg' });

  try {
    await sendCaptureMail({
      email,
      name: cleanName(form.get('name')),
      lang: form.get('lang') === 'zh' ? 'zh' : 'en',
    }, bytes);
  } catch (err) {
    // Only the error class is logged: SMTP replies can repeat the address.
    const reason = String(err?.code || err?.responseCode || 'send_failed').slice(0, 40);
    console.warn(`[capture] send failed reason=${reason}`);
    return json(502, { error: 'send_failed', reason });
  }
  return json(200, { sent: true });
};

export const config = {
  path: '/api/capture',
  method: 'POST',
  rateLimit: { windowLimit: 10, windowSize: 60, aggregateBy: ['ip', 'domain'] },
};
