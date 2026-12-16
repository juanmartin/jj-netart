// Sends a capture to the visitor's email (see "Capture to email" in AGENTS.md).
// One request, one answer: nothing is stored, here or on the server. Resolves
// when the mailbox has accepted the email, rejects when it was not sent.

const TIMEOUT_MS = 45000;

export async function sendCapture({ name, email, lang, blob }) {
  const form = new FormData();
  form.append('email', email);
  form.append('name', name || '');
  form.append('lang', lang || 'en');
  form.append('image', blob, 'netart.jpg');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch('/api/capture', { method: 'POST', body: form, signal: controller.signal });
    const body = await res.json().catch(() => null);
    // Only the function's own "sent" counts, not a 200 from something else.
    if (!res.ok || body?.sent !== true) throw new Error(body?.error || `http_${res.status}`);
  } finally {
    clearTimeout(timer);
  }
}

// Encodes the capture canvas for sending: a JPEG, long side capped, small
// enough for the upload limit. The on-screen capture and the PNG download are
// not affected — this is only the emailed copy.
export async function canvasToJpeg(source, { maxSide = 2048, maxBytes = 3.5 * 1024 * 1024 } = {}) {
  let canvas = source;
  const longSide = Math.max(source.width, source.height);
  if (longSide > maxSide) {
    const scale = maxSide / longSide;
    canvas = document.createElement('canvas');
    canvas.width = Math.round(source.width * scale);
    canvas.height = Math.round(source.height * scale);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  }
  for (const quality of [0.88, 0.8, 0.7, 0.55]) {
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    if (!blob || blob.type !== 'image/jpeg') throw new Error('JPEG encoding failed');
    if (blob.size <= maxBytes) return blob;
  }
  throw new Error('Capture is too large to send');
}
