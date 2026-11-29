# Spec 43: Generic Frontier Bounty Hunter Skin Upstream & Local Godson Theme Patch

- **ID:** `SPEC-PLAY-043` / `TASK-PLAY-090`
- **Project:** Playground (`games/mandalorian` $\to$ generic upstream skin + local unpushed patch)
- **Preceding Specs:** Spec 40 (M1), Spec 41 (Browser Client), Spec 42 (Town Shootout Quest)
- **Recommended Engine:** `jagular`

---

## 1. Executive Summary & IP Compliance Mandate

To ensure the public/upstream `playground` Git repository (`origin/main`) remains **100% free of third-party trademarked IP** (Star Wars / Disney / Lucasfilm names, factions, character titles, and props), all upstream-committed code and specs for the frontier bounty-hunter game must use **original, generic Lunar/Desert Frontier terminology and skinning**.

At the same time, the operator wants to preserve the fun *Mandalorian / Nevarro* flavor **strictly as a local, unpushed patch / git-ignored theme override** so he can toggle it on locally when playing with his godson.

---

## 2. Upstream Generic Skin vs. Local Godson Patch Architecture

### 2.1 Upstream Generic Terminology & Visuals (Committed to `origin/main`)
Refactor `games/mandalorian/` (keeping module paths working or cleanly aliased so existing imports don't break) to use original **Lunar / Desert Frontier** IP-free nomenclature in all visible UI text, HUD labels, landmark names, and mesh metadata:
- **Game Title:** `"Frontier Bounty: Dustport"` (instead of *"Mandalorian: Nevarro Frontier"*)
- **Avatar & Gear:**
  - `"Titanium Helmet"` / `"Visor Plate"` (instead of *Beskar*, *T-visor*, *Mudhorn emblem*)
  - `"Twin-Nozzle Rocket Pack"` (instead of *Z-6 Jetpack*)
  - `"Micro-Missile Salvo"` (instead of *Whistling Birds*)
  - `"Orbital Dropship"` (instead of *Razor-Crest*)
- **Town & Landmarks (`Dustport`):**
  - `"Dustport"` (instead of *Nevarro*)
  - `"Frontier Saloon"` (instead of *The Cantina*)
  - `"Bounty Syndicate Hall"` (instead of *Bounty Hunters' Guild Hall*)
  - `"Alloy Foundry"` (instead of *The Armorer's Forge*)
  - `"Outpost Troopers"` / `"Syndicate Enforcers"` / `"Heavy Gunners"` / `"Commander"` (instead of *Stormtroopers*, *Death Troopers*, *Imperial Officer*)
  - `"Med-Gel Stim"` (instead of *Bacta*)

### 2.2 Local Unpushed Godson Theme Overlay (`.gitignore`d + Local Patch)
- Introduce a lightweight, optional JSON theme override loader (`src/theme/FrontierTheme.ts`):
  - **Upstream default:** Ships with `DEFAULT_FRONTIER_THEME` (100% generic Lunar/Desert Frontier strings & silver/ochre palette).
  - **Optional local override (`local-theme.override.json`):** Listed in `.gitignore` so it is **never** committed or pushed to `origin/main`.
  - When `local-theme.override.json` is present on disk (or loaded via `?theme=local` in dev), `FrontierTheme.ts` swaps display strings (town/landmark names, HUD labels, weapon names) and accent colors dynamically.
- Generate and save the local godson theme file at `games/mandalorian/local-theme.override.json` (git-ignored!) AND export a backup copy at `/home/jagosan/.hermes/patches/godson-frontier-theme.json` with a one-line toggle script (`scripts/toggle-godson-theme.sh`) — **never** committed to git.

---

## 3. Phased Implementation

### Phase 1: `FrontierTheme.ts` & `.gitignore` Guardrail
- Create `src/theme/FrontierTheme.ts` exporting `FrontierThemeConfig`, `DEFAULT_FRONTIER_THEME`, and `loadFrontierTheme()`.
- Add `games/mandalorian/local-theme.override.json` and `*.local-theme.json` to `.gitignore`.

### Phase 2: Scrub Trademarked IP from Upstream Tracked Files
- Audit all tracked files under `games/mandalorian/` (`src/`, `tests/`, `scripts/`, `package.json`, `index.html`) and replace trademarked terms (`Mandalorian`, `Beskar`, `Nevarro`, `Stormtrooper`, `Mudhorn`, `Razor-Crest`, `Whistling Birds`, `Bacta`, `Imperial`) with `DEFAULT_FRONTIER_THEME` tokens / generic Frontier equivalents.
- Ensure `Avatar` geometry uses generic sci-fi visor/helmet proportions and Lunar Frontier-compatible brushed alloy PBR.

### Phase 3: Local Godson Theme Override & Verification
- Create the git-ignored `games/mandalorian/local-theme.override.json` and `/home/jagosan/.hermes/patches/godson-frontier-theme.json`.
- Verify `git status` and `git grep -iE 'mandalorian|beskar|nevarro|stormtrooper|mudhorn|bacta|whistling'` return **zero** IP hits in tracked upstream code.
- Run `npm test`, `npm run smoke`, and `npm run build` cleanly.

---

## 4. Acceptance Criteria
1. `git grep` across tracked files in `games/mandalorian/` contains zero Star Wars / Mandalorian trademarked names or asset references.
2. `origin/main` renders a clean, original **Frontier Bounty: Dustport** game using generic Lunar Frontier-style armor/skinning.
3. Locally, `local-theme.override.json` (git-ignored) restores the godson's custom theme on demand without ever dirtying `git status` or risking an upstream IP push.
