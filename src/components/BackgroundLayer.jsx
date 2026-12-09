import React, { useState, useEffect, useRef } from 'react';

// An image that is no longer the current one stays mounted across a switch
// only while removing it would still be visible. Its share of the picture is
// its own opacity times (1 - opacity) of every layer stacked above it. The
// undisturbed 14 s / 22.4 s rhythm drops a layer supplying <= 1%, so the
// steady state stays at 2 images for every repo preset. Only when the
// interval is shorter than about 0.57 x the fade (slider settings no preset
// uses) does the rhythm itself run with 3.
const KEEP_MIN_SHARE = 0.02;
// Hard cap on mounted images: each one is a decoded ~1920px bitmap.
const MAX_LAYERS = 3;
// Slack after the nominal end of a fade-out before its layer is unmounted.
const RELEASE_SLACK_MS = 150;
// A layer whose release time has come but which is still more opaque than
// this is given RELEASE_RETRY_MS more, at most RELEASE_MAX_RETRIES times
// (35 s, longer than the longest fade the controls allow).
const RELEASE_MAX_OPACITY = 0.01;
const RELEASE_RETRY_MS = 250;
const RELEASE_MAX_RETRIES = 140;

// Layers are `{ i, releaseAt }` in DOM (= stacking) order: `releaseAt` is null
// for the current image and a timestamp for images on their way out.
// Returns the list after a switch to image `to`. `shown` is the last image
// that was actually handed the `active` class.
function nextLayers(layers, { shown, to, fadeDuration, container }) {
  const now = performance.now();
  const hold = Number.isFinite(+fadeDuration) ? +fadeDuration * 1000 + RELEASE_SLACK_MS : 1500;
  // Real opacity of every mounted layer, read before this switch changes
  // anything. A layer with no node yet counts as invisible.
  const opacity = layers.map((l) => {
    const el = container ? container.querySelector(`:scope > .bg-image[data-layer="${l.i}"]`) : null;
    return el ? +getComputedStyle(el).opacity || 0 : 0;
  });
  const shareOf = (k) => {
    let s = opacity[k];
    for (let j = k + 1; j < layers.length; j++) s *= 1 - opacity[j];
    return s;
  };

  let target = null;
  const others = [];
  layers.forEach((l, k) => {
    if (l.i === to) {
      // The requested image is still mounted. It stays where it is only
      // while it is on screen (then it simply fades back in, in place). An
      // invisible leftover is dropped here and re-added on top below: React
      // moves its node, which restarts it at opacity 0, so the crossfade is
      // the same as with a fresh image (new one rising OVER the old one).
      if (l.i === shown || shareOf(k) >= KEEP_MIN_SHARE) target = { i: l.i, releaseAt: null, k };
    } else {
      // Every other image is judged the same way, whatever its role was.
      // One that already was on its way out keeps the release clock it
      // started with; one that was current starts its clock now. An image
      // that never got shown reads opacity 0 and is dropped by the share test.
      others.push({ i: l.i, releaseAt: l.releaseAt ?? now + hold, retries: l.retries, k, share: shareOf(k) });
    }
  });

  // The target takes one slot; the rest go to the images that supply most.
  const kept = others
    .filter((c) => c.share >= KEEP_MIN_SHARE)
    .sort((a, b) => b.share - a.share)
    .slice(0, MAX_LAYERS - 1);
  if (target) kept.push(target);

  // Keep the existing DOM order: a node that React has to move loses its
  // running opacity transition and snaps to its end value.
  kept.sort((a, b) => a.k - b.k);
  // `retries` travels with the layer so the retry budget is per fade-out,
  // not per switch.
  const next = kept.map(({ i, releaseAt, retries }) => (retries ? { i, releaseAt, retries } : { i, releaseAt }));
  if (!target) next.push({ i: to, releaseAt: null });
  return next;
}

export default function BackgroundLayer({ images, currentIndex, filter, kenburns, noiseOpacity = 0.035, fadeDuration = 1.2, viewportPortrait = false }) {
  const n = images.length;
  const safeCurrent = n ? currentIndex % n : 0;
  const containerRef = useRef(null);

  // shownIndex lags behind currentIndex: the incoming image mounts WITHOUT
  // `active` (opacity 0) and only receives it on a later frame, so its
  // opacity transition actually runs 0 -> 1. Mounting it already-active
  // would pop it to opacity 1 instantly = hard cut, no crossfade.
  const [shownIndex, setShownIndex] = useState(safeCurrent);

  // `layers` keeps outgoing images mounted until their fade-out completes.
  // Normally that is ONE outgoing image (2 mounted). A second one is kept
  // only when a switch lands while an earlier outgoing image is still
  // visibly on screen (see KEEP_MIN_SHARE); unmounting it there is a hard cut.
  // The list MUST be updated during RENDER, not in an effect: effects run one
  // render too late, after the outgoing image already unmounted = black
  // flash, then fade-in. This is React's render-phase update pattern
  // (converges immediately, no loop). The test reads the list itself rather
  // than a separate "previous index" state: React can drop a render-phase
  // update when another update to the same state is waiting at lower
  // priority (a release timer followed at once by a key press), and a
  // separate marker would then say "done" for a switch that never happened.
  const [layers, setLayers] = useState(() => [{ i: safeCurrent, releaseAt: null }]);
  const current = layers.find((l) => l.releaseAt == null);
  if (!current || current.i !== safeCurrent) {
    // An image that is not mounted any more must come in without `active`,
    // even if it was the last one shown; the hand-off below gives it back.
    if (shownIndex === safeCurrent && !layers.some((l) => l.i === safeCurrent)) setShownIndex(-1);
    setLayers(nextLayers(layers, { shown: shownIndex, to: safeCurrent, fadeDuration, container: containerRef.current }));
  }

  useEffect(() => {
    if (shownIndex === safeCurrent) return;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => setShownIndex(safeCurrent));
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [safeCurrent, shownIndex]);

  // Release each outgoing layer once its own fade-out has had time to
  // complete. Every layer keeps the clock it started with, so a later switch
  // or a changed fadeDuration never cuts a fade that is still running.
  useEffect(() => {
    let due = Infinity;
    for (const l of layers) if (l.releaseAt != null && l.releaseAt < due) due = l.releaseAt;
    if (due === Infinity) return;
    const id = setTimeout(() => {
      // 16 ms of grace so a timer that fires a hair early still releases its
      // layer.
      const t = performance.now() + 16;
      // The clock only estimates when a fade-out ends: the fade duration can
      // change in the frame right after a switch, before the browser has
      // started the transition. So look before unmounting, and give a layer
      // that is still visibly opaque a little longer instead of cutting it.
      // In the undisturbed rhythm every layer reads 0 here.
      // Not while the page is hidden: the browser can freeze transitions
      // there, the opacity never drops and the timer would re-arm for as long
      // as the page stays hidden. Nobody is watching, so release on the clock.
      const opaque = new Set();
      const box = containerRef.current;
      if (box && !document.hidden) {
        for (const el of box.querySelectorAll(':scope > .bg-image')) {
          if (+getComputedStyle(el).opacity > RELEASE_MAX_OPACITY) opaque.add(+el.dataset.layer);
        }
      }
      // Always a new array, so this effect re-runs and re-arms for whatever
      // is still on its way out.
      setLayers((ls) => {
        const out = [];
        for (const l of ls) {
          if (l.releaseAt == null || l.releaseAt > t) out.push(l);
          else if (opaque.has(l.i) && (l.retries || 0) < RELEASE_MAX_RETRIES) {
            out.push({ i: l.i, releaseAt: t + RELEASE_RETRY_MS, retries: (l.retries || 0) + 1 });
          }
        }
        return out;
      });
    }, Math.max(0, due - performance.now()));
    return () => clearTimeout(id);
  }, [layers]);

  // Outgoing = an image that was really on screen (NOT index-1: bg order is
  // random, so index-1 would unmount the visible image instantly AND decode a
  // random unrelated one for nothing). It keeps its key and its place in the
  // DOM so its opacity transition runs 1 -> 0 beneath the incoming image.
  const mounted = layers.filter((l) => l.i < n);

  return (
    <div ref={containerRef} className={`background-layer${viewportPortrait ? ' portrait' : ''}`}>
      {mounted.map(({ i, releaseAt }) => {
        const src = images[i];
        const active = releaseAt == null && i === shownIndex;
        const style = {};
        // Filter/kenburns stay on the outgoing layer too so it doesn't snap mid-fade
        if (filter && filter !== 'none') style.filter = filter;
        style.transition = `opacity ${fadeDuration}s ease`;
        return (
          <div
            key={src + i}
            data-layer={i}
            className={`bg-image${active ? ' active' : ''}${kenburns ? ' kenburns' : ''}`}
            style={style}
          >
            <img
              src={src}
              alt=""
              draggable={false}
              decoding="async"
              fetchpriority={active ? 'high' : 'auto'}
              onError={(e) => { e.currentTarget.style.opacity = '0'; }}
            />
          </div>
        );
      })}
      {noiseOpacity > 0 && <div className="bg-noise-overlay" style={{ opacity: noiseOpacity }} />}
    </div>
  );
}
