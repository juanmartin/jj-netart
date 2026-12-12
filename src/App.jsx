import React, { useState, useCallback, useRef, useEffect } from 'react';
import { captureFrame } from './utils/captureFrame';
import { enterFullscreen } from './utils/fullscreen.js';
import NetArtCanvas from './components/NetArtCanvas.jsx';
import BackgroundLayer from './components/BackgroundLayer.jsx';
import ControlPanel from './components/ControlPanel.jsx';
import AssetManagerModal from './components/AssetManagerModal.jsx';
import ShortcutsPanel from './components/ShortcutsPanel.jsx';
import HeaderNav from './components/HeaderNav.jsx';
import StartScreen from './components/StartScreen.jsx';
import DebugOverlay from './components/DebugOverlay.jsx';
import CaptureFlow from './components/CaptureFlow.jsx';
import { canvasToJpeg, enqueueCapture, initKioskToken, startOutbox } from './utils/captureOutbox.js';
import { useAudioSynth } from './hooks/useAudioSynth.js';
import { DEFAULT_FOREGROUND_ASSETS, DEFAULT_BACKGROUND_ASSETS, warmImagePoolStaggered } from './utils/assetLoader.js';
import { SAMPLE_PACK_NAMES } from './utils/sampleLoader.js';
import { loadCustomPresets, saveCustomPresets, getDefaultPresetName, setDefaultPresetName, downloadJson } from './utils/presetStorage.js';
import defaultRepoPreset from './presets/default.json';

const repoPresetModules = import.meta.glob('./presets/*.json', { eager: true, import: 'default' });
const REPO_PRESETS_MAP = Object.fromEntries(
  Object.entries(repoPresetModules).map(([p, m]) => [p.split('/').pop().replace(/\.json$/, ''), m])
);

const BLEND_MODES = ['normal', 'difference', 'multiply', 'screen', 'overlay', 'exclusion', 'luminosity', 'color-dodge'];

const randomStartIndex = (arr) => (arr.length > 1 ? Math.floor(Math.random() * arr.length) : 0);

export default function App() {
  const [foregroundImages, setForegroundImages] = useState(DEFAULT_FOREGROUND_ASSETS);
  const [backgroundImages, setBackgroundImages] = useState(DEFAULT_BACKGROUND_ASSETS);
  const [bgIndex, setBgIndex] = useState(() => randomStartIndex(DEFAULT_BACKGROUND_ASSETS));
  const [blendMode, setBlendMode] = useState('normal');
  const [uiVisible, setUiVisible] = useState(false);
  const [started, setStarted] = useState(false);
  const [assetsOpen, setAssetsOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [captureButtonVisible, setCaptureButtonVisible] = useState(true);
  const [debugVisible, setDebugVisible] = useState(false);
  // Shared mutable counters for the debug overlay (ref writes, no re-renders)
  const statsRef = useRef({ domStamps: 0, bakedTotal: 0, voices: 0, cacheSize: 0 });
  const [bgFilter, setBgFilter] = useState('none');
  const [bgKenburns, setBgKenburns] = useState(true);
  const [bgAutoInterval, setBgAutoInterval] = useState(10);
  const [bgFixed, setBgFixed] = useState(false);
  const [fgChangeOnClick, setFgChangeOnClick] = useState(false);
  const [fgIndex, setFgIndex] = useState(() => randomStartIndex(DEFAULT_FOREGROUND_ASSETS));
  const [bgFadeDuration, setBgFadeDuration] = useState(1.2);
  const [isPortraitView, setIsPortraitView] = useState(() => window.innerWidth < window.innerHeight);
  const [clearKey, setClearKey] = useState(0);
  // SETTINGS — wired to ControlPanel drawer + NetArtCanvas
  const [spacing, setSpacing] = useState(40);
  const [stampSize, setStampSize] = useState(120);
  const [rotation, setRotation] = useState(15);
  const [scaleJitter, setScaleJitter] = useState(0.3);
  const [opacity, setOpacity] = useState(0.9);
  const [decay, setDecay] = useState(0);
  const [maxStamps, setMaxStamps] = useState(180);
  const [presetAutoInterval, setPresetAutoInterval] = useState(1);
  // Default experience cycles repo presets only; customs join the cycle
  // only when the user enables it in the panel. Global, not preset data.
  const [cycleCustomPresets, setCycleCustomPresets] = useState(false);
  const [customPresets, setCustomPresets] = useState({});
  const [defaultPresetName, setDefaultPresetNameState] = useState(null);
  // VISUAL — background
  const [noiseOpacity, setNoiseOpacity] = useState(0.035);
  // SOUND — synth
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [soundWaveform, setSoundWaveform] = useState('sine');
  const [soundVolume, setSoundVolume] = useState(0.08);
  const [soundDuration, setSoundDuration] = useState(0.08);
  const [soundPitchShift, setSoundPitchShift] = useState(0);
  const [delayEnabled, setDelayEnabled] = useState(false);
  const [delayTime, setDelayTime] = useState(0.3);
  const [delayFeedback, setDelayFeedback] = useState(0.35);
  const [delayWet, setDelayWet] = useState(0.4);
  const [randomizeOnBgChange, setRandomizeOnBgChange] = useState(true);
  // SOUND — synth drone + sampler chops run in parallel when both toggled on
  const [synthEnabled, setSynthEnabled] = useState(true);
  const [samplerEnabled, setSamplerEnabled] = useState(true);
  const [samplerPack, setSamplerPack] = useState(SAMPLE_PACK_NAMES[0] || 'CHINO');
  const [samplerVolume, setSamplerVolume] = useState(0.4);
  const [samplerTune, setSamplerTune] = useState(0);
  const [samplerPitchXLo, setSamplerPitchXLo] = useState(-3);
  const [samplerPitchXHi, setSamplerPitchXHi] = useState(3);
  const [samplerCutoff, setSamplerCutoff] = useState(7500);
  const [samplerResonance, setSamplerResonance] = useState(0.8);
  const [samplerAttack, setSamplerAttack] = useState(0.008);
  const [samplerRelease, setSamplerRelease] = useState(0.35);
  const [samplerCooldown, setSamplerCooldown] = useState(450);
  const [samplerVoices, setSamplerVoices] = useState(3);
  const [samplerPlayMode, setSamplerPlayMode] = useState('random');

  const containerRef = useRef(null);
  // Mirror of uiVisible for callbacks that must not close over it, plus the
  // timestamp of the last canvas press that dismissed the chrome.
  const uiVisibleRef = useRef(false);
  uiVisibleRef.current = uiVisible;
  const uiDismissedAtRef = useRef(0);
  const toggleSound = useCallback(() => setSoundEnabled(prev => !prev), []);
  const { playStampSound, initAudio, updatePad, preloadPack } = useAudioSynth({
    waveform: soundWaveform,
    volume: soundVolume,
    duration: soundDuration,
    pitchShift: soundPitchShift,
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
  });

  const handlePadMove = useCallback((x, y) => {
    updatePad(x, y);
  }, [updatePad]);

  // Startup gate: real trusted click on ENTER unlocks audio (autoplay
  // policy), preloads the sampler pack head, then reveals the experience
  // and lets the intro demo run. The same tap asks for fullscreen (last:
  // a fullscreen request consumes the gesture, the audio unlock must come
  // first). No-op on iPhone and where the browser refuses.
  const handleStart = useCallback(() => {
    initAudio();
    preloadPack(samplerPack);
    enterFullscreen();
    setStarted(true);
  }, [initAudio, preloadPack, samplerPack]);

  // Initialize audio on first real interaction. Autoplay policy only
  // accepts trusted gestures — a simulated/dispatched click does NOT count.
  useEffect(() => {
    const handler = () => {
      initAudio();
      window.removeEventListener('click', handler);
      window.removeEventListener('keydown', handler);
      window.removeEventListener('pointerdown', handler);
      window.removeEventListener('touchstart', handler);
      window.removeEventListener('touchend', handler);
    };
    window.addEventListener('click', handler);
    window.addEventListener('keydown', handler);
    window.addEventListener('pointerdown', handler);
    window.addEventListener('touchstart', handler, { passive: true });
    window.addEventListener('touchend', handler, { passive: true });
    return () => {
      window.removeEventListener('click', handler);
      window.removeEventListener('keydown', handler);
      window.removeEventListener('pointerdown', handler);
      window.removeEventListener('touchstart', handler);
      window.removeEventListener('touchend', handler);
    };
  }, [initAudio]);

  const handleStamp = useCallback(() => {
    // pad synth now handles sound on mouse move, not per stamp
  }, []);

  const handleClear = useCallback(() => {
    setClearKey(prev => prev + 1);
  }, []);

  const handleSnapshot = useCallback(async () => {
    // Behind the start gate the screen shows the gate, not the artwork.
    if (!containerRef.current || !started) return;
    try {
      // Draws the artwork exactly as shown (see captureFrame.js). The chrome
      // (controls, capture button, overlays) is simply never drawn.
      const canvas = await captureFrame(containerRef.current);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('PNG encoding failed');
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.download = `netart-captura-${Date.now()}.png`;
      link.href = url;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch (err) {
      console.error('Snapshot failed:', err);
    }
  }, [started]);

  // ─── Capture to email (see docs/capture-email-strategies.md) ───
  // Only on a browser that holds the kiosk token (given once through
  // `#kiosk=<token>` in the address bar). Everywhere else the capture button
  // keeps its plain PNG download, and `s` / CAPTURA always download.
  const [kioskToken, setKioskToken] = useState(initKioskToken);
  // Typing `#kiosk=…` into the address bar of an open page does not reload it.
  useEffect(() => {
    const onHash = () => setKioskToken(initKioskToken());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const [captureShot, setCaptureShot] = useState(null); // { blob, url } | { error } while the form is open
  const captureBusyRef = useRef(false);
  const captureOpenRef = useRef(false);
  captureOpenRef.current = captureShot !== null;

  const handleCapturePress = useCallback(async () => {
    if (!kioskToken) { handleSnapshot(); return; }
    if (!containerRef.current || !started || captureBusyRef.current || captureOpenRef.current) return;
    captureBusyRef.current = true;
    try {
      // The picture is taken now, before the form covers the artwork.
      const canvas = await captureFrame(containerRef.current);
      const blob = await canvasToJpeg(canvas);
      setCaptureShot({ blob, url: URL.createObjectURL(blob) });
    } catch (err) {
      console.error('Capture failed:', err);
      setCaptureShot({ error: true });
    } finally {
      captureBusyRef.current = false;
    }
  }, [kioskToken, started, handleSnapshot]);

  const handleCaptureClose = useCallback(() => {
    setCaptureShot((shot) => {
      if (shot?.url) URL.revokeObjectURL(shot.url);
      return null;
    });
  }, []);

  // Resolves with the capture's id once it is stored on this device.
  const handleCaptureSubmit = useCallback(({ name, email, lang }) => {
    if (!captureShot?.blob) return Promise.reject(new Error('No capture to send'));
    return enqueueCapture({ name, email, lang, blob: captureShot.blob });
  }, [captureShot]);

  // Background uploads of what visitors left, from the first tap on.
  useEffect(() => {
    if (!started || !kioskToken) return undefined;
    return startOutbox({
      token: kioskToken,
      onChange: (counts) => { statsRef.current.outbox = counts; },
    });
  }, [started, kioskToken]);

  const bgIndexRef = useRef(bgIndex);
  const upcomingBgRef = useRef(null); // pre-rolled next index, decoded ahead of mount
  const upcomingBgImgRef = useRef(null); // decode-warmed <img> for that index
  const warmedUrlsRef = useRef(new Set());
  useEffect(() => {
    bgIndexRef.current = bgIndex;
  }, [bgIndex]);

  const rollBgIndex = useCallback((exclude) => {
    if (backgroundImages.length <= 1) return exclude;
    let n;
    do {
      n = Math.floor(Math.random() * backgroundImages.length);
    } while (n === exclude);
    return n;
  }, [backgroundImages.length]);

  // Decode-only warm of a bg URL (never mounted): makes the upcoming switch
  // cheap. Warmed URLs are capped; the browser drops unreferenced bitmaps
  // under pressure anyway, so this is strictly best-effort. Deliberately NOT
  // routed through SHARED_IMAGE_CACHE — that cache is sized for foreground
  // stamps, and 1920x1280 backgrounds would blow its budget.
  const warmBgIndex = useCallback((idx) => {
    const url = backgroundImages[idx];
    if (!url || warmedUrlsRef.current.has(url)) return;
    warmedUrlsRef.current.add(url);
    if (warmedUrlsRef.current.size > 12) {
      warmedUrlsRef.current.delete(warmedUrlsRef.current.values().next().value);
    }
    const img = new Image();
    if ('decoding' in img) img.decoding = 'async';
    img.src = url;
    upcomingBgImgRef.current = img;
  }, [backgroundImages]);

  // Keep a warmed upcoming index ready at all times
  useEffect(() => {
    if (backgroundImages.length <= 1) return;
    let up = upcomingBgRef.current;
    if (up == null || up === bgIndex || up >= backgroundImages.length) {
      up = rollBgIndex(bgIndex);
      upcomingBgRef.current = up;
    }
    warmBgIndex(up);
  }, [backgroundImages, bgIndex, rollBgIndex, warmBgIndex]);

  // Decode-warm the foreground pool once the experience starts (warming
  // before the StartScreen click competes with the first background load).
  // Staggered so a 65-image pool never fires 65 simultaneous decodes on
  // load (mobile jank / OOM); warmImagePoolStaggered returns its cleanup.
  useEffect(() => {
    if (!started) return;
    return warmImagePoolStaggered(foregroundImages, 2, 12);
  }, [started, foregroundImages]);

  // Consume the warmed upcoming index (falls back to a fresh roll)
  const advanceBgIndex = useCallback(() => {
    const cur = bgIndexRef.current;
    let n = upcomingBgRef.current;
    if (n == null || n === cur || n >= backgroundImages.length) {
      n = rollBgIndex(cur);
    }
    upcomingBgRef.current = null; // consumed; the effect above re-rolls + warms
    setBgIndex(n);
  }, [backgroundImages.length, rollBgIndex]);

  const handleSwitchBackground = useCallback(() => {
    if (bgFixed) return;
    advanceBgIndex();
  }, [bgFixed, advanceBgIndex]);

  // Auto-rotate background every bgAutoInterval seconds (0 = off, disabled when fixed)
  useEffect(() => {
    if (bgFixed || bgAutoInterval <= 0 || backgroundImages.length <= 1) return;
    const id = setInterval(handleSwitchBackground, bgAutoInterval * 1000);
    return () => clearInterval(id);
  }, [bgFixed, bgAutoInterval, backgroundImages.length, handleSwitchBackground]);

  // Track viewport orientation for background presentation
  useEffect(() => {
    const onResize = () => setIsPortraitView(window.innerWidth < window.innerHeight);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const handleForegroundClick = useCallback((e) => {
    if (!fgChangeOnClick) return;
    // The press that dismissed the chrome must not also swap the image.
    if (performance.now() - uiDismissedAtRef.current < 500) return;
    // ignore clicks on UI
    if (e.target.closest('.control-panel') || e.target.closest('.settings-drawer') || e.target.closest('.asset-modal-overlay') || e.target.closest('.shortcuts-modal') || e.target.closest('.header-nav') || e.target.closest('.start-screen') || e.target.closest('.capture-fab') || e.target.closest('.capture-flow')) return;
    setFgIndex(prev => {
      if (foregroundImages.length <= 1) return prev;
      let next;
      do {
        next = Math.floor(Math.random() * foregroundImages.length);
      } while (next === prev);
      return next;
    });
  }, [fgChangeOnClick, foregroundImages.length]);

  const handleAddForeground = useCallback((urls) => {
    setForegroundImages(prev => [...prev, ...urls]);
  }, []);

  const handleAddBackground = useCallback((urls) => {
    setBackgroundImages(prev => [...prev, ...urls]);
  }, []);

  const handleToggleUI = useCallback(() => {
    setUiVisible(prev => !prev);
  }, []);

  // Tapping/clicking the artwork hides the chrome again (mobile has no H key).
  const handleCanvasInteract = useCallback(() => {
    if (!uiVisibleRef.current) return;
    uiVisibleRef.current = false;
    uiDismissedAtRef.current = performance.now();
    setUiVisible(false);
  }, []);

  const handleToggleHelp = useCallback(() => {
    setHelpOpen(prev => !prev);
  }, []);

  const handleToggleCaptureButton = useCallback(() => {
    setCaptureButtonVisible(prev => !prev);
  }, []);

  const handleToggleDebug = useCallback(() => {
    setDebugVisible(prev => !prev);
  }, []);

  const handleApplyPreset = useCallback((preset, meta) => {
    if (meta) appliedRef.current = { name: meta.name, source: meta.source, data: preset };
    if (preset.spacing !== undefined) setSpacing(preset.spacing);
    if (preset.stampSize !== undefined) setStampSize(preset.stampSize);
    // legacy: stampsPerMove (density) removed — single stamp per trigger
    if (preset.rotation !== undefined) setRotation(preset.rotation);
    else if (preset.rotationJitter !== undefined) setRotation(preset.rotationJitter);
    if (preset.scaleJitter !== undefined) setScaleJitter(preset.scaleJitter);
    if (preset.opacity !== undefined) setOpacity(preset.opacity);
    if (preset.decay !== undefined) setDecay(preset.decay);
    if (preset.maxStamps !== undefined) setMaxStamps(preset.maxStamps);
    if (preset.bgFilter !== undefined) setBgFilter(preset.bgFilter);
    if (preset.bgKenburns !== undefined) setBgKenburns(preset.bgKenburns);
    if (preset.bgAutoInterval !== undefined) setBgAutoInterval(preset.bgAutoInterval);
    if (preset.bgFixed !== undefined) setBgFixed(preset.bgFixed);
    if (preset.fgChangeOnClick !== undefined) setFgChangeOnClick(preset.fgChangeOnClick);
    if (preset.bgFadeDuration !== undefined) setBgFadeDuration(preset.bgFadeDuration);
    if (preset.noiseOpacity !== undefined) setNoiseOpacity(preset.noiseOpacity);
    if (preset.soundEnabled !== undefined) setSoundEnabled(preset.soundEnabled);
    if (preset.soundWaveform !== undefined) setSoundWaveform(preset.soundWaveform);
    if (preset.soundVolume !== undefined) setSoundVolume(preset.soundVolume);
    if (preset.soundDuration !== undefined) setSoundDuration(preset.soundDuration);
    if (preset.soundPitchShift !== undefined) setSoundPitchShift(preset.soundPitchShift);
    if (preset.delayEnabled !== undefined) setDelayEnabled(preset.delayEnabled);
    if (preset.delayTime !== undefined) setDelayTime(preset.delayTime);
    if (preset.delayFeedback !== undefined) setDelayFeedback(preset.delayFeedback);
    if (preset.delayWet !== undefined) setDelayWet(preset.delayWet);
    if (preset.randomizeOnBgChange !== undefined) setRandomizeOnBgChange(preset.randomizeOnBgChange);
    if (preset.synthEnabled !== undefined) setSynthEnabled(preset.synthEnabled);
    if (preset.samplerEnabled !== undefined) setSamplerEnabled(preset.samplerEnabled);
    // legacy: exclusive engine -> parallel toggles
    else if (preset.soundEngine !== undefined) {
      setSynthEnabled(preset.soundEngine !== 'sampler');
      setSamplerEnabled(preset.soundEngine !== 'synth');
    }
    if (preset.samplerPack !== undefined) setSamplerPack(preset.samplerPack);
    if (preset.samplerVolume !== undefined) setSamplerVolume(preset.samplerVolume);
    if (preset.samplerTune !== undefined) setSamplerTune(preset.samplerTune);
    if (preset.samplerPitchXLo !== undefined) setSamplerPitchXLo(preset.samplerPitchXLo);
    if (preset.samplerPitchXHi !== undefined) setSamplerPitchXHi(preset.samplerPitchXHi);
    // legacy: symmetric span -> lo/hi range
    else if (preset.samplerPitchFromX !== undefined) {
      setSamplerPitchXLo(-preset.samplerPitchFromX / 2);
      setSamplerPitchXHi(preset.samplerPitchFromX / 2);
    }
    if (preset.samplerCutoff !== undefined) setSamplerCutoff(preset.samplerCutoff);
    if (preset.samplerResonance !== undefined) setSamplerResonance(preset.samplerResonance);
    if (preset.samplerAttack !== undefined) setSamplerAttack(preset.samplerAttack);
    if (preset.samplerRelease !== undefined) setSamplerRelease(preset.samplerRelease);
    if (preset.samplerCooldown !== undefined) setSamplerCooldown(preset.samplerCooldown);
    if (preset.samplerVoices !== undefined) setSamplerVoices(preset.samplerVoices);
    if (preset.samplerPlayMode !== undefined) setSamplerPlayMode(preset.samplerPlayMode);
    if (preset.blendMode !== undefined) setBlendMode(preset.blendMode);
    // legacy: mode (collage/follower/scatter) removed — collage only
  }, []);

  const getCurrentPresetData = useCallback(() => ({
    spacing, stampSize, rotation, scaleJitter, opacity, decay, maxStamps,
    bgFilter, bgKenburns, bgAutoInterval, bgFixed, fgChangeOnClick, bgFadeDuration, noiseOpacity,
    soundEnabled, soundWaveform, soundVolume, soundDuration, soundPitchShift,
    delayEnabled, delayTime, delayFeedback, delayWet, randomizeOnBgChange,
    synthEnabled, samplerEnabled, samplerPack, samplerVolume, samplerTune, samplerPitchXLo, samplerPitchXHi,
    samplerCutoff, samplerResonance, samplerAttack, samplerRelease,
    samplerCooldown, samplerVoices, samplerPlayMode,
    blendMode,
  }), [spacing, stampSize, rotation, scaleJitter, opacity, decay, maxStamps, bgFilter, bgKenburns, bgAutoInterval, bgFixed, fgChangeOnClick, bgFadeDuration, noiseOpacity, soundEnabled, soundWaveform, soundVolume, soundDuration, soundPitchShift, delayEnabled, delayTime, delayFeedback, delayWet, randomizeOnBgChange, synthEnabled, samplerEnabled, samplerPack, samplerVolume, samplerTune, samplerPitchXLo, samplerPitchXHi, samplerCutoff, samplerResonance, samplerAttack, samplerRelease, samplerCooldown, samplerVoices, samplerPlayMode, blendMode]);

  const handleSaveCustomPreset = useCallback((name) => {
    if (!name) return;
    const data = getCurrentPresetData();
    const updated = { ...customPresets, [name]: data };
    setCustomPresets(updated);
    saveCustomPresets(updated);
  }, [customPresets, getCurrentPresetData]);

  const handleDeleteCustomPreset = useCallback((name) => {
    const updated = { ...customPresets };
    delete updated[name];
    setCustomPresets(updated);
    saveCustomPresets(updated);
    if (defaultPresetName === name) {
      setDefaultPresetName(null);
      setDefaultPresetNameState(null);
    }
  }, [customPresets, defaultPresetName]);

  const handleSetDefaultPreset = useCallback((name) => {
    setDefaultPresetName(name);
    setDefaultPresetNameState(name);
  }, []);

  const handleExportPreset = useCallback((name) => {
    let data;
    let filename;
    if (name && customPresets[name]) {
      data = customPresets[name];
      filename = name;
    } else if (name) {
      data = getCurrentPresetData();
      filename = name;
    } else {
      data = getCurrentPresetData();
      filename = 'preset';
    }
    downloadJson(data, filename);
  }, [customPresets, getCurrentPresetData]);

  const handleImportPreset = useCallback((file) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const data = JSON.parse(e.target.result);
        // If file contains a single preset object, prompt for name or use filename
        const presetName = file.name.replace(/\.json$/i, '') || 'imported';
        const updated = { ...loadCustomPresets(), [presetName]: data };
        setCustomPresets(updated);
        saveCustomPresets(updated);
        handleApplyPreset(data, { name: presetName, source: 'custom' });
      } catch (err) {
        console.error('Failed to import preset', err);
      }
    };
    reader.readAsText(file);
  }, [handleApplyPreset]);

  // Load custom presets and default on mount — migrate legacy rotationJitter key to rotation,
  // and clamp dangerous values to safe rails (unbounded DOM was hanging the app)
  useEffect(() => {
    const stored = loadCustomPresets();
    let migrated = false;
    Object.keys(stored).forEach((k) => {
      const p = stored[k];
      if (p.rotationJitter !== undefined && p.rotation === undefined) {
        p.rotation = p.rotationJitter;
        delete p.rotationJitter;
        migrated = true;
      }
      if (p.decay > 0 && (p.maxStamps === 0 || p.maxStamps > 250)) {
        p.maxStamps = 250;
        migrated = true;
      }
      if (p.decay > 2500) {
        p.decay = 2500;
        migrated = true;
      }
      if (p.stampSize > 600) {
        p.stampSize = 600;
        migrated = true;
      }
      if (p.opacity !== undefined && (p.opacity <= 0 || p.opacity > 1)) {
        p.opacity = 1;
        migrated = true;
      }
      // engine exclusivity: only fill in presets that declare neither voice.
      // Both true is a supported parallel setup and must not be rewritten.
      // Delay is only used as tiebreak for ambiguous customs; repo presets
      // carry an explicit per-preset choice.
      if (p.synthEnabled === undefined && p.samplerEnabled === undefined) {
        if (p.delayEnabled) {
          p.synthEnabled = true;
          p.samplerEnabled = false;
        } else {
          p.synthEnabled = false;
          p.samplerEnabled = true;
        }
        migrated = true;
      }
      if (p.delayWet !== 0.2 || p.delayFeedback !== 0.15) {
        p.delayWet = 0.2;
        p.delayFeedback = 0.15;
        migrated = true;
      }
    });
    if (migrated) saveCustomPresets(stored);
    setCustomPresets(stored);
    const defName = getDefaultPresetName();
    setDefaultPresetNameState(defName);
    if (defName && stored[defName]) {
      handleApplyPreset(stored[defName], { name: defName, source: 'custom' });
    } else if (defaultRepoPreset) {
      handleApplyPreset(defaultRepoPreset, { name: 'default', source: 'repo' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handlePreviewSound = useCallback(() => {
    playStampSound(Math.floor(Math.random() * 6));
  }, [playStampSound]);

  const randomizeSoundParams = useCallback(() => {
    const waveforms = ['sine', 'square', 'sawtooth', 'triangle'];
    setSoundWaveform(waveforms[Math.floor(Math.random() * waveforms.length)]);
    setSoundVolume(parseFloat((Math.random() * 0.25 + 0.03).toFixed(2)));
    setSoundDuration(parseFloat((Math.random() * 0.35 + 0.05).toFixed(2)));
    setSoundPitchShift(Math.floor(Math.random() * 25) - 12);
    setDelayTime(parseFloat((Math.random() * 1.7 + 0.1).toFixed(2)));
    setDelayFeedback(parseFloat((Math.random() * 1).toFixed(2)));
    setDelayWet(parseFloat((Math.random() * 0.7 + 0.1).toFixed(2)));
  }, []);

  const bgRandomizedRef = useRef(false);
  useEffect(() => {
    if (!bgRandomizedRef.current) {
      bgRandomizedRef.current = true;
      return;
    }
    if (!randomizeOnBgChange) return;
    randomizeSoundParams();
  }, [bgIndex, randomizeOnBgChange, randomizeSoundParams]);

  // Last-applied preset for the LIVE indicator (ref: no extra renders —
  // the apply itself already re-renders). Staleness is derived at render
  // by comparing the snapshot against live settings.
  const appliedRef = useRef({ name: null, source: null, data: null });
  const presetAutoRef = useRef(0);
  useEffect(() => {
    if (presetAutoInterval <= 0) return;
    const getAll = () => (cycleCustomPresets ? { ...REPO_PRESETS_MAP, ...customPresets } : { ...REPO_PRESETS_MAP });
    if (Object.keys(getAll()).length <= 1) return;
    const id = setInterval(() => {
      const all = getAll();
      const names = Object.keys(all);
      if (names.length === 0) return;
      presetAutoRef.current = (presetAutoRef.current + 1) % names.length;
      const cycledName = names[presetAutoRef.current];
      const next = all[cycledName];
      handleApplyPreset(next, { name: cycledName, source: customPresets[cycledName] ? 'custom' : 'repo' });
      // bg follows the preset switch (decision from incoming preset —
      // state still holds the old bgFixed here, so don't use the guard)
      if (!next.bgFixed && backgroundImages.length > 1) {
        advanceBgIndex();
      }
    }, presetAutoInterval * 60 * 1000);
    return () => clearInterval(id);
  }, [presetAutoInterval, cycleCustomPresets, customPresets, handleApplyPreset, backgroundImages.length, advanceBgIndex]);

  // Keyboard shortcuts
  useEffect(() => {
    const handleKey = (e) => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
      // The capture form owns the keyboard while it is open.
      if (captureOpenRef.current) return;

      // Global: Esc closes any overlay
      if (e.key === 'Escape') {
        if (assetsOpen || helpOpen) {
          e.preventDefault();
          setAssetsOpen(false);
          setHelpOpen(false);
          return;
        }
      }

      // '?' always toggles help (even when a modal is open)
      if (e.key === '?' || (e.key === '/' && e.shiftKey)) {
        e.preventDefault();
        setHelpOpen(prev => !prev);
        return;
      }

      // 'o' always toggles capture button (even when modal is open)
      if (e.key.toLowerCase() === 'o') {
        e.preventDefault();
        handleToggleCaptureButton();
        return;
      }

      // 'd' toggles the debug overlay (even when a modal is open)
      if (e.key.toLowerCase() === 'd') {
        e.preventDefault();
        handleToggleDebug();
        return;
      }

      // Don't capture other shortcuts when a modal is open
      if (assetsOpen || helpOpen) return;

      switch (e.key.toLowerCase()) {
        case 'h':
          e.preventDefault();
          handleToggleUI();
          break;
        case 'c':
          e.preventDefault();
          handleClear();
          break;
        case 's':
          e.preventDefault();
          handleSnapshot();
          break;
        case ' ':
          e.preventDefault();
          handleSwitchBackground();
          break;
        case 'r':
          e.preventDefault();
          setBlendMode(BLEND_MODES[Math.floor(Math.random() * BLEND_MODES.length)]);
          break;
        default:
          break;
      }
    };

    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [assetsOpen, helpOpen, handleToggleUI, handleClear, handleSnapshot, handleSwitchBackground, handleToggleCaptureButton, handleToggleDebug]);

  // Global drag-and-drop on the canvas (adds to foreground by default)
  useEffect(() => {
    const handleGlobalDragOver = (e) => {
      e.preventDefault();
    };
    const handleGlobalDrop = (e) => {
      if (assetsOpen) return; // let the modal handle it
      e.preventDefault();
      const files = Array.from(e.dataTransfer.files).filter(f => f.type.startsWith('image/'));
      if (files.length === 0) return;

      const promises = files.map(file => new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = (ev) => resolve(ev.target.result);
        reader.readAsDataURL(file);
      }));

      Promise.all(promises).then(dataUrls => {
        handleAddForeground(dataUrls);
      });
    };

    window.addEventListener('dragover', handleGlobalDragOver);
    window.addEventListener('drop', handleGlobalDrop);
    return () => {
      window.removeEventListener('dragover', handleGlobalDragOver);
      window.removeEventListener('drop', handleGlobalDrop);
    };
  }, [assetsOpen, handleAddForeground]);

  const displayForegroundImages = fgChangeOnClick && foregroundImages.length > 0
    ? [foregroundImages[fgIndex % foregroundImages.length]]
    : foregroundImages;

  return (
    <div className={`app-container${!uiVisible ? ' hide-cursor' : ''}`} ref={containerRef} onClick={handleForegroundClick}>
      <BackgroundLayer
        images={backgroundImages}
        currentIndex={bgIndex}
        filter={bgFilter}
        kenburns={bgKenburns && !bgFixed}
        noiseOpacity={noiseOpacity}
        fadeDuration={bgFadeDuration}
        viewportPortrait={isPortraitView}
      />
      <NetArtCanvas
        key={clearKey}
        images={displayForegroundImages}
        blendMode={blendMode}
        spacing={spacing}
        stampSize={stampSize}
        rotation={rotation}
        scaleJitter={scaleJitter}
        opacity={opacity}
        decay={decay}
        maxStamps={maxStamps}
        onStamp={handleStamp}
        onPadMove={handlePadMove}
        onCanvasInteract={handleCanvasInteract}
        statsRef={statsRef}
        started={started}
        paused={captureShot !== null}
      />
      <HeaderNav uiVisible={uiVisible} />
      <ControlPanel
        blendMode={blendMode}
        onBlendModeChange={setBlendMode}
        soundEnabled={soundEnabled}
        onToggleSound={toggleSound}
        onClear={handleClear}
        onSnapshot={handleSnapshot}
        onToggleUI={handleToggleUI}
        onOpenAssets={() => setAssetsOpen(true)}
        onSwitchBackground={handleSwitchBackground}
        hidden={!uiVisible}
        spacing={spacing}
        onSpacingChange={setSpacing}
        stampSize={stampSize}
        onStampSizeChange={setStampSize}
        rotation={rotation}
        onRotationChange={setRotation}
        scaleJitter={scaleJitter}
        onScaleJitterChange={setScaleJitter}
        opacity={opacity}
        onOpacityChange={setOpacity}
        decay={decay}
        onDecayChange={setDecay}
        maxStamps={maxStamps}
        onMaxStampsChange={setMaxStamps}
        presetAutoInterval={presetAutoInterval}
        onPresetAutoIntervalChange={setPresetAutoInterval}
        cycleCustomPresets={cycleCustomPresets}
        onCycleCustomPresetsChange={setCycleCustomPresets}
        appliedRef={appliedRef}
        getPresetData={getCurrentPresetData}
        onApplyPreset={handleApplyPreset}
        customPresets={customPresets}
        defaultPresetName={defaultPresetName}
        onSaveCustomPreset={handleSaveCustomPreset}
        onDeleteCustomPreset={handleDeleteCustomPreset}
        onSetDefaultPreset={handleSetDefaultPreset}
        onExportPreset={handleExportPreset}
        onImportPreset={handleImportPreset}
        bgFilter={bgFilter}
        onBgFilterChange={setBgFilter}
        bgKenburns={bgKenburns}
        onBgKenburnsChange={setBgKenburns}
        bgAutoInterval={bgAutoInterval}
        onBgAutoIntervalChange={setBgAutoInterval}
        bgFixed={bgFixed}
        onBgFixedChange={setBgFixed}
        fgChangeOnClick={fgChangeOnClick}
        onFgChangeOnClickChange={setFgChangeOnClick}
        bgFadeDuration={bgFadeDuration}
        onBgFadeDurationChange={setBgFadeDuration}
        noiseOpacity={noiseOpacity}
        onNoiseOpacityChange={setNoiseOpacity}
        soundWaveform={soundWaveform}
        onSoundWaveformChange={setSoundWaveform}
        soundVolume={soundVolume}
        onSoundVolumeChange={setSoundVolume}
        soundDuration={soundDuration}
        onSoundDurationChange={setSoundDuration}
        soundPitchShift={soundPitchShift}
        onSoundPitchShiftChange={setSoundPitchShift}
        delayEnabled={delayEnabled}
        onDelayEnabledChange={setDelayEnabled}
        delayTime={delayTime}
        onDelayTimeChange={setDelayTime}
        delayFeedback={delayFeedback}
        onDelayFeedbackChange={setDelayFeedback}
        delayWet={delayWet}
        onDelayWetChange={setDelayWet}
        randomizeOnBgChange={randomizeOnBgChange}
        onRandomizeOnBgChange={setRandomizeOnBgChange}
        onPreviewSound={handlePreviewSound}
        synthEnabled={synthEnabled}
        onSynthEnabledChange={setSynthEnabled}
        samplerEnabled={samplerEnabled}
        onSamplerEnabledChange={setSamplerEnabled}
        samplerPacks={SAMPLE_PACK_NAMES}
        samplerPack={samplerPack}
        onSamplerPackChange={setSamplerPack}
        samplerVolume={samplerVolume}
        onSamplerVolumeChange={setSamplerVolume}
        samplerTune={samplerTune}
        onSamplerTuneChange={setSamplerTune}
        samplerPitchXLo={samplerPitchXLo}
        onSamplerPitchXLoChange={setSamplerPitchXLo}
        samplerPitchXHi={samplerPitchXHi}
        onSamplerPitchXHiChange={setSamplerPitchXHi}
        samplerCutoff={samplerCutoff}
        onSamplerCutoffChange={setSamplerCutoff}
        samplerResonance={samplerResonance}
        onSamplerResonanceChange={setSamplerResonance}
        samplerAttack={samplerAttack}
        onSamplerAttackChange={setSamplerAttack}
        samplerRelease={samplerRelease}
        onSamplerReleaseChange={setSamplerRelease}
        samplerCooldown={samplerCooldown}
        onSamplerCooldownChange={setSamplerCooldown}
        samplerVoices={samplerVoices}
        onSamplerVoicesChange={setSamplerVoices}
        samplerPlayMode={samplerPlayMode}
        onSamplerPlayModeChange={setSamplerPlayMode}
        debugVisible={debugVisible}
        onToggleDebug={handleToggleDebug}
        helpOpen={helpOpen}
        onToggleHelp={handleToggleHelp}
      />
      <AssetManagerModal
        visible={assetsOpen}
        onClose={() => setAssetsOpen(false)}
        foregroundImages={foregroundImages}
        backgroundImages={backgroundImages}
        onAddForeground={handleAddForeground}
        onAddBackground={handleAddBackground}
      />
      <DebugOverlay
        visible={debugVisible}
        statsRef={statsRef}
        bgTotal={backgroundImages.length}
        maxStamps={maxStamps}
      />
      <ShortcutsPanel
        visible={helpOpen}
        onClose={() => setHelpOpen(false)}
      />
      {!started && <StartScreen onStart={handleStart} />}
      {captureButtonVisible && !uiVisible && !captureShot && (
        <button
          className="capture-fab"
          onClick={handleCapturePress}
          aria-label="Captura"
          title="Captura (S) — O to hide"
        >
          <span className="capture-fab-inner" />
        </button>
      )}
      {captureShot && (
        <CaptureFlow shot={captureShot} onClose={handleCaptureClose} onSubmit={handleCaptureSubmit} />
      )}
    </div>
  );
}
