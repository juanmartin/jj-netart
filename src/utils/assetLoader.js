// Auto-discover all images in the foreground and background asset folders
// using Vite's import.meta.glob. Any image file placed in these directories
// will be picked up automatically — no manual listing needed.

const fgModules = import.meta.glob(
  '/public/assets/foreground/*.{jpg,jpeg,png,gif,svg,webp}',
  { eager: true, query: '?url', import: 'default' }
);

const bgModules = import.meta.glob(
  '/public/assets/background/*.{jpg,jpeg,png,gif,svg,webp}',
  { eager: true, query: '?url', import: 'default' }
);

// Dev serves public files from the root, so the glob-derived `/public/...`
// prefix must be stripped to get the canonical `/assets/...` URL.
const normalizePublicUrl = (u) =>
  typeof u === 'string' && u.startsWith('/public/') ? u.slice('/public'.length) : u;

// Extract resolved URLs from the glob results
export const DEFAULT_FOREGROUND_ASSETS = Object.values(fgModules).map(normalizePublicUrl);
export const DEFAULT_BACKGROUND_ASSETS = Object.values(bgModules).map(normalizePublicUrl);

// If glob found nothing (e.g. empty folders), provide minimal fallbacks
if (DEFAULT_FOREGROUND_ASSETS.length === 0) {
  DEFAULT_FOREGROUND_ASSETS.push(generateProceduralAsset(1, 'FOREGROUND'));
}
if (DEFAULT_BACKGROUND_ASSETS.length === 0) {
  DEFAULT_BACKGROUND_ASSETS.push(generateProceduralAsset(1, 'BACKGROUND'));
}

/**
 * Generates an SVG Data URL procedurally as a fallback
 */
export function generateProceduralAsset(id, text = 'NET ART') {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400" width="400" height="400">
    <rect width="400" height="400" fill="#18181b"/>
    <circle cx="200" cy="200" r="160" fill="none" stroke="#e4e4e7" stroke-width="4" stroke-dasharray="12 6"/>
    <rect x="100" y="100" width="200" height="200" fill="#27272a" opacity="0.8"/>
    <text x="200" y="205" font-family="Space Mono, monospace" font-size="14" fill="#fafafa" text-anchor="middle">${text} #${id}</text>
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/**
 * Creates image object from URL
 */
export function preloadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => {
      console.warn(`Failed to load asset at ${url}, using procedural fallback.`);
      const fallback = new Image();
      fallback.onload = () => resolve(fallback);
      fallback.src = generateProceduralAsset(Math.floor(Math.random() * 99), 'FALLBACK');
    };
    img.src = url;
  });
}

// ---------------------------------------------------------------------------
// Shared decoded-image cache + staggered warmer
//
// Stamps are painted on Canvas 2D, so every stamp needs an already-decoded
// <img> to drawImage(). One module-level cache shared by every consumer means
// each asset is fetched/decoded once for the whole session (and a warm image
// can be drawn in the very same frame it is requested). Bounded by an LRU cap
// (tighter on phones to avoid mobile Safari OOM / jetsam kills) so a long
// session with drag-and-dropped assets cannot grow without limit.
// ---------------------------------------------------------------------------

// Mobile Safari is aggressive about killing tabs that hold too many decoded
// bitmaps, so phones get a much smaller cache than desktops.
const getCacheMax = () =>
  typeof window !== 'undefined' && window.innerWidth <= 768 ? 32 : 80;

export const SHARED_IMAGE_CACHE = new Map(); // url -> { img, ready, error, callbacks }

const touchCacheEntry = (url) => {
  const entry = SHARED_IMAGE_CACHE.get(url);
  if (!entry) return null;
  // LRU touch: re-insert at the end (Map keeps insertion order)
  SHARED_IMAGE_CACHE.delete(url);
  SHARED_IMAGE_CACHE.set(url, entry);
  return entry;
};

/**
 * Zero-overhead read for hot loops (60fps renderFrame): returns the decoded
 * <img> or null without touching the Map. Mutating the Map (delete + re-insert
 * for LRU) 180 times per frame is pure churn in the stamp render path.
 */
export function getReadyImage(url) {
  const entry = SHARED_IMAGE_CACHE.get(url);
  return entry && entry.ready && entry.img.naturalWidth > 0 ? entry.img : null;
}

/**
 * Returns the shared <img> for `url`, loading it on first request.
 * `onReady` (optional) fires once the image is decoded — immediately when the
 * image is already cached, otherwise on load. Returns null for an empty url.
 */
export function getOrLoadImage(url, onReady) {
  if (!url) return null;
  url = normalizePublicUrl(url);

  if (SHARED_IMAGE_CACHE.has(url)) {
    const entry = touchCacheEntry(url);
    if (entry.ready) {
      if (onReady) onReady(entry.img);
    } else if (!entry.error && onReady) {
      // Dedupe: a per-frame render loop asks for the same image on every
      // frame while it decodes, which would otherwise queue thousands of
      // identical callbacks. Stable callbacks collapse to a single entry.
      if (!entry.callbacks.includes(onReady)) entry.callbacks.push(onReady);
    }
    return entry.img;
  }

  const img = new Image();
  // NOTE: never set crossOrigin here. All assets are same-origin (or data:
  // URLs); `crossOrigin = 'anonymous'` made WebKit fail/cache-miss over LAN
  // when mixed with the non-CORS <img> requests used elsewhere.
  if ('decoding' in img) img.decoding = 'async';

  const entry = {
    img,
    ready: false,
    error: false,
    callbacks: onReady ? [onReady] : [],
  };
  SHARED_IMAGE_CACHE.set(url, entry);

  while (SHARED_IMAGE_CACHE.size > getCacheMax()) {
    const oldest = SHARED_IMAGE_CACHE.keys().next().value;
    if (oldest === undefined) break;
    SHARED_IMAGE_CACHE.delete(oldest);
  }

  const finalize = () => {
    if (entry.ready) return true;
    if (!(img.naturalWidth > 0)) return false;
    entry.ready = true;
    const cbs = entry.callbacks.splice(0);
    cbs.forEach((cb) => {
      try { cb(img); } catch {}
    });
    return true;
  };

  const handleError = () => {
    // Evict the failed entry so a transient Wi-Fi blip never permanently
    // blacklists the image for the rest of the session.
    SHARED_IMAGE_CACHE.delete(url);
    entry.error = true;
    entry.callbacks.length = 0;
  };

  img.onload = () => {
    if (typeof img.decode === 'function') {
      img.decode()
        .then(() => {
          // decode() can resolve without pixel data (broken/empty payload);
          // treat that as an error so the entry is not stuck un-ready.
          if (!finalize()) handleError();
        })
        .catch(() => {
          if (img.naturalWidth > 0) finalize();
          else handleError();
        });
    } else if (!finalize()) {
      handleError();
    }
  };
  img.onerror = () => handleError();

  img.src = url;
  return img;
}

/**
 * Warms a list of image URLs in small staggered batches so mobile browsers
 * never suffer a 65-image network/decode stampede on mount. Only the first
 * `maxWarm` URLs are warmed, and each batch is allowed to settle (load or
 * error, or a 600ms timeout) before the next one is scheduled via
 * requestIdleCallback / setTimeout — flooding mobile HTTP/1.1 connections
 * would stall the foreground.
 * Returns a cleanup function suitable for a React useEffect return.
 */
export function warmImagePoolStaggered(urls, batchSize = 2, maxWarm = 12) {
  let cancelled = false;
  const pending = (urls || [])
    .filter((u) => u && !SHARED_IMAGE_CACHE.has(u))
    .slice(0, maxWarm);
  if (pending.length === 0) return () => {};

  const canIdle =
    typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function';
  const schedule = canIdle
    ? (cb) => window.requestIdleCallback(cb, { timeout: 2000 })
    : (cb) => setTimeout(cb, 80);
  const unschedule = canIdle
    ? (id) => window.cancelIdleCallback(id)
    : (id) => clearTimeout(id);

  let index = 0;
  let handle = null;
  const batchTimers = [];

  const waitForSettle = (batch) =>
    Promise.all(
      batch.map(
        (u) =>
          new Promise((resolve) => {
            const entry = SHARED_IMAGE_CACHE.get(u);
            const img = entry ? entry.img : null;
            if (!img || img.complete) {
              resolve();
              return;
            }
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              img.removeEventListener('load', finish);
              img.removeEventListener('error', finish);
              resolve();
            };
            img.addEventListener('load', finish);
            img.addEventListener('error', finish);
            // Never let a stalled request wedge the warmer.
            batchTimers.push(setTimeout(finish, 600));
          })
      )
    );

  const step = () => {
    handle = null;
    if (cancelled) return;
    const batch = pending.slice(index, index + batchSize);
    index += batchSize;
    batch.forEach((u) => getOrLoadImage(u));
    waitForSettle(batch).then(() => {
      if (cancelled) return;
      if (index < pending.length) handle = schedule(step);
    });
  };

  handle = schedule(step);

  return () => {
    cancelled = true;
    if (handle != null) {
      unschedule(handle);
      handle = null;
    }
    batchTimers.forEach((t) => clearTimeout(t));
    batchTimers.length = 0;
  };
}
