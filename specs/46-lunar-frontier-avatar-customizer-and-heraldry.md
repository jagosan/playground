# Spec 46: Lunar Frontier — Avatar Builder, Color Palettes & Heraldry Customizer

> **Target Systems:** `games/lunar-frontier/src/cosmetics/HeraldryCatalog.ts` (new), `games/lunar-frontier/src/cosmetics/HeraldryTextureAtlas.ts` (new), `games/lunar-frontier/src/entities/AstronautSuit.ts`, `games/lunar-frontier/src/entities/OpenBuggy.ts`, `games/lunar-frontier/src/engine/WorldScene.ts`, `games/lunar-frontier/src/ui/AvatarCustomizerUI.ts` (new), `games/lunar-frontier/src/database.ts`, `games/lunar-frontier/src/server/LunarServer.ts`, `games/lunar-frontier/src/network/NetworkClient.ts`.  
> **Platforms:** WebGL2/WebGPU Desktop, Mobile Touch (PWA landscape), Gamepad.  
> **Preceding Specs:** Spec 12 (Multiplayer Baseline), Spec 30 (Stormtrooper Suit Aesthetics), Spec 37 (Buggy Workshop).  
> **Verification Suite:** `games/lunar-frontier/scripts/smoke-spec46-avatar-heraldry.ts` (100% headless under `NullEngine`).

---

## 1. Executive Summary & Design Philosophy

In a truly multiplayer Lunar Frontier, players must be **instantly recognizable** across the regolith plain—whether bounding across a crater ridge in an EVA suit, racing alongside an X-Corp maglev in a buggy, or staking a claim flag over a helium-3 vein.

### Two-Stage Rollout: Simple-First, Rich Heraldry Second
1. **Phase 1 — Among-Us-Style Drop-In Color Assignment (Immediate MVP):**
   - Every player joining a shard is automatically assigned a **distinct, high-contrast primary suit color** from a curated 16-color palette (avoiding collisions with currently connected players on the shard).
   - Players can override their color with one click in a lightweight pre-spawn or pause-menu picker—no friction, instant multiplayer legibility.
2. **Full Heraldry & Identity Customizer:**
   - Expands into a complete **Avatar & Colony Heraldry Builder** supporting:
     - **Color Palettes:** Primary Armor/Chassis, Secondary Trim/Stripe, Visor/Lightbar Tint, and Banner Accent.
     - **Large Array of Logos & Emblems (32+ original-IP procedural/SVG crests):** Space agency chevrons, orbital rings, mineral picks, corporate shields, celestial bodies, geometric animals, and pioneer badges (100% original IP, no third-party trademarks).
     - **Unified Application:** The chosen palette and logo render simultaneously on the **EVA Suit** (chest/pauldron/PLSS decal), **Open Buggy** (roll-cage/tub livery & hood emblem), **Claim Flags** (planted poles with fluttering emblem pennants), and **Home Base Banners**.

---

## 2. Data Model & Catalog Contracts

### 2.1 `PlayerHeraldry` Schema (`HeraldryCatalog.ts`)
```ts
export type PaletteId =
  | 'apollo_white' | 'crimson_flare' | 'cobalt_orbit' | 'emerald_hydro'
  | 'amber_hazard' | 'violet_nebula' | 'cyan_cryo' | 'obsidian_stealth'
  | 'coral_sunrise' | 'lime_beacon' | 'magenta_plasma' | 'gold_regolith'
  | 'teal_mare' | 'rust_syndicate' | 'silver_titanium' | 'indigo_deep';

export interface HeraldryPalette {
  id: PaletteId;
  label: string;
  primaryHex: string;    // Suit armor / buggy tub / flag field
  secondaryHex: string;  // Trim / roll cage / flag border
  visorHex: string;      // Helmet visor / buggy lightbar accent
  emissiveHex: string;   // Suit beacon / LED accent
}

export interface HeraldryLogo {
  id: string;            // e.g. 'crest_lunar_pick', 'crest_orbital_ring', ... (32+ entries)
  name: string;
  category: 'pioneer' | 'industrial' | 'celestial' | 'syndicate' | 'geometric';
  svgPath: string;       // Vector path rendered into RawTexture for headless compatibility
}

export interface PlayerHeraldry {
  paletteId: PaletteId;
  customPrimaryHex?: string;
  customSecondaryHex?: string;
  customVisorHex?: string;
  logoId: string;
  callsignTag: string;   // 2-4 char hull/chest stencil (e.g. "JAG", "X1")
}
```

### 2.2 Procedural Texture Generation (`HeraldryTextureAtlas.ts`)
- **Headless-Safe `RawTexture` Synthesis:** Never depend on external `.png` downloads or DOM `HTMLCanvasElement` in `NullEngine` CI. Rasterize the vector emblem (`svgPath` / geometric primitives) into an RGBA `Uint8Array` buffer (`128x128` or `256x256`) and wrap in Babylon's `RawTexture.CreateRGBATexture(...)`.
- **Material Caching:** Key PBR materials and decal textures by `${paletteId}:${logoId}` so 16 players on a shard share cached GPU resources with minimal draw-call overhead.

---

## 3. Entity & World Integration

1. **EVA Suit (`AstronautSuit.ts`):**
   - `applyHeraldry(heraldry: PlayerHeraldry)` tints `armorMat.albedoColor`, `trimMat.albedoColor`, `visorMat.albedoColor`/`emissiveColor`, and binds the chestplate + PLSS backpack emblem decal plane.
2. **Open Buggy (`OpenBuggy.ts`):**
   - `applyHeraldry(heraldry: PlayerHeraldry)` tints the tubular roll-cage/tub (`frameMat`), accent trim, and mounts a hood/side-panel emblem plate displaying the player's `logoId`.
3. **Claim Flags & Base Banners (`WorldScene.ts`):**
   - `ClaimBeacon` and base entrances hoist a procedural flag mesh textured with the owner's `primaryHex`, `secondaryHex`, and centered `logoId` crest so players navigating the surface immediately recognize who owns each outpost.

---

## 4. Server Persistence & Multiplayer Sync

- **Database (`database.ts`):** Add `player_heraldry` table (`player_id TEXT PRIMARY KEY, palette_id TEXT NOT NULL, logo_id TEXT NOT NULL, custom_json TEXT, updated_at INTEGER`).
- **Auto-Assignment on `JOIN` (`LunarServer.ts`):**
  - If a player has no saved heraldry, select the first `PaletteId` not currently used by an active peer on the shard (falling back to deterministic hash if $>16$ players).
- **Live Updates:** Add WebSocket message `SET_HERALDRY` $\to$ server validates against `HeraldryCatalog`, persists to DB, and broadcasts `heraldry_updated` inside `world_delta` / event stream so all connected clients re-skin the remote player's suit, buggy, and flags live without reconnecting.

---

## 5. Phased Implementation Plan

### Phase 1: Heraldry Catalog, Palettes & Auto-Assign Logic (`HeraldryCatalog.ts`)
- Define the 16-color `HERALDRY_PALETTES` (Among-Us-style distinct defaults) and 32+ original-IP `HERALDRY_LOGOS`.
- Implement collision-avoiding `assignDistinctPalette(activePalettes)` and validation helpers.

### Phase 2: Procedural Emblem Rasterizer & Entity Skinning (`HeraldryTextureAtlas.ts`, `AstronautSuit.ts`, `OpenBuggy.ts`, `WorldScene.ts`)
- Implement headless-safe `RawTexture` logo rasterizer.
- Wire `applyHeraldry()` on `AstronautSuit`, `OpenBuggy`, and claim/base flags.

### Phase 3: Server Persistence & WebSocket Replication (`database.ts`, `LunarServer.ts`, `NetworkClient.ts`)
- Persist `player_heraldry` in SQLite; auto-assign on `JOIN`; handle `SET_HERALDRY` and replicate `heraldry` in `welcome` and `world_delta`.

### Phase 4: Customizer UI Modal & Live 3D Preview (`AvatarCustomizerUI.ts`, `ClientApp.ts`, `hud.css`)
- Build responsive glassmorphic customizer modal (desktop + mobile touch friendly, $\ge 44\text{px}$ swatches) with category filter for logos, color palette grid, and live preview on the player's suit/buggy.

### Phase 5: Headless Smoke Verification & Build Gate (`smoke-spec46-avatar-heraldry.ts`)
- Verify distinct auto-assignment across 8 simulated players, `RawTexture` generation under `NullEngine`, material tinting on suit/buggy/flag, DB persistence roundtrip, and live `SET_HERALDRY` broadcast.
