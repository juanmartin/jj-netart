# jj-netart

Interactive net-art canvas — move the cursor (or a finger) to paint with image trails over slowly changing backdrops, with sound that follows the pointer. It is shown as an installation: visitors paint and capture a picture to take home.

## Stack
- Vite 5 + React 18 (plain JSX; no TypeScript, tests or linter)
- Captures are drawn by the app itself (`src/utils/captureFrame.js`), no capture library

## Develop

```bash
npm install
npm run dev      # http://localhost:3000 (also reachable from the LAN)
npm run build    # -> dist/
npm run preview  # serves dist/ on http://localhost:4173
```

The dev server runs under React StrictMode, which runs mount effects twice. One audible side effect: every dev load starts with randomized synth and delay values. To see and hear exactly what visitors get, use `npm run build && npm run preview`.

## How it runs
- It opens on a start screen (a pulsing mark). The first click or tap starts the piece, unlocks audio and asks for fullscreen, both of which browsers only allow after a gesture. Fullscreen works on desktop browsers, Android and iPad; an iPhone cannot show a web page fullscreen.
- It can be installed to the home screen (web app manifest + icons; the icon is the orchid cut-out). Installed on Android it opens truly fullscreen; on iPhone/iPad it opens without browser bars, but the status bar (clock, battery) stays on top of the artwork.
- For an unattended phone or tablet, lock the device to the app: Guided Access on iPhone/iPad (Settings → Accessibility), screen pinning or a kiosk browser on Android. On the installation computer, start Chrome with `--kiosk <url>`.
- A short demo stroke plays once, then the visitor paints.
- Stamps are drawn on two full-screen canvases (one for permanent pixels, one for the live, fading stamps). There are no DOM stamps.
- Backgrounds crossfade on a timer and presets rotate on a timer, so the piece keeps changing when nobody touches it.

## Assets
- Images: drop files into `public/assets/foreground/` or `public/assets/background/`. They are auto-discovered via `import.meta.glob` (no imports to update). Currently 76 foreground and 49 background images.
- Sample packs: each folder directly under `public/assets/samples/` is one pack (folder name = label, e.g. `CHINO`, `SPANISH`) holding `wav`/`mp3`/`ogg`/`aif` files.
- Or drag and drop images at runtime (anywhere → foreground; `ASSETS` modal → choose the pool). Runtime additions last until the page reloads.
- Web-ready format: `.webp`, sRGB, stripped metadata. Foreground max 800px q82 (keep the transparency), background max 1920px q80. No spaces or parens in filenames. HEIC and PDF do not load in browsers; convert first:

```bash
magick IN.heic -auto-orient -profile "/System/Library/ColorSync/Profiles/sRGB Profile.icc" -strip -resize "800x800>" -quality 82 -define webp:method=6 OUT.webp
```

`-profile` converts iPhone Display P3 photos to sRGB before the metadata is stripped, so colours stay as shot (the path is the macOS system profile). Use `"1920x1920>" -quality 80` for backgrounds.

## Controls
- **Pointer:** move to stamp. One stamp per `spacing` pixels of travel. Pressing the artwork hides the controls.
- **Keys:** `h` show/hide the controls (hiding also hides the cursor), `c` clear, `s` capture, `space` next background, `r` random blend mode, `o` show/hide the capture button, `d` debug overlay, `?` help, `Esc` close panels.
- **No on-screen menu button:** `h` is the only way to open the controls, so a touch-only device cannot reach them. The round capture button (bottom centre) is visible whenever the controls are hidden.
- **Bar:** blend mode (click to cycle), `SETTINGS`, `SND ON/OFF`, `BG` (next background), `CLEAR`, `CAPTURA` (capture), `ASSETS`, `HIDE`, `?`.
- **Settings drawer:** Stamp Controls, Transform, Lifetime, Foreground, Visual (background and effects), Sound, Presets, Preset Auto, Debug.
- **Capture** saves a PNG of the artwork exactly as it is on screen (background crop, filter and crossfade included), without the controls. The PNG is saved at CSS-pixel size, so it is softer than a high-density screen when enlarged. Safari and iPhone/iPad browsers have no canvas filter; there the background filter is applied to the capture in JavaScript (`src/utils/cssFilter.js`).
- **Capture to email (installation only):** on a browser that was given the kiosk token (open the site once as `/#kiosk=<token>`), the capture button opens a form instead: the visitor picks English or Chinese, types a name and an email on an on-screen keyboard, and the picture is emailed. It needs `KIOSK_TOKEN`, `OWNER_TOKEN`, `GMAIL_USER` and `GMAIL_APP_PASSWORD` set in Netlify; details in `AGENTS.md`.
- **Blend mode:** stamps do not blend with the background. The mode only changes how live stamps mix with stamps already baked into the canvas, which is visible when `decay` is 0.

## Presets
- A preset is 39 settings: stamps, background, sound, sampler and blend mode.
- Repo presets live in `src/presets/*.json` (file name = preset name) and show up as buttons. `default.json` is applied on load unless a default is set in the browser.
- Six quick built-ins (`dense`, `sparse`, `chaos`, `ghost`, `film`, `trail`) change only the stamp settings.
- Custom presets: tweak `SETTINGS` → enter a name → `SAVE`. Then `APPLY` / `EXPORT` (downloads `name.json`) / `SET DEFAULT` / `DELETE` per preset; `IMPORT` loads a JSON file. They live in the browser (`localStorage`); `EXPORT` one and commit it under `src/presets/` to share it.
- `Auto Preset` (minutes, 0 = off, default 1) cycles the repo presets. `Cycle Customs` lets custom presets join the cycle. Each switch also changes the background, unless the incoming preset has a fixed background.
- The `LIVE` label marks the preset that matches the current settings; any manual tweak turns it into `MANUAL`.
- Safe ranges (hang prevention): `maxStamps ≤ 250`, `decay ≤ 2500ms`, `stampSize ≤ 600px`. Repo presets must respect them; custom presets are clamped when the page loads. `Cap 0` + `decay 0` bakes every stamp straight into the canvas (unlimited).

## Sound
- Two voices play in parallel, each with its own toggle:
  - **Pad synth** follows the pointer: X = pitch, Y = brightness.
  - **Sampler** fires vocal chops from the selected pack while the pointer moves: X = pitch and pan, Y = brightness, with cooldown, polyphony and random or sequential order.
- Both go through one shared delay (toggle, time, feedback, wet).
- `Rnd on BG` randomizes the synth and delay values on every background change.

## Project structure
```
src/main.jsx -> App.jsx                  all app state
src/components/                          NetArtCanvas, BackgroundLayer, ControlPanel, AssetManagerModal,
                                         ShortcutsPanel, StartScreen, DebugOverlay, HeaderNav (renders nothing)
                                         CaptureFlow + ScreenKeyboard (capture-to-email form)
src/hooks/useAudioSynth.js               pad synth + sampler + shared delay
src/utils/                               assetLoader, sampleLoader, presetStorage, captureFrame, cssFilter, fullscreen,
                                         captureOutbox (kiosk token, upload queue)
src/data/pinyinTable.js                  pinyin -> Chinese characters for the form's keyboard (generated)
netlify/functions/, netlify/lib/         capture upload, scheduled sweep, owner endpoint (Netlify Functions + Blobs)
src/presets/*.json                       default, chinos_delay, dragon_chino_delay, dragon_esp,
                                         español_agudo, español_delay_invert, Random_flower_all
src/index.css                            the single stylesheet
public/assets/{foreground,background}/   images
public/assets/samples/<PACK>/            vocal chops
public/*.{png,webmanifest}               app icons, favicon, web app manifest (copied to dist/ by vite.config.js)
```

Engineering notes, performance guardrails and known issues are in `AGENTS.md`.
