// Capture = redraw what is on screen into a fresh canvas, layer by layer:
// backdrop, background images (live crossfade opacity, cover crop, filter,
// portrait rotation, Ken Burns), noise overlay, stamp canvases.
//
// Rules that keep it correct and cheap:
// - Everything between the first style read and the last draw happens in ONE
//   synchronous task, so all layers come from the same frame. The only async
//   step (loading the noise tile) runs before that.
// - The stamp canvases are only ever used as a drawImage SOURCE. Reading
//   them back (getImageData / toDataURL) makes Chrome move them to software
//   rendering for good.

import { applyFilterInJs } from './cssFilter';

const BACKDROP = '#09090b';

// Canvas 2D `filter` exists in Chrome and Firefox, not in WebKit.
const CANVAS_FILTER = typeof CanvasRenderingContext2D !== 'undefined' && 'filter' in CanvasRenderingContext2D.prototype;

// Noise tile, rasterised once per distinct CSS url. The load is kept as a
// promise so a second capture started while the first is still loading waits
// for the same tile instead of drawing without noise.
let noiseUrl = null;
let noiseTile = null;
let noiseLoad = null;

function cssUrl(value) {
  if (!value || !value.startsWith('url(')) return null;
  let u = value.slice(4, value.lastIndexOf(')')).trim();
  if ((u.startsWith('"') && u.endsWith('"')) || (u.startsWith("'") && u.endsWith("'"))) u = u.slice(1, -1);
  return u.replace(/\\(.)/g, '$1');
}

async function loadNoiseTile(url, size) {
  try {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = reject;
      img.src = url;
    });
    const tile = document.createElement('canvas');
    tile.width = size;
    tile.height = size;
    const tctx = tile.getContext('2d');
    tctx.drawImage(img, 0, 0, size, size);
    // A browser that taints canvases for SVG images would make the final
    // toBlob throw. Find out here, on a throwaway 1px read, and capture
    // without noise rather than not at all.
    tctx.getImageData(0, 0, 1, 1);
    return tile;
  } catch {
    return null;
  }
}

async function ensureNoiseTile(root) {
  const el = root.querySelector('.background-layer > .bg-noise-overlay');
  if (!el) return;
  const cs = getComputedStyle(el);
  const url = cssUrl(cs.backgroundImage);
  if (!url) return;
  if (url !== noiseUrl) {
    // New url: start one load. A failed load is remembered too (tile null).
    noiseUrl = url;
    noiseTile = null;
    const size = Math.round(parseFloat(cs.backgroundSize)) || 256;
    const load = loadNoiseTile(url, size).then((tile) => {
      if (noiseLoad === load) noiseTile = tile;
    });
    noiseLoad = load;
  }
  await noiseLoad;
}

// Multiplies the context by a computed `transform` value ("none",
// "matrix(a, b, c, d, e, f)"). 3D matrices are not used by this app.
function applyTransform(ctx, value) {
  if (!value || value === 'none') return;
  const m = /^matrix\(([^)]+)\)$/.exec(value);
  if (!m) return;
  const v = m[1].split(',').map(Number);
  if (v.length === 6 && v.every(Number.isFinite)) ctx.transform(v[0], v[1], v[2], v[3], v[4], v[5]);
}

// CSS mix-blend-mode names are valid canvas composite operations, except "normal".
function compositeFor(canvas) {
  const mode = getComputedStyle(canvas).mixBlendMode;
  return mode && mode !== 'normal' ? mode : 'source-over';
}

// Draws one background layer as the browser shows it, minus opacity and
// filter (the caller applies those).
function paintLayer(ctx, el, img, cs, snap) {
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const nw = img.naturalWidth;
  const nh = img.naturalHeight;
  ctx.save();
  // Both transforms turn around the centre of the layer's own box: the
  // layer's (portrait rotation) and the image's (Ken Burns), whose box is
  // the same.
  ctx.translate(el.offsetLeft + w / 2, el.offsetTop + h / 2);
  applyTransform(ctx, cs.transform);
  applyTransform(ctx, getComputedStyle(img).transform);
  ctx.translate(-w / 2, -h / 2);
  // object-fit: cover. The browser paints the fitted image into a
  // rectangle whose four edges are rounded to whole DEVICE pixels, so the
  // same rounding is done here; with the exact fractional rectangle the
  // saved background sits up to half a pixel away from the one on screen.
  // Drawn as a source-rectangle crop of the box so a blur fades at the box
  // edge the way the CSS filter does.
  const scale = Math.max(w / nw, h / nh);
  const left = (w - nw * scale) / 2;
  const top = (h - nh * scale) / 2;
  const x0 = snap(left);
  const y0 = snap(top);
  const kx = (snap(left + nw * scale) - x0) / nw;
  const ky = (snap(top + nh * scale) - y0) / nh;
  ctx.drawImage(img, -x0 / kx, -y0 / ky, w / kx, h / ky, 0, 0, w, h);
  ctx.restore();
}

function drawFrame(root) {
  // Round half-up to the device pixel grid, in CSS px.
  const dpr = window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
  const snap = (v) => Math.floor(v * dpr + 0.5) / dpr;
  const W = root.clientWidth;
  const H = root.clientHeight;
  const out = document.createElement('canvas');
  out.width = W;
  out.height = H;
  const ctx = out.getContext('2d');
  ctx.fillStyle = BACKDROP;
  ctx.fillRect(0, 0, W, H);

  const bg = root.querySelector('.background-layer');
  if (bg) {
    // Bottom to top = DOM order.
    for (const el of bg.querySelectorAll(':scope > .bg-image')) {
      const cs = getComputedStyle(el);
      const alpha = parseFloat(cs.opacity); // live value, also mid-crossfade
      const img = el.querySelector('img');
      if (!(alpha > 0) || !img || !img.complete || !img.naturalWidth || img.style.opacity === '0') continue;
      const filter = cs.filter && cs.filter !== 'none' ? cs.filter : null;
      if (filter && !CANVAS_FILTER) {
        // No canvas filter here (WebKit: every iPhone/iPad browser, Safari).
        // Draw the layer alone into a scratch canvas, filter its pixels in
        // JS, then lay it over the picture. Only this scratch canvas is ever
        // read back, never the live stamp canvases.
        const scratch = document.createElement('canvas');
        scratch.width = W;
        scratch.height = H;
        const sctx = scratch.getContext('2d');
        paintLayer(sctx, el, img, cs, snap);
        try {
          applyFilterInJs(sctx, W, H, filter);
        } catch {
          // e.g. a tainted image: keep the unfiltered layer rather than fail.
        }
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.drawImage(scratch, 0, 0);
        ctx.restore();
        continue;
      }
      ctx.save();
      ctx.globalAlpha = alpha;
      if (filter) ctx.filter = filter;
      paintLayer(ctx, el, img, cs, snap);
      ctx.restore();
    }

    const noise = bg.querySelector(':scope > .bg-noise-overlay');
    if (noise && noiseTile) {
      const alpha = parseFloat(getComputedStyle(noise).opacity);
      if (alpha > 0) {
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.fillStyle = ctx.createPattern(noiseTile, 'repeat');
        ctx.fillRect(0, 0, W, H);
        ctx.restore();
      }
    }
  }

  const layer = root.querySelector('.canvas-layer');
  if (layer) {
    const visible = [...layer.querySelectorAll(':scope > canvas')]
      .filter((c) => c.width > 0 && c.height > 0 && getComputedStyle(c).display !== 'none');
    const modes = visible.map(compositeFor);
    if (visible.length > 1 && modes.slice(1).some((m) => m !== 'source-over')) {
      // .canvas-layer is a stacking context: the canvases blend with each
      // other, never with the background. Same here: blend them in a group
      // of their own, then lay the group over the picture.
      const group = document.createElement('canvas');
      group.width = W;
      group.height = H;
      const g = group.getContext('2d');
      visible.forEach((c, k) => {
        g.globalCompositeOperation = k === 0 ? 'source-over' : modes[k];
        g.drawImage(c, 0, 0, W, H);
      });
      ctx.drawImage(group, 0, 0);
    } else {
      for (const c of visible) ctx.drawImage(c, 0, 0, W, H);
    }
  }
  return out;
}

// Returns a canvas (CSS-pixel size of `root`) holding the picture as shown.
export async function captureFrame(root) {
  await ensureNoiseTile(root);
  return drawFrame(root);
}
