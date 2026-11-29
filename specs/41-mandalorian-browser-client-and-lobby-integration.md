# Spec 41: Mandalorian — Nevarro Browser Client, Controls & Playground Lobby Integration

- **ID:** `SPEC-PLAY-041` / `TASK-PLAY-088`
- **Project:** Playground (`games/mandalorian` + Playground 3D Lobby)
- **Preceding Specs:** Spec 40 (Mandalorian: Nevarro Frontier M1 — Physics, Town, Avatar, Audio, HUD)
- **Target Port:** `5175` (Vite dev & preview server)
- **Recommended Engine:** `tigger` (independent modules can parallelize cleanly)

---

## 1. Executive Summary

Spec 40 delivered the core simulation modules (`MandoPhysics.ts`, `NevarroTown.ts`, `NevarroWorldScene.ts`, `MandalorianAvatar.ts`, `MandoHUD.ts`, `MandoAudioSystem.ts`) verified under headless `NullEngine`. However, `games/mandalorian/src/client/MandoApp.ts` is currently a placeholder stub, `src/client/main.ts` does not exist yet, and `vite.config.ts` marks the browser bundle as unimplemented.

**Spec 41** turns `games/mandalorian/` into a **fully playable 3D browser game on port `5175`** with desktop, gamepad, and mobile touch controls, real-time camera tracking, landmark discovery feedback, and full integration into the 3D Playground Lobby.

---

## 2. Architecture & File Layout

```
repos/playground/
├── package.json                                    # Add mando:client, mando:dev, mando:build scripts
├── src/
│   ├── main.ts                                     # Register 'mandalorian' -> MandalorianOverlay
│   ├── entities/Equipment.ts                       # Add 3D lobby station: "Mandalorian: Nevarro"
│   └── ui/MandalorianOverlay.ts                    # Full-viewport iframe overlay (:5175) + Esc close
└── games/mandalorian/
    ├── vite.config.ts                              # Root: src/client, port: 5175, @lunar alias, fs.allow
    ├── tsconfig.json                               # Ensure client + DOM libs compile cleanly
    ├── scripts/
    │   └── smoke-mandalorian-browser.ts            # Headless client loop, camera, input & landmark smoke suite
    └── src/
        └── client/
            ├── index.html                          # Canvas + HUD mount + mobile viewport meta
            ├── main.ts                             # Browser bootstrap (WebGL Engine, resize, MandoApp)
            ├── MandoApp.ts                         # Full game loop, chase camera, input arbiter, landmark tracker
            └── MandoTouchControls.ts               # Virtual dual-sticks + [JET] / [VIEW] touch overlay
```

---

## 3. Subsystem Specifications

### Phase 1: Vite & Browser Entry Bootstrap (`vite.config.ts`, `src/client/main.ts`, `index.html`)
- Configure `games/mandalorian/vite.config.ts`:
  - `root: resolve(PACKAGE_ROOT, 'src/client')`
  - `server: { host: '0.0.0.0', port: 5175, fs: { allow: [PACKAGE_ROOT, resolve(PACKAGE_ROOT, '../lunar-frontier')] } }`
  - `preview: { host: '0.0.0.0', port: 5175 }`
  - `build`: real production client bundle to `dist/` (remove `external: ['three', '@babylonjs/core']` smoke-only stub so the browser bundle is self-contained).
  - Keep `@lunar` alias pointing to `../lunar-frontier/src`.
- Create `src/client/main.ts`:
  - Instantiates Babylon.js `Engine` (antialias, adaptToDeviceRatio, WebGL2) bound to `#renderCanvas`.
  - Handles `window.resize` cleanly.
  - Bootstraps `MandoApp`, starts render loop, and exposes `window.__mandoApp` for diagnostics/inspection.
- Update `src/client/index.html` with proper mobile viewport meta (`maximum-scale=1.0, user-scalable=no, viewport-fit=cover`) and clean `#renderCanvas` + `#mando-hud` layering.

### Phase 2: `MandoApp.ts` — Core Loop, Chase Camera & Landmark Discovery
- Wire `NevarroWorldScene`, `NevarroTown`, `MandalorianAvatar`, `MandoPhysics`, `MandoHUD`, and `MandoAudioSystem` into a unified `requestAnimationFrame` simulation loop (`dt` clamped to `<= 0.05s`).
- **Third-Person Chase Camera:**
  - Smooth spring-damped follow camera targeting Mando's shoulder/torso height (`z + 1.55m`).
  - Three camera presets toggled with `[V]` or HUD `[VIEW]` button:
    - `chase`: distance `6.5m`, pitch offset `0.28 rad`
    - `wide`: distance `11.0m`, pitch offset `0.36 rad`
    - `close`: distance `3.8m`, pitch offset `0.18 rad`
  - Mouse drag-look OR optional click-to-pointer-lock camera orbit (`yaw` + clamped `pitch` `[-0.6, 1.1] rad`).
- **Landmark Discovery Tracker:**
  - Every tick, check proximity to `NEVARRO_LANDMARKS` (The Cantina, Bounty Hunters' Guild Hall, The Armorer's Forge, Market Bazaar, Durasteel Landing Pad).
  - Discovering a new landmark marks it visited (`X/5`), updates `MandoHUD`, and triggers an audio discovery chime + HUD banner (`DISCOVERED: THE CANTINA`).

### Phase 3: Unified Input Arbiter & Mobile Touch (`MandoApp.ts`, `MandoTouchControls.ts`)
- **Keyboard:**
  - `W/A/S/D` or Arrow Keys: camera-relative ground/air movement.
  - `Shift`: Sprint (`SPRINT_SPEED = 7.8 m/s`).
  - `Space`: Ignite Z-6 Jetpack (hold to climb/hover).
  - `V`: Cycle camera view preset.
  - `U`: Toggle HUD visibility.
- **Gamepad (HTML5 Gamepad API):**
  - Left Stick: Move (with `0.15` radial deadzone).
  - Right Stick: Camera orbit (`yaw`/`pitch`).
  - `A` (button 0) or `LT` (button 6): Jetpack.
  - `B` (button 1) or `L3` (button 10): Sprint.
  - `Y` (button 3): Cycle camera preset.
- **Mobile Touch (`MandoTouchControls.ts`):**
  - Auto-activates on touch devices (or `?touch=1`).
  - Left virtual thumbstick (movement) + Right virtual look zone/thumbstick.
  - Dedicated `[🚀 JET]` hold button and `[🎥 VIEW]` button with `touch-action: none`.

### Phase 4: Playground 3D Lobby Integration & Verification (`Equipment.ts`, `MandalorianOverlay.ts`, `smoke-mandalorian-browser.ts`)
- Root `package.json`: add `"mando:client": "cd games/mandalorian && npm run client"` and `"mando:build": "cd games/mandalorian && npm run build"`.
- Playground Lobby:
  - Add `"Mandalorian: Nevarro"` station to `src/entities/Equipment.ts` (distinct Beskar-silver/amber retro arcade console or rocket-pack pedestal).
  - Create `src/ui/MandalorianOverlay.ts` mirroring `LunarFrontierOverlay.ts` (opens `http://${hostname}:5175` in full-viewport iframe with `[Esc]` / Return to Playground button).
  - Wire `'mandalorian'` in `src/main.ts`.
- Verification:
  - `scripts/smoke-mandalorian-browser.ts` (`NullEngine` headless test of `MandoApp` tick, camera presets, input state transitions, and 5/5 landmark discovery).
  - `npm run build` in `games/mandalorian/` produces clean `dist/index.html` + JS bundle with zero TypeScript errors.
  - Existing `npm test` and `npm run smoke` remain 100% green.

---

## 4. Acceptance Criteria
1. Running `cd games/mandalorian && npm run client` serves a live, playable 3D Nevarro Frontier client on `http://0.0.0.0:5175`.
2. Mando walks/sprints smoothly at `9.81 m/s²`, flies with the Z-6 jetpack onto rooftops and the landing pad, and visits all 5 town landmarks.
3. Keyboard, mouse look, gamepad, and mobile touch controls all drive movement, camera, and jetpack cleanly.
4. `games/mandalorian/npm run build`, `npm test`, `npm run smoke`, and `npx tsx scripts/smoke-mandalorian-browser.ts` all pass with zero errors.
