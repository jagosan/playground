# Spec 45: Frontier Hunter — Mobile HUD & Touch Controls Visual Polish (Android UX Overhaul)

- **ID:** `SPEC-PLAY-045` / `TASK-PLAY-092`
- **Project:** Playground (`games/mandalorian`)
- **Preceding Specs:** Spec 43 (IP-clean upstream), Spec 44 (Android Dual-Sticks & PWA) · Reference: `games/lunar-frontier/src/ui/hud.css`
- **Recommended Engine:** `tigger` (with `jagular` fallback if needed)

---

## 1. Executive Summary & Problem Statement

Playtesting Spec 44 on an Android phone (Pixel 9 over Tailscale HTTPS) confirmed that dual-stick movement and camera look now function, **but the mobile UI looks cluttered, cramped, and visually broken**:

1. **Clunky Bracketed Rectangular Buttons Overlapping Each Other:**
   - `HunterTouchControls.ts` renders text-bracket labels (`[🔥 FIRE]`, `[🎥 VIEW]`, `[👁️ UI]`, `[🤝 USE]`) inside wide rectangular pills (`padding: 14px 18px`), causing `[VIEW]` and `[UI]` to overlap at the bottom-right and collide with the bottom-center jetpack bar.
   - By contrast, Lunar Frontier (`games/lunar-frontier/src/ui/hud.css` §2667) uses **clean circular glassmorphic discs (`border-radius: 50%`)** with stacked icon + tiny uppercase label, radial-gradient fills, and `backdrop-filter: blur(6px)`.
2. **Oversized HUD Panels Eating 50% of the Phone Screen:**
   - In landscape on a 6" phone (~840×390 CSS px), `.hunter-landmarks` (5-item bullet list), `.hunter-combat-panel` (`220px` wide at `bottom: 110px`), `.hunter-bounty-panel` (`220px`), and `.hunter-jetpack-panel` (`200px`) cover the left thumbstick zone and center viewport.
3. **Duplicate / Legacy Touch Cluster & Misplaced Audio Pill:**
   - `.hunter-touch-cluster` from `HunterHUD.ts` can conflict with `#frontier-touch-controls`, and `#frontier-audio-unlock` sits at `top: 18%` right above the center reticle.
4. **Mismatched Stick Visuals:**
   - Left stick base (`128px`) and right look stick base (`108px` dashed gray) look mismatched instead of symmetrical glassmorphic rings.

---

## 2. Visual & Ergonomic Contracts

### 2.1 Circular Glassmorphic Action Discs (`HunterTouchControls.ts` + `hunter-hud.css`)

1. **DOM Structure per Button:**
   Each button in `#frontier-touch-controls` mounts two child `<span>` elements (no square brackets in visible text):
   - `<span class="frontier-touch-action-icon">🔥</span>` (`font-size: 20px; line-height: 1;`)
   - `<span class="frontier-touch-action-label">FIRE</span>` (`font-size: 9px; font-weight: 700; letter-spacing: 0.08em;`)
   - Labels: `FIRE`, `BIRDS`, `JET`, `RUN`, `USE`, `VIEW`, `UI`.
2. **Glassmorphic Disc Styling (`.frontier-touch-action-btn`):**
   - `border-radius: 50%`, `padding: 0`, `display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px;`
   - Translucent radial-gradient fill (`rgba(20, 28, 40, 0.55)`), `backdrop-filter: blur(6px)`, crisp 2px colored rim + subtle `box-shadow` glow, `:active { transform: scale(0.92); }`.
3. **Zero-Collision Thumb-Arc & Utility Corner Layout (Safe-Area Aware):**
   - **Bottom-Right Primary Combat Arc:**
     - `#btn-touch-fire`: `72px × 72px` at `right: max(20px, calc(env(safe-area-inset-right, 0px) + 12px))`, `bottom: max(20px, calc(env(safe-area-inset-bottom, 0px) + 12px))`
     - `#btn-touch-jet`: `60px × 60px` above FIRE at `right: max(20px, calc(env(safe-area-inset-right, 0px) + 12px))`, `bottom: max(104px, calc(env(safe-area-inset-bottom, 0px) + 96px))`
     - `#btn-touch-birds`: `58px × 58px` left of FIRE at `right: max(104px, calc(env(safe-area-inset-right, 0px) + 96px))`, `bottom: max(20px, calc(env(safe-area-inset-bottom, 0px) + 12px))`
     - `#btn-touch-interact`: `54px × 54px` diagonal-up-left at `right: max(96px, calc(env(safe-area-inset-right, 0px) + 88px))`, `bottom: max(96px, calc(env(safe-area-inset-bottom, 0px) + 88px))`
   - **Top-Right Utility Row (Clear of Bottom-Center Jetpack Bar & Bounty Header):**
     - `#btn-touch-ui`: `48px × 48px` at `top: max(78px, calc(env(safe-area-inset-top, 0px) + 70px))`, `right: max(16px, calc(env(safe-area-inset-right, 0px) + 8px))`
     - `#btn-touch-view`: `48px × 48px` left of UI at `top: max(78px, calc(env(safe-area-inset-top, 0px) + 70px))`, `right: max(74px, calc(env(safe-area-inset-right, 0px) + 66px))`
   - **Bottom-Left Sprint Disc:**
     - `#btn-touch-sprint`: `52px × 52px` at `left: max(20px, calc(env(safe-area-inset-left, 0px) + 12px))`, `bottom: max(20px, calc(env(safe-area-inset-bottom, 0px) + 12px))`

### 2.2 Ultra-Compact Mobile HUD Telemetry (`@media (max-height: 520px), (pointer: coarse)`)

Keep the central 3D viewport and left/right thumbstick zones unobstructed on phones:
1. **Landmarks Pill:** Collapse `.hunter-landmarks ul` (`display: none`) on mobile/coarse-pointer viewports so `.hunter-landmarks` renders only its compact 1-line header (`LANDMARKS`).
2. **Combat Bars Strip:** Move `.hunter-combat-panel` to `top: max(46px, calc(env(safe-area-inset-top, 0px) + 38px))`, `left: max(12px, calc(env(safe-area-inset-left, 0px) + 8px))`, `width: 155px`, `padding: 5px 8px`, leaving the entire lower-left quadrant open for the left thumbstick.
3. **Slim Jetpack Pill:** Shrink `.hunter-jetpack-panel` to `min-width: 150px`, `bottom: max(12px, calc(env(safe-area-inset-bottom, 0px) + 6px))`, `padding: 5px 10px`, `font-size: 11px`.
4. **Compact Bounty Header:** Shrink `.hunter-bounty-panel` to `width: 190px`, `padding: 5px 8px`, `top: max(10px, calc(env(safe-area-inset-top, 0px) + 4px))` so `[VIEW]` and `[UI]` sit cleanly underneath at `top: 78px` with zero overlap.
5. **Hide Legacy `.hunter-touch-cluster`:** When `#frontier-touch-controls` is mounted (`body.has-touch-controls .hunter-touch-cluster { display: none; }` or in `@media (pointer: coarse)`), suppress any duplicate HUD touch cluster.
6. **Top-Center Audio Unlock Pill:** Position `#frontier-audio-unlock.hunter-audio-unlock-pill` at `top: max(10px, calc(env(safe-area-inset-top, 0px) + 6px))`, `padding: 8px 16px`, `font-size: 12px` so it never sits over the center crosshair.

### 2.3 Symmetrical Glassmorphic Dual-Stick Rings (`hunter-hud.css`)

- Both `.frontier-touch-stick-base` and `.frontier-touch-look-base` use matching `108px × 108px` (or `stickMaxRadiusPx * 2`) circular glassmorphic rings with soft radial-gradient fill (`rgba(217, 164, 65, 0.14)` / `rgba(86, 224, 255, 0.14)`), crisp `2px` border, and `44px × 44px` translucent glowing nubs (`.frontier-touch-stick-knob`, `.frontier-touch-look-nub`).

---

## 3. Phased Implementation Plan

### Phase 1: Circular Glassmorphic Action Discs & Icon/Label DOM (`HunterTouchControls.ts`)
- Update `buttonSpecs` in `HunterTouchControls.ts` to render `<span class="frontier-touch-action-icon">` + `<span class="frontier-touch-action-label">` without `[` `]` brackets (`FIRE`, `BIRDS`, `RUN`, `USE`, `JET`, `VIEW`, `UI`).
- Ensure `HunterHUD.ts` / `HunterApp.ts` hides any legacy `.hunter-touch-cluster` when `HunterTouchControls` is active.

### Phase 2: Mobile HUD & Touch CSS Overhaul (`hunter-hud.css`)
- Restyle `.frontier-touch-action-btn` as circular glassmorphic discs (`border-radius: 50%`, `backdrop-filter: blur(6px)`, radial-gradient, `:active` scale).
- Apply the zero-collision thumb-arc + top-right utility layout (`#btn-touch-fire`, `#btn-touch-jet`, `#btn-touch-birds`, `#btn-touch-interact`, `#btn-touch-view`, `#btn-touch-ui`, `#btn-touch-sprint`).
- Apply the ultra-compact `@media (max-height: 520px), (pointer: coarse)` HUD telemetry rules, top-center `#frontier-audio-unlock`, and symmetrical dual-stick ring styling.

### Phase 3: Verification & Build Gate (`scripts/smoke-frontier-android-ux.ts` + `npm run build`)
- Update/extend `scripts/smoke-frontier-android-ux.ts` to assert:
  - All 7 buttons render `.frontier-touch-action-icon` and `.frontier-touch-action-label` without `[` `]` brackets.
  - `hunter-hud.css` enforces `border-radius: 50%` on `.frontier-touch-action-btn`, compact `@media` hiding `.hunter-landmarks ul`, and non-overlapping top-right utility coordinates.
- Run `npm run build`, `npm test`, and `npm run smoke` all green, then commit & push to `origin/main`.

---

## 4. Acceptance Criteria

- [ ] Touch buttons render as clean circular glassmorphic discs with icon + short label (`FIRE`, `BIRDS`, `JET`, `RUN`, `USE`, `VIEW`, `UI`) and zero overlap on 840×390 landscape phone viewports.
- [ ] Lower-left and upper-center viewports are unobstructed: landmarks list collapses, combat bars sit compactly, and jetpack pill is slim.
- [ ] `npm run build`, `npm test`, and `npm run smoke` pass with zero errors and zero trademarked IP.
