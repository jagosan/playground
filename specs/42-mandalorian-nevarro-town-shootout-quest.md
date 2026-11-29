# Spec 42: Mandalorian — Nevarro Town Shootout Quest (Blaster Combat & Bounty Waves)

- **ID:** `SPEC-PLAY-042` / `TASK-PLAY-089`
- **Project:** Playground (`games/mandalorian`)
- **Preceding Specs:** Spec 40 (Mandalorian M1), Spec 41 (Browser Client & Controls)
- **Recommended Engine:** `jagular` (with parallel `tigger` fan-out for combat/AI/HUD modules)

---

## 1. Executive Summary & Gameplay Loop

With Nevarro Frontier playable in the browser (`Spec 41`), **Spec 42 (Milestone 2)** transforms the town into an action-packed **Season 1 Nevarro Town Shootout** inspired by Mando's iconic bounty extraction and Imperial Remnant ambush:

1. **Accept the Contract** at the **Bounty Hunters' Guild Hall** (`(-26, 16)`).
2. **Blaster & Jetpack Combat:** Fire Mando's blaster rifle/pistol while running, taking cover behind market stalls and adobe walls, or strafing overhead with the Z-6 Jetpack.
3. **Whistling Birds Salvo (`[Q]`):** Unleash homing Beskar micro-missiles that lock onto up to 4 enemies simultaneously.
4. **Escalating Town Ambush Waves:**
   - **Wave 1 (Plaza & Bazaar):** Imperial Remnant Stormtrooper patrol ambush.
   - **Wave 2 (The Cantina Siege):** Heavy Troopers & Jetpack Troopers converging on the Cantina (`(24, 18)`).
   - **Wave 3 (Landing Pad Showdown):** Imperial Officer + Death Trooper elite squad guarding the Landing Pad (`(58, -10)`).
5. **Claim the Beskar Reward:** Return to **The Armorer's Forge** (`(-22, -24)`) to forge a Beskar Ingot upgrade (`+1,500 Credits`, max armor boost, and replayable wave timer/score).

---

## 2. Architecture & New Modules

```
games/mandalorian/src/
├── combat/
│   ├── BlasterCombat.ts         # Player & enemy blaster bolts, hit detection, Beskar deflection, Whistling Birds
│   └── NevarroEnemies.ts        # Procedural Stormtrooper / Heavy / Jet-Trooper / Officer meshes & AI state machine
├── quests/
│   └── NevarroShootoutQuest.ts  # Multi-stage shootout quest state machine, wave spawner, pickups & rewards
├── audio/
│   └── MandoAudioSystem.ts      # Extend: blaster pew, Beskar ricochet, Whistling Birds chime, explosion, wave horn
├── ui/
│   └── MandoHUD.ts              # Extend: Crosshair, Health/Beskar Integrity bar, Whistling Birds cooldown, Quest tracker
└── scripts/
    └── smoke-mandalorian-m2.ts  # Headless NullEngine combat, AI, Whistling Birds & 5-stage quest smoke suite
```

---

## 3. Subsystem Specifications

### Phase 1: Blaster Ballistics & Beskar Integrity (`BlasterCombat.ts`)
- **Player Blaster:**
  - Fires glowing crimson-orange plasma bolts (`speed = 65 m/s`, `damage = 35`, fire cooldown `0.22s`) along camera aim / Mando forward vector.
  - Raycast / swept-segment collision against `NevarroTown` building colliders (stops bolts on walls/rooftops with impact spark) and enemy hitboxes.
- **Whistling Birds Salvo (`[Q]` / Gamepad `LB` / Touch `[✨ BIRDS]`):**
  - Cooldown: `12.0s`.
  - Scans within `32m` radius for up to `4` living enemies, launches curving silver-cyan homing micro-missiles (`speed = 28 m/s`, `damage = 85` each — instant takedown on standard troopers).
- **Mando Health & Beskar Armor:**
  - `maxHealth = 100`, `beskarShield = 50` (absorbs initial hits with bright metallic spark deflection before health drains; regenerates after `5.0s` out of fire).
  - If health hits `0`, brief `3.0s` respawn back at Guild Hall / Plaza with wave reset (kid-friendly, no harsh game-over loss).

### Phase 2: Imperial & Guild Hostiles (`NevarroEnemies.ts`)
- **Procedural Babylon.js Enemy Archetypes:**
  - `stormtrooper`: White plastoid armor, black visor/joints, E-11 blaster (`HP: 60`, `walkSpeed: 3.4 m/s`, burst fire).
  - `heavy_trooper`: Dark charcoal/pauldrons, repeating blaster (`HP: 130`, `walkSpeed: 2.6 m/s`, rapid suppressive fire).
  - `jet_trooper`: Red/white winged pack, uses vertical hover hops (`HP: 80`, engages Mando on rooftops!).
  - `imperial_officer`: Dark olive/black armor + cape + Death Trooper escorts (`HP: 240`, boss bar on HUD).
- **AI State Machine (`patrol` -> `alert` -> `advance` -> `strafe_cover` -> `fire` -> `defeated`):**
  - Telegraphs shots (`0.35s` muzzle charge glow) so the player can dodge or jetpack out of the line of fire.
  - Respects `NevarroTown` building AABB collision so enemies navigate streets cleanly without walking through walls.

### Phase 3: Multi-Stage Shootout Quest (`NevarroShootoutQuest.ts`)
- **Stages:**
  1. `CONTRACT_AVAILABLE`: Waypoint at Guild Hall (`(-26, 16)`). Press `[E]` / Touch `[E]` (or walk into Guild Hall trigger) to start the shootout.
  2. `WAVE_1_PLAZA`: Defeat `5` Stormtroopers in Central Plaza & Market Bazaar.
  3. `WAVE_2_CANTINA`: Defeat `4` Stormtroopers + `2` Jet-Troopers converging around The Cantina (`(24, 18)`).
  4. `WAVE_3_LANDING_PAD`: Defeat the Imperial Officer + `2` Heavy Troopers at the Landing Pad (`(58, -10)`).
  5. `RETURN_TO_FORGE`: Return to The Armorer's Forge (`(-22, -24)`) to smelt Beskar reward (`+1,500 Credits`, `beskarRank++`, unlocks replayable Bounty Hunt).
- **Drops:** Defeated enemies have a 40% chance to drop glowing green **Bacta Stim** (`+25 HP`) or cyan **Jetpack Fuel Cell** (`+40 Fuel`) pickups.

### Phase 4: Combat Controls, HUD, Audio & Client Wiring (`MandoApp.ts`, `MandoHUD.ts`, `MandoAudioSystem.ts`)
- **Controls:**
  - `Left Click` / `F` / Gamepad `RT` / Touch `[🔥 FIRE]`: Fire blaster.
  - `Q` / Gamepad `LB` / Touch `[✨ BIRDS]`: Launch Whistling Birds.
  - `E` / Gamepad `X` / Touch `[🤝 INTERACT]`: Accept Guild contract / claim Forge reward.
- **HUD:**
  - Center reticle (turns amber on enemy hover, flashes white on hitmarker).
  - Bottom-left: **Beskar Shield & Health Bars** + `[Q] Whistling Birds` charge indicator.
  - Top-right: **Active Bounty Wave / Objective Tracker** + Enemy Counter + Credits/Beskar Ingots.
- **Audio:**
  - Procedural Web Audio synthesizer: iconic crisp Star-Wars-inspired blaster bolt, metallic Beskar deflection ping, ascending harmonic Whistling Birds trill, trooper defeat thud, and Forge anvil clang.

### Phase 5: Headless Smoke Verification & Build Gate (`smoke-mandalorian-m2.ts`)
- Full headless `NullEngine` verification covering:
  - Blaster projectile flight, wall occlusion, and enemy damage/defeat.
  - Whistling Birds multi-target lock-on (`<= 4` targets) and homing impact.
  - Enemy AI state transitions and Beskar shield absorption/regen.
  - Full 5-stage quest progression (`CONTRACT_AVAILABLE` -> `WAVE_1` -> `WAVE_2` -> `WAVE_3` -> `RETURN_TO_FORGE` -> reward payout).
- `npm run build`, `npm test`, `npm run smoke`, and `npx tsx scripts/smoke-mandalorian-m2.ts` all green.

---

## 4. Acceptance Criteria
1. Player can walk into Guild Hall, accept the Nevarro Shootout contract, fight through all 3 waves across the town streets and rooftops, and claim the Beskar reward at the Forge.
2. Blaster bolts, Whistling Birds homing missiles, Beskar shield sparks, and Bacta pickups all function cleanly in both desktop and mobile touch modes.
3. `scripts/smoke-mandalorian-m2.ts` passes $\ge 50$ assertions under `NullEngine`, and `npm run build` compiles cleanly.
