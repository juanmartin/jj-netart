// The capture queue of the email flow (see docs/capture-email-strategies.md).
//
// A visitor's capture is written to IndexedDB first and the visitor sees
// "done" as soon as that write completes — the network is never waited for.
// The queue then uploads in the background and keeps trying until the server
// says it has the capture.
//
// Also here: the kiosk token. The email flow is offered only on a browser
// that was given the token, once, through the address bar:
//   https://<site>/#kiosk=<token>     (and #kiosk=off to remove it)
// It is kept in localStorage and never appears in the bundle or a request URL.

const DB_NAME = 'netart-captures';
const STORE = 'outbox';
const TOKEN_KEY = 'netart.kioskToken';
const ENDPOINT = '/api/capture';
const TICK_MS = 20000;
const UPLOAD_TIMEOUT_MS = 60000;
// No I, O, 0 or 1: the last six characters are the code a visitor reads back.
const ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// ─── Kiosk token ───

export function initKioskToken() {
  try {
    const match = /^#kiosk=(.*)$/.exec(window.location.hash || '');
    if (match) {
      const value = decodeURIComponent(match[1]).trim();
      if (!value || value === 'off') window.localStorage.removeItem(TOKEN_KEY);
      else window.localStorage.setItem(TOKEN_KEY, value);
      // Take the token out of the address bar and the history entry.
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
    return window.localStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

// ─── Ids ───

// YYYYMMDD-HHMMSS-XXXXXX in UTC: sorts by time, and the server reads the date
// back out of it for the retention purge. `crypto.randomUUID` is not used
// because it only exists on HTTPS or localhost.
export function makeCaptureId(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}-${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}`;
  const random = crypto.getRandomValues(new Uint8Array(6));
  let code = '';
  for (const byte of random) code += ID_ALPHABET[byte & 31];
  return `${stamp}-${code}`;
}

// ─── IndexedDB ───

let dbPromise = null;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
      req.onblocked = () => reject(new Error('IndexedDB blocked'));
    }).catch((err) => {
      dbPromise = null;
      throw err;
    });
  }
  return dbPromise;
}

// Runs `work(store)` in one transaction and resolves, with the value of the
// request `work` returned, only when the transaction has COMMITTED.
async function withStore(mode, work) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const request = work(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(request ? request.result : undefined);
    tx.onerror = () => reject(tx.error || new Error('IndexedDB write failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

const getAll = () => withStore('readonly', (s) => s.getAll());
const put = (rec) => withStore('readwrite', (s) => s.put(rec));
const remove = (id) => withStore('readwrite', (s) => s.delete(id));

// ─── Queue ───

let listener = null;
let draining = false;
let getToken = () => '';

async function notify() {
  if (!listener) return;
  try {
    const all = await getAll();
    listener({
      pending: all.filter((r) => r.state === 'pending').length,
      parked: all.filter((r) => r.state === 'parked').length,
    });
  } catch { /* the count is informational */ }
}

// Stores one capture. Resolves with its id once it is safely on disk; rejects
// if it could not be stored (the caller must then NOT tell the visitor "done").
export async function enqueueCapture({ name, email, lang, blob }) {
  const id = makeCaptureId();
  // An ArrayBuffer, not the Blob: a conservative choice for WebKit's IndexedDB.
  const bytes = await blob.arrayBuffer();
  await put({
    id, name, email, lang,
    createdAt: Date.now(),
    mime: blob.type || 'image/jpeg',
    bytes,
    state: 'pending',
    attempts: 0,
    nextAt: 0,
    error: null,
  });
  notify();
  drainOutbox();
  return id;
}

async function upload(rec, token) {
  const form = new FormData();
  form.append('id', rec.id);
  form.append('email', rec.email);
  form.append('name', rec.name || '');
  form.append('lang', rec.lang || 'en');
  form.append('image', new Blob([rec.bytes], { type: rec.mime || 'image/jpeg' }), `${rec.id}.jpg`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
  try {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
      signal: controller.signal,
    });
    if (res.ok) {
      // Only the function's own answer counts as "the server has it". A 200
      // from anything else (a page served in its place, a proxy) must not make
      // this device drop the only copy.
      const body = await res.json().catch(() => null);
      return body && body.id === rec.id ? res.status : 0;
    }
    return res.status;
  } finally {
    clearTimeout(timer);
  }
}

// Uploads everything that is due. Safe to call at any time and from anywhere.
export async function drainOutbox() {
  if (draining) return;
  const token = getToken();
  if (!token) return;
  draining = true;
  try {
    const all = (await getAll()).sort((a, b) => (a.id < b.id ? -1 : 1));
    for (const rec of all) {
      if (rec.state !== 'pending' || rec.nextAt > Date.now()) continue;
      let status = 0;
      try {
        status = await upload(rec, token);
      } catch {
        status = 0; // offline, timed out, connection dropped, or not our answer
      }
      if (status >= 200 && status < 300) {
        // The server has it (a repeat of an id it already holds also answers 2xx).
        await remove(rec.id);
      } else if (status === 0 || status === 408 || status === 429 || status >= 500) {
        const attempts = rec.attempts + 1;
        const wait = Math.min(5 * 60 * 1000, 15000 * 2 ** Math.min(attempts - 1, 5));
        await put({ ...rec, attempts, nextAt: Date.now() + wait, error: `http_${status}` });
        // Nothing else will get through either: try again on the next tick.
        if (status === 0) break;
      } else {
        // Any other 4xx (wrong token, image refused…) will not fix itself.
        // Keep the capture, stop retrying it; a page load gives it one more go.
        await put({ ...rec, state: 'parked', attempts: rec.attempts + 1, error: `http_${status}` });
      }
    }
  } catch (err) {
    console.error('Capture queue failed:', err);
  } finally {
    draining = false;
    notify();
  }
}

// Starts the background uploads. Returns a function that stops them.
export function startOutbox({ token, onChange } = {}) {
  getToken = typeof token === 'function' ? token : () => token || '';
  listener = onChange || null;

  // Parked captures get one fresh attempt per page load (the token may have
  // been corrected since).
  getAll()
    .then((all) => Promise.all(all.filter((r) => r.state === 'parked').map((r) => put({ ...r, state: 'pending', nextAt: 0 }))))
    .catch(() => {})
    .then(() => drainOutbox());

  const timer = setInterval(drainOutbox, TICK_MS);
  window.addEventListener('online', drainOutbox);
  return () => {
    clearInterval(timer);
    window.removeEventListener('online', drainOutbox);
    listener = null;
  };
}

// What is still on this device (for the owner; images left out).
export async function listOutbox() {
  return (await getAll()).map(({ bytes, ...rest }) => ({ ...rest, bytes: bytes?.byteLength || 0 }));
}

// ─── Image ───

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
