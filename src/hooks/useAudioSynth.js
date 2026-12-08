import { useRef, useCallback, useEffect } from 'react';
import { SAMPLE_PACKS } from '../utils/sampleLoader.js';

export function useAudioSynth(config = {}) {
  const {
    waveform = 'sine',
    volume = 0.08,
    duration = 0.08,
    pitchShift = 0,
    delayEnabled = false,
    delayTime = 0.3,
    delayFeedback = 0.35,
    delayWet = 0.4,
    soundEnabled = true,
    // Parallel voices: synth drone and sampler chops can run together
    synthEnabled = true,
    samplerEnabled = true,
    samplerPack = 'CHINO',
    samplerVolume = 0.4,
    samplerTune = 0,
    samplerPitchXLo = -3,
    samplerPitchXHi = 3,
    samplerCutoff = 7500,
    samplerResonance = 0.8,
    samplerAttack = 0.008,
    samplerRelease = 0.35,
    samplerCooldown = 450,
    samplerVoices = 3,
    samplerPlayMode = 'random',
    statsRef = null,
  } = config;

  // Every callback below reads live settings from this ref instead of closing
  // over them, so initAudio/updatePad/triggerChop/playStampSound keep stable
  // identities. Without this, moving one slider re-created every audio callback
  // and cascaded through App and NetArtCanvas.
  const configRef = useRef(null);
  configRef.current = {
    waveform,
    volume,
    duration,
    pitchShift,
    delayEnabled,
    delayTime,
    delayFeedback,
    delayWet,
    soundEnabled,
    synthEnabled,
    samplerEnabled,
    samplerPack,
    samplerVolume,
    samplerTune,
    samplerPitchXLo,
    samplerPitchXHi,
    samplerCutoff,
    samplerResonance,
    samplerAttack,
    samplerRelease,
    samplerCooldown,
    samplerVoices,
    samplerPlayMode,
    statsRef,
  };

  const audioCtxRef = useRef(null);
  // True once the silent-buffer unlock has run inside a real gesture.
  const unlockedRef = useRef(false);
  const delayNodeRef = useRef(null);
  const feedbackGainRef = useRef(null);
  const wetGainRef = useRef(null);
  const dryGainRef = useRef(null);
  const inputGainRef = useRef(null);

  // Pad refs
  const padOscRef = useRef(null);
  const padGainRef = useRef(null);
  const padFilterRef = useRef(null);
  const padTimeoutRef = useRef(null);
  const padActiveRef = useRef(false);
  // Delayed stop/release timers from a previous release or mute. ensurePad
  // cancels them so they cannot kill a pad that is being (re)started.
  const padReleaseInnerRef = useRef(null);
  const stopPadInnerRef = useRef(null);

  // Sampler refs
  const MAX_CACHED_SAMPLES = 25;
  const sampleCacheRef = useRef(new Map()); // url -> AudioBuffer (LRU: re-set on hit)
  const sampleInflightRef = useRef(new Map()); // url -> Promise<AudioBuffer|null>
  const activeVoicesRef = useRef([]); // { source, gain }
  const lastChopRef = useRef(0);
  const seqIndexRef = useRef(0);

  // Report live voice/cache counts for the debug overlay (ref write, no re-render)
  const reportAudioStats = useCallback(() => {
    const stats = configRef.current.statsRef;
    if (!stats) return;
    stats.current.voices = activeVoicesRef.current.length;
    stats.current.cacheSize = sampleCacheRef.current.size;
    const ctx = audioCtxRef.current;
    stats.current.audioState = ctx ? ctx.state : 'none';
  }, []);

  const ensureSampleBuffer = useCallback((url) => {
    const cache = sampleCacheRef.current;
    if (cache.has(url)) {
      // LRU touch: re-insert to mark as most-recently-used
      const buf = cache.get(url);
      cache.delete(url);
      cache.set(url, buf);
      return Promise.resolve(buf);
    }
    const inflight = sampleInflightRef.current;
    if (inflight.has(url)) return inflight.get(url);
    const ctx = audioCtxRef.current;
    if (!ctx) return Promise.resolve(null);
    const p = (async () => {
      try {
        const res = await fetch(url);
        if (!res.ok) return null;
        const arr = await res.arrayBuffer();
        const buf = await ctx.decodeAudioData(arr);
        cache.set(url, buf);
        while (cache.size > MAX_CACHED_SAMPLES) {
          cache.delete(cache.keys().next().value);
        }
        reportAudioStats();
        return buf;
      } catch {
        return null;
      } finally {
        sampleInflightRef.current.delete(url);
      }
    })();
    inflight.set(url, p);
    return p;
  }, []);

  // Preload the head of the active pack once audio is unlocked (keeps first
  // chops snappy, covers sequence mode from the start). The rest decodes
  // on demand into the LRU cache — never the whole pack at once.
  const preloadPack = useCallback((pack) => {
    if (!audioCtxRef.current) return;
    const urls = SAMPLE_PACKS[pack] || [];
    urls.slice(0, 8).forEach((u) => {
      ensureSampleBuffer(u);
    });
  }, []);

  const ensureDelayGraph = useCallback(() => {
    const ctx = audioCtxRef.current;
    if (!ctx) return;
    if (delayNodeRef.current) return;
    const cfg = configRef.current;
    const delay = ctx.createDelay(2.0);
    const feedback = ctx.createGain();
    const wetGain = ctx.createGain();
    const dryGain = ctx.createGain();
    const inputGain = ctx.createGain();

    delay.delayTime.value = cfg.delayTime;
    feedback.gain.value = cfg.delayEnabled ? Math.min(cfg.delayFeedback, 0.99) : 0;
    wetGain.gain.value = cfg.delayEnabled ? cfg.delayWet : 0;
    dryGain.gain.value = cfg.delayEnabled ? 1 - cfg.delayWet : 1;

    // feedback loop
    delay.connect(feedback);
    feedback.connect(delay);
    // wet/dry to destination
    wetGain.connect(ctx.destination);
    dryGain.connect(ctx.destination);
    // input splits to dry and delay
    inputGain.connect(dryGain);
    inputGain.connect(delay);
    delay.connect(wetGain);

    delayNodeRef.current = delay;
    feedbackGainRef.current = feedback;
    wetGainRef.current = wetGain;
    dryGainRef.current = dryGain;
    inputGainRef.current = inputGain;
  }, []);

  const initAudio = useCallback(() => {
    if (!audioCtxRef.current) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        try {
          audioCtxRef.current = new AudioCtx();
          audioCtxRef.current.addEventListener?.('statechange', () => reportAudioStats());
        } catch {
          return;
        }
      }
    }
    const ctx = audioCtxRef.current;
    if (!ctx) return;

    // iOS routes Web Audio through the "ambient" session by default, and the
    // hardware Ring/Silent switch mutes that. Declaring playback keeps sound
    // audible with the switch flipped (iOS 17.4+; a no-op elsewhere).
    try {
      if (navigator.audioSession && navigator.audioSession.type !== 'playback') {
        navigator.audioSession.type = 'playback';
      }
    } catch {}

    // iOS Safari reports 'interrupted' after a lock screen / tab switch;
    // resume both suspended and interrupted contexts.
    if (ctx.state !== 'running') {
      const p = ctx.resume();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }

    // Silent-buffer unlock: on WebKit, resume() alone can leave the context
    // suspended when the gesture didn't register as user activation. Starting
    // a 1-sample buffer inside the gesture flips it to 'running' for good.
    if (!unlockedRef.current) {
      try {
        const buf = ctx.createBuffer(1, 1, ctx.sampleRate || 44100);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        src.start(0);
        src.onended = () => { try { src.disconnect(); } catch {} };
        unlockedRef.current = true;
      } catch {}
    }

    ensureDelayGraph();
    // First unlock with nothing in flight: warm the active pack right away.
    if (sampleCacheRef.current.size === 0 && sampleInflightRef.current.size === 0) {
      preloadPack(configRef.current.samplerPack);
    }
    reportAudioStats();
  }, [ensureDelayGraph, preloadPack, reportAudioStats]);

  // Mobile WebKit suspends / interrupts the context on lock, tab switch and
  // some audio-route changes — and a resume attempted outside a gesture fails
  // silently. Retry on every user gesture until it sticks, and again whenever
  // the page returns to the foreground, so sound recovers without a reload.
  useEffect(() => {
    const retryResume = () => {
      const ctx = audioCtxRef.current;
      if (!ctx || ctx.state === 'running') return;
      const p = ctx.resume();
      if (p && typeof p.catch === 'function') p.catch(() => {});
      reportAudioStats();
    };
    const onForeground = () => {
      if (document.visibilityState === 'hidden') return;
      retryResume();
    };
    window.addEventListener('pointerdown', retryResume, true);
    window.addEventListener('touchend', retryResume, true);
    window.addEventListener('keydown', retryResume, true);
    window.addEventListener('pageshow', onForeground);
    window.addEventListener('focus', onForeground);
    document.addEventListener('visibilitychange', onForeground);
    return () => {
      window.removeEventListener('pointerdown', retryResume, true);
      window.removeEventListener('touchend', retryResume, true);
      window.removeEventListener('keydown', retryResume, true);
      window.removeEventListener('pageshow', onForeground);
      window.removeEventListener('focus', onForeground);
      document.removeEventListener('visibilitychange', onForeground);
    };
  }, [reportAudioStats]);

  // Keep persistent delay graph in sync when params change
  useEffect(() => {
    const ctx = audioCtxRef.current;
    if (!ctx || !delayNodeRef.current) return;
    const t = ctx.currentTime;
    delayNodeRef.current.delayTime.setValueAtTime(delayTime, t);
    feedbackGainRef.current.gain.setValueAtTime(delayEnabled ? Math.min(delayFeedback, 0.99) : 0, t);
    wetGainRef.current.gain.setValueAtTime(delayEnabled ? delayWet : 0, t);
    dryGainRef.current.gain.setValueAtTime(delayEnabled ? 1 - delayWet : 1, t);
  }, [delayTime, delayFeedback, delayWet, delayEnabled]);

  useEffect(() => {
    preloadPack(samplerPack);
  }, [samplerPack, preloadPack]);

  const pickSampleUrl = useCallback(() => {
    const cfg = configRef.current;
    const urls = SAMPLE_PACKS[cfg.samplerPack] || [];
    if (urls.length === 0) return null;
    if (cfg.samplerPlayMode === 'sequence') {
      const u = urls[seqIndexRef.current % urls.length];
      seqIndexRef.current = (seqIndexRef.current + 1) % urls.length;
      return u;
    }
    return urls[Math.floor(Math.random() * urls.length)];
  }, []);

  const stopAllVoices = useCallback(() => {
    const voices = activeVoicesRef.current.splice(0);
    voices.forEach(({ source, gain }) => {
      try { source.stop(); } catch {}
      try { source.disconnect(); } catch {}
      try { gain.disconnect(); } catch {}
    });
    reportAudioStats();
  }, []);

  const triggerChop = useCallback(async (x, y, bypassCooldown = false) => {
    const cfg = configRef.current;
    if (!cfg.soundEnabled) return;
    const now = performance.now();
    if (!bypassCooldown && now - lastChopRef.current < cfg.samplerCooldown) return;
    lastChopRef.current = now;
    try {
      initAudio();
      const ctx = audioCtxRef.current;
      if (!ctx) return;
      ensureDelayGraph();
      const url = pickSampleUrl();
      if (!url) return;
      const buf = await ensureSampleBuffer(url);
      // Decoding is async: the user may have muted sound or disabled the
      // sampler while it was in flight. Re-read live settings before playing.
      const liveCfg = configRef.current;
      if (!buf || !liveCfg.soundEnabled || !liveCfg.samplerEnabled) return;
      // Voice choke: stop oldest when at max polyphony
      while (activeVoicesRef.current.length >= Math.max(1, liveCfg.samplerVoices)) {
        const old = activeVoicesRef.current.shift();
        if (!old) break;
        try { old.source.stop(); } catch {}
        try { old.source.disconnect(); } catch {}
        try { old.gain.disconnect(); } catch {}
      }
      const w = window.innerWidth || 1200;
      const h = window.innerHeight || 800;
      const normX = Math.max(0, Math.min(1, x / w));
      const normY = Math.max(0, Math.min(1, y / h));
      // X -> pitch (left edge = tune+lo, right edge = tune+hi; lo>hi reverses),
      // Y -> brightness
      const semi = liveCfg.samplerTune + (liveCfg.samplerPitchXLo + normX * (liveCfg.samplerPitchXHi - liveCfg.samplerPitchXLo));
      const rate = Math.max(0.25, Math.min(4, Math.pow(2, semi / 12)));
      const cutoffEff = Math.max(120, Math.min(16000,
        500 + (1 - normY) * Math.max(100, liveCfg.samplerCutoff - 500)));
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.playbackRate.value = rate;
      const filt = ctx.createBiquadFilter();
      filt.type = 'lowpass';
      filt.frequency.value = cutoffEff;
      filt.Q.value = liveCfg.samplerResonance;
      const g = ctx.createGain();
      const t = ctx.currentTime;
      const dur = buf.duration / rate;
      const atk = Math.max(0.003, Math.min(0.5, liveCfg.samplerAttack));
      const rel = Math.max(0.05, Math.min(1.5, liveCfg.samplerRelease));
      const peak = Math.max(0.001, liveCfg.samplerVolume);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(peak, t + Math.min(atk, dur * 0.5));
      const relStart = Math.max(t + atk, t + dur - rel);
      g.gain.setValueAtTime(peak, relStart);
      g.gain.linearRampToValueAtTime(0.0001, t + dur + 0.05);
      let pan = null;
      try {
        pan = ctx.createStereoPanner();
        pan.pan.value = Math.max(-0.8, Math.min(0.8, (normX - 0.5) * 1.2));
      } catch {}
      src.connect(filt);
      filt.connect(g);
      const dest = inputGainRef.current || ctx.destination;
      if (pan) { g.connect(pan); pan.connect(dest); }
      else { g.connect(dest); }
      const voice = { source: src, gain: g };
      activeVoicesRef.current.push(voice);
      reportAudioStats();
      src.onended = () => {
        try { src.disconnect(); } catch {}
        try { filt.disconnect(); } catch {}
        try { g.disconnect(); } catch {}
        try { pan && pan.disconnect(); } catch {}
        const i = activeVoicesRef.current.indexOf(voice);
        if (i >= 0) activeVoicesRef.current.splice(i, 1);
        reportAudioStats();
      };
      // Play the whole buffer. start()'s third argument counts BUFFER seconds, not
      // output seconds: passing `dur` there cut every chop short when rate > 1.
      src.start(t);
    } catch {
      // Audio playback quiet fallback
    }
  }, []);

  const playStampSound = useCallback((index = 0) => {
    const cfg = configRef.current;
    if (!cfg.soundEnabled) return;
    if (cfg.samplerEnabled) {
      // Preview: one chop from screen center, ignoring the cooldown
      triggerChop((window.innerWidth || 1200) / 2, (window.innerHeight || 800) / 2, true);
    }
    if (!cfg.synthEnabled) return;
    try {
      initAudio();
      const ctx = audioCtxRef.current;
      if (!ctx) return;

      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      const frequencies = [220, 277.18, 329.63, 440, 554.37, 659.25];
      const baseFreq = frequencies[index % frequencies.length] || 300;
      const freq = baseFreq * Math.pow(2, cfg.pitchShift / 12);

      osc.type = cfg.waveform;
      osc.frequency.setValueAtTime(freq, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(freq * 0.5, ctx.currentTime + cfg.duration);

      gain.gain.setValueAtTime(cfg.volume, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + cfg.duration);

      osc.connect(gain);

      ensureDelayGraph();
      if (inputGainRef.current) {
        gain.connect(inputGainRef.current);
      } else {
        gain.connect(ctx.destination);
      }

      osc.onended = () => {
        try { osc.disconnect(); } catch {}
        try { gain.disconnect(); } catch {}
      };
      osc.start();
      osc.stop(ctx.currentTime + cfg.duration);
    } catch (err) {
      // Audio playback quiet fallback
    }
  }, []);

  const ensurePad = useCallback(() => {
    const cfg = configRef.current;
    if (!cfg.soundEnabled) return null;
    const ctx = audioCtxRef.current;
    if (!ctx) return null;
    // A release/stop timer left over from the previous release or a mute must
    // not tear down the pad we are starting (or resuming) right now.
    if (padReleaseInnerRef.current) {
      clearTimeout(padReleaseInnerRef.current);
      padReleaseInnerRef.current = null;
    }
    if (stopPadInnerRef.current) {
      clearTimeout(stopPadInnerRef.current);
      stopPadInnerRef.current = null;
    }
    if (padOscRef.current && padActiveRef.current) return { osc: padOscRef.current, gain: padGainRef.current, filter: padFilterRef.current };
    // create pad chain: osc -> filter -> gain -> inputGain/destination
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();
    filter.type = 'lowpass';
    filter.frequency.value = 1200;
    filter.Q.value = 1;
    osc.type = cfg.waveform;
    // start with low gain for attack
    gain.gain.value = 0;
    osc.connect(filter);
    filter.connect(gain);
    ensureDelayGraph();
    if (inputGainRef.current) {
      gain.connect(inputGainRef.current);
    } else {
      gain.connect(ctx.destination);
    }
    osc.start();
    padOscRef.current = osc;
    padGainRef.current = gain;
    padFilterRef.current = filter;
    padActiveRef.current = true;
    // attack
    gain.gain.cancelScheduledValues(ctx.currentTime);
    gain.gain.setValueAtTime(gain.gain.value, ctx.currentTime);
    gain.gain.linearRampToValueAtTime(Math.min(cfg.volume * 1.2, 0.3), ctx.currentTime + 0.15);
    return { osc, gain, filter };
  }, []);

  const pendingPadRef = useRef(null);
  const padRafRef = useRef(null);

  const doPadUpdate = useCallback((x, y) => {
    const cfg = configRef.current;
    const ctx = audioCtxRef.current;
    const pad = ensurePad();
    if (!ctx || !pad) return;
    const { osc, gain, filter } = pad;
    const t = ctx.currentTime;
    const w = window.innerWidth || 1200;
    const h = window.innerHeight || 800;
    const normX = Math.max(0, Math.min(1, x / w));
    const normY = Math.max(0, Math.min(1, y / h));
    const baseFreq = 110 + normX * 500;
    const freq = baseFreq * Math.pow(2, cfg.pitchShift / 12);
    osc.frequency.setTargetAtTime(freq, t, 0.03);
    const cutoff = 400 + (1 - normY) * 3000;
    filter.frequency.setTargetAtTime(cutoff, t, 0.04);
    gain.gain.setTargetAtTime(Math.min(cfg.volume * 1.1, 0.28), t, 0.02);
  }, []);

  const updatePad = useCallback((x, y) => {
    const cfg = configRef.current;
    if (!cfg.soundEnabled) return;
    initAudio();
    if (!audioCtxRef.current) return;
    if (cfg.samplerEnabled) {
      // Sampler: discrete vocal chops throttled by the cooldown, not a drone
      triggerChop(x, y);
    }
    if (!cfg.synthEnabled) return;
    // throttle via rAF
    pendingPadRef.current = { x, y };
    if (padRafRef.current) return;
    padRafRef.current = requestAnimationFrame(() => {
      padRafRef.current = null;
      const p = pendingPadRef.current;
      if (!p) return;
      doPadUpdate(p.x, p.y);
      // reset release timeout
      if (padTimeoutRef.current) clearTimeout(padTimeoutRef.current);
      padTimeoutRef.current = setTimeout(() => {
        const ctx = audioCtxRef.current;
        if (!ctx || !padGainRef.current || !padOscRef.current) return;
        const ct = ctx.currentTime;
        try {
          padGainRef.current.gain.cancelScheduledValues(ct);
          padGainRef.current.gain.setValueAtTime(padGainRef.current.gain.value, ct);
          padGainRef.current.gain.linearRampToValueAtTime(0.001, ct + 0.6);
          if (padReleaseInnerRef.current) clearTimeout(padReleaseInnerRef.current);
          padReleaseInnerRef.current = setTimeout(() => {
            padReleaseInnerRef.current = null;
            try { padOscRef.current && padOscRef.current.stop(); } catch {}
            padOscRef.current && padOscRef.current.disconnect();
            padGainRef.current && padGainRef.current.disconnect();
            padFilterRef.current && padFilterRef.current.disconnect();
            padOscRef.current = null;
            padGainRef.current = null;
            padFilterRef.current = null;
            padActiveRef.current = false;
          }, 700);
        } catch {}
      }, 350);
    });
  }, []);

  const stopPad = useCallback(() => {
    if (padTimeoutRef.current) clearTimeout(padTimeoutRef.current);
    if (padReleaseInnerRef.current) {
      clearTimeout(padReleaseInnerRef.current);
      padReleaseInnerRef.current = null;
    }
    if (stopPadInnerRef.current) {
      clearTimeout(stopPadInnerRef.current);
      stopPadInnerRef.current = null;
    }
    const ctx = audioCtxRef.current;
    if (!ctx || !padGainRef.current || !padOscRef.current) return;
    try {
      const t = ctx.currentTime;
      padGainRef.current.gain.cancelScheduledValues(t);
      padGainRef.current.gain.setValueAtTime(padGainRef.current.gain.value, t);
      padGainRef.current.gain.linearRampToValueAtTime(0.001, t + 0.4);
      stopPadInnerRef.current = setTimeout(() => {
        stopPadInnerRef.current = null;
        try { padOscRef.current && padOscRef.current.stop(); } catch {}
        padOscRef.current && padOscRef.current.disconnect();
        padGainRef.current && padGainRef.current.disconnect();
        padFilterRef.current && padFilterRef.current.disconnect();
        padOscRef.current = null;
        padGainRef.current = null;
        padFilterRef.current = null;
        padActiveRef.current = false;
      }, 500);
    } catch {}
  }, []);

  useEffect(() => {
    if (!soundEnabled || !synthEnabled) stopPad();
    if (!soundEnabled || !samplerEnabled) stopAllVoices();
  }, [soundEnabled, synthEnabled, samplerEnabled, stopPad, stopAllVoices]);

  useEffect(() => {
    return () => {
      if (padTimeoutRef.current) clearTimeout(padTimeoutRef.current);
      if (padReleaseInnerRef.current) clearTimeout(padReleaseInnerRef.current);
      if (stopPadInnerRef.current) clearTimeout(stopPadInnerRef.current);
      if (padRafRef.current) cancelAnimationFrame(padRafRef.current);
      try { padOscRef.current && padOscRef.current.stop(); } catch {}
      padOscRef.current && padOscRef.current.disconnect();
      padGainRef.current && padGainRef.current.disconnect();
      padFilterRef.current && padFilterRef.current.disconnect();
    };
  }, []);

  return { playStampSound, initAudio, updatePad, stopPad, triggerChop, preloadPack };
}
