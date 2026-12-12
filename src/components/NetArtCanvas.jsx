import React, { useRef, useCallback, useEffect } from 'react';
import { getOrLoadImage, getReadyImage } from '../utils/assetLoader.js';

// Module-level so it survives remounts: CLEAR bumps `key={clearKey}` on
// NetArtCanvas, which must not replay the intro demo sweep.
let introDemoDone = false;

// Hard ceiling for live stamps regardless of the Cap setting — anything above
// is baked to the persistent canvas layer (or dropped when fading).
const HARD_CAP = 400;
// Budget phones stay at 60fps with a smaller live set; decayed stamps are
// redrawn every frame, so the mobile cap is deliberately tighter.
const MOBILE_ACTIVE_CAP = 120;

const compositeMap = {
  normal: 'source-over',
  multiply: 'multiply',
  screen: 'screen',
  overlay: 'overlay',
  difference: 'difference',
  exclusion: 'exclusion',
  luminosity: 'luminosity',
  'color-dodge': 'color-dodge',
};

// DPR capped below devicePixelRatio: full 2x-3x on phones triples fill-rate
// and forces costly mix-blend-mode readback at Retina resolution every frame.
const getDpr = () => {
  const shortSide = Math.min(window.innerWidth || 1200, window.innerHeight || 800);
  if (shortSide < 768) return 1;
  return Math.min(window.devicePixelRatio || 1, 1.5);
};

// Auto-scale stamp size & spacing on compact mobile viewports (short side < 768px)
// so presets designed on desktop (310px–600px stamps) don't swallow the entire
// phone screen. Desktop, laptops, and hi-res TVs (short side >= 768px) always
// return 1.0 (100% untouched).
const getMobileShapeScale = () => {
  const w = window.innerWidth || 1200;
  const h = window.innerHeight || 800;
  const shortSide = Math.min(w, h);
  if (shortSide >= 768) return 1;
  // Smoothly scale relative to an 820px baseline, clamped to [0.42, 0.72]
  // e.g. 390px phone -> ~0.48x (465px default stamp -> ~221px; 600px -> ~285px)
  return Math.max(0.42, Math.min(0.72, shortSide / 820));
};

export default function NetArtCanvas({
  images,
  stampSize = 120,
  spacing = 40,
  rotation = 15,
  scaleJitter = 0.3,
  blendMode = 'normal',
  opacity = 0.9,
  decay = 0,
  maxStamps = 180,
  onStamp,
  onPadMove,
  onCanvasInteract,
  statsRef = null,
  started = true,
  paused = false
}) {
  // Latest props for the long-lived callbacks/rAF loop. Keeping settings in a
  // ref means no callback identity ever changes when a slider moves, so the
  // intro demo and native listeners are never torn down mid-sweep.
  const propsRef = useRef(null);
  propsRef.current = {
    images,
    stampSize,
    spacing,
    rotation,
    scaleJitter,
    blendMode,
    opacity,
    decay,
    maxStamps,
    onStamp,
    onPadMove,
    onCanvasInteract,
    statsRef,
    paused,
  };

  const containerRef = useRef(null);
  const bakeCanvasRef = useRef(null);
  const activeCanvasRef = useRef(null);
  const bakeCtxRef = useRef(null);
  const activeCtxRef = useRef(null);
  const sizeRef = useRef({ w: 0, h: 0, dpr: 1, shapeScale: getMobileShapeScale() });

  // Live stamps live in a plain array ref — NOT React state. Pointer moves
  // must never trigger a React render; the rAF loop below owns all painting.
  const activeStampsRef = useRef([]);
  const rafRef = useRef(null);

  const lastPosRef = useRef({ x: -999, y: -999 });
  const imgIndexRef = useRef(0);
  const stampIdRef = useRef(0);
  const cumulativeRotationRef = useRef(0);

  const demoCancelledRef = useRef(false);
  // Tracks whether this component instance is still mounted so async image
  // callbacks from a previous instance can't paint into a stale canvas.
  const mountedRef = useRef(true);

  // Draw one stamp onto any 2D context. Returns false when the image is not
  // drawable yet — the onReady callback re-schedules a render for that case.
  const drawStampOnCtx = useCallback((ctx, stamp, alphaOverride) => {
    if (!ctx) return false;
    // Fast path: a plain Map read with zero mutation. The old path touched the
    // cache (delete + re-insert LRU) up to 180 times per frame. Only register a
    // wake-up callback while the image is still decoding — registering on
    // every frame would keep an idle collage at 60fps forever.
    const img = getReadyImage(stamp.imageUrl);
    if (!img) {
      getOrLoadImage(stamp.imageUrl, wakeRender);
      return false;
    }

    const { blendMode: canvasBlendMode, stampSize: defaultSize } = propsRef.current;

    ctx.save();
    try {
      ctx.globalAlpha = alphaOverride !== undefined ? alphaOverride : stamp.opacity;
      // Each canvas element carries `mix-blend-mode: blendMode`, so the GPU
      // compositor blends the canvas layer against the background. Inside the
      // 2D canvas, separable blend modes like 'luminosity' must use hardware
      // 'source-over' (non-separable HSL canvas compositing falls back to CPU
      // software readback and tanks FPS, and two stamps sharing the same
      // background hue have identical result under source-over anyway).
      if (
        stamp.blendMode === canvasBlendMode ||
        stamp.blendMode === 'normal' ||
        stamp.blendMode === 'luminosity'
      ) {
        ctx.globalCompositeOperation = 'source-over';
      } else {
        ctx.globalCompositeOperation = compositeMap[stamp.blendMode] || 'source-over';
      }

      const size = stamp.size ?? defaultSize;
      ctx.translate(stamp.x, stamp.y);
      ctx.rotate((stamp.rotation * Math.PI) / 180);
      ctx.scale(stamp.scale, stamp.scale);

      // object-fit: contain inside a size x size box
      const iw = img.naturalWidth || size;
      const ih = img.naturalHeight || size;
      const fit = Math.min(size / iw, size / ih);
      const w = iw * fit;
      const h = ih * fit;
      ctx.drawImage(img, -w / 2, -h / 2, w, h);
      return true;
    } catch {
      return false;
    } finally {
      ctx.restore();
    }
  }, []);

  const renderFrame = useCallback(() => {
    rafRef.current = null;
    if (!mountedRef.current) return;
    const { decay: currentDecay, statsRef: stats } = propsRef.current;
    const now = performance.now();
    const list = activeStampsRef.current;

    if (currentDecay > 0) {
      // Filter in place (no allocations per frame)
      let write = 0;
      for (let read = 0; read < list.length; read += 1) {
        if (now - list[read].createdAt < currentDecay) {
          list[write] = list[read];
          write += 1;
        }
      }
      list.length = write;
    }

    if (stats) stats.current.domStamps = list.length;

    const ctx = activeCtxRef.current;
    const { w, h } = sizeRef.current;
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);

    for (let i = 0; i < list.length; i += 1) {
      const stamp = list[i];
      let alpha = stamp.opacity;
      if (currentDecay > 0) {
        // Matches the CSS `ease-in` decay: opacity -> 0 as p -> 1
        const p = Math.max(0, Math.min(1, (now - stamp.createdAt) / currentDecay));
        alpha = stamp.opacity * (1 - p * Math.sqrt(p));
      }
      drawStampOnCtx(ctx, stamp, alpha);
    }

    // Only keep animating while something is actually fading. Idle = no rAF,
    // so a static collage costs 0% CPU/GPU. The rafRef guard matters: a
    // just-decoded image can schedule a frame from inside the draw loop above;
    // without it two chains would run in parallel.
    if (currentDecay > 0 && list.length > 0 && rafRef.current == null) {
      rafRef.current = requestAnimationFrame(renderFrame);
    }
  }, []);

  const scheduleRender = useCallback(() => {
    if (!mountedRef.current) return;
    if (rafRef.current != null) return;
    rafRef.current = requestAnimationFrame(renderFrame);
  }, []);

  // Stable callback identity so the shared image cache can dedupe it: a
  // per-frame render loop would otherwise register a new wake-up per frame.
  const wakeRender = useCallback(() => {
    if (!mountedRef.current) return;
    scheduleRender();
  }, []);

  // Bake stamps permanently onto the persistent layer (cap 0 / overflow).
  const bakeStamps = useCallback((stampsToBake) => {
    const ctx = bakeCtxRef.current;
    if (!ctx || !stampsToBake || stampsToBake.length === 0) return;
    const { statsRef: stats } = propsRef.current;

    stampsToBake.forEach((stamp) => {
      if (drawStampOnCtx(ctx, stamp, stamp.opacity)) {
        if (stats) stats.current.bakedTotal = (stats.current.bakedTotal || 0) + 1;
        return;
      }
      // Image still decoding: bake it the moment it is drawable.
      getOrLoadImage(stamp.imageUrl, () => {
        if (!mountedRef.current) return;
        if (drawStampOnCtx(ctx, stamp, stamp.opacity) && stats) {
          stats.current.bakedTotal = (stats.current.bakedTotal || 0) + 1;
        }
      });
    });
  }, []);

  const createStamp = useCallback((x, y) => {
    const {
      images: imgs,
      rotation: currentRotation,
      scaleJitter: currentScaleJitter,
      opacity: currentOpacity,
      blendMode: currentBlendMode,
      stampSize: currentStampSize,
      decay: currentDecay,
      maxStamps: currentMaxStamps,
      onStamp: onStampCb,
      statsRef: stats,
    } = propsRef.current;
    if (!imgs || imgs.length === 0) return;

    let idx = 0;
    if (imgs.length > 1) {
      do {
        idx = Math.floor(Math.random() * imgs.length);
      } while (idx === imgIndexRef.current && imgs.length > 1);
      imgIndexRef.current = idx;
    }
    const imageUrl = imgs[idx];

    cumulativeRotationRef.current =
      (cumulativeRotationRef.current + currentRotation * 0.08) % 360;
    const stampRotation = cumulativeRotationRef.current;
    const scale =
      currentScaleJitter === 0
        ? 1
        : 1 + (Math.random() * 2 - 1) * currentScaleJitter;
    const id = stampIdRef.current++;
    const shapeScale = sizeRef.current.shapeScale || getMobileShapeScale();
    const effectiveStampSize = Math.round(currentStampSize * shapeScale);

    const newStamp = {
      id,
      x,
      y,
      imageUrl,
      rotation: stampRotation,
      scale,
      opacity: currentOpacity,
      blendMode: currentBlendMode,
      size: effectiveStampSize,
      createdAt: performance.now(),
    };

    // Warm the image immediately so it is decoded by draw time.
    getOrLoadImage(imageUrl, wakeRender);

    // Cap 0 + no decay = pure canvas, unbounded (bake every stamp).
    if (currentMaxStamps === 0 && currentDecay <= 0) {
      bakeStamps([newStamp]);
      if (onStampCb) onStampCb(id);
      return;
    }

    const cap = currentMaxStamps > 0 ? Math.min(currentMaxStamps, HARD_CAP) : HARD_CAP;
    const effectiveCap =
      shapeScale < 1 ? Math.min(cap, MOBILE_ACTIVE_CAP) : cap;

    const list = activeStampsRef.current;
    list.push(newStamp);
    if (list.length > effectiveCap) {
      const excess = list.length - effectiveCap;
      const removed = list.splice(0, excess);
      // Overflow with decay off is permanent: bake it instead of dropping it.
      if (currentDecay <= 0) bakeStamps(removed);
    }

    if (stats) stats.current.domStamps = list.length;
    scheduleRender();
    if (onStampCb) onStampCb(id);
  }, []);

  const handleMove = useCallback((clientX, clientY) => {
    // While the capture form is open nothing paints and nothing sounds, even
    // for a touch that began on the artwork before the form appeared.
    if (propsRef.current.paused) return;
    const { onPadMove: onPadMoveCb, spacing: currentSpacing } = propsRef.current;
    if (onPadMoveCb) onPadMoveCb(clientX, clientY);

    const dx = clientX - lastPosRef.current.x;
    const dy = clientY - lastPosRef.current.y;
    const shapeScale = sizeRef.current.shapeScale || 1;
    const effectiveSpacing =
      shapeScale < 1 && currentSpacing > 2
        ? Math.max(2, currentSpacing * Math.sqrt(shapeScale))
        : currentSpacing;
    if (Math.sqrt(dx * dx + dy * dy) >= effectiveSpacing) {
      lastPosRef.current = { x: clientX, y: clientY };
      createStamp(clientX, clientY);
    }
  }, []);

  const onMouseMove = useCallback((e) => {
    demoCancelledRef.current = true;
    handleMove(e.clientX, e.clientY);
  }, []);

  // Mouse press on the artwork also dismisses the chrome. Touch is handled by
  // the native touchstart listener above (React's onMouseDown fires late and
  // unreliably on touch), so this only covers real pointers.
  const onMouseDown = useCallback((e) => {
    if (e.button !== 0) return;
    const onInteractCb = propsRef.current.onCanvasInteract;
    if (onInteractCb) onInteractCb();
  }, []);

  // Size both layers (DPR-capped) and preserve the baked bitmap on resize.
  useEffect(() => {
    const sizeCanvases = () => {
      const bakeCanvas = bakeCanvasRef.current;
      const activeCanvas = activeCanvasRef.current;
      if (!bakeCanvas || !activeCanvas) return;

      const nw = window.innerWidth || 1200;
      const nh = window.innerHeight || 800;
      const ndpr = getDpr();
      const prev = sizeRef.current;
      if (nw === prev.w && nh === prev.h && ndpr === prev.dpr) return;

      // Copy the baked bitmap before resizing (setting width clears it).
      let temp = null;
      if (bakeCanvas.width > 0 && bakeCanvas.height > 0) {
        temp = document.createElement('canvas');
        temp.width = bakeCanvas.width;
        temp.height = bakeCanvas.height;
        temp.getContext('2d').drawImage(bakeCanvas, 0, 0);
      }

      [bakeCanvas, activeCanvas].forEach((canvas) => {
        canvas.width = Math.max(1, Math.round(nw * ndpr));
        canvas.height = Math.max(1, Math.round(nh * ndpr));
      });

      const bakeCtx = bakeCanvas.getContext('2d');
      bakeCtx.setTransform(ndpr, 0, 0, ndpr, 0, 0);
      bakeCtxRef.current = bakeCtx;

      const activeCtx = activeCanvas.getContext('2d');
      activeCtx.setTransform(ndpr, 0, 0, ndpr, 0, 0);
      activeCtxRef.current = activeCtx;

      sizeRef.current = { w: nw, h: nh, dpr: ndpr, shapeScale: getMobileShapeScale() };

      if (temp) {
        try {
          bakeCtx.drawImage(temp, 0, 0, prev.w || nw, prev.h || nh);
        } catch {}
      }

      scheduleRender();
    };

    sizeCanvases();
    window.addEventListener('resize', sizeCanvases);
    return () => window.removeEventListener('resize', sizeCanvases);
  }, [scheduleRender]);

  // Fresh mount (incl. clearKey remount on CLEAR): reset debug counters.
  useEffect(() => {
    if (!propsRef.current.statsRef) return;
    propsRef.current.statsRef.current.domStamps = 0;
    propsRef.current.statsRef.current.bakedTotal = 0;
  }, []);

  // Re-render when blendMode changes so live stamps reflect the new blend context
  useEffect(() => {
    scheduleRender();
  }, [blendMode, scheduleRender]);
  useEffect(() => {
    scheduleRender();
  }, [decay, scheduleRender]);

  // Touch input: native listeners so preventDefault actually stops the page
  // bounce/scroll on iOS (React's passive touchmove can't).
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const handleTouchStart = (e) => {
      if (e.touches.length === 0 || propsRef.current.paused) return;
      demoCancelledRef.current = true;
      // Any tap on the artwork dismisses the floating chrome (a touch screen
      // has no H key to close it with).
      const onInteractCb = propsRef.current.onCanvasInteract;
      if (onInteractCb) onInteractCb();
      const t = e.touches[0];
      lastPosRef.current = { x: t.clientX, y: t.clientY };
      const onPadMoveCb = propsRef.current.onPadMove;
      if (onPadMoveCb) onPadMoveCb(t.clientX, t.clientY);
      createStamp(t.clientX, t.clientY);
    };

    const handleTouchMove = (e) => {
      if (e.touches.length === 0) return;
      e.preventDefault();
      demoCancelledRef.current = true;
      const t = e.touches[0];
      handleMove(t.clientX, t.clientY);
    };

    el.addEventListener('touchstart', handleTouchStart, { passive: false });
    el.addEventListener('touchmove', handleTouchMove, { passive: false });
    return () => {
      el.removeEventListener('touchstart', handleTouchStart);
      el.removeEventListener('touchmove', handleTouchMove);
    };
  }, [createStamp, handleMove]);

  // Intro demo: paint a short sweep once the experience starts, so visitors
  // see they can paint. Runs once, cancels on first real pointer input.
  // Silent until audio unlocks (autoplay policy needs a real gesture) — pad
  // moves still fire, so sound works the moment the user takes over.
  useEffect(() => {
    if (!started || introDemoDone || !images || images.length === 0) return;
    const w = window.innerWidth || 1200;
    const h = window.innerHeight || 800;
    const dur = 1800;
    let raf = 0;
    // Slight delay so the default preset applies before the demo paints.
    // The one-shot flag is set when the sweep actually begins (not here), so
    // StrictMode's mount/cleanup/mount in dev still plays it exactly once.
    const startId = setTimeout(() => {
      introDemoDone = true;
      const t0 = performance.now();
      const tick = (t) => {
        const p = Math.min(1, (t - t0) / dur);
        if (p >= 1 || demoCancelledRef.current) return;
        const x = w * (0.15 + 0.7 * p);
        const y = h * 0.5 + Math.sin(p * Math.PI * 3) * h * 0.18;
        handleMove(x, y);
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    }, 400);
    return () => {
      clearTimeout(startId);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [started, images, handleMove]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (rafRef.current != null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);

  const canvasStyle = {
    position: 'absolute',
    inset: 0,
    width: '100%',
    height: '100%',
    pointerEvents: 'none',
    mixBlendMode: blendMode,
  };

  return (
    <div
      ref={containerRef}
      className="canvas-layer"
      onMouseMove={onMouseMove}
      onMouseDown={onMouseDown}
    >
      <canvas
        ref={bakeCanvasRef}
        className="bake-canvas"
        style={{
          ...canvasStyle,
          display: decay <= 0 ? 'block' : 'none',
        }}
      />
      <canvas ref={activeCanvasRef} className="active-canvas" style={canvasStyle} />
    </div>
  );
}
