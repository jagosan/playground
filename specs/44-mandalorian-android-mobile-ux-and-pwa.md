# Spec 44: Frontier Hunter (Mandalorian) — Android Mobile UX, Virtual Dual-Sticks & Fullscreen PWA

- **ID:** `SPEC-PLAY-044` / `TASK-PLAY-091`
- **Project:** Playground (`games/mandalorian`)
- **Preceding Specs:** Spec 40, Spec 41, Spec 42, Spec 43 (IP-clean upstream) · Reference Pattern: Lunar Frontier Specs 33 & 34
- **Recommended Engine:** `jagular` (with parallel `tigger` fan-out for independent modules)

---

## 1. Executive Summary & Problem Statement

`games/mandalorian` (`Frontier Bounty: Dustport`) is playable in desktop browsers on port `5175`, and `HunterTouchControls.ts` (Spec 41 Phase 3) provides a minimal left move stick plus a right-side differential drag look zone with `[🚀 JET]` and `[🎥 VIEW]`. However, playing on an Android phone (e.g., Pixel 9 over Tailscale) currently suffers from five friction points that were already solved in `games/lunar-frontier` (Specs 33 & 34):

1. **Differential Drag Look vs. Symmetrical Virtual Dual-Sticks:** Swiping on the right half requires repetitive thumb-lifting to turn 180°/360°. Mobile 3D action games need a **floating dynamic right virtual stick** with continuous angular velocity, deadzone, radial clamp, and instant zeroing on release.
2. **Missing Combat & Utility Touch Buttons:** Spec 42 added Blaster Fire (`fire`), Micro-Missile Salvo (`birds`), and Quest Interact (`interact`), plus Sprint (`Shift`), but `HunterTouchControls.ts` only mounts `[🚀 JET]` and `[🎥 VIEW]`. Mobile players need ergonomic, pointer-claimed touch buttons for all combat, traversal, and HUD actions (`[🔥 FIRE]`, `[✨ BIRDS]`, `[🚀 JET]`, `[⚡ SPRINT]`, `[🤝 USE]`, `[🎥 VIEW]`, `[👁️ UI]`).
3. **No PWA Installability or Fullscreen Immersion:** `games/mandalorian` has no `public/manifest.webmanifest`, no `public/sw.js` Service Worker, no app icons, and no first-tap Audio + Fullscreen unlock banner (`#frontier-audio-unlock`). Android Chrome cannot install it as a fullscreen web app.
4. **Mobile GPU Thermal Throttling & Safe-Area Clipping:** `main.ts` passes `adaptToDeviceRatio = true` without a DPR cap, causing 3x DPR phones to render ~10M+ pixels per frame. Fixed HUD panels also lack `env(safe-area-inset-*)` padding and landscape compact breakpoints.
5. **No Tactile Haptics:** Android `navigator.vibrate` feedback for blaster shots, jetpack ignition, missile salvos, and UI taps is missing.

**IP Hygiene Invariant (Spec 43):** All tracked upstream files, manifest names, service worker caches, and icons MUST use generic Frontier Hunter naming (`Frontier Bounty: Dustport`, `Hunter*`, `frontier-*`) with zero trademarked IP.

---

## 2. Architectural Contracts & System Specifications

### 2.1 Symmetrical Floating Virtual Dual-Sticks (`HunterTouchControls.ts` + `HunterInputArbiter.ts`)

Upgrade `HunterTouchControls.ts` so both halves of the screen operate as symmetrical floating virtual sticks:

1. **Left Move Stick (Existing + Refined):**
   - Active zone: left half (`x < width / 2`), excluding any mounted UI controls.
   - Dynamic origin anchored on `pointerdown`/`touchstart`, radial deadzone (`TOUCH_MOVE_DEADZONE = 0.12`), max radius `STICK_MAX_RADIUS_PX = 64` (or `54` configurable), outputting camera-relative `{ forward, strafe }`.
2. **Right Look Stick (New — Replaces Differential Drag):**
   - Active zone: right half (`x >= width / 2`), **strictly after** `hitTestActionButtons` claims any action/utility button hit (with `BUTTON_CLAIM_SLOP_PX = 6`).
   - Dynamic origin anchored on `pointerdown`/`touchstart`: `(originX, originY)`.
   - Inner deadzone: `LOOK_DEADZONE_PX = 8`.
   - Outer radial clamp: `LOOK_MAX_RADIUS_PX = 54`.
   - **Continuous Angular Velocity Law:**
     For deflection $\vec{d} = (x - \text{originX}, y - \text{originY})$ and $r = \|\vec{d}\|$:
     - If $r \le R_\text{dead}$: $\omega_\text{yaw} = 0$, $\omega_\text{pitch} = 0$.
     - If $r > R_\text{dead}$:
       $$r_\text{norm} = \text{clamp}\left(\frac{\min(r, R_\text{max}) - R_\text{dead}}{R_\text{max} - R_\text{dead}}, 0, 1\right), \quad \hat{u} = \frac{\vec{d}}{r}$$
       $$\omega_\text{yaw} = \hat{u}_x \cdot r_\text{norm} \cdot \Omega_\text{max,yaw} \quad (\Omega_\text{max,yaw} = 2.4\,\text{rad/s})$$
       $$\omega_\text{pitch} = -\hat{u}_y \cdot r_\text{norm} \cdot \Omega_\text{max,pitch} \quad (\Omega_\text{max,pitch} = 1.8\,\text{rad/s})$$
   - **Immediate Zeroing & Spring Return on Release:**
     - On `pointerup` / `pointercancel`: $\omega_\text{yaw} = 0, \omega_\text{pitch} = 0$ immediately (no residual coast/drift).
     - Visual nub (`.frontier-touch-look-base`, `.frontier-touch-look-nub`) returns to center via damped spring ($k = 260, c = 20$) without re-claiming `'touch'` in `HunterInputArbiter` (passive afterglow rule preserved).
   - **Integration in `HunterApp.ts`:** Each frame, `HunterApp` integrates `lookVelocity` over `dt` into camera orbit yaw/pitch alongside mouse/gamepad look deltas.
   - **Touch Listener Discipline:** All overlay touch/pointer surfaces set `touch-action: none` and register touch listeners with `{ passive: false }` calling `preventDefault()` so Android Chrome never triggers pinch-zoom, pull-to-refresh, or back-swipe.

### 2.2 Complete Mobile Action & Utility Cluster (`HunterTouchControls.ts` + `HunterHUD.ts`)

Expose all gameplay actions on touchscreens with $\ge 48\text{px} \times 48\text{px}$ hit targets (`52px–58px` discs, `12px` gaps) in thumb-reachable bottom-right and top-right clusters:

| Button ID | Label / Icon | Behavior | Callback / App Action |
| :--- | :--- | :--- | :--- |
| `#btn-touch-fire` | `🔥` `FIRE` | Tap or hold | `app.fire()` (respects blaster cooldown) |
| `#btn-touch-jet` | `🚀` `JET` | Hold | `onJetpackHold(true/false)` |
| `#btn-touch-birds` | `✨` `BIRDS` | Tap | `app.birds()` (shows cooldown fill) |
| `#btn-touch-sprint` | `⚡` `RUN` | Toggle | Toggles touch sprint latch (`sprintHeld`) |
| `#btn-touch-interact` | `🤝` `USE` | Tap (visible when prompt active) | `app.interact()` |
| `#btn-touch-cam` | `🎥` `VIEW` | Tap | `app.cycleCameraPreset()` |
| `#btn-touch-ui` | `👁️` `UI` | Tap | `app.toggleHud()` (keeps touch controls active) |

- Every button rectangle is registered in `hitTestActionButtons` priority order so a thumb landing on any button **never** leaks into the right look stick.

### 2.3 Responsive Safe-Area HUD, DPR Clamping & Audio/Fullscreen Gate

1. **DPR Clamping (`main.ts` / `HunterApp.ts`):**
   - Clamp Babylon `engine.setHardwareScalingLevel(1 / Math.min(window.devicePixelRatio || 1, 1.5))` when running on mobile/touch (`isTouchDevice() || touchModeRequested()`) and re-apply on `resize` so high-DPI Android phones maintain smooth 60 FPS without thermal throttling.
2. **Safe-Area Insets & Compact Landscape CSS (`hunter-hud.css`):**
   - Anchor all corner/edge HUD panels (`.hunter-landmarks`, `.hunter-jetpack-panel`, `.hunter-combat-panel`, `.hunter-objective-panel`, `#frontier-touch-controls`) using `max(<baseline>, env(safe-area-inset-top|right|bottom|left))`.
   - Add `@media (max-height: 520px), (pointer: coarse)` compact rules reducing panel padding/font-size so the central 3D viewport stays clear on 6" phones.
   - Add a subtle portrait-orientation banner (`.hunter-portrait-hint`) shown only when `window.innerHeight > window.innerWidth` on touch devices (`"Rotate device to landscape for best play"`).
3. **First-Tap Audio & Fullscreen Unlock (`HunterApp.ts` + `index.html`):**
   - On touch devices, show a non-intrusive `#frontier-audio-unlock` tap pill (`"🔊 Tap to Enable Audio & Fullscreen"`).
   - First tap resumes `HunterAudioSystem` Web Audio context, requests `document.documentElement.requestFullscreen?.()` (caught silently if unsupported), and hides the pill.

### 2.4 Tactile Haptics (`src/audio/HunterHaptics.ts`)

- Create `HunterHaptics.ts` (duck-typed `navigator.vibrate`, 100% no-op in `NullEngine` Node tests and iOS Safari):
  - `uiTap()`: `15` ms (`[🎥 VIEW]`, `[👁️ UI]`, `[⚡ RUN]`, `[🤝 USE]`).
  - `blasterFire()`: `18` ms.
  - `birdsSalvo()`: `[15, 25, 15, 25, 30]` ms.
  - `jetpackIgnite()`: `[15, 30, 20]` ms (on rising edge).
  - `hitImpact()`: `40` ms (throttled `>= 200` ms).
- Toggle persisted in `localStorage['FH_HAPTICS']` (defaults to enabled).

### 2.5 Fullscreen PWA & Tailscale HTTPS Origin (`public/` + `vite.config.ts`)

1. **`games/mandalorian/public/manifest.webmanifest`:**
   - `"name": "Frontier Bounty: Dustport"`, `"short_name": "Dustport"`, `"id": "frontier-dustport"`.
   - `"start_url": "./?pwa=1"`, `"scope": "./"`.
   - `"display": "fullscreen"`, `"display_override": ["fullscreen", "standalone"]`, `"orientation": "landscape"`.
   - `"theme_color": "#0f172a"`, `"background_color": "#000000"`.
   - `"icons"`: `./icons/icon-192.png` (`192x192`), `./icons/icon-512.png` (`512x512`, `purpose: "any maskable"`).
2. **`games/mandalorian/public/icons/`:**
   - Generate crisp, IP-clean geometric Titanium-crest PNGs (`icon-192.png`, `icon-512.png`, `apple-touch-icon.png` 180x180).
3. **`games/mandalorian/public/sw.js`:**
   - Cache name `fh-pwa-v1`.
   - `install`: pre-cache `./`, `./index.html`, `./manifest.webmanifest`, icons via `Promise.allSettled` + `skipWaiting()`.
   - `activate`: purge old `fh-pwa-*` caches + `clients.claim()`.
   - `fetch`: network-first with cache fallback for same-origin `GET` requests.
4. **`vite.config.ts`, `index.html`, `main.ts`:**
   - Add `publicDir: resolve(PACKAGE_ROOT, 'public')` to `vite.config.ts` so `public/*` is served at root in dev and copied into `dist/`.
   - Link `<link rel="manifest" href="./manifest.webmanifest" />`, `<link rel="apple-touch-icon" href="./icons/apple-touch-icon.png" />`, and `<meta name="theme-color" content="#0f172a" />` in `src/client/index.html`.
   - Register `./sw.js` in `src/client/main.ts` (guarded for headless Node).
5. **Tailscale HTTPS Origin:**
   - Expose port `5175` over Tailscale Serve on a dedicated HTTPS port (e.g. `tailscale serve --bg --https=5175 5175`) so it coexists with Lunar Frontier (`:443 -> 5174`) and satisfies Android Chrome's Secure Origin requirement for PWA installation.

---

## 3. Phased Implementation Plan

### Phase 1: Floating Dynamic Right Virtual Stick & Touch Action Cluster (`HunterTouchControls.ts`, `HunterInputArbiter.ts`)
- Upgrade `HunterTouchControls.ts` from differential drag deltas to a floating dynamic right virtual stick (`LOOK_DEADZONE_PX = 8`, `LOOK_MAX_RADIUS_PX = 54`, `2.4 rad/s` yaw, `1.8 rad/s` pitch, instant zero on release, damped spring nub visual).
- Add touch buttons for `[🔥 FIRE]`, `[✨ BIRDS]`, `[⚡ RUN]` (sprint toggle), `[🤝 USE]` (interact), `[🚀 JET]`, `[🎥 VIEW]`, and `[👁️ UI]` with button-first hit-test priority.
- Wire `lookVelocity` + new action callbacks into `HunterInputArbiter.ts` and `HunterApp.ts`.

### Phase 2: Tactile Haptics, DPR Clamping & Safe-Area Responsive HUD (`HunterHaptics.ts`, `hunter-hud.css`, `HunterApp.ts`, `main.ts`)
- Implement `src/audio/HunterHaptics.ts` and wire haptics into `HunterApp.ts` (fire, birds, jetpack ignition, UI taps, hit impact).
- Add `1.5x` DPR clamping in `main.ts` / `HunterApp.ts` on touch devices.
- Update `hunter-hud.css` with `env(safe-area-inset-*)`, compact landscape `@media` rules, portrait hint, `.frontier-touch-look-base`/`.frontier-touch-look-nub` styles, and `#frontier-audio-unlock` tap pill (audio resume + `requestFullscreen`).

### Phase 3: Fullscreen PWA Manifest, Service Worker & Icons (`public/`, `vite.config.ts`, `index.html`, `main.ts`)
- Create `public/manifest.webmanifest`, `public/sw.js`, and IP-clean geometric PNG icons (`icon-192.png`, `icon-512.png`, `apple-touch-icon.png`).
- Configure `publicDir` in `vite.config.ts`, add manifest/icon `<link>` tags in `src/client/index.html`, and register `./sw.js` in `src/client/main.ts`.

### Phase 4: Headless Smoke Verification Suite & Build Gate (`scripts/smoke-frontier-android-ux.ts`)
- Author `games/mandalorian/scripts/smoke-frontier-android-ux.ts` (headless `NullEngine` + synthetic DOM) verifying:
  1. Right virtual stick continuous angular velocity law, deadzone (`<= 8px`), radial clamp (`54px`), and immediate zeroing on release.
  2. Button-first claim isolation (`[🔥 FIRE]`, `[✨ BIRDS]`, `[🚀 JET]`, `[⚡ RUN]`, `[🤝 USE]`, `[🎥 VIEW]`, `[👁️ UI]`) never leaking into right look stick.
  3. Passive afterglow invariant: `hasContact` returns `false` immediately on `pointerUp`.
  4. `HunterHaptics` safe no-op in Node + pattern verification with mock `navigator.vibrate`.
  5. PWA manifest (`display: "fullscreen"`), `sw.js`, and icon files exist and validate, plus `vite build` emits them into `dist/`.
- Run `npm run build`, `npm test`, `npm run smoke`, `npm run smoke:browser`, and `npx tsx scripts/smoke-frontier-android-ux.ts` all green.
- Update `games/mandalorian/README.md` and root `README.md`, commit, and push to `origin/main`.

---

## 4. Acceptance Criteria

- [ ] Right virtual stick smoothly orbits camera continuously while held, stops immediately on release, and never leaks touches from action buttons.
- [ ] All combat and traversal actions (`FIRE`, `BIRDS`, `JET`, `RUN`, `USE`, `VIEW`, `UI`) are playable one-handed/two-thumbed on a 6" Android phone in landscape without keyboard or gamepad.
- [ ] `manifest.webmanifest`, `sw.js`, and icons are bundled into `dist/`, and Chrome on Android over Tailscale HTTPS (`https://<node>.<tailnet>.ts.net:5175/`) offers native fullscreen PWA installation.
- [ ] DPR is clamped to `<= 1.5` on mobile, safe-area insets protect HUD elements from notches/gesture bars, and first tap unlocks Web Audio + Fullscreen.
- [ ] `npm run build`, `npm test`, `npm run smoke`, and `npx tsx scripts/smoke-frontier-android-ux.ts` pass with zero errors and zero trademarked IP in tracked files.
