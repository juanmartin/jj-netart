// CSS `filter` functions applied to canvas pixels in JavaScript, for browsers
// whose canvas 2D context has no `filter` property (WebKit: Safari and every
// iPhone/iPad browser). Used only by captureFrame.js, on a scratch canvas that
// holds one background layer — never on the live stamp canvases.
//
// Formulas are the Filter Effects spec's, in sRGB (what browsers use for the
// shorthand functions): grayscale, sepia, saturate and hue-rotate are colour
// matrices, invert/brightness/contrast/opacity are per-channel linear
// transfers, blur is a Gaussian approximated by three box blurs. Every
// function's result is clamped to 0..1 before the next one runs.
// Functions not listed here (drop-shadow, url()) are skipped.

const PARAM = /([a-z-]+)\(([^)]*)\)/g;

function amount(arg, fallback) {
  const v = arg.trim();
  if (!v) return fallback;
  const n = parseFloat(v);
  if (!Number.isFinite(n)) return fallback;
  return v.endsWith('%') ? n / 100 : n;
}

function angle(arg) {
  const v = arg.trim();
  const n = parseFloat(v);
  if (!Number.isFinite(n)) return 0;
  if (v.endsWith('grad')) return (n * Math.PI) / 200;
  if (v.endsWith('rad')) return n;
  if (v.endsWith('turn')) return n * 2 * Math.PI;
  return (n * Math.PI) / 180; // deg, or a bare 0
}

// 3x3 colour matrix (row-major) for the matrix-type functions.
function matrixFor(name, a) {
  if (name === 'grayscale') {
    const s = 1 - Math.min(1, Math.max(0, a));
    return [
      0.2126 + 0.7874 * s, 0.7152 - 0.7152 * s, 0.0722 - 0.0722 * s,
      0.2126 - 0.2126 * s, 0.7152 + 0.2848 * s, 0.0722 - 0.0722 * s,
      0.2126 - 0.2126 * s, 0.7152 - 0.7152 * s, 0.0722 + 0.9278 * s,
    ];
  }
  if (name === 'sepia') {
    const s = 1 - Math.min(1, Math.max(0, a));
    return [
      0.393 + 0.607 * s, 0.769 - 0.769 * s, 0.189 - 0.189 * s,
      0.349 - 0.349 * s, 0.686 + 0.314 * s, 0.168 - 0.168 * s,
      0.272 - 0.272 * s, 0.534 - 0.534 * s, 0.131 + 0.869 * s,
    ];
  }
  if (name === 'saturate') {
    const s = Math.max(0, a);
    return [
      0.213 + 0.787 * s, 0.715 - 0.715 * s, 0.072 - 0.072 * s,
      0.213 - 0.213 * s, 0.715 + 0.285 * s, 0.072 - 0.072 * s,
      0.213 - 0.213 * s, 0.715 - 0.715 * s, 0.072 + 0.928 * s,
    ];
  }
  // hue-rotate, a in radians
  const c = Math.cos(a);
  const s = Math.sin(a);
  return [
    0.213 + c * 0.787 - s * 0.213, 0.715 - c * 0.715 - s * 0.715, 0.072 - c * 0.072 + s * 0.928,
    0.213 - c * 0.213 + s * 0.143, 0.715 + c * 0.285 + s * 0.14, 0.072 - c * 0.072 - s * 0.283,
    0.213 - c * 0.213 - s * 0.787, 0.715 - c * 0.715 + s * 0.715, 0.072 + c * 0.928 + s * 0.072,
  ];
}

export function parseFilter(filter) {
  const ops = [];
  if (!filter || filter === 'none') return ops;
  for (const [, name, arg] of filter.matchAll(PARAM)) {
    switch (name) {
      case 'grayscale':
      case 'sepia':
      case 'saturate':
        ops.push({ kind: 'matrix', m: matrixFor(name, amount(arg, 1)) });
        break;
      case 'hue-rotate':
        ops.push({ kind: 'matrix', m: matrixFor(name, angle(arg)) });
        break;
      case 'invert': {
        const a = Math.min(1, Math.max(0, amount(arg, 1)));
        ops.push({ kind: 'linear', slope: 1 - 2 * a, intercept: a });
        break;
      }
      case 'brightness':
        ops.push({ kind: 'linear', slope: Math.max(0, amount(arg, 1)), intercept: 0 });
        break;
      case 'contrast': {
        const c = Math.max(0, amount(arg, 1));
        ops.push({ kind: 'linear', slope: c, intercept: 0.5 - 0.5 * c });
        break;
      }
      case 'opacity':
        ops.push({ kind: 'alpha', a: Math.min(1, Math.max(0, amount(arg, 1))) });
        break;
      case 'blur': {
        const r = parseFloat(arg) || 0;
        if (r > 0) ops.push({ kind: 'blur', sigma: r });
        break;
      }
      default:
        break; // drop-shadow, url(): not used by the app
    }
  }
  return ops;
}

const clamp255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);

function colourPass(d, run) {
  // Values stay in 0..255 floats between functions of the run and are
  // clamped after each one, then rounded once at the end.
  for (let p = 0; p < d.length; p += 4) {
    if (d[p + 3] === 0) continue;
    let r = d[p];
    let g = d[p + 1];
    let b = d[p + 2];
    let a = d[p + 3];
    for (const op of run) {
      if (op.kind === 'matrix') {
        const m = op.m;
        const r2 = m[0] * r + m[1] * g + m[2] * b;
        const g2 = m[3] * r + m[4] * g + m[5] * b;
        const b2 = m[6] * r + m[7] * g + m[8] * b;
        r = clamp255(r2);
        g = clamp255(g2);
        b = clamp255(b2);
      } else if (op.kind === 'linear') {
        const off = op.intercept * 255;
        r = clamp255(r * op.slope + off);
        g = clamp255(g * op.slope + off);
        b = clamp255(b * op.slope + off);
      } else {
        a *= op.a;
      }
    }
    d[p] = Math.round(r);
    d[p + 1] = Math.round(g);
    d[p + 2] = Math.round(b);
    d[p + 3] = Math.round(a);
  }
}

// Box sizes whose three passes approximate a Gaussian of this sigma.
function boxesForGauss(sigma) {
  const wIdeal = Math.sqrt((12 * sigma * sigma) / 3 + 1);
  let wl = Math.floor(wIdeal);
  if (wl % 2 === 0) wl--;
  const wu = wl + 2;
  const mIdeal = (12 * sigma * sigma - 3 * wl * wl - 12 * wl - 9) / (-4 * wl - 4);
  const m = Math.round(mIdeal);
  return [0, 1, 2].map((i) => (i < m ? wl : wu));
}

// One box pass along rows (horizontal) or columns, transparent outside.
function boxPass(src, dst, W, H, radius, horizontal) {
  const size = radius * 2 + 1;
  const lines = horizontal ? H : W;
  const len = horizontal ? W : H;
  const step = horizontal ? 4 : W * 4;
  for (let line = 0; line < lines; line++) {
    const base = horizontal ? line * W * 4 : line * 4;
    for (let ch = 0; ch < 4; ch++) {
      let sum = 0;
      for (let i = 0; i <= radius && i < len; i++) sum += src[base + i * step + ch];
      for (let i = 0; i < len; i++) {
        dst[base + i * step + ch] = sum / size;
        const add = i + radius + 1;
        const sub = i - radius;
        if (add < len) sum += src[base + add * step + ch];
        if (sub >= 0) sum -= src[base + sub * step + ch];
      }
    }
  }
}

function blurPass(d, W, H, sigma) {
  // Blur premultiplied colour (so transparent surroundings do not darken
  // the edges), then un-premultiply.
  const n = W * H * 4;
  let a = new Float32Array(n);
  let b = new Float32Array(n);
  for (let p = 0; p < n; p += 4) {
    const al = d[p + 3] / 255;
    a[p] = d[p] * al;
    a[p + 1] = d[p + 1] * al;
    a[p + 2] = d[p + 2] * al;
    a[p + 3] = d[p + 3];
  }
  for (const box of boxesForGauss(sigma)) {
    const r = (box - 1) / 2;
    boxPass(a, b, W, H, r, true);
    boxPass(b, a, W, H, r, false);
  }
  for (let p = 0; p < n; p += 4) {
    const al = a[p + 3];
    if (al <= 0) {
      d[p] = d[p + 1] = d[p + 2] = d[p + 3] = 0;
      continue;
    }
    const k = 255 / al;
    d[p] = Math.round(clamp255(a[p] * k));
    d[p + 1] = Math.round(clamp255(a[p + 1] * k));
    d[p + 2] = Math.round(clamp255(a[p + 2] * k));
    d[p + 3] = Math.round(clamp255(al));
  }
}

// Filters the whole W x H canvas behind ctx in place. Throws if the canvas
// cannot be read (tainted); the caller keeps the unfiltered pixels then.
export function applyFilterInJs(ctx, W, H, filter) {
  const ops = parseFilter(filter);
  if (!ops.length) return;
  const image = ctx.getImageData(0, 0, W, H);
  const d = image.data;
  let run = [];
  const flush = () => {
    if (run.length) colourPass(d, run);
    run = [];
  };
  for (const op of ops) {
    if (op.kind === 'blur') {
      flush();
      blurPass(d, W, H, op.sigma);
    } else {
      run.push(op);
    }
  }
  flush();
  ctx.putImageData(image, 0, 0);
}
