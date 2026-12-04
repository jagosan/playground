# Frontier Bounty: Dustport

Frontier Bounty: Dustport (`games/mandalorian`) — standalone Babylon.js 3D frontier bounty-hunter traversal, twin-nozzle rocket pack flight, combat, and Android mobile fullscreen PWA minigame (Specs 40, 41, 42, 43, 44).

## Features & Architecture

### 1. Terrestrial & Jetpack Physics (`src/HunterPhysics.ts`, Spec 40)
- `9.81 m/s²` terrestrial gravity (zero lunar bounding).
- Walk speed: `4.5 m/s` · Sprint speed: `7.8 m/s`.
- Twin-nozzle rocket pack: `18.5 m/s²` upward thrust acceleration, `14.0 m/s²` horizontal air steering, `100` fuel capacity (`22/s` burn, `35/s` ground recharge after `0.35s` cooldown), `65.0 m` soft ceiling.
- Building AABB & cylindrical wall push-out + walkable rooftop landings.

### 2. Dustport Town, Chase Camera & Landmark Discovery (`src/world/`, `src/client/HunterApp.ts`, Spec 41)
- Five canonical Dustport landmarks: Frontier Saloon, Bounty Hunters Syndicate, Foundry Forge, Market Bazaar, Durasteel Landing Pad.
- Spring-damped third-person chase camera with `chase` (`6.5 m`), `wide` (`11.0 m`), and `close` (`3.8 m`) presets (`[V]` / `[🎥 VIEW]`).
- Tri-state input arbiter (`gamepad > touch > keyboard`) with radial deadzone rescaling.

### 3. Combat, Enemies, Quests & Audio (`src/combat/`, `src/enemies/`, `src/quests/`, `src/audio/`, Spec 42)
- WB-15 Blaster bolts (`[F]` / `[🔥 FIRE]`) and Viber8 Micro-Missile salvo (`[G]` / `[✨ BIRDS]`).
- Multi-stage Syndicate bounty quest chain (`[E]` / `[🤝 USE]`) and procedural Web Audio synthesizer (`HunterAudioSystem`).

### 4. IP-Clean Theme Engine & Local Override (`src/config/FrontierTheme.ts`, Spec 43)
- Default upstream theme uses 100% generic Frontier Hunter / Dustport terminology and Titanium palette.
- Git-ignored local overrides (`local-theme.override.json` / `?theme=local`) enable custom family/fan skins without polluting tracked git history.

### 5. Android Mobile UX, Virtual Dual-Sticks & Fullscreen PWA (Spec 44)
- **Symmetrical Floating Virtual Dual-Sticks (`src/client/HunterTouchControls.ts`):**
  - Left half: floating move thumbstick (`deadzone = 0.12`, `R_max = 64px`).
  - Right half: floating dynamic look thumbstick (`LOOK_DEADZONE_PX = 8`, `LOOK_MAX_RADIUS_PX = 54`) with continuous angular velocity (`2.4 rad/s` yaw, `1.8 rad/s` pitch), instant zeroing on `pointerup`, and damped-spring nub return (`k = 260, c = 20`) with zero passive afterglow (`hasContact` drops immediately on release).
- **Complete Mobile Action Cluster:** Button-first pointer claiming (`6px` slop) for `[🔥 FIRE]`, `[✨ BIRDS]`, `[🚀 JET]`, `[⚡ RUN]` (sprint latch), `[🤝 USE]`, `[🎥 VIEW]`, and `[👁️ UI]`.
- **Tactile Haptics (`src/audio/HunterHaptics.ts`):** Duck-typed `navigator.vibrate` patterns (`uiTap` 15ms, `blasterFire` 18ms, `birdsSalvo` `[15,25,15,25,30]`ms, `jetpackIgnite` `[15,30,20]`ms, `hitImpact` 40ms with 200ms throttle) persisted in `localStorage['FH_HAPTICS']`.
- **Mobile GPU & Safe-Area HUD (`src/ui/hunter-hud.css`):** Hardware scaling DPR cap (`<= 1.5` on mobile/touch), `env(safe-area-inset-*)` corner padding, compact landscape `@media` rules, portrait orientation hint, and first-tap `#frontier-audio-unlock` pill (Web Audio resume + Fullscreen API).
- **Fullscreen PWA (`public/manifest.webmanifest`, `public/sw.js`, `public/icons/`):** Landscape fullscreen web app manifest, `fh-pwa-v1` network-first service worker, and geometric Titanium crest icons (`192x192`, `512x512`, `180x180`).

## Verification & Commands

```bash
# Run from games/mandalorian:
npm run build
npm test
npm run smoke
npm run smoke:browser
npx tsx scripts/smoke-frontier-android-ux.ts
```
