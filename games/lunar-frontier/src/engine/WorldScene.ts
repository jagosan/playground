/**
 * Lunar Frontier — Babylon.js 3D world engine.
 *
 * Boots an engine + scene and dresses it as the airless, high-contrast lunar
 * surface of the Second Lunar Rush:
 *
 *  - **Stark sunlight** — a `DirectionalLight` with hard PCF shadows
 *    (`ShadowGenerator`) and no atmospheric scattering to soften it.
 *  - **Earthshine** — a whisper of `HemisphericLight` (~0.08 intensity,
 *    earth-blue) standing in for the sunlit Earth's reflected glow.
 *  - **Deep-space sky** — pure black clear colour plus a procedural star dome
 *    (unlit emissive quads on a giant sphere shell; no points cloud needed).
 *  - **Regolith terrain** — a heightmap mesh whose macro relief comes from
 *    `LunarWorldGenerator.elevationAt()` (datum plain, crater bowls, rim
 *    bumps) with deterministic fbm micro-texturing on top, wearing a
 *    three-frequency procedural PBR material (Spec 23 §2.1, ADR-023-1):
 *      • macro albedo (512²) — mare basalt lowlands vs highland anorthosite
 *        & crater ejecta rays, tiled 1× across the patch;
 *      • meso detail map (256²) — craterlet depressions & clasts,
 *        `detailMap` at 16× tiling;
 *      • micro-grit normal (256²) — multi-octave facets & craterlet ridges,
 *        UV-tiled 64× (spec 14 §3.2) so texels stay ~6 cm.
 *    All three are pure typed-array `RawTexture`s — NullEngine-safe, no DOM.
 *  - **Active optical visor (Spec 23 §2.3, ADR-023-3)** — the shadow floor is
 *    lifted to a washed-out slate grey (regolith emissive 0.12/0.12/0.14)
 *    under 0.45-intensity earthshine, and a Hapke retroreflective opposition
 *    surge raises `directIntensity`/`specularIntensity` when the camera view
 *    aligns with the sun vector (zero phase angle).
 *  - **Camera rig** — the EVA/vehicle `CameraRig` (first person, third
 *    person, vehicle chase) wired to the scene.
 *
 * Frame convention (shared with `CameraRig`, `TraversalPhysics`,
 * `LunarWorldGenerator`): world metres `(x, y, z↑)` map to Babylon
 * `(x, z↑, -y)`. `getGroundHeightAt(x, y)` answers in the *world* frame.
 *
 * Headless-resilient: `init()` accepts a raw engine (e.g. `NullEngine`), a
 * canvas, or nothing at all (falls back to `NullEngine` when no DOM exists),
 * so CI smoke tests run without a browser.
 *
 * Usage (browser):
 *   const world = new WorldScene({ seed: 'mala-voyage-2431' });
 *   world.init(document.querySelector('canvas')!);
 *   world.runRenderLoop();
 * Usage (headless test):
 *   const world = new WorldScene();
 *   world.init(new NullEngine());
 *   world.render();
 */

import '@babylonjs/core/Shaders/default.vertex.js';
import '@babylonjs/core/Shaders/default.fragment.js';
import '@babylonjs/core/Shaders/pbr.vertex.js';
import '@babylonjs/core/Shaders/pbr.fragment.js';
import '@babylonjs/core/Shaders/shadowMap.vertex.js';
import '@babylonjs/core/Shaders/shadowMap.fragment.js';

import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';
import { Engine } from '@babylonjs/core/Engines/engine.js';
import { AbstractEngine } from '@babylonjs/core/Engines/abstractEngine.js';
import { Color3, Color4 } from '@babylonjs/core/Maths/math.color.js';
import { Matrix, Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector.js';
import { Constants } from '@babylonjs/core/Engines/constants.js';
import { Scene } from '@babylonjs/core/scene.js';
import { DirectionalLight } from '@babylonjs/core/Lights/directionalLight.js';
import { HemisphericLight } from '@babylonjs/core/Lights/hemisphericLight.js';
import { SpotLight } from '@babylonjs/core/Lights/spotLight.js';
import { ShadowGenerator } from '@babylonjs/core/Lights/Shadows/shadowGenerator.js';
import { PBRMaterial } from '@babylonjs/core/Materials/PBR/pbrMaterial.js';
import { Material } from '@babylonjs/core/Materials/material.js';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial.js';
import { RawTexture } from '@babylonjs/core/Materials/Textures/rawTexture.js';
import { Mesh } from '@babylonjs/core/Meshes/mesh.js';
// Babylon v9 side-effect module: registers the thin-instance members
// (thinInstanceSetBuffer / thinInstanceCount / thinInstanceRefreshBoundingInfo)
// on Mesh.prototype. Without it the tree-shaken build leaves them missing.
import '@babylonjs/core/Meshes/thinInstanceMesh.js';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder.js';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode.js';
import { VertexData } from '@babylonjs/core/Meshes/mesh.vertexData.js';
import type { AbstractMesh } from '@babylonjs/core/Meshes/abstractMesh.js';

// Spec 38 Phase 2/3: procedural subterranean base (shaft + unlocked tier chambers) & rotary core drill.
import {
  SubterraneanChamberBuilder,
} from '../base/SubterraneanChamberBuilder.ts';
import {
  CoreMiningRig,
  type CoreMiningRigOptions,
} from '../base/CoreMiningRig.ts';
import type { DepthTierIndex } from '../base/SubterraneanExcavator.ts';
import {
  LunarWorldGenerator,
  ROCK_ARCHETYPE_SIZES,
  type WorldSnapshot,
  type ScrapSite,
  type ScrapComponent,
  type Vec3,
  type RockArchetype,
  type RockFieldSnapshot,
} from '../world/LunarWorldGenerator.ts';
import { CameraRig, worldToBabylon, babylonToWorld, type CameraMode } from './CameraRig.ts';
import {
  TransportLander,
  type TransportLanderOptions,
} from '../entities/TransportLander.ts';
import {
  NPCProspectorBot,
  planNPCBotFleet,
  type NPCBotConfig,
} from '../entities/NPCProspectorBot.ts';
// Spec 47 Phase 1: network peer puppet rigs (scene registry + lifetime owner).
import { RemotePeerRig, type RemotePeerRigOptions } from '../entities/RemotePeerRig.ts';
// Spec 25 §2.4: derelict rival-team outposts (ruins are world furniture,
// built from the generated snapshot — never invented client-side).
import { RivalBases, type RivalBasesOptions } from '../infrastructure/RivalBases.ts';
// Spec 26 §3.1: X-Corp Citadel "The Obsidian Apex" (fixed canonical seat,
// defense perimeter answers before the mesh build).
import {
  XCorpCitadel,
  type CitadelOptions,
  type CitadelPerimeterStatus,
} from '../infrastructure/XCorpCitadel.ts';
// Spec 26 §3.2: High-Speed Maglev guideway + Apex Express consist (spline
// kinematics answer before the mesh build; Phase 3's heist anchor).
import {
  HighSpeedMaglev,
  type MaglevOptions,
} from '../infrastructure/HighSpeedMaglev.ts';
// Spec 27 §3.1: Mare Mass Accelerator "The Gauss Needle" (caldera-rim seat,
// 2-axis articulation + capacitor spool kinematics answer before the mesh build).
import { MassAccelerator } from '../infrastructure/MassAccelerator.ts';
// Spec 27 §3.2: Orbital Transport System (deterministic 90–120 s transit
// schedule, firing windows and capture-cone kinematics answer before the mesh build).
import { OrbitalTransportSystem } from '../infrastructure/OrbitalTransportSystem.ts';
// Spec 29 §3: Frontier Radio Tower "X-Corp Transmission Relay 04" (52 m lattice
// spire; ladder bounds, proximity envelopes and beacon pulse law answer before
// the mesh build; Phase 3's CLIMBING anchor).
import {
  RadioTower,
  RADIO_TOWER_DEFAULTS,
  type RadioTowerOptions,
} from '../infrastructure/RadioTower.ts';
// Spec 39 Phase 1: base power bus + sun-tracking solar arrays (tracking slerp,
// cosine generation law, battery integration and persistence contracts all
// answer before the mesh build).
import {
  BasePowerGrid,
  SOLAR_FARM_ANCHOR,
  type PowerFlow,
} from '../base/BasePowerGrid.ts';
import {
  TrackingSolarArray,
  type SolarFarmAssembly,
} from '../base/TrackingSolarArray.ts';
// Spec 39 Phase 2: water refining & electrolysis engine + PLSS refill gantry.
import {
  WaterPurifier,
  WATER_PURIFIER_GANTRY_ANCHOR,
  type PlssRefillTarget,
  type WaterPurifierFlow,
} from '../base/WaterPurifier.ts';
// Spec 39 Phase 3: subterranean hydroponic vats & growth cycling (glass
// bioreactor columns, swirl-bubble aeration, pantry auto-spawn state machine).
import {
  HYDROPONICS_ANCHOR,
  LifeSupportHydroponics,
  type HydroponicsFlow,
} from '../base/LifeSupportHydroponics.ts';
import { PointLight } from '@babylonjs/core/Lights/pointLight.js';
import { ParticleSystem } from '@babylonjs/core/Particles/particleSystem.js';
import {
  resolveHeraldryColors,
  sanitizePlayerHeraldry,
  type PlayerHeraldry,
} from '../cosmetics/HeraldryCatalog.ts';
import {
  createHeraldryColor3,
  getHeraldryTextureAtlas,
} from '../cosmetics/HeraldryTextureAtlas.ts';

/** Spec 46 Phase 2: whether a hoisted pennant marks a field ClaimBeacon or a Home Base entrance. */
export type HeraldryFlagKind = 'claim_beacon' | 'base_banner';

/** Spec 46 Phase 2: placement & sizing parameters for a procedural heraldry flag. */
export interface HeraldryFlagOptions {
  /** Unique identifier (e.g. `claim-he3-01` or `base-banner-alpha`). */
  id: string;
  /** World-frame X coordinate (metres). */
  worldX: number;
  /** World-frame Y coordinate (metres). */
  worldY: number;
  /** Optional explicit Z elevation (clamped via raise-never-bury against terrain elevation). */
  worldZ?: number;
  /** Default `'claim_beacon'`. */
  kind?: HeraldryFlagKind;
  /** Override mast height in metres (default 4.2 for claim_beacon, 7.5 for base_banner). */
  poleHeight?: number;
  /** Override flag cloth width in metres (default 1.8 for claim_beacon, 3.0 for base_banner). */
  flagWidth?: number;
  /** Override flag cloth height in metres (default 0.9 for claim_beacon, 1.5 for base_banner). */
  flagHeight?: number;
  /** Initial yaw orientation in radians (default 0). */
  yawRad?: number;
}

/** Spec 46 Phase 2: live hoisted claim flag / base banner assembly. */
export interface HeraldryFlagEntry {
  readonly id: string;
  readonly kind: HeraldryFlagKind;
  readonly root: TransformNode;
  readonly pole: Mesh;
  readonly cloth: Mesh;
  readonly beaconBulb: Mesh;
  readonly beaconMat: PBRMaterial;
  readonly worldPosition: { x: number; y: number; z: number };
  heraldry: PlayerHeraldry;
  baseClothYaw: number;
  phaseOffset: number;
}

/**
 * Spec 39 Phase 3: procedural Tier 1 hydroponic vat row returned by
 * {@link WorldScene.buildHydroponicVats}. `particleSystems` stay empty under
 * `NullEngine` (GPU particles skipped); `bubbleFallbacks` carries one
 * lightweight TransformNode per column so headless harnesses exercise the
 * same lifecycle with zero canvas/GLB dependencies.
 */
export interface HydroponicVatsAssembly {
  root: TransformNode;
  meshes: Mesh[];
  materials: PBRMaterial[];
  /** Magenta/cyan growth-glow point lights (always built, NullEngine-safe). */
  lights: PointLight[];
  /** Per-column swirl-bubble GPU particle systems (empty under NullEngine). */
  particleSystems: ParticleSystem[];
  /** Per-column bubble fallback nodes (populated under NullEngine). */
  bubbleFallbacks: TransformNode[];
  /** Colony pantry crate mesh receiving automatic food-pack spawns. */
  pantryCrate: Mesh;
  worldPosition: { x: number; y: number; z: number };
}

// ---------------------------------------------------------------------------
// Options & tuning
// ---------------------------------------------------------------------------

export interface WorldSceneOptions {
  /** World seed for `LunarWorldGenerator` (default `mala-voyage-2431`). */
  seed?: string | number;
  /** Terrain patch side length in metres (default 1024). */
  terrainSize?: number;
  /** Terrain grid resolution per side (default 193 → ~5.4 m/vertex). */
  terrainResolution?: number;
  /** Terrain patch origin (world x, y) — generator coords (default 0, 0). */
  terrainOrigin?: { x: number; y: number };
  /**
   * Spec 25 §2.1: build the outer planetary-crust skirt (default `true`).
   * Keep the 1024 m high-res patch exactly as-is; the skirt is an *additional*
   * LOD mesh from r = 500 m outward to the horizon at r = 12 000 m. Pass a
   * partial {@link TerrainSkirtConfig} to override the ring schedule, or
   * `false` to disable (harness A/B).
   */
  terrainSkirt?: boolean | Partial<TerrainSkirtConfig>;
  /**
   * Amplitude of the fbm micro-relief in metres (default 0.22). Spec 16 §2.3
   * tames the old 1.1 m amplitude: at 1.1 m the high-frequency fbm turned open
   * plains into a dense mogul field that shook the buggy continuously.
   */
  microRelief?: number;
  /** Sun shadow map size (default 1024; 0 disables shadows entirely). */
  shadowMapSize?: number;
  /** Sun light intensity (default 2.2 — balanced natural sunlight per Spec 21 §2.2). */
  sunIntensity?: number;
  /** Earthshine fill intensity (default 0.45 — active optical visor fill per Spec 23 §2.3). */
  earthshineIntensity?: number;
  /** Star dome radius in metres (default 6000; keep < camera maxZ). */
  starDomeRadius?: number;
  /** Number of stars (default 900). */
  starCount?: number;
  /** Initial camera mode for the rig (default `eva_third_person`, Spec 34 §2.2). */
  cameraMode?: CameraMode;
  /** Extra metres above ground the camera spawns at (default 1.7). */
  spawnClearance?: number;
  /** Skip console chatter in CI. */
  silent?: boolean;
}

/** Sun azimuth/elevation of the frontier site, radians (low, harsh light). */
const SUN_DIRECTION = { azimuth: -2.4, elevation: 0.42 };

/**
 * Spec 23 §2.2 / ADR-023-2: vertical flattening per clast archetype applied
 * to the base polyhedron (and mirrored by the instance placement so the
 * clast straddles the terrain surface). Pebbles stay nearly spherical;
 * boulders settle into wide talus blocks. Exported for harness assertions.
 */
export const ROCK_HEIGHT_FLATTEN: Record<RockArchetype, number> = {
  pebble: 0.72,
  rock: 0.78,
  boulder: 0.85,
};

/**
 * Spec 23 Phase 3: fraction of its own diameter a clast centre is pushed
 * BELOW the local ground line, so every instance visibly straddles the
 * surface — never floats on the heightmap, never sinks out of frame.
 * Exported so headless harnesses can assert elevation clamping exactly.
 */
export const ROCK_SINK_RATIO = 0.3;

/**
 * Spec 16 §2.3 / ADR-016-3: metres the sun's shadow origin is pulled *back*
 * along −d̂ from the focus target, keeping the tight 120 m ortho box centred
 * on the player (≈ 5.9 cm shadow texels at a 2048 map — razor vacuum shadows
 * instead of the old 4000 m box's ~2 m blur blobs).
 */
const SUN_FOCUS_DISTANCE = 80;

/** Spec 16 §2.3: tight shadow box around the focus target, metres. */
const SUN_SHADOW_FRUSTUM_SIZE = 120;

// ---------------------------------------------------------------------------
// Spec 25 §2.1 — macro terrain skirt & continuous planetary crust
// ---------------------------------------------------------------------------

/** Mean lunar radius in metres (spherical curvature model, Spec 25 §2.1). */
export const MOON_RADIUS_M = 1737400;

/**
 * Sag of the lunar surface below the local tangent plane at r metres from
 * the patch centre (Spec 25 §2.1): `drop = r² / (2·R_moon)` — 7.2 cm at
 * r = 500 m, 12 cm at r = 650 m, 41.4 m at r = 12 km (near the 1.7 m eye
 * horizon at r ≈ 2.4 km sits comfortably inside the skirt). Exported so
 * headless harnesses can assert the curvature law literally.
 */
export function lunarCurvatureDropM(r: number): number {
  const d = Number.isFinite(r) ? Math.abs(r) : 0;
  return (d * d) / (2 * MOON_RADIUS_M);
}

/**
 * Spec 25 §2.1 tuning for the outer planetary-crust skirt. `radii` is the
 * monotonically increasing ring schedule (first entry = inner seam at
 * r = 500 m, last = outer horizon at r = 12 000 m); `segments[i]` is the
 * angular segment count of the band *between* `radii[i]` and `radii[i+1]`
 * — progressive geometric decimation outward (LOD).
 */
export interface TerrainSkirtConfig {
  radii: number[];
  segments: number[];
}

/**
 * Default ring schedule (Spec 25 §2.1): r = 500 → 12 000 m in seven
 * constant-arc bands; angular resolution halves as band radius doubles
 * (~50 m arc spacing at every ring, 128 → 8 segments), so vertex density
 * per solid angle stays constant while the triangle count stays ~1.5 k.
 */
export const DEFAULT_SKIRT_CONFIG: TerrainSkirtConfig = {
  radii: [500, 650, 900, 1400, 2400, 4500, 7500, 12000],
  segments: [128, 64, 32, 32, 16, 16, 8],
};

/**
 * Spec 25 §2.1: metres the inner skirt bands are held BELOW the patch's
 * micro-relief crests where the skirt passes beneath the high-res patch
 * (r < 512..724 m), so the low-res crust never pokes through the detailed
 * surface and z-fights. Fades out linearly by `SKIRT_CLEARANCE_FADE_M` so
 * the far skirt sits at the exact `elevationAt − drop` law.
 */
const SKIRT_UNDER_CLEARANCE_M = 0.32;

/** Radius (m) beyond which the skirt follows the pure macro law (clearance = 0). */
const SKIRT_CLEARANCE_FADE_M = 1500;

/**
 * Spec 19 §2.2.3 / Architecture §2.3: payload for one 3D mining-laser burst
 * (emissive beam between the drill emitter and the vein centre + an impact
 * spark flare). Coordinates are physics-frame metres; the scene converts
 * them to Babylon internally.
 */
export interface MiningBeamEffect {
  startPos: { x: number; y: number; z: number };
  endPos: { x: number; y: number; z: number };
  durationMs: number;
  colorHex: string;
}

/** Live bookkeeping record for one spawned laser burst. */
interface MiningEffectRecord extends MiningBeamEffect {
  beam: Mesh;
  flare: Mesh;
  beamMaterial: StandardMaterial;
  flareMaterial: StandardMaterial;
  /** Wall-clock ms at which the burst fades out (also drives the pulse). */
  expiresAt: number;
  startedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

/** Default laser-drill beam colour (HUD cyan, spec 19 §2.2.3). */
const MINING_LASER_COLOR_HEX = '#56e0ff';

/** Default drill burst length in ms (spec 19 §2.2.3). */
const MINING_LASER_DEFAULT_MS = 600;

// ---------------------------------------------------------------------------
// Deterministic value noise (same seed family as the world generator)
// ---------------------------------------------------------------------------

function hash2i(x: number, y: number, seed: number): number {
  let h = (x | 0) * 374761393 + (y | 0) * 668265263 + seed * 1442260339;
  h = (h ^ (h >>> 13)) >>> 0;
  h = Math.imul(h, 1274126177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Smoothstep-interpolated value noise, period-free. */
function valueNoise2(x: number, y: number, seed: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const a = hash2i(xi, yi, seed);
  const b = hash2i(xi + 1, yi, seed);
  const c = hash2i(xi, yi + 1, seed);
  const d = hash2i(xi + 1, yi + 1, seed);
  return a * (1 - u) * (1 - v) + b * u * (1 - v) + c * (1 - u) * v + d * u * v;
}

/** Fractal Brownian motion, 4 octaves, normalised to ~[-1, 1]. */
function fbm2(x: number, y: number, seed: number): number {
  let sum = 0;
  let amp = 1;
  let freq = 1;
  let norm = 0;
  for (let o = 0; o < 4; o++) {
    sum += amp * valueNoise2(x * freq, y * freq, seed + o * 101);
    norm += amp;
    amp *= 0.5;
    freq *= 2.07;
  }
  return (sum / norm) * 2 - 1;
}

// ---------------------------------------------------------------------------
// Seamless periodic noise (Spec 23 §2.1 / ADR-023-1)
// ---------------------------------------------------------------------------

/**
 * Value noise on a *wrapping* integer lattice of side `period`. Sampling
 * `q ∈ [0, period)` covers exactly one lattice period, so any texture built
 * from it tiles without seams; octave stacks may double the sample rate
 * (`q·2^k`) and stay seamless because the doubled span is still an integer
 * number of periods.
 */
function pnoisePeriodic(x: number, y: number, seed: number, period: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const w = (n: number): number => ((n % period) + period) % period;
  const x0 = w(xi);
  const x1 = w(xi + 1);
  const y0 = w(yi);
  const y1 = w(yi + 1);
  const a = hash2i(x0, y0, seed);
  const b = hash2i(x1, y0, seed);
  const c = hash2i(x0, y1, seed);
  const d = hash2i(x1, y1, seed);
  return a * (1 - u) * (1 - v) + b * u * (1 - v) + c * (1 - u) * v + d * u * v;
}

/**
 * Seamless multi-octave fBm over a tile whose noise-space side is `lattice`
 * (`q ∈ [0, lattice)`). Octave k samples at `q·2^k` — still an exact whole
 * number of lattice periods — so the tile wraps cleanly on all four edges.
 * Returned range is ~[-1, 1].
 */
function fbmSeamless(
  x: number,
  y: number,
  seed: number,
  lattice: number,
  octaves = 5,
): number {
  let sum = 0;
  let amp = 1;
  let norm = 0;
  for (let o = 0; o < octaves; o++) {
    const f = 1 << o;
    sum += amp * pnoisePeriodic(x * f, y * f, seed + o * 101, lattice);
    norm += amp;
    amp *= 0.5;
  }
  return (sum / norm) * 2 - 1;
}

/** Gaussian falloff helper: exp(−((v−centre)/width)²). */
function gaussian(v: number, centre: number, width: number): number {
  const t = (v - centre) / width;
  return Math.exp(-t * t);
}

/**
 * Craterlet height contribution at tile-space point (x, y): a shallow bowl
 * (`−(1−(d/r)²)`) ringed by a raised ejecta ridge (Gaussian at d = r). Used
 * by the micro-grit normal and the meso detail map.
 */
function craterletField(
  x: number,
  y: number,
  craters: ReadonlyArray<{ cx: number; cy: number; r: number }>,
): number {
  let h = 0;
  for (const c of craters) {
    const dx = x - c.cx;
    const dy = y - c.cy;
    const d = Math.sqrt(dx * dx + dy * dy);
    if (d > c.r * 1.9) continue;
    if (d < c.r) {
      const t = d / c.r;
      h -= 0.55 * (1 - t * t) * (1 - t * t);
    }
    h += 0.85 * gaussian(d, c.r, c.r * 0.32);
  }
  return h;
}

/** Deterministic interior craterlet layout for a `lattice`-sided tile. */
function tileCraterlets(
  seed: number,
  lattice: number,
  count: number,
  rMin: number,
  rMax: number,
): { cx: number; cy: number; r: number }[] {
  let s = (seed ^ 0x9651ee9) >>> 0;
  const rnd = (): number => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const out: { cx: number; cy: number; r: number }[] = [];
  for (let i = 0; i < count; i++) {
    const r = rMin + rnd() * (rMax - rMin);
    // Keep every craterlet (plus its ridge halo) fully inside the tile so
    // the wrap never has to reproduce partial rims.
    const m = r * 1.9 + lattice * 0.02;
    out.push({
      cx: m + rnd() * (lattice - 2 * m),
      cy: m + rnd() * (lattice - 2 * m),
      r,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Spec 23 §2.3 / ADR-023-3 — visor & Hapke opposition-surge constants
// ---------------------------------------------------------------------------

/**
 * Washed-out slate-grey emissive floor of the regolith under the active
 * optical visor (Spec 23 §2.3): shadows never crush to black.
 */
export const VISOR_EMISSIVE_FLOOR = { r: 0.16, g: 0.16, b: 0.18 } as const;

/** Earthshine ground-bounce tint under visor compensation (Spec 23 §2.3). */
export const VISOR_GROUNDBOUNCE_COLOR = { r: 0.2, g: 0.2, b: 0.22 } as const;

/**
 * Hapke retroreflective opposition-surge model (Spec 23 §2.1.4). At zero
 * phase angle (camera looking straight along the sun vector) the regolith's
 * self-shadow-hiding backscatter brightens the surface; approximated as a
 * `dot^exponent` lobe lifting `directIntensity` from `baseDirect` up to
 * `baseDirect + directGain` and `specularIntensity` from `baseSpecular` up
 * to `baseSpecular + specularGain`.
 */
export const OPPOSITION_SURGE = {
  baseDirect: 1.0,
  directGain: 0.35,
  baseSpecular: 0.25,
  specularGain: 0.45,
  exponent: 6,
} as const;

/**
 * Pure opposition-surge response for a dot product between the camera
 * forward vector and the (normalised) sun direction. `dot = 1` is zero
 * phase angle (backlit, surge peak); `dot ≤ 0` means the sun is behind the
 * camera (no surge). Returns the normalised surge amount in [0, 1].
 */
export function hapkeOppositionSurge(dotForwardSun: number): number {
  if (!Number.isFinite(dotForwardSun) || dotForwardSun <= 0) return 0;
  const d = dotForwardSun > 1 ? 1 : dotForwardSun;
  return Math.pow(d, OPPOSITION_SURGE.exponent);
}

// ---------------------------------------------------------------------------
// Spec 23 §2.1 — procedural texture synthesis (pure typed arrays, no DOM)
// ---------------------------------------------------------------------------

/** Micro-grit grit normal map side (Spec 23 §2.1.3: 256², tiled 64×). */
export const MICRO_GRIT_TEX_SIZE = 256;

/** Meso craterlet/clast detail map side (Spec 23 §2.1.2: 256², tiled 16×). */
export const MESO_DETAIL_TEX_SIZE = 256;

/** Macro mare/highland albedo map side (Spec 23 §2.1.1 / ADR-023-1: 512², 1×). */
export const MACRO_ALBEDO_TEX_SIZE = 512;

/** Mare basalt lowland linear albedo (Spec 23 §2.1.1). */
const MARE_BASALT_ALBEDO = { r: 0.13, g: 0.13, b: 0.14 } as const;

/** Highland anorthosite & ejecta-ray linear albedo (Spec 23 §2.1.1). */
const HIGHLAND_ANORTHITE_ALBEDO = { r: 0.28, g: 0.27, b: 0.26 } as const;

/** Clamp helper for colour bytes. */
function clamp0to1(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * sRGB transfer encode (IEC 61966-2-1). Babylon uploads `gammaSpace` RGBA8
 * textures as `SRGB8_ALPHA8`, so colour textures must carry sRGB-encoded
 * bytes for the *linear* albedos the spec quotes.
 */
function srgbEncode(v: number): number {
  const c = clamp0to1(v);
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

/**
 * Macro albedo variegation map (Spec 23 §2.1.1): 512×512 RGBA, sampled once
 * across the terrain patch (u,v ∈ [0,1) ↔ patch world extents). Mare basalt
 * lowlands (0.13, 0.13, 0.14) transition to highland anorthosite
 * (0.28, 0.27, 0.26) under a smooth FBM gate; every `LunarWorldGenerator`
 * crater throws radial, angularly-noisy ejecta rays (brighter streaks
 * decaying with rim distance) that lighten the terrain downrange. Alpha is
 * opaque; bytes are sRGB-encoded. Deterministic in `seed`.
 */
export function buildMacroAlbedoData(
  seed: number,
  craters: ReadonlyArray<{ center: { x: number; y: number }; radius: number }>,
  origin: { x: number; y: number },
  terrainSize: number,
): Uint8Array {
  const size = MACRO_ALBEDO_TEX_SIZE;
  const data = new Uint8Array(size * size * 4);
  for (let iy = 0; iy < size; iy++) {
    const wy = origin.y + ((iy + 0.5) / size) * terrainSize;
    for (let ix = 0; ix < size; ix++) {
      const wx = origin.x + ((ix + 0.5) / size) * terrainSize;

      // Mare ↔ highland gate: ~550 m FBM blobs, smoothstepped to avoid hard
      // albedo seams across the plains.
      const mare = fbm2(wx * 0.0018, wy * 0.0018, seed);
      const gate = mare * 0.5 + 0.5;
      let highland = clamp0to1((gate - 0.34) / 0.32) * 0.85;

      // Crater ejecta rays: `ARMS` broad streaks per crater, angularly
      // wobbled by low-frequency noise, brightest just past the rim and
      // fading as 1/sqrt(d) out to 6·R.
      for (const c of craters) {
        const dx = wx - c.center.x;
        const dy = wy - c.center.y;
        const d2 = dx * dx + dy * dy;
        const R = c.radius;
        if (d2 > 36 * R * R || d2 < 1e-6) continue;
        const d = Math.sqrt(d2);
        if (d < R * 0.55) continue; // rays start beyond the bowl floor
        const ang = Math.atan2(dy, dx);
        const wobble = fbm2(wx * 0.012, wy * 0.012, seed + 913) * 2.2;
        const streak = Math.pow(Math.abs(Math.cos(2.5 * ang + wobble)), 3);
        const near = clamp0to1((d / R - 0.55) / 0.6); // fade in across the rim
        const decay = near / Math.sqrt(d / R);
        highland += streak * decay * 0.42;
      }

      // Fine mottling so the units never read as flat paint.
      highland = clamp0to1(highland + fbm2(wx * 0.02, wy * 0.02, seed + 31) * 0.08);

      const t = highland;
      const o = (iy * size + ix) * 4;
      data[o] = Math.round(
        srgbEncode(MARE_BASALT_ALBEDO.r + (HIGHLAND_ANORTHITE_ALBEDO.r - MARE_BASALT_ALBEDO.r) * t) * 255,
      );
      data[o + 1] = Math.round(
        srgbEncode(MARE_BASALT_ALBEDO.g + (HIGHLAND_ANORTHITE_ALBEDO.g - MARE_BASALT_ALBEDO.g) * t) * 255,
      );
      data[o + 2] = Math.round(
        srgbEncode(MARE_BASALT_ALBEDO.b + (HIGHLAND_ANORTHITE_ALBEDO.b - MARE_BASALT_ALBEDO.b) * t) * 255,
      );
      data[o + 3] = 255;
    }
  }
  return data;
}

/**
 * Micro-grit normal map (Spec 23 §2.1.3): 256×256 RGBA raw normal texels
 * (RG = xy slope, B = z, A opaque) baked from a seamless 5-octave FBM base,
 * interior craterlet depressions with raised ejecta ridges, and sharp
 * angular agglutinate facets. Tiles 64× across the patch (16 m/tile →
 * ~6.25 cm per texel). Deterministic in `seed`; no DOM/WebGL requirements.
 */
export function buildMicroGritNormalData(seed: number): Uint8Array {
  const size = MICRO_GRIT_TEX_SIZE;
  const lattice = 32; // noise-space tile side; wraps seamlessly
  const step = lattice / size;
  const data = new Uint8Array(size * size * 4);
  const lets = tileCraterlets(seed, lattice, 14, lattice * 0.045, lattice * 0.16);

  // Height field first (wrap-safe central differences need neighbours).
  const heights = new Float32Array(size * size);
  for (let iy = 0; iy < size; iy++) {
    const y = (iy + 0.5) * step;
    for (let ix = 0; ix < size; ix++) {
      const x = (ix + 0.5) * step;
      const base = fbmSeamless(x, y, seed, lattice, 5) * 0.55;
      const craters = craterletField(x, y, lets) * 0.35;
      // Sharp facet term: folded high-frequency band yields angular grains
      // and powder micro-ridges (rake/bootprint-edge feel).
      const fold = fbmSeamless(x, y, seed ^ 0xfa2, lattice, 4);
      const facets = (1 - Math.abs(fold)) * 0.34;
      heights[iy * size + ix] = base + craters + facets;
    }
  }

  for (let iy = 0; iy < size; iy++) {
    const ym = ((iy - 1 + size) % size) * size;
    const yp = ((iy + 1) % size) * size;
    for (let ix = 0; ix < size; ix++) {
      const xm = (ix - 1 + size) % size;
      const xp = (ix + 1) % size;
      const row = iy * size;
      // Height-field normal: n = normalize(−∂h/∂x, −∂h/∂y, nz). The
      // exaggerated xy gain (raking vacuum sunlight) is applied downstream
      // via `bump.level`, matching the spec-14 contract.
      const nx = -(heights[row + xp] - heights[row + xm]) * 4.2;
      const ny = -(heights[yp + ix] - heights[ym + ix]) * 4.2;
      const nz = 1.6;
      const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
      const o = (row + ix) * 4;
      data[o] = Math.round((nx / len) * 0.5 * 255 + 127.5);
      data[o + 1] = Math.round((ny / len) * 0.5 * 255 + 127.5);
      data[o + 2] = Math.round((nz / len) * 255);
      data[o + 3] = 255;
    }
  }
  return data;
}

/**
 * Meso detail map (Spec 23 §2.1.2): 256×256 RGBA packed for Babylon's PBR
 * detail shader — `R` albedo detail (0.5 = neutral, clast mounds brighter),
 * `G`/`A` normal xy (the shader reads `.wy`), `B` roughness (0.5 = keep
 * base; craterlet dust rougher, glassy clast mounds smoother). Contains
 * 0.5–3 m craterlet depressions, clast mounds and crumbly ejecta blankets;
 * tiles 16× across the patch. Deterministic in `seed`; NullEngine-safe.
 */
export function buildMesoDetailData(seed: number): Uint8Array {
  const size = MESO_DETAIL_TEX_SIZE;
  const lattice = 16; // 64 m tile / 4 m per lattice unit
  const step = lattice / size;
  const data = new Uint8Array(size * size * 4);
  const lets = tileCraterlets(seed, lattice, 10, 0.12, 0.75); // 0.5–3 m craters

  const heights = new Float32Array(size * size);
  const clast = new Float32Array(size * size);
  for (let iy = 0; iy < size; iy++) {
    const y = (iy + 0.5) * step;
    for (let ix = 0; ix < size; ix++) {
      const x = (ix + 0.5) * step;
      const i = iy * size + ix;
      heights[i] = craterletField(x, y, lets) + fbmSeamless(x, y, seed + 7, lattice, 4) * 0.22;
      // Clast mounds: thresholded mid-frequency noise → crumbly boulder
      // clusters & ejecta blankets (sharp edges, then softly feathered).
      const n = fbmSeamless(x, y, seed ^ 0xc1a57, lattice, 4) * 0.5 + 0.5;
      clast[i] = clamp0to1((n - 0.56) / 0.22);
    }
  }

  for (let iy = 0; iy < size; iy++) {
    const ym = ((iy - 1 + size) % size) * size;
    const yp = ((iy + 1) % size) * size;
    for (let ix = 0; ix < size; ix++) {
      const xm = (ix - 1 + size) % size;
      const xp = (ix + 1) % size;
      const i = iy * size + ix;
      // h + clast mounds lift the surface: steeper slopes on the mounds.
      const h = (v: number) => v + clast[i] * 0.2;
      const nx = -(h(heights[iy * size + xp]) - h(heights[iy * size + xm])) * 2.6;
      const ny = -(h(heights[yp + ix]) - h(heights[ym + ix])) * 2.6;
      const nz = 1.0;
      const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
      // Channel packing per openpbr detail blend (see material.detailMap
      // shader: detailNormalRG = detailColor.wy, roughness from .b, albedo
      // from .r — 0.5 is the neutral value in every non-normal channel).
      // Roughness stays neutral except where it matters: glassy clast
      // mounds smooth (specular glitter under raking sun), craterlet-floor
      // dust (negative heights) rougher.
      const albedo = clamp0to1(0.5 + clast[i] * 0.22 + heights[i] * 0.06);
      const dustRough = Math.min(0, heights[i]) * -0.5;
      const roughness = clamp0to1(0.5 - clast[i] * 0.3 + dustRough);
      data[i * 4] = Math.round(albedo * 255);
      data[i * 4 + 1] = Math.round((nx / len) * 0.5 * 255 + 127.5);
      data[i * 4 + 2] = Math.round(roughness * 255);
      data[i * 4 + 3] = Math.round((ny / len) * 0.5 * 255 + 127.5);
    }
  }
  return data;
}

// ---------------------------------------------------------------------------
// Spec 37 Phase 5: Outpost Maintenance Bay (world furniture)
// ---------------------------------------------------------------------------

/** Canonical seat of the outpost maintenance bay, adjacent to the Trading Post. */
export const MAINTENANCE_BAY_POSITION = { x: 240, y: -160 } as const;

/** Proximity ring radius around {@link MAINTENANCE_BAY_POSITION} (m). */
export const MAINTENANCE_BAY_RADIUS_M = 12;

/** Hydraulic lift deck footprint: 7 m × 4.5 m, raised 0.35 m over the pad. */
export const MAINTENANCE_BAY_LIFT = { width: 7, length: 4.5, height: 0.35 } as const;

/** Texture size for the procedural diamond-plate deck map (px). */
const DIAMOND_PLATE_TEX_SIZE = 128;

/**
 * Procedural diamond-plate steel map (NullEngine-safe typed-array upload).
 * Grey brushed-steel base with bright raised diamond lozenges on a staggered
 * grid — one texture tile ≈ one 0.7 m plate panel once the deck applies its
 * UV scale.
 */
export function buildDiamondPlateData(size: number = DIAMOND_PLATE_TEX_SIZE): Uint8Array {
  const data = new Uint8Array(size * size * 4);
  const cell = size / 4; // 4×4 plate panels per tile
  for (let iy = 0; iy < size; iy++) {
    for (let ix = 0; ix < size; ix++) {
      const i = (iy * size + ix) * 4;
      // Brushed-steel base with faint horizontal streaks.
      const streak = ((ix * 7 + iy * 13) % 11) * 1.6;
      let r = 118 + streak;
      let g = 121 + streak;
      let b = 127 + streak;
      // Diamond lozenge: |u|+|v| in a staggered cell < 0.42 → raised stud.
      const stagger = Math.floor(iy / cell) % 2 === 0 ? 0 : cell / 2;
      const u = Math.abs(((ix + stagger) % cell) - cell / 2) / (cell / 2);
      const v = Math.abs((iy % cell) - cell / 2) / (cell / 2);
      if (u + v < 0.84) {
        // Bright facet face with a darker shadowed lower-right edge.
        const edge = u + v > 0.62 ? -26 : 22;
        r += edge;
        g += edge;
        b += edge;
      }
      data[i] = Math.max(0, Math.min(255, Math.round(r)));
      data[i + 1] = Math.max(0, Math.min(255, Math.round(g)));
      data[i + 2] = Math.max(0, Math.min(255, Math.round(b)));
      data[i + 3] = 255;
    }
  }
  return data;
}

/** Live assembly of the outpost maintenance bay (built once, disposed on teardown). */
export interface MaintenanceBayAssembly {
  /** Root transform placed at (bay centre, pad surface) in the Babylon frame. */
  root: TransformNode;
  /** Every mesh in the assembly (harness readback / shadow-caster audit). */
  meshes: Mesh[];
  /** The four overhead halogen floodlights over the lift bay. */
  lights: SpotLight[];
  /** Bay seat in the physics frame (x, y). */
  center: { x: number; y: number };
  /** Proximity-ring radius (m). */
  radiusM: number;
  /** Pad-surface elevation (world-frame metres) after the terrain clamp. */
  padTopZ: number;
}

// ---------------------------------------------------------------------------
// WorldScene
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Spec 48 Phase 4 — persistent colony rendering view-models
// ---------------------------------------------------------------------------

/** One installed base module as the persistent-bases renderer needs it. */
export interface PersistentColonyModuleView {
  moduleId: string;
  /** Module kind string (`solar_array`, `battery_vault`, …). */
  kind: string;
  /** World-space anchor (x/y lateral, z up) of the module. */
  x: number;
  y: number;
  z: number;
  /** Yaw in radians; deterministic per-kind default when omitted. */
  yaw?: number;
}

/** One persistent player base (+ modules) to render in the shared world. */
export interface PersistentColonyView {
  baseId: string;
  ownerId: string;
  name: string;
  /** World-space base anchor (x/y lateral, z up). */
  x: number;
  y: number;
  z: number;
  /** True when the local player owns this colony (amber vs neighbour beacon). */
  isOwn?: boolean;
  modules: readonly PersistentColonyModuleView[];
}

/** Beacon colours: own colony amber, neighbour colonies cyan. */
export const COLONY_BEACON_OWN_COLOR: Readonly<{ r: number; g: number; b: number }> = {
  r: 1.0,
  g: 0.72,
  b: 0.29,
};
export const COLONY_BEACON_NEIGHBOR_COLOR: Readonly<{ r: number; g: number; b: number }> = {
  r: 0.35,
  g: 0.9,
  b: 1.0,
};

/** Landing-pad diameter (m) under each persistent colony. */
export const COLONY_PAD_DIAMETER_M = 12;

/**
 * Deterministic module palette + shape per base-module kind — pure data so
 * headless harnesses can assert the archetype without a renderer.
 */
export const COLONY_MODULE_STYLES: Readonly<
  Record<string, { shape: 'box' | 'panel' | 'cylinder' | 'cone'; color: readonly number[] }>
> = {
  solar_array: { shape: 'panel', color: [0.16, 0.24, 0.52] },
  battery_vault: { shape: 'box', color: [0.72, 0.78, 0.22] },
  water_purifier: { shape: 'cylinder', color: [0.18, 0.62, 0.66] },
  hydroponic_vat: { shape: 'box', color: [0.24, 0.66, 0.34] },
  core_shaft: { shape: 'cylinder', color: [0.2, 0.2, 0.24] },
  regolith_smelter: { shape: 'box', color: [0.88, 0.44, 0.12] },
  garage_bay: { shape: 'box', color: [0.52, 0.54, 0.58] },
  storage_hopper: { shape: 'cone', color: [0.66, 0.42, 0.28] },
};

/** Fallback style for unknown module kinds (forward-compatible render). */
export const COLONY_MODULE_STYLE_FALLBACK: Readonly<{
  shape: 'box' | 'panel' | 'cylinder' | 'cone';
  color: readonly number[];
}> = { shape: 'box', color: [0.45, 0.47, 0.5] };

/** Deterministic string hash (FNV-1a, 32-bit) — module yaw variation seed. */
export function colonyStringHash32(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export class WorldScene {
  readonly options: Required<
    Pick<
      WorldSceneOptions,
      | 'terrainSize'
      | 'terrainResolution'
      | 'microRelief'
      | 'shadowMapSize'
      | 'sunIntensity'
      | 'earthshineIntensity'
      | 'starDomeRadius'
      | 'starCount'
      | 'spawnClearance'
    >
  > &
    WorldSceneOptions;

  private engine: AbstractEngine | null = null;
  private scene: Scene | null = null;
  private ownsEngine = false;
  private disposed = false;

  private worldGen: LunarWorldGenerator;
  private snapshot: WorldSnapshot | null = null;

  private sun: DirectionalLight | null = null;
  private earthshine: HemisphericLight | null = null;
  private shadowGen: ShadowGenerator | null = null;

  private regolithMaterial: PBRMaterial | null = null;
  private starMaterial: StandardMaterial | null = null;
  private bumpTexture: RawTexture | null = null;
  /** Spec 23 §2.1.1 — 512² mare/highland macro albedo (1× across the patch). */
  private albedoTexture: RawTexture | null = null;
  /** Spec 23 §2.1.2 — 256² meso craterlet/clast detail map (16× tiling). */
  private mesoDetailTexture: RawTexture | null = null;

  private terrainRoot: TransformNode | null = null;
  private terrainMesh: Mesh | null = null;
  /**
   * Spec 25 §2.1: outer planetary-crust skirt (LOD rings r = 500 → 12 000 m
   * sagging on the lunar sphere). Undefined before `init()` and after
   * `dispose()`; see {@link getTerrainSkirtMesh}.
   */
  private terrainSkirtMesh: Mesh | undefined = undefined;
  /** Dedicated regolith-family PBR for the skirt (shares the visor emissive floor). */
  private skirtMaterial: PBRMaterial | undefined = undefined;
  private starDome: Mesh | null = null;

  /** Heightmap cache [row-major (iy * res + ix)] in world metres. */
  private heightCache: Float32Array | null = null;

  private rig: CameraRig | null = null;
  /** Scratch vector for the opposition-surge dot product (no per-frame alloc). */
  private readonly scratchSurge = new Vector3(0, 0, 0);
  private entities = new Set<AbstractMesh>();
  private renderLoopStarted = false;
  /**
   * Spec 19 §2.2.3: live mining-laser bursts (beam + impact flare). Each
   * self-destructs on its own wall-clock timer and fades via `render()`.
   */
  private miningEffects: MiningEffectRecord[] = [];
  /** Procedural scrap sites (Spec 21 §2.1). */
  private scrapRoots = new Map<string, { root: TransformNode; beacon?: Mesh; meshes: Mesh[] }>();

  // -- Spec 23 §2.2 / ADR-023-2: thin-instance clast fields ------------------
  /** Root container for all three rock archetype meshes (one TransformNode). */
  private rockFieldRoot: TransformNode | null = null;
  /**
   * One Mesh per archetype (pebble / rock / boulder). Each carries all its
   * instances via `thinInstanceSetBuffer("matrix", …)` → 3 draw calls total.
   */
  private rockMeshes: Partial<Record<RockArchetype, Mesh>> = {};
  /** Raw float matrix buffers (kept alive so NullEngine never GC's them). */
  private rockMatrixBuffers: Partial<Record<RockArchetype, Float32Array>> = {};
  /** Shared faceted-clast PBR material for all three archetype meshes. */
  private rockMaterial: PBRMaterial | null = null;
  /** Generator snapshot used to build the current clast field (harness readback). */
  private rockFieldSnapshot: RockFieldSnapshot | null = null;
  /** Total thin instances spawned across all archetypes (harness readback). */
  private rockTotalInstances = 0;

  /**
   * Spec 24 Phase 1: the mounted transport lander (null until
   * `mountTransportLander`, re-nulled after dispose).
   */
  private transportLander: TransportLander | null = null;

  /**
   * Spec 25 §2.3: autonomous NPC prospector fleet (empty until
   * {@link spawnNPCBotFleet}; every entry disposed by `dispose()`).
   */
  private npcBots: NPCProspectorBot[] = [];
  /** Spec 47 Phase 1: live remote peer puppet rigs, keyed by network id. */
  private readonly remotePeerRigs = new Map<string, RemotePeerRig>();
  /**
   * Spec 48 Phase 4: persistent player colonies (bases + modules) currently
   * rendered in the shared world, keyed by base id. Each entry owns a
   * TransformNode root + the procedural meshes so `base_updated` re-hydration
   * can rebuild one colony in place without touching the rest.
   */
  private readonly persistentColonies = new Map<string, {
    root: TransformNode;
    meshes: Mesh[];
    fingerprint: string;
  }>();
  /** Spec 25 §2.4: derelict rival-team outposts (null before build / after dispose). */
  private rivalBases: RivalBases | null = null;
  /** Spec 25 §2.4: accumulated seconds driving beacon/capacitor flicker. */
  private rivalBasesElapsed = 0;
  /** Spec 26 §3.1: X-Corp Citadel (null before {@link buildXCorpCitadel} / after dispose). */
  private xcorpCitadel: XCorpCitadel | null = null;
  /** Spec 26 §3.2: High-Speed Maglev line (null before {@link buildHighSpeedMaglev} / after dispose). */
  private highSpeedMaglev: HighSpeedMaglev | null = null;
  /** Spec 27 §3.1: Mare Mass Accelerator (null before {@link buildMassAccelerator} / after dispose). */
  private massAccelerator: MassAccelerator | null = null;
  /** Spec 27 §3.2: orbital freight traffic (null before {@link buildOrbitalTransportSystem} / after dispose). */
  private orbitalTransport: OrbitalTransportSystem | null = null;
  /** Spec 29: Frontier Radio Tower (null before {@link buildRadioTower} / after dispose). */
  private radioTower: RadioTower | null = null;
  /**
   * Spec 37 Phase 5: outpost maintenance bay beside the Trading Post (null
   * before {@link buildMaintenanceBay} / after dispose).
   */
  private maintenanceBay: MaintenanceBayAssembly | null = null;
  /**
   * Spec 38 Phase 2: procedural subterranean base (null before
   * {@link buildSubterraneanBase} / after dispose).
   */
  private subterraneanBase: SubterraneanChamberBuilder | null = null;

  /**
   * Spec 38 Phase 3: rotary core drill machine (null before
   * {@link buildCoreMiningRig} / after dispose).
   */
  private coreMiningRig: CoreMiningRig | null = null;

  /**
   * Spec 39 Phase 1: colony power-grid state machine (null before
   * {@link buildSolarFarm} / after dispose).
   */
  private powerGrid: BasePowerGrid | null = null;

  /** Spec 39 Phase 1: procedural tracking-array farm (null before build). */
  private solarFarm: SolarFarmAssembly | null = null;

  /**
   * Spec 39 Phase 2: colony water-purifier & electrolysis engine (null before
   * {@link buildWaterPurifier} / after dispose).
   */
  private waterPurifier: WaterPurifier | null = null;

  /** Spec 39 Phase 2: procedural water/oxygen PLSS gantry assembly. */
  private waterPurifierGantry: {
    root: TransformNode;
    meshes: Mesh[];
    materials: PBRMaterial[];
    worldPosition: { x: number; y: number; z: number };
  } | null = null;

  /**
   * Spec 39 Phase 3: subterranean hydroponic vat state machine (null before
   * {@link buildHydroponicVats} / after dispose).
   */
  private hydroponics: LifeSupportHydroponics | null = null;

  /** Spec 39 Phase 3: procedural Tier 1 bioreactor vat row assembly. */
  private hydroponicVats: HydroponicVatsAssembly | null = null;

  /** Spec 39 Phase 3: visual shimmer clock (s) for algae emissive pulse. */
  private hydroponicsVisualClockS = 0;

  /** Spec 39 Phase 3: shared algae culture material (growth-pulse modulated). */
  private hydroponicsAlgaeMat: PBRMaterial | null = null;

  /** Spec 46 Phase 2: hoisted claim-beacon flags & base entrance banners. */
  private heraldryFlags = new Map<string, HeraldryFlagEntry>();
  /** Spec 46 Phase 2: shared brushed-titanium mast material for hoisted flags. */
  private heraldryPoleMat: PBRMaterial | null = null;
  /** Spec 46 Phase 2: elapsed seconds driving subtle flag pennant flutter. */
  private heraldryFlagClockS = 0;

  constructor(options: WorldSceneOptions = {}) {
    this.options = {
      ...options,
      terrainSize: options.terrainSize ?? 1024,
      terrainResolution: Math.max(9, Math.min(1025, options.terrainResolution ?? 193)),
      microRelief: options.microRelief ?? 0.22,
      shadowMapSize: options.shadowMapSize ?? 1024,
      sunIntensity: options.sunIntensity ?? 2.2,
      earthshineIntensity: options.earthshineIntensity ?? 0.65,
      starDomeRadius: options.starDomeRadius ?? 6000,
      starCount: options.starCount ?? 900,
      spawnClearance: options.spawnClearance ?? 1.7,
    };
    this.worldGen = new LunarWorldGenerator(options.seed ?? 'mala-voyage-2431');
  }

  // -- lifecycle ---------------------------------------------------------------

  /**
   * Boot engine + scene + world. Accepts a Babylon engine (e.g. `NullEngine`
   * for headless tests), an `HTMLCanvasElement` (creates a WebGL engine), or
   * nothing — falling back to `NullEngine` when the platform has no DOM.
   */
  init(canvasOrEngine?: AbstractEngine | HTMLCanvasElement | null): this {
    if (this.disposed) throw new Error('WorldScene: init() after dispose()');
    if (this.scene !== null) return this; // idempotent

    const engine = this.resolveEngine(canvasOrEngine);
    this.engine = engine;
    this.scene = new Scene(engine);
    // Airless sky: pure black, no fog, no ambience beyond Earthshine.
    this.scene.clearColor = new Color4(0, 0, 0, 1);
    this.scene.fogMode = Scene.FOGMODE_NONE;
    this.scene.ambientColor = new Color3(0, 0, 0);
    this.scene.ambientTexture = null;

    // Deterministic world data (populates generator indexes for elevationAt).
    this.snapshot = this.worldGen.generate();

    this.buildLighting();
    this.buildStarfield();
    this.buildTerrain();
    // Spec 25 §2.1: outer planetary-crust skirt (built after the patch so it
    // can share the regolith texture family; disable via `terrainSkirt: false`).
    this.buildTerrainSkirt();
    this.buildRockFields();
    this.buildScrapSites();
    // Spec 37 Phase 5: outpost maintenance bay beside the Frontier Trading
    // Post (fixed canonical seat 240, −160 — always-on world furniture).
    this.buildMaintenanceBay();
    // Spec 25 §2.4: derelict rival-team outposts anchored on snapshot nodes
    // / crater rims (idempotent accessor: `getRivalBases()`).
    this.buildRivalBases();

    this.rig = new CameraRig(this.scene, {
      initialMode: this.options.cameraMode ?? 'eva_third_person',
      groundHeightAt: (x, y) => this.getGroundHeightAt(x, y),
      // Spec 16 §2.3 / ADR-016-3: the shadow box chases whatever the rig is
      // filming (suit on foot, rover in chase mode) every frame.
      onUpdate: (pos) => this.updateShadowFocus(pos),
      ...(this.options.silent !== undefined ? { silent: this.options.silent } : {}),
    });
    const canvas = this.canvasFromInput(canvasOrEngine);
    if (canvas !== null) this.rig.attachControl(canvas);

    this.spawnAtDefault();
    return this;
  }

  /** One frame. Safe before init (no-op). */
  render(): this {
    if (this.scene === null || this.disposed) return this;
    this.updateMiningEffects();
    // Spec 25 §2.4: beacon + capacitor-spark flicker on the rival ruins.
    if (this.rivalBases !== null) {
      const dtMs = this.engine?.getDeltaTime() ?? 16.7;
      this.rivalBasesElapsed += dtMs / 1000;
      this.rivalBases.update(this.rivalBasesElapsed);
    }
    // Spec 26 §3.1: shield shimmer + CIWS tracking, evaluated against the
    // live camera (the player proxy) in world metres.
    if (this.xcorpCitadel !== null) {
      const dtMs = this.engine?.getDeltaTime() ?? 16.7;
      const cam = this.scene.activeCamera;
      if (cam !== null && cam !== undefined) {
        this.xcorpCitadel.update(dtMs / 1000, babylonToWorld(cam.position));
      }
    }
    // Spec 26 §3.2: Apex Express spline kinematics + stator chevron pulse.
    if (this.highSpeedMaglev !== null) {
      const dtMs = this.engine?.getDeltaTime() ?? 16.7;
      this.highSpeedMaglev.update(dtMs / 1000);
    }
    // Spec 27 §3.1: Gauss Needle slew + HTS coil pulse + capacitor glow.
    if (this.massAccelerator !== null) {
      const dtMs = this.engine?.getDeltaTime() ?? 16.7;
      this.massAccelerator.update(dtMs / 1000);
    }
    // Spec 27 §3.2: orbital transit kinematics + capture-cone shimmer.
    if (this.orbitalTransport !== null) {
      const dtMs = this.engine?.getDeltaTime() ?? 16.7;
      this.orbitalTransport.update(dtMs / 1000);
    }
    // Spec 29: dual-strobe aviation beacon pulse on the radio tower.
    if (this.radioTower !== null) {
      const dtMs = this.engine?.getDeltaTime() ?? 16.7;
      this.radioTower.update(dtMs / 1000);
    }
    // Spec 39 Phase 1: power-bus tick + sun-tracking servo slew.
    if (this.solarFarm !== null) {
      const dtMs = this.engine?.getDeltaTime() ?? 16.7;
      this.updatePowerGrid(dtMs / 1000);
    }
    // Spec 39 Phase 2: water distillation + electrolysis tick.
    if (this.waterPurifier !== null) {
      const dtMs = this.engine?.getDeltaTime() ?? 16.7;
      this.updateWaterPurifier(dtMs / 1000);
    }
    // Spec 39 Phase 3: hydroponic vat growth-cycle tick.
    if (this.hydroponics !== null) {
      const dtMs = this.engine?.getDeltaTime() ?? 16.7;
      this.updateHydroponics(dtMs / 1000);
    }
    // Spec 46 Phase 2: subtle heraldry pennant flutter.
    if (this.heraldryFlags.size > 0) {
      const dtMs = this.engine?.getDeltaTime() ?? 16.7;
      this.updateHeraldryFlags(dtMs / 1000);
    }
    // Spec 23 §2.1.4: re-evaluate the Hapke opposition surge against the
    // current camera view before every frame is submitted.
    this.updateOppositionSurge();
    this.scene.render();
    return this;
  }

  /**
   * Spec 26 §3.1/§3.2: drive the X-Corp Citadel defense perimeter and the
   * High-Speed Maglev kinematics for one frame (shield shimmer, CIWS
   * tracking, Apex Express spline advance) and evaluate the perimeter
   * against the player's world-frame position. Returns null when no citadel
   * is built (or after dispose); otherwise the perimeter status the
   * HUD/quests consume. The maglev advances independently of the return
   * value — read it via `getHighSpeedMaglev()?.getTrainState()`.
   */
  update(dtMs: number, playerWorldPos: { x: number; y: number; z: number }): CitadelPerimeterStatus | null {
    if (this.disposed) return null;
    // Spec 38 Phase 2/3: per-frame subterranean occlusion culling & rig simulation
    this.subterraneanBase?.updateVisibility(playerWorldPos.z);
    this.coreMiningRig?.updateVisibility(playerWorldPos.z);
    if (this.coreMiningRig !== null) {
      this.coreMiningRig.update(dtMs / 1000);
    }
    if (this.highSpeedMaglev !== null) {
      this.highSpeedMaglev.update(dtMs / 1000);
    }
    if (this.massAccelerator !== null) {
      this.massAccelerator.update(dtMs / 1000);
    }
    if (this.orbitalTransport !== null) {
      this.orbitalTransport.update(dtMs / 1000);
    }
    if (this.radioTower !== null) {
      this.radioTower.update(dtMs / 1000);
    }
    // Spec 39 Phase 1: power-bus tick + sun-tracking servo slew.
    if (this.solarFarm !== null) {
      this.updatePowerGrid(dtMs / 1000);
    }
    // Spec 39 Phase 2: water distillation + electrolysis tick.
    if (this.waterPurifier !== null) {
      this.updateWaterPurifier(dtMs / 1000);
    }
    // Spec 39 Phase 3: hydroponic vat growth-cycle tick.
    if (this.hydroponics !== null) {
      this.updateHydroponics(dtMs / 1000);
    }
    // Spec 46 Phase 2: subtle heraldry pennant flutter.
    if (this.heraldryFlags.size > 0) {
      this.updateHeraldryFlags(dtMs / 1000);
    }
    if (this.xcorpCitadel === null) return null;
    return this.xcorpCitadel.update(dtMs / 1000, playerWorldPos);
  }

  /** Start the engine render loop (browser convenience; headless stays manual). */
  runRenderLoop(): this {
    if (this.engine === null || this.disposed || this.renderLoopStarted) return this;
    this.engine.runRenderLoop(() => this.render());
    this.renderLoopStarted = true;
    return this;
  }

  /**
   * Register an entity mesh with the world (parented to the terrain root so
   * the scene graph stays tidy and bulk-hide is cheap). Meshes keep their
   * physics-frame placement: (x, y, z↑) → (x, z↑, -y).
   */
  addEntity(mesh: AbstractMesh): AbstractMesh {
    this.requireScene();
    if (this.disposed) return mesh;
    if (mesh === null || mesh === undefined) {
      throw new Error('WorldScene.addEntity: mesh required');
    }
    if (this.entities.has(mesh)) return mesh;
    this.entities.add(mesh);
    if (this.terrainRoot !== null) mesh.parent = this.terrainRoot;
    if (this.shadowGen !== null) {
      try {
        this.shadowGen.addShadowCaster(mesh);
      } catch {
        /* non-castable mesh (e.g. camera) — ignore */
      }
    }
    return mesh;
  }

  /** Un-register an entity (does not dispose the mesh). */
  removeEntity(mesh: AbstractMesh): boolean {
    if (this.disposed || this.entities.has(mesh) === false) return false;
    this.entities.delete(mesh);
    if (this.shadowGen !== null) {
      try {
        this.shadowGen.removeShadowCaster(mesh);
      } catch {
        /* wasn't a caster */
      }
    }
    mesh.parent = null;
    return true;
  }

  /** Registered entity meshes. */
  getEntities(): AbstractMesh[] {
    return Array.from(this.entities);
  }

  /**
   * Add meshes to the sun's shadow-map render list **without** registering them
   * as world entities (spec 14 §3.3). For static or externally-owned scene
   * furniture — faction base assemblies, rail splines, ore carts — that must
   * cast crisp vacuum shadows but is parented/built elsewhere.
   *
   * Descendants are included (Babylon's `includeDescendants`), so a base root
   * node registers its whole mesh tree. Idempotent (Babylon de-dupes the render
   * list) and a no-op before `init()` or when shadows are disabled
   * (`shadowMapSize: 0`).
   */
  registerShadowCasters(meshes: ReadonlyArray<AbstractMesh>): void {
    if (this.shadowGen === null) return;
    for (const m of meshes) {
      this.shadowGen.addShadowCaster(m, true);
    }
  }

  /**
   * Open-sky ground elevation at world (x, y) in **physics-frame metres**
   * (0 = datum plain, negative inside craters), sampled from the built
   * heightmap with bilinear interpolation. Outside the terrain patch falls
   * back to the analytic generator elevation + micro relief.
   */
  getGroundHeightAt(x: number, y: number): number {
    const origin = this.options.terrainOrigin ?? { x: 0, y: 0 };
    const res = this.options.terrainResolution;
    const size = this.options.terrainSize;
    if (this.heightCache === null) return this.analyticGroundHeight(x, y);

    const gx = (x - origin.x) / size * (res - 1);
    const gy = (y - origin.y) / size * (res - 1);
    if (gx < 0 || gy < 0 || gx > res - 1 || gy > res - 1) {
      return this.analyticGroundHeight(x, y);
    }
    const x0 = Math.min(res - 1, Math.floor(gx));
    const y0 = Math.min(res - 1, Math.floor(gy));
    const x1 = Math.min(res - 1, x0 + 1);
    const y1 = Math.min(res - 1, y0 + 1);
    const fx = gx - x0;
    const fy = gy - y0;
    const h = this.heightCache;
    const top = h[y0 * res + x0] * (1 - fx) + h[y0 * res + x1] * fx;
    const bot = h[y1 * res + x0] * (1 - fx) + h[y1 * res + x1] * fx;
    return top * (1 - fy) + bot * fy;
  }

  /** Tear down everything this object created. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.disposeMiningEffects();

    try {
      this.rig?.dispose();
    } catch {
      /* already gone */
    }
    this.rig = null;

    try {
      this.scene && (this.scene.activeCamera = null);
    } catch {
      /* noop */
    }
    try {
      this.terrainMesh?.dispose();
    } catch {
      /* noop */
    }
    try {
      this.starDome?.dispose();
    } catch {
      /* noop */
    }
    // Spec 25 §2.1: outer planetary-crust skirt + its regolith-family PBR.
    try {
      this.terrainSkirtMesh?.dispose();
    } catch {
      /* noop */
    }
    try {
      this.skirtMaterial?.dispose();
    } catch {
      /* noop */
    }
    this.terrainMesh = null;
    this.terrainSkirtMesh = undefined;
    this.skirtMaterial = undefined;
    this.starDome = null;

    // Spec 23 §2.2: clast meshes, shared material, root node & CPU matrices.
    this.disposeRockFields();

    // Spec 24 Phase 1: tear down the mounted transport lander (if any).
    if (this.transportLander !== null) {
      try {
        this.transportLander.dispose();
      } catch {
        /* already gone */
      }
      this.transportLander = null;
    }

    // Spec 25 §2.3: tear down the autonomous NPC prospector fleet.
    this.disposeNPCBots();

    // Spec 47 Phase 1: tear down every live remote peer puppet rig.
    this.disposeRemotePeerRigs();
    // Spec 48 Phase 4: persistent colony visuals die with the scene.
    this.clearPersistentColonies();

    // Spec 25 §2.4: tear down the derelict rival-team outposts.
    if (this.rivalBases !== null) {
      try {
        this.rivalBases.dispose();
      } catch {
        /* already gone */
      }
      this.rivalBases = null;
    }

    // Spec 26 §3.1: tear down the X-Corp Citadel.
    if (this.xcorpCitadel !== null) {
      try {
        this.xcorpCitadel.dispose();
      } catch {
        /* already gone */
      }
      this.xcorpCitadel = null;
    }

    // Spec 26 §3.2: tear down the High-Speed Maglev line + Apex Express.
    if (this.highSpeedMaglev !== null) {
      try {
        this.highSpeedMaglev.dispose();
      } catch {
        /* already gone */
      }
      this.highSpeedMaglev = null;
    }

    // Spec 27 §3.1: tear down the Mare Mass Accelerator.
    if (this.massAccelerator !== null) {
      try {
        this.massAccelerator.dispose();
      } catch {
        /* already gone */
      }
      this.massAccelerator = null;
    }

    // Spec 27 §3.2: tear down the orbital transport system.
    if (this.orbitalTransport !== null) {
      try {
        this.orbitalTransport.dispose();
      } catch {
        /* already gone */
      }
      this.orbitalTransport = null;
    }

    // Spec 29: tear down the Frontier Radio Tower.
    if (this.radioTower !== null) {
      try {
        this.radioTower.dispose();
      } catch {
        /* already gone */
      }
      this.radioTower = null;
    }

    // Spec 39 Phase 1: tear down the tracking solar farm — every rig disposes
    // its own meshes/materials; the farm root goes with the terrain tree.
    if (this.solarFarm !== null) {
      for (const rig of this.solarFarm.arrays) {
        try {
          rig.dispose();
        } catch {
          /* already gone */
        }
      }
      try {
        this.solarFarm.root.dispose(false, true);
      } catch {
        /* already gone */
      }
      this.solarFarm = null;
    }
    this.powerGrid = null;

    // Spec 39 Phase 2: tear down the water-purifier gantry meshes & materials.
    if (this.waterPurifierGantry !== null) {
      for (const m of this.waterPurifierGantry.meshes) {
        try {
          m.dispose();
        } catch {
          /* already gone */
        }
      }
      for (const mat of this.waterPurifierGantry.materials) {
        try {
          mat.dispose();
        } catch {
          /* already gone */
        }
      }
      try {
        this.waterPurifierGantry.root.dispose(false, true);
      } catch {
        /* already gone */
      }
      this.waterPurifierGantry = null;
    }
    this.waterPurifier = null;

    // Spec 39 Phase 3: tear down the hydroponic vat row — GPU bubble systems
    // and their textures, growth-glow lights (lights live outside the node
    // tree), then the assembly meshes/materials via the root's dispose.
    if (this.hydroponicVats !== null) {
      for (const ps of this.hydroponicVats.particleSystems) {
        try {
          ps.dispose();
        } catch {
          /* already gone */
        }
      }
      for (const node of this.hydroponicVats.bubbleFallbacks) {
        try {
          node.dispose();
        } catch {
          /* already gone */
        }
      }
      for (const light of this.hydroponicVats.lights) {
        try {
          light.dispose();
        } catch {
          /* already gone */
        }
      }
      for (const m of this.hydroponicVats.meshes) {
        try {
          m.dispose();
        } catch {
          /* already gone */
        }
      }
      for (const mat of this.hydroponicVats.materials) {
        try {
          mat.dispose();
        } catch {
          /* already gone */
        }
      }
      try {
        this.hydroponicVats.root.dispose(false, true);
      } catch {
        /* already gone */
      }
      this.hydroponicVats = null;
    }
    this.hydroponics = null;
    this.hydroponicsAlgaeMat = null;

    // Spec 37 Phase 5: tear down the outpost maintenance bay — floodlights
    // explicitly (lights live outside the node tree), assembly + its
    // bay-private materials/texture via the root's recursive dispose.
    if (this.maintenanceBay !== null) {
      for (const light of this.maintenanceBay.lights) {
        try {
          light.dispose();
        } catch {
          /* already gone */
        }
      }
      try {
        this.maintenanceBay.root.dispose(false, true);
      } catch {
        /* already gone */
      }
      this.maintenanceBay = null;
    }

    // Spec 38 Phase 2: tear down the procedural subterranean base.
    if (this.subterraneanBase !== null) {
      try {
        this.subterraneanBase.dispose();
      } catch {
        /* already gone */
      }
      this.subterraneanBase = null;
    }

    // Spec 38 Phase 3: tear down the rotary core drill rig.
    if (this.coreMiningRig !== null) {
      try {
        this.coreMiningRig.dispose();
      } catch {
        /* already gone */
      }
      this.coreMiningRig = null;
    }

    // Spec 46 Phase 2: tear down hoisted heraldry claim flags & base banners.
    for (const entry of this.heraldryFlags.values()) {
      try {
        entry.cloth.dispose();
      } catch {
        /* already gone */
      }
      try {
        entry.pole.dispose();
      } catch {
        /* already gone */
      }
      try {
        entry.beaconBulb.dispose();
      } catch {
        /* already gone */
      }
      try {
        entry.beaconMat.dispose();
      } catch {
        /* already gone */
      }
      try {
        entry.root.dispose();
      } catch {
        /* already gone */
      }
    }
    this.heraldryFlags.clear();
    if (this.heraldryPoleMat !== null) {
      try {
        this.heraldryPoleMat.dispose();
      } catch {
        /* already gone */
      }
      this.heraldryPoleMat = null;
    }

    for (const mesh of this.entities) mesh.parent = null;
    this.entities.clear();

    try {
      this.shadowGen?.dispose();
    } catch {
      /* noop */
    }
    this.shadowGen = null;
    try {
      this.sun?.dispose();
    } catch {
      /* noop */
    }
    try {
      this.earthshine?.dispose();
    } catch {
      /* noop */
    }
    this.sun = null;
    this.earthshine = null;

    try {
      this.bumpTexture?.dispose();
    } catch {
      /* noop */
    }
    this.bumpTexture = null;
    try {
      this.albedoTexture?.dispose();
    } catch {
      /* noop */
    }
    this.albedoTexture = null;
    try {
      this.mesoDetailTexture?.dispose();
    } catch {
      /* noop */
    }
    this.mesoDetailTexture = null;
    try {
      this.regolithMaterial?.dispose();
    } catch {
      /* noop */
    }
    try {
      this.starMaterial?.dispose();
    } catch {
      /* noop */
    }
    this.regolithMaterial = null;
    this.starMaterial = null;

    try {
      this.terrainRoot?.dispose();
    } catch {
      /* noop */
    }
    this.terrainRoot = null;
    this.heightCache = null;

    try {
      this.scene?.dispose();
    } catch {
      /* noop */
    }
    this.scene = null;
    if (this.ownsEngine) {
      try {
        this.engine?.dispose();
      } catch {
        /* noop */
      }
    }
    this.engine = null;
  }

  // -- accessors -----------------------------------------------------------------

  getScene(): Scene {
    return this.requireScene();
  }

  getEngine(): AbstractEngine {
    if (this.engine === null) throw new Error('WorldScene: not initialised — call init()');
    return this.engine;
  }

  getCameraRig(): CameraRig {
    if (this.rig === null) throw new Error('WorldScene: not initialised — call init()');
    return this.rig;
  }

  getTerrainMesh(): Mesh | null {
    return this.terrainMesh;
  }

  getSnapshot(): WorldSnapshot | null {
    return this.snapshot;
  }

  getWorldGenerator(): LunarWorldGenerator {
    return this.worldGen;
  }

  // -- Spec 24 Phase 1: transport lander --------------------------------------

  /**
   * Mount a procedural CEC Ore-Hauler transport lander into the world at a
   * Babylon-frame position/heading (Spec 24 §4.1). Requires `init()`; a second
   * call disposes any previously mounted lander first, so mounting is idempotent.
   * The lander root is parented to the terrain root and its meshes are registered
   * as world entities + shadow casters, exactly like other scene furniture.
   *
   * Headless-safe: builds fine on a NullEngine scene. Returns the mounted
   * {@link TransportLander}.
   */
  mountTransportLander(options: Omit<TransportLanderOptions, 'scene'>): TransportLander {
    const scene = this.requireScene();
    if (this.transportLander !== null) {
      try {
        this.transportLander.dispose();
      } catch {
        /* already gone */
      }
      this.transportLander = null;
    }
    const lander = new TransportLander({ ...options, scene });
    lander.getRootNode().parent = this.terrainRoot ?? null;
    for (const mesh of lander.getMeshes()) {
      this.addEntity(mesh);
    }
    this.registerShadowCasters(lander.getMeshes());
    this.transportLander = lander;
    return lander;
  }

  /** The mounted transport lander, or null before mount / after dispose. */
  getTransportLander(): TransportLander | null {
    return this.transportLander;
  }

  // -- Spec 25 §2.3: autonomous NPC prospector fleet --------------------------

  /**
   * Spawn the autonomous rival-prospector fleet (Spec 25 §2.3 / §3.1). Bot
   * staging is planned from the generated world snapshot (top-ranked mineral
   * deposits near `options.around`, rotated across the four fictional
   * factions); explicit `bots` configs override the plan 1:1. Idempotent: a
   * second call disposes the previous fleet first.
   *
   * Headless-safe (NullEngine fine). Each bot's meshes are registered as
   * world entities + shadow casters, parented under the terrain root like
   * every other scene furniture. Returns the spawned bots.
   */
  spawnNPCBotFleet(
    options: {
      around?: { x: number; y: number };
      count?: number;
      bots?: NPCBotConfig[];
    } = {},
  ): NPCProspectorBot[] {
    const scene = this.requireScene();
    this.disposeNPCBots();
    const around = options.around ?? this.getSpawnPoint();
    const configs =
      options.bots ??
      planNPCBotFleet(this.snapshot ?? { veins: [], sectors: [] }, {
        around,
        ...(options.count !== undefined ? { count: options.count } : {}),
      });
    for (const config of configs) {
      const bot = new NPCProspectorBot(scene, config, this.worldGen);
      const rootNode = bot.getRootNode();
      if (rootNode !== null) rootNode.parent = this.terrainRoot ?? null;
      for (const mesh of bot.getMeshes()) this.addEntity(mesh);
      this.registerShadowCasters(bot.getMeshes());
      this.npcBots.push(bot);
    }
    return [...this.npcBots];
  }

  /** The live NPC prospector fleet ([] before spawn / after dispose). */
  getNPCBots(): NPCProspectorBot[] {
    return this.disposed ? [] : [...this.npcBots];
  }

  /** Tick every NPC bot with the frame dt + active player state. */
  updateNPCBots(
    dt: number,
    playerState: { x: number; y: number; z: number; isMining: boolean },
  ): void {
    if (this.disposed) return;
    for (const bot of this.npcBots) bot.update(dt, playerState);
  }

  /** Tear down the NPC fleet (called from `dispose()`; idempotent). */
  private disposeNPCBots(): void {
    for (const bot of this.npcBots) {
      try {
        bot.dispose();
      } catch {
        /* already gone */
      }
    }
    this.npcBots = [];
  }

  // -- Spec 47 Phase 1: remote peer rigs (network puppets) ---------------------

  /**
   * Spawn (or fetch) the puppet rig for one network peer. Idempotent by
   * `options.id`: a second call with an existing id returns the live rig, so
   * `ClientApp.syncRemoteAvatars` can call it every frame cheaply. The scene
   * registry owns teardown — `dispose()` takes every rig down with it.
   */
  spawnRemotePeerRig(options: RemotePeerRigOptions): RemotePeerRig | null {
    if (this.disposed || this.scene === null) return null;
    const existing = this.remotePeerRigs.get(options.id);
    if (existing !== undefined) return existing;
    const rig = new RemotePeerRig(options).init(this.scene);
    this.remotePeerRigs.set(options.id, rig);
    return rig;
  }

  /** The live rig for one peer id (undefined when never spawned/gone). */
  getRemotePeerRig(id: string): RemotePeerRig | undefined {
    return this.remotePeerRigs.get(id);
  }

  /** Every live remote peer rig (copy; [] after dispose). */
  getRemotePeerRigs(): RemotePeerRig[] {
    if (this.disposed) return [];
    return [...this.remotePeerRigs.values()];
  }

  /** Dispose + unregister one peer rig. True when a rig was removed. */
  removeRemotePeerRig(id: string): boolean {
    const rig = this.remotePeerRigs.get(id);
    if (rig === undefined) return false;
    this.remotePeerRigs.delete(id);
    try {
      rig.dispose();
    } catch {
      /* already gone */
    }
    return true;
  }

  /** Tear down every remote peer rig (called from `dispose()`; idempotent). */
  private disposeRemotePeerRigs(): void {
    for (const rig of this.remotePeerRigs.values()) {
      try {
        rig.dispose();
      } catch {
        /* already gone */
      }
    }
    this.remotePeerRigs.clear();
  }

  // -- Spec 48 Phase 4: persistent player colonies (bases + modules) ----------

  /**
   * Idempotently reconcile the rendered set of persistent player colonies
   * with the shard view (`welcome.bases` seed / `base_updated` updates).
   * Colonies that vanished are disposed; colonies whose module set changed
   * (fingerprint = sorted module ids + anchor) are rebuilt in place; untouched
   * colonies are left alone so the 20 Hz loop never churns meshes.
   *
   * NullEngine-safe: pure procedural `MeshBuilder` geometry +
   * `StandardMaterial` — no DOM, canvas textures, or GLB dependencies.
   * Module anchors use the raise-never-bury ground clamp (a module row whose
   * z sits under the terrain is lifted onto the surface, never buried).
   */
  syncPersistentColonies(views: readonly PersistentColonyView[]): void {
    if (this.disposed || this.scene === null) return;
    const wanted = new Map<string, PersistentColonyView>();
    for (const view of views) {
      if (typeof view.baseId !== 'string' || view.baseId.length === 0) continue;
      wanted.set(view.baseId, view);
    }
    // Prune colonies the shard no longer reports.
    for (const baseId of [...this.persistentColonies.keys()]) {
      if (!wanted.has(baseId)) this.removePersistentColony(baseId);
    }
    for (const view of wanted.values()) {
      const fingerprint = this.colonyFingerprint(view);
      const existing = this.persistentColonies.get(view.baseId);
      if (existing !== undefined && existing.fingerprint === fingerprint) continue;
      if (existing !== undefined) this.removePersistentColony(view.baseId);
      this.buildPersistentColony(view, fingerprint);
    }
  }

  /** Base ids of every persistent colony currently rendered (copy). */
  getPersistentColonyIds(): string[] {
    if (this.disposed) return [];
    return [...this.persistentColonies.keys()];
  }

  /** The procedural meshes backing one persistent colony (copy; [] unknown). */
  getPersistentColonyMeshes(baseId: string): Mesh[] {
    const entry = this.persistentColonies.get(baseId);
    if (entry === undefined) return [];
    return [...entry.meshes];
  }

  /** Dispose one persistent colony's meshes. True when one was removed. */
  removePersistentColony(baseId: string): boolean {
    const entry = this.persistentColonies.get(baseId);
    if (entry === undefined) return false;
    this.persistentColonies.delete(baseId);
    for (const mesh of entry.meshes) {
      try {
        mesh.material?.dispose();
      } catch {
        /* already gone */
      }
      try {
        mesh.dispose();
      } catch {
        /* already gone */
      }
    }
    try {
      entry.root.dispose();
    } catch {
      /* already gone */
    }
    return true;
  }

  /** Dispose every persistent colony (called from `dispose()`; idempotent). */
  clearPersistentColonies(): void {
    for (const baseId of [...this.persistentColonies.keys()]) {
      this.removePersistentColony(baseId);
    }
  }

  /** Cheap change-detection key: module ids + rounded anchor. */
  private colonyFingerprint(view: PersistentColonyView): string {
    const ids = view.modules
      .map((m) => `${m.moduleId}:${m.kind}`)
      .sort()
      .join('|');
    return `${String(view.x)},${String(view.y)},${String(view.z)}#${view.isOwn === true ? 'own' : 'nbr'}#${ids}`;
  }

  /** Build the deterministic procedural visual for one persistent colony. */
  private buildPersistentColony(view: PersistentColonyView, fingerprint: string): void {
    const scene = this.scene;
    if (scene === null) return;
    const root = new TransformNode(`colony-${view.baseId}`, scene);
    const meshes: Mesh[] = [];

    const groundSeat = Math.max(
      Number.isFinite(view.z) ? view.z : 0,
      this.getGroundHeightAt(view.x, view.y),
    );
    const anchor = worldToBabylon({ x: view.x, y: view.y, z: groundSeat });

    // Landing pad: thin disc marking the colony footprint on the regolith.
    const pad = MeshBuilder.CreateCylinder(
      `colony-pad-${view.baseId}`,
      { diameter: COLONY_PAD_DIAMETER_M, height: 0.15, tessellation: 40 },
      scene,
    );
    const padMaterial = new StandardMaterial(`colony-pad-mat-${view.baseId}`, scene);
    padMaterial.diffuseColor = new Color3(0.3, 0.32, 0.36);
    padMaterial.emissiveColor = new Color3(0.04, 0.12, 0.14);
    pad.material = padMaterial;
    pad.position.copyFrom(anchor);
    pad.parent = root;
    meshes.push(pad);

    // Ownership beacon on the pad rim: amber = yours, cyan = neighbour's.
    const beaconColor =
      view.isOwn === true ? COLONY_BEACON_OWN_COLOR : COLONY_BEACON_NEIGHBOR_COLOR;
    const beacon = MeshBuilder.CreateSphere(
      `colony-beacon-${view.baseId}`,
      { diameter: 0.7, segments: 10 },
      scene,
    );
    const beaconMaterial = new StandardMaterial(`colony-beacon-mat-${view.baseId}`, scene);
    beaconMaterial.diffuseColor = new Color3(beaconColor.r, beaconColor.g, beaconColor.b);
    beaconMaterial.emissiveColor = new Color3(
      beaconColor.r * 0.85,
      beaconColor.g * 0.85,
      beaconColor.b * 0.85,
    );
    beacon.material = beaconMaterial;
    const rim = worldToBabylon({
      x: view.x + COLONY_PAD_DIAMETER_M / 2,
      y: view.y,
      z: groundSeat + 1.4,
    });
    beacon.position.copyFrom(rim);
    beacon.parent = root;
    meshes.push(beacon);

    // One procedural module structure per installed module row.
    for (const module of view.modules) {
      const mesh = this.buildColonyModuleMesh(view, module, root);
      if (mesh !== null) meshes.push(mesh);
    }

    this.persistentColonies.set(view.baseId, { root, meshes, fingerprint });
  }

  /**
   * One module mesh: kind selects the archetype (panel/box/cylinder/cone)
   * and palette from {@link COLONY_MODULE_STYLES}; yaw is authoritative
   * when supplied, else a deterministic per-module-id hash angle. Raise-
   * never-bury: the module anchor clamps to the terrain surface.
   */
  private buildColonyModuleMesh(
    view: PersistentColonyView,
    module: PersistentColonyModuleView,
    root: TransformNode,
  ): Mesh | null {
    const scene = this.scene;
    if (scene === null) return null;
    const style = COLONY_MODULE_STYLES[module.kind] ?? COLONY_MODULE_STYLE_FALLBACK;
    const name = `colony-mod-${view.baseId}-${module.moduleId}`;
    let mesh: Mesh | null = null;
    if (style.shape === 'panel') {
      // Solar array: thin, wide, tilted toward the sun.
      mesh = MeshBuilder.CreateBox(name, { width: 3.2, height: 0.08, depth: 2.0 }, scene);
    } else if (style.shape === 'cylinder') {
      mesh = MeshBuilder.CreateCylinder(
        name,
        { diameter: 1.5, height: 1.9, tessellation: 16 },
        scene,
      );
    } else if (style.shape === 'cone') {
      mesh = MeshBuilder.CreateCylinder(
        name,
        { diameterTop: 0.15, diameterBottom: 1.7, height: 1.7, tessellation: 14 },
        scene,
      );
    } else {
      mesh = MeshBuilder.CreateBox(name, { width: 1.9, height: 1.5, depth: 1.6 }, scene);
    }
    const material = new StandardMaterial(`${name}-mat`, scene);
    material.diffuseColor = new Color3(style.color[0], style.color[1], style.color[2]);
    // Slight self-illumination keeps colonies readable at dusk/away distance.
    material.emissiveColor = new Color3(
      style.color[0] * 0.12,
      style.color[1] * 0.12,
      style.color[2] * 0.12,
    );
    mesh.material = material;

    const mx = Number.isFinite(module.x) ? module.x : view.x;
    const my = Number.isFinite(module.y) ? module.y : view.y;
    const moduleGround = this.getGroundHeightAt(mx, my);
    const mz = Math.max(Number.isFinite(module.z) ? module.z : 0, moduleGround);
    const seat = worldToBabylon({ x: mx, y: my, z: mz + (style.shape === 'panel' ? 1.0 : 0.75) });
    mesh.position.copyFrom(seat);
    const yaw =
      typeof module.yaw === 'number' && Number.isFinite(module.yaw)
        ? module.yaw
        : (colonyStringHash32(module.moduleId) % 3600) / 1000 * Math.PI * 2;
    mesh.rotation.y = yaw;
    mesh.parent = root;
    return mesh;
  }

  // -- Spec 46 Phase 2: procedural claim flags & base entrance banners ----------

  /**
   * Hoist a procedural claim flag (`claim_beacon`) or home-base entrance
   * banner (`base_banner`) textured with the owner's `primaryHex`,
   * `secondaryHex`, and centered `logoId` crest via `HeraldryTextureAtlas`.
   *
   * Idempotent by `options.id`: calling again with an existing ID re-skins
   * that flag in place. Uses raise-never-bury terrain clamping so flags never
   * sink beneath procedural regolith undulations.
   */
  hoistHeraldryFlag(
    options: HeraldryFlagOptions,
    heraldry: PlayerHeraldry,
  ): HeraldryFlagEntry | null {
    if (this.disposed || this.scene === null) return null;
    const sanitized = sanitizePlayerHeraldry(heraldry);

    const existing = this.heraldryFlags.get(options.id);
    if (existing !== undefined) {
      this.applyHeraldryToFlag(options.id, sanitized);
      return existing;
    }

    const scene = this.scene;
    const kind: HeraldryFlagKind = options.kind ?? 'claim_beacon';
    const poleHeight = options.poleHeight ?? (kind === 'base_banner' ? 7.5 : 4.2);
    const flagWidth = options.flagWidth ?? (kind === 'base_banner' ? 3.0 : 1.8);
    const flagHeight = options.flagHeight ?? (kind === 'base_banner' ? 1.5 : 0.9);
    const yawRad = options.yawRad ?? 0;

    // Raise-never-bury ground elevation clamp (WorldScene invariant).
    const groundZ = this.analyticGroundHeight(options.worldX, options.worldY);
    const seatZ = Math.max(options.worldZ ?? groundZ, groundZ);
    const worldPos = { x: options.worldX, y: options.worldY, z: seatZ };

    if (this.heraldryPoleMat === null) {
      const poleMat = new PBRMaterial('heraldry-flag-pole-mat', scene);
      poleMat.albedoColor = new Color3(0.76, 0.78, 0.82);
      poleMat.metallic = 0.88;
      poleMat.roughness = 0.28;
      poleMat.environmentIntensity = 0.05;
      this.heraldryPoleMat = poleMat;
    }

    const colors = resolveHeraldryColors(sanitized);
    const flagMat = getHeraldryTextureAtlas(scene).getFlagMaterial(sanitized);

    const root = new TransformNode(`heraldry-flag-root-${options.id}`, scene);
    const babylonPos = worldToBabylon(worldPos);
    root.position.set(babylonPos.x, babylonPos.y, babylonPos.z);
    root.rotation.y = yawRad;
    if (this.terrainRoot !== null) {
      root.parent = this.terrainRoot;
    }

    const poleDiameter = kind === 'base_banner' ? 0.16 : 0.1;
    const pole = MeshBuilder.CreateCylinder(
      `heraldry-flag-pole-${options.id}`,
      { diameter: poleDiameter, height: poleHeight, tessellation: 10 },
      scene,
    );
    pole.material = this.heraldryPoleMat;
    pole.parent = root;
    pole.position.set(0, poleHeight * 0.5, 0);
    pole.isPickable = true;

    const beaconMat = new PBRMaterial(`heraldry-flag-beacon-mat-${options.id}`, scene);
    const emissiveColor = createHeraldryColor3(colors.emissiveHex);
    beaconMat.albedoColor = emissiveColor;
    beaconMat.emissiveColor = emissiveColor;
    beaconMat.metallic = 0.1;
    beaconMat.roughness = 0.25;
    beaconMat.environmentIntensity = 0.05;

    const bulbDiameter = kind === 'base_banner' ? 0.34 : 0.22;
    const beaconBulb = MeshBuilder.CreateSphere(
      `heraldry-flag-beacon-${options.id}`,
      { diameter: bulbDiameter, segments: 10 },
      scene,
    );
    beaconBulb.material = beaconMat;
    beaconBulb.parent = root;
    beaconBulb.position.set(0, poleHeight + bulbDiameter * 0.45, 0);
    beaconBulb.isPickable = false;

    const cloth = MeshBuilder.CreatePlane(
      `heraldry-flag-cloth-${options.id}`,
      { width: flagWidth, height: flagHeight },
      scene,
    );
    cloth.material = flagMat;
    cloth.parent = root;
    cloth.position.set(
      flagWidth * 0.5 + poleDiameter * 0.5,
      poleHeight - flagHeight * 0.5 - 0.12,
      0,
    );
    cloth.isPickable = true;

    const entry: HeraldryFlagEntry = {
      id: options.id,
      kind,
      root,
      pole,
      cloth,
      beaconBulb,
      beaconMat,
      worldPosition: worldPos,
      heraldry: sanitized,
      baseClothYaw: 0,
      phaseOffset: this.heraldryFlags.size * 1.37,
    };

    this.heraldryFlags.set(options.id, entry);
    return entry;
  }

  /**
   * Re-skin a single hoisted claim flag or base banner in place with updated
   * heraldry colors and emblem crest. Returns true if the flag existed.
   */
  applyHeraldryToFlag(flagId: string, heraldry: PlayerHeraldry): boolean {
    if (this.disposed || this.scene === null) return false;
    const entry = this.heraldryFlags.get(flagId);
    if (entry === undefined) return false;

    const sanitized = sanitizePlayerHeraldry(heraldry);
    const colors = resolveHeraldryColors(sanitized);
    const flagMat = getHeraldryTextureAtlas(this.scene).getFlagMaterial(sanitized);

    entry.cloth.material = flagMat;
    const emissiveColor = createHeraldryColor3(colors.emissiveHex);
    entry.beaconMat.albedoColor = emissiveColor;
    entry.beaconMat.emissiveColor = emissiveColor;
    entry.heraldry = sanitized;
    return true;
  }

  /**
   * Spec 46 Phase 2 unified `applyHeraldry()` entry point for claim flags and
   * base banners. If `flagId` is given, updates that flag; otherwise updates
   * all hoisted heraldry flags in the scene. Returns the count updated.
   */
  applyHeraldry(heraldry: PlayerHeraldry, flagId?: string): number {
    if (flagId !== undefined) {
      return this.applyHeraldryToFlag(flagId, heraldry) ? 1 : 0;
    }
    let updated = 0;
    for (const id of this.heraldryFlags.keys()) {
      if (this.applyHeraldryToFlag(id, heraldry)) {
        updated += 1;
      }
    }
    return updated;
  }

  /** Lookup a hoisted claim flag / base banner by ID. */
  getHeraldryFlag(flagId: string): HeraldryFlagEntry | null {
    return this.heraldryFlags.get(flagId) ?? null;
  }

  /** Snapshot of all currently hoisted claim flags & base banners. */
  getHeraldryFlags(): HeraldryFlagEntry[] {
    return Array.from(this.heraldryFlags.values());
  }

  /** Remove and dispose a single hoisted flag by ID. */
  removeHeraldryFlag(flagId: string): boolean {
    const entry = this.heraldryFlags.get(flagId);
    if (entry === undefined) return false;
    this.heraldryFlags.delete(flagId);
    try {
      entry.cloth.dispose();
    } catch {
      /* noop */
    }
    try {
      entry.pole.dispose();
    } catch {
      /* noop */
    }
    try {
      entry.beaconBulb.dispose();
    } catch {
      /* noop */
    }
    try {
      entry.beaconMat.dispose();
    } catch {
      /* noop */
    }
    try {
      entry.root.dispose();
    } catch {
      /* noop */
    }
    return true;
  }

  /** Subtle vibrational pennant flutter driven by `render()` and `update()`. */
  private updateHeraldryFlags(dtS: number): void {
    if (!Number.isFinite(dtS) || dtS <= 0) return;
    this.heraldryFlagClockS += dtS;
    for (const entry of this.heraldryFlags.values()) {
      entry.cloth.rotation.y =
        entry.baseClothYaw + Math.sin(this.heraldryFlagClockS * 2.2 + entry.phaseOffset) * 0.08;
    }
  }

  // -- Spec 25 §2.4: derelict rival-team outposts --------------------------------

  /**
   * Build the derelict rival-team outposts (Spec 25 §2.4): three weathered
   * archetypes (scrapper fortress / corporate enclave / nomad rig) anchored
   * deterministically on snapshot sector nodes and crater rims, each with a
   * 60–90 m pylon-marked territory, core command hub + faction banner, 2–4
   * damaged point-defense railgun sockets and surveyable resource depots.
   *
   * Idempotent (a second call returns the existing system). Meshes register
   * as shadow casters; teardown runs from `dispose()`. Headless-safe: with
   * no snapshot the system plans an empty roster but still answers queries.
   */
  buildRivalBases(options: RivalBasesOptions = {}): RivalBases {
    if (this.rivalBases !== null) return this.rivalBases;
    const scene = this.requireScene();
    const rivals = new RivalBases(this.snapshot, options).init(scene);
    const rootNode = rivals.getRootNode();
    if (rootNode !== null) rootNode.parent = this.terrainRoot ?? null;
    this.registerShadowCasters(rivals.getShadowCasterMeshes());
    this.rivalBases = rivals;
    return rivals;
  }

  /** The rival outpost system, or null before build / after dispose. */
  getRivalBases(): RivalBases | null {
    return this.disposed ? null : this.rivalBases;
  }

  // -- Spec 26 §3.1: X-Corp Citadel "The Obsidian Apex" -------------------------

  /**
   * Build the X-Corp Citadel (Spec 26 §3.1): the 85 m obsidian monolith with
   * gold mullions, cantilevered executive penthouse pods, the grand maglev
   * terminal viaduct sealed behind blast gates, dual VIP landing pads, the
   * 220 m neon-cyan kinetic forcefield dome and three 35 m CIWS sentry
   * spires patrolling the 180 m lethal threshold.
   *
   * Seated at the canonical highland-basin coordinates (-1850, 2400) unless
   * `options.worldCenter` says otherwise. Idempotent (a second call returns
   * the existing system). Meshes register as shadow casters (the energy
   * barrier excepted); teardown runs from `dispose()`. The perimeter
   * potential field answers even before this call via
   * `new XCorpCitadel(options).getPerimeterStatus(...)`.
   */
  buildXCorpCitadel(options: Partial<CitadelOptions> = {}): XCorpCitadel {
    if (this.xcorpCitadel !== null) return this.xcorpCitadel;
    const scene = this.requireScene();
    const citadel = new XCorpCitadel(options).init(scene);
    const rootNode = citadel.getRootNode();
    if (rootNode !== null) rootNode.parent = this.terrainRoot ?? null;
    this.registerShadowCasters(citadel.getShadowCasterMeshes());
    this.xcorpCitadel = citadel;
    return citadel;
  }

  /** The X-Corp Citadel system, or null before build / after dispose. */
  getXCorpCitadel(): XCorpCitadel | null {
    return this.disposed ? null : this.xcorpCitadel;
  }

  // -- Spec 26 §3.2: High-Speed Maglev rail line & Apex Express -------------------

  /**
   * Build the High-Speed Maglev line (Spec 26 §3.2): the 3,500 m elevated
   * linear-induction guideway from the Canyon Extraction Outpost to the
   * Citadel Grand Terminal — concrete-composite pylons every ~24 m, twin
   * stator rails pulsing forward blue chevrons, the 4-car Apex Express
   * consist (locomotive, armored vault car with roof Cyber-Lock container,
   * executive courier, drone escort flatbed) and the graded maintenance
   * service road 4.0 m to starboard for the Phase 3 rover interception.
   *
   * Idempotent (a second call returns the existing system). Meshes register
   * as shadow casters (paper-thin ribbons excepted); teardown runs from
   * `dispose()`. The spline kinematics answer even before this call via
   * `new HighSpeedMaglev(options).getTrainState()`.
   */
  buildHighSpeedMaglev(options: Partial<MaglevOptions> = {}): HighSpeedMaglev {
    if (this.highSpeedMaglev !== null) return this.highSpeedMaglev;
    const scene = this.requireScene();
    const maglev = new HighSpeedMaglev(options).init(scene);
    const rootNode = maglev.getRootNode();
    if (rootNode !== null) rootNode.parent = this.terrainRoot ?? null;
    this.registerShadowCasters(maglev.getShadowCasterMeshes());
    this.highSpeedMaglev = maglev;
    return maglev;
  }

  /** The High-Speed Maglev system, or null before build / after dispose. */
  getHighSpeedMaglev(): HighSpeedMaglev | null {
    return this.disposed ? null : this.highSpeedMaglev;
  }

  // -- Spec 27 §3.1: Mare Mass Accelerator "The Gauss Needle" ---------------------

  /**
   * Build the Mare Mass Accelerator (Spec 27 §3.1): the 180 m linear
   * induction coilgun on its 40 m traversing ring, twin 22 m hydraulic
   * trunnion towers, 24 sequential HTS stator coils, six cryogenic capacitor
   * banks, the cargo crane / hopper and the gunner's cupola bunker.
   *
   * Seated on the canonical basalt caldera rim at (-320, -1450) unless
   * `position` says otherwise; the vertical seat is clamped to the local
   * terrain elevation (never below ground) so the ring foundation reads as
   * embedded in bedrock. Idempotent (a second call returns the existing
   * system). Meshes register as shadow casters (cupola glazing excepted);
   * teardown runs from `dispose()`. The articulation kinematics and
   * capacitor spool curve answer even before this call via
   * `new MassAccelerator(position)`.
   */
  buildMassAccelerator(position?: { x: number; y: number; z?: number }): MassAccelerator {
    if (this.massAccelerator !== null) return this.massAccelerator;
    const scene = this.requireScene();
    const seatX = position?.x ?? -320;
    const seatY = position?.y ?? -1450;
    // Terrain clamp: an explicit z may raise the seat, never bury it.
    const ground = this.getGroundHeightAt(seatX, seatY);
    const seatZ = Math.max(position?.z ?? ground, ground);
    const accelerator = new MassAccelerator({ x: seatX, y: seatY, z: seatZ }).init(scene);
    const rootNode = accelerator.getRootNode();
    if (rootNode !== null) rootNode.parent = this.terrainRoot ?? null;
    this.registerShadowCasters(accelerator.getShadowCasterMeshes());
    this.massAccelerator = accelerator;
    return accelerator;
  }

  /** The Mare Mass Accelerator, or null before build / after dispose. */
  getMassAccelerator(): MassAccelerator | null {
    return this.disposed ? null : this.massAccelerator;
  }

  // -- Spec 27 §3.2: Orbital Transport Traffic & Passing Windows ------------------

  /**
   * Build the Orbital Transport System (Spec 27 §3.2): the three procedural
   * vessels — Bulk Ore Tug *CisLunar Horizon* (1,500 m @ 150 m/s, 35 m catch
   * radius, 2.5× payout), Syndicate Runner *The Obsidian Slip* (1,800 m @
   * 210 m/s, 22 m radius, 4.0× black-market payout) and USP Patrol Cutter
   * *USP Vigilance* (1,200 m @ 180 m/s, hostile, no catch envelope) — with
   * deterministic 90–120 s transit scheduling, 20–35 s ≥ 20°-elevation
   * firing windows and 80 m electromagnetic tractor capture cones.
   *
   * Idempotent (a second call returns the existing system). Vessels are sky
   * objects: they stay scene-rooted (never parented to `terrainRoot`) and
   * register no shadow casters; teardown runs from `dispose()`. The transit
   * schedule, firing-window law and capture-cone kinematics answer even
   * before this call via `new OrbitalTransportSystem(options)`.
   */
  buildOrbitalTransportSystem(options: { seed?: string; observer?: { x: number; y: number; z?: number } } = {}): OrbitalTransportSystem {
    if (this.orbitalTransport !== null) return this.orbitalTransport;
    const scene = this.requireScene();
    const system = new OrbitalTransportSystem(options).init(scene);
    this.orbitalTransport = system;
    return system;
  }

  /** The Orbital Transport System, or null before build / after dispose. */
  getOrbitalTransportSystem(): OrbitalTransportSystem | null {
    return this.disposed ? null : this.orbitalTransport;
  }

  // -- Spec 29: Frontier Radio Tower "X-Corp Transmission Relay 04" --------------

  /**
   * Build the Frontier Radio Tower (Spec 29): the 52 m tapered four-leg
   * titanium lattice spire with a 137-rung access ladder and safety hoops, the
   * hexagonal observation deck at +48 m with perimeter railings and trapdoor,
   * dual microwave dishes at +38 / +46 m, and the dual-strobe red/white
   * aviation beacon on the +52 m antenna spire.
   *
   * Seated at the canonical highland-basin coordinates (-1550, 2320) unless
   * `options.worldPosition` says otherwise; the foundation z is clamped to the
   * local terrain elevation (never below ground) so the pad reads as
   * bedrock-anchored rather than floating. Idempotent (a second call returns
   * the existing system). Meshes register as shadow casters (glow-only parts
   * excepted); teardown runs from `dispose()`. The ladder bounds, proximity
   * envelopes and beacon pulse law answer even before this call via
   * `new RadioTower(options)`.
   */
  buildRadioTower(options: Partial<RadioTowerOptions> = {}): RadioTower {
    if (this.radioTower !== null) return this.radioTower;
    const scene = this.requireScene();
    const seatX = options.worldPosition?.x ?? RADIO_TOWER_DEFAULTS.worldPosition.x;
    const seatY = options.worldPosition?.y ?? RADIO_TOWER_DEFAULTS.worldPosition.y;
    // Terrain clamp: an explicit z may raise the seat, never bury it.
    const ground = this.getGroundHeightAt(seatX, seatY);
    const seatZ = Math.max(options.worldPosition?.z ?? ground, ground);
    const tower = new RadioTower({
      ...options,
      worldPosition: { x: seatX, y: seatY, z: seatZ },
    }).init(scene);
    const rootNode = tower.getRootNode();
    if (rootNode !== null) rootNode.parent = this.terrainRoot ?? null;
    this.registerShadowCasters(tower.getShadowCasterMeshes());
    this.radioTower = tower;
    return tower;
  }

  /** The Frontier Radio Tower, or null before build / after dispose. */
  getRadioTower(): RadioTower | null {
    return this.disposed ? null : this.radioTower;
  }

  // -- Spec 39 Phase 1: base power bus & tracking solar arrays --------------------

  /**
   * Commission the Touchdown Alpha tracking solar farm (Spec 39 §2.1/§3
   * Phase 1): one procedural dual-axis gimbal gantry per installed
   * {@link BasePowerGrid} array, seated on the sampled terrain at each
   * array's anchor footprint (footings never buried). Idempotent — repeat
   * calls return the live assembly. Rigs stay index-aligned with
   * `grid.getArrays()` so {@link updatePowerGrid} can servo each panel to
   * its own live normal. The grid state machine answers even before this
   * call via `getPowerGrid()` / `new BasePowerGrid()`.
   */
  buildSolarFarm(options: { grid?: BasePowerGrid } = {}): SolarFarmAssembly {
    if (this.solarFarm !== null) return this.solarFarm;
    const scene = this.requireScene();
    const grid = options.grid ?? this.powerGrid ?? new BasePowerGrid();
    this.powerGrid = grid;

    const farmRoot = new TransformNode('solar-farm-root', scene);
    if (this.terrainRoot !== null) farmRoot.parent = this.terrainRoot;

    const rigs: TrackingSolarArray[] = [];
    const units = grid.getArrays();
    for (let i = 0; i < units.length; i += 1) {
      const unit = units[i];
      if (unit === undefined) continue;
      const ground = this.getGroundHeightAt(unit.anchor.x, unit.anchor.y);
      const rig = new TrackingSolarArray({
        id: unit.id,
        worldPosition: { x: unit.anchor.x, y: unit.anchor.y, z: ground },
        widthM: unit.widthM,
        lengthM: unit.lengthM,
      }).init(scene);
      rig.orient(unit.normal);
      const rootNode = rig.getRootNode();
      if (rootNode !== null) rootNode.parent = farmRoot;
      this.registerShadowCasters(rig.getShadowCasterMeshes());
      rigs.push(rig);
    }

    this.solarFarm = {
      root: farmRoot,
      arrays: rigs,
      center: { x: SOLAR_FARM_ANCHOR.x, y: SOLAR_FARM_ANCHOR.y },
    };
    return this.solarFarm;
  }

  /** The tracking solar farm, or null before build / after dispose. */
  getSolarFarm(): SolarFarmAssembly | null {
    return this.disposed ? null : this.solarFarm;
  }

  /**
   * The live power-grid state machine (created lazily by
   * {@link buildSolarFarm} or injected there; null before both, after
   * dispose).
   */
  getPowerGrid(): BasePowerGrid | null {
    return this.disposed ? null : this.powerGrid;
  }

  /**
   * Tick the colony power bus one frame (Spec 39 Phase 1): slew every
   * tracking-array normal toward the live sun direction at the grid's
   * ω_track, integrate the battery state of charge, and servo the physical
   * yaw/pitch gimbals onto the resulting normals. Returns the power-flow
   * snapshot (null before the farm exists / after dispose). `dtSeconds` is
   * real time; the grid's internal timescale compresses sim time.
   */
  updatePowerGrid(dtSeconds: number): PowerFlow | null {
    if (this.disposed || this.solarFarm === null || this.powerGrid === null) return null;
    const sunWorld = this.sunDirectionWorld() ?? { x: 0, y: 0, z: 1 };
    const flow = this.powerGrid.update(sunWorld, dtSeconds);
    const units = this.powerGrid.getArrays();
    for (let i = 0; i < this.solarFarm.arrays.length; i += 1) {
      const rig = this.solarFarm.arrays[i];
      const unit = units[i];
      if (rig !== undefined && unit !== undefined) rig.orient(unit.normal);
    }
    return flow;
  }

  /**
   * Unit vector from the base toward the sun in the WORLD frame (z↑),
   * derived from the scene key light (whose `.direction` points *from* the
   * sun, hence the negation). Null when lighting is not built yet.
   */
  private sunDirectionWorld(): { x: number; y: number; z: number } | null {
    if (this.sun === null) return null;
    const d = this.sun.direction;
    return babylonToWorld(new Vector3(-d.x, -d.y, -d.z));
  }

  // -- Spec 39 Phase 2: water refining & electrolysis gantry ----------------------

  /**
   * Commission the Touchdown Alpha Water Refining & Electrolysis Gantry
   * (Spec 39 §2.2 & §3 Phase 2): seats the procedural intake hopper,
   * distillation coils, 1,000 L potable water reservoir tank, and PLSS
   * oxygen refill manifold on the sampled terrain at
   * {@link WATER_PURIFIER_GANTRY_ANCHOR} (never buried). Idempotent.
   */
  buildWaterPurifier(options: {
    purifier?: WaterPurifier;
    anchor?: { x: number; y: number; z?: number };
  } = {}): {
    root: TransformNode;
    meshes: Mesh[];
    materials: PBRMaterial[];
    worldPosition: { x: number; y: number; z: number };
    purifier: WaterPurifier;
  } {
    const scene = this.requireScene();
    const anchorX = options.anchor?.x ?? WATER_PURIFIER_GANTRY_ANCHOR.x;
    const anchorY = options.anchor?.y ?? WATER_PURIFIER_GANTRY_ANCHOR.y;
    const groundZ = this.getGroundHeightAt(anchorX, anchorY);
    const seatZ =
      options.anchor?.z !== undefined && Number.isFinite(options.anchor.z)
        ? Math.max(options.anchor.z, groundZ)
        : groundZ;
    const worldPosition = { x: anchorX, y: anchorY, z: seatZ };

    const purifier =
      options.purifier ??
      this.waterPurifier ??
      new WaterPurifier({ gantryAnchor: worldPosition });
    purifier.setGantryAnchor(worldPosition);
    this.waterPurifier = purifier;

    if (this.waterPurifierGantry !== null) {
      return { ...this.waterPurifierGantry, purifier };
    }

    const root = new TransformNode('water-purifier-gantry-root', scene);
    if (this.terrainRoot !== null) root.parent = this.terrainRoot;
    root.position.copyFrom(worldToBabylon(worldPosition));

    const steelMat = new PBRMaterial('water-purifier-steel-mat', scene);
    steelMat.albedoColor = new Color3(0.72, 0.76, 0.8);
    steelMat.metallic = 0.78;
    steelMat.roughness = 0.34;
    steelMat.environmentIntensity = 0.1;

    const copperCoilMat = new PBRMaterial('water-purifier-coil-mat', scene);
    copperCoilMat.albedoColor = new Color3(0.84, 0.52, 0.28);
    copperCoilMat.metallic = 0.88;
    copperCoilMat.roughness = 0.26;
    copperCoilMat.environmentIntensity = 0.1;

    const tankCyanMat = new PBRMaterial('water-purifier-tank-mat', scene);
    tankCyanMat.albedoColor = new Color3(0.2, 0.65, 0.88);
    tankCyanMat.emissiveColor = new Color3(0.04, 0.16, 0.24);
    tankCyanMat.metallic = 0.25;
    tankCyanMat.roughness = 0.22;
    tankCyanMat.environmentIntensity = 0.1;

    const materials: PBRMaterial[] = [steelMat, copperCoilMat, tankCyanMat];
    const meshes: Mesh[] = [];

    // 1. Foundation skid & raw ice / canister intake hopper.
    const skid = MeshBuilder.CreateBox(
      'water-purifier-skid',
      { width: 4.4, height: 0.3, depth: 3.2 },
      scene,
    );
    skid.position.set(0, 0.15, 0);
    skid.material = steelMat;
    skid.parent = root;
    meshes.push(skid);

    const hopper = MeshBuilder.CreateCylinder(
      'water-purifier-intake-hopper',
      { diameterTop: 1.8, diameterBottom: 0.9, height: 1.5, tessellation: 12 },
      scene,
    );
    hopper.position.set(-1.2, 1.05, 0);
    hopper.material = steelMat;
    hopper.parent = root;
    meshes.push(hopper);

    // 2. Multi-stage thermal distillation coils.
    for (let i = 0; i < 3; i += 1) {
      const coil = MeshBuilder.CreateTorus(
        `water-purifier-distillation-coil-${i}`,
        { diameter: 0.95, thickness: 0.12, tessellation: 18 },
        scene,
      );
      coil.position.set(0, 0.75 + i * 0.42, 0);
      coil.material = copperCoilMat;
      coil.parent = root;
      meshes.push(coil);
    }

    // 3. 1,000 L potable water output reservoir tank.
    const reservoir = MeshBuilder.CreateCylinder(
      'water-purifier-reservoir-tank',
      { diameter: 1.45, height: 2.6, tessellation: 16 },
      scene,
    );
    reservoir.position.set(1.25, 1.6, -0.35);
    reservoir.material = tankCyanMat;
    reservoir.parent = root;
    meshes.push(reservoir);

    // 4. Electrolysis LOX/H2 splitter column & suit PLSS refill umbilicals.
    const splitter = MeshBuilder.CreateCylinder(
      'water-purifier-electrolysis-column',
      { diameter: 0.65, height: 2.1, tessellation: 14 },
      scene,
    );
    splitter.position.set(1.15, 1.35, 0.95);
    splitter.material = steelMat;
    splitter.parent = root;
    meshes.push(splitter);

    const plssGantryBeacon = MeshBuilder.CreateSphere(
      'water-purifier-plss-beacon',
      { diameter: 0.32, segments: 10 },
      scene,
    );
    plssGantryBeacon.position.set(1.15, 2.55, 0.95);
    plssGantryBeacon.material = tankCyanMat;
    plssGantryBeacon.parent = root;
    meshes.push(plssGantryBeacon);

    this.registerShadowCasters(meshes.filter((m) => !m.name.includes('beacon')));

    this.waterPurifierGantry = {
      root,
      meshes,
      materials,
      worldPosition,
    };
    return { ...this.waterPurifierGantry, purifier };
  }

  /** The live water-purifier state machine, or null before build / after dispose. */
  getWaterPurifier(): WaterPurifier | null {
    return this.disposed ? null : this.waterPurifier;
  }

  /**
   * Tick the colony water purifier and electrolysis engine one frame
   * (Spec 39 Phase 2). If the power grid is present and in blackout, active
   * distillation and electrolysis pause automatically; if `suit` is standing
   * near the water/oxygen gantry, its PLSS oxygen reserves refill instantly.
   */
  updateWaterPurifier(
    dtSeconds: number,
    suit?: PlssRefillTarget | null,
  ): WaterPurifierFlow | null {
    if (this.disposed || this.waterPurifier === null) return null;
    const powered = this.powerGrid !== null ? !this.powerGrid.isBlackout() : true;
    return this.waterPurifier.update(dtSeconds, { powered, suit });
  }

  // -- Spec 39 Phase 3: subterranean hydroponic vats & growth cycling -----------

  /**
   * Commission the Tier 1 hydroponic algae-bioreactor row (Spec 39 §2.3 &
   * §3 Phase 3): 4 transparent glass columns with emerald *Spirulina* culture
   * cores, internal swirl-bubble aeration (GPU `ParticleSystem`s on real
   * engines, lightweight fallback nodes under `NullEngine`), alternating
   * magenta/cyan growth-glow point lights casting soft ambient bounce across
   * the basalt chamber walls, a nutrient manifold manifold, and the colony
   * pantry crate that automatically receives 1× `SYNTHETIC_FOOD_PACK` every
   * completed 180 s growth cycle. Seated at {@link HYDROPONICS_ANCHOR}
   * (Z = −15 m, Tier 1 living mezzanine). Idempotent.
   */
  buildHydroponicVats(options: {
    hydroponics?: LifeSupportHydroponics;
    anchor?: { x: number; y: number; z?: number };
  } = {}): HydroponicVatsAssembly & { hydroponics: LifeSupportHydroponics } {
    const scene = this.requireScene();
    const anchorX = options.anchor?.x ?? HYDROPONICS_ANCHOR.x;
    const anchorY = options.anchor?.y ?? HYDROPONICS_ANCHOR.y;
    // Subterranean seat: honour an explicit z, otherwise the canonical Tier 1
    // floor at Z = −15 m (never ground-sampled — this row lives below grade).
    const seatZ =
      options.anchor?.z !== undefined && Number.isFinite(options.anchor.z)
        ? options.anchor.z
        : HYDROPONICS_ANCHOR.z;
    const worldPosition = { x: anchorX, y: anchorY, z: seatZ };

    const hydroponics =
      options.hydroponics ??
      this.hydroponics ??
      new LifeSupportHydroponics({ anchor: worldPosition });
    hydroponics.setAnchor(worldPosition);
    // Closed loop: feed the vats from the Phase 2 purifier reservoir when it
    // has already been built (otherwise attach later via the module itself).
    if (this.waterPurifier !== null) hydroponics.attachWaterSupply(this.waterPurifier);
    this.hydroponics = hydroponics;

    if (this.hydroponicVats !== null) {
      return { ...this.hydroponicVats, hydroponics };
    }

    const root = new TransformNode('hydroponics-vat-row-root', scene);
    if (this.terrainRoot !== null) root.parent = this.terrainRoot;
    root.position.copyFrom(worldToBabylon(worldPosition));

    /** Parent a mesh at local (dx, dy, z) — physics frame → Babylon (x, z↑, −y). */
    const put = (m: Mesh, dx: number, dy: number, z: number): Mesh => {
      m.parent = root;
      m.position.set(dx, z, -dy);
      meshes.push(m);
      return m;
    };

    // -- Materials -------------------------------------------------------------
    const steelMat = new PBRMaterial('hydroponics-steel-mat', scene);
    steelMat.albedoColor = new Color3(0.68, 0.7, 0.72);
    steelMat.metallic = 0.85;
    steelMat.roughness = 0.32;
    steelMat.environmentIntensity = 0.1;

    // Transparent borosilicate glass shader for the culture columns.
    const glassMat = new PBRMaterial('hydroponics-glass-mat', scene);
    glassMat.albedoColor = new Color3(0.78, 0.92, 0.96);
    glassMat.metallic = 0.05;
    glassMat.roughness = 0.06;
    glassMat.alpha = 0.18;
    glassMat.emissiveColor = new Color3(0.02, 0.05, 0.03);
    glassMat.environmentIntensity = 0.2;

    // Emerald Spirulina algae culture core (growth-cycle emissive pulse).
    const algaeMat = new PBRMaterial('hydroponics-algae-mat', scene);
    algaeMat.albedoColor = new Color3(0.1, 0.62, 0.34);
    algaeMat.emissiveColor = new Color3(0.05, 0.32, 0.18);
    algaeMat.metallic = 0;
    algaeMat.roughness = 0.55;
    algaeMat.alpha = 0.92;
    algaeMat.environmentIntensity = 0.1;
    this.hydroponicsAlgaeMat = algaeMat;

    // Alternating magenta / cyan grow-light rings.
    const magentaGlowMat = new PBRMaterial('hydroponics-magenta-glow-mat', scene);
    magentaGlowMat.albedoColor = new Color3(0.35, 0.05, 0.28);
    magentaGlowMat.emissiveColor = new Color3(0.92, 0.1, 0.72);
    magentaGlowMat.metallic = 0.1;
    magentaGlowMat.roughness = 0.4;

    const cyanGlowMat = new PBRMaterial('hydroponics-cyan-glow-mat', scene);
    cyanGlowMat.albedoColor = new Color3(0.03, 0.3, 0.32);
    cyanGlowMat.emissiveColor = new Color3(0.06, 0.86, 0.9);
    cyanGlowMat.metallic = 0.1;
    cyanGlowMat.roughness = 0.4;

    // Colony pantry crate + amber ID trim.
    const crateMat = new PBRMaterial('hydroponics-pantry-crate-mat', scene);
    crateMat.albedoColor = new Color3(0.44, 0.34, 0.2);
    crateMat.metallic = 0.05;
    crateMat.roughness = 0.85;

    const crateTrimMat = new PBRMaterial('hydroponics-pantry-trim-mat', scene);
    crateTrimMat.albedoColor = new Color3(0.4, 0.28, 0.04);
    crateTrimMat.emissiveColor = new Color3(0.9, 0.6, 0.08);
    crateTrimMat.metallic = 0.2;
    crateTrimMat.roughness = 0.5;

    const materials: PBRMaterial[] = [
      steelMat,
      glassMat,
      algaeMat,
      magentaGlowMat,
      cyanGlowMat,
      crateMat,
      crateTrimMat,
    ];
    const meshes: Mesh[] = [];

    // -- Foundation skid & nutrient manifold -----------------------------------
    put(
      MeshBuilder.CreateBox('hydroponics-skid', { width: 6.6, depth: 3.2, height: 0.08 }, scene),
      0, 0, 0.04,
    ).material = steelMat;

    const manifold = MeshBuilder.CreateCylinder(
      'hydroponics-nutrient-manifold',
      { diameter: 0.16, height: 5.9, tessellation: 10 },
      scene,
    );
    manifold.parent = root;
    // Cylinder axis is local +Y; swing it onto world X behind the column row.
    manifold.rotation.set(0, 0, Math.PI / 2);
    manifold.position.set(0, 3.62, 1.0);
    manifold.material = steelMat;
    meshes.push(manifold);

    // -- 4 illuminated glass bioreactor columns --------------------------------
    const eng = scene.getEngine();
    const isNullEngine =
      eng instanceof NullEngine || eng.getClassName() === 'NullEngine' || eng.name === 'NullEngine';
    const particleSystems: ParticleSystem[] = [];
    const bubbleFallbacks: TransformNode[] = [];
    const bubbleTexture = isNullEngine ? null : this.makeBubbleSpriteTexture(scene);

    for (let i = 0; i < 4; i += 1) {
      const cx = -2.1 + i * 1.4;
      const glowRingMat = i % 2 === 0 ? magentaGlowMat : cyanGlowMat;

      const pedestal = put(
        MeshBuilder.CreateCylinder(
          `hydroponics-vat-pedestal-${i}`,
          { diameter: 1.35, height: 0.25, tessellation: 14 },
          scene,
        ),
        cx, 0, 0.205,
      );
      pedestal.material = steelMat;

      // Transparent glass culture column.
      put(
        MeshBuilder.CreateCylinder(
          `hydroponics-vat-glass-${i}`,
          { diameterTop: 1.15, diameterBottom: 1.15, height: 3.0, tessellation: 20 },
          scene,
        ),
        cx, 0, 1.83,
      ).material = glassMat;

      // Internal emerald algae culture core.
      put(
        MeshBuilder.CreateCylinder(
          `hydroponics-vat-algae-${i}`,
          { diameterTop: 0.9, diameterBottom: 0.9, height: 2.62, tessellation: 16 },
          scene,
        ),
        cx, 0, 1.74,
      ).material = algaeMat;

      const ring = put(
        MeshBuilder.CreateTorus(
          `hydroponics-vat-glow-ring-${i}`,
          { diameter: 1.26, thickness: 0.09, tessellation: 20 },
          scene,
        ),
        cx, 0, 0.42,
      );
      ring.material = glowRingMat;

      const cap = put(
        MeshBuilder.CreateCylinder(
          `hydroponics-vat-cap-${i}`,
          { diameter: 1.3, height: 0.18, tessellation: 14 },
          scene,
        ),
        cx, 0, 3.42,
      );
      cap.material = steelMat;

      const fitting = put(
        MeshBuilder.CreateSphere(
          `hydroponics-vat-fitting-${i}`,
          { diameter: 0.26, segments: 8 },
          scene,
        ),
        cx, 0, 3.62,
      );
      fitting.material = steelMat;

      // Internal swirling bubble aeration: GPU ParticleSystem on real engines;
      // NullEngine skips the particle shader pipeline entirely (repo law) and
      // tracks a fallback node so headless harnesses exercise the lifecycle.
      const bubbleBabylon = new Vector3(cx, 1.0, 0);
      if (isNullEngine || bubbleTexture === null) {
        const fallback = new TransformNode(`hydroponics-bubble-fallback-${i}`, scene);
        fallback.parent = root;
        fallback.position.copyFrom(bubbleBabylon);
        bubbleFallbacks.push(fallback);
      } else {
        const ps = new ParticleSystem(`hydroponics-swirl-bubbles-${i}`, 220, scene);
        ps.emitter = bubbleBabylon;
        ps.minEmitBox = new Vector3(-0.32, -0.7, -0.32);
        ps.maxEmitBox = new Vector3(0.32, 0.7, 0.32);
        // Lateral swirl spread with buoyant rise.
        ps.direction1 = new Vector3(-0.22, 0.45, -0.22);
        ps.direction2 = new Vector3(0.22, 0.95, 0.22);
        ps.minEmitPower = 0.14;
        ps.maxEmitPower = 0.5;
        ps.gravity = new Vector3(0, 0.28, 0); // buoyancy inside the culture
        ps.minLifeTime = 1.1;
        ps.maxLifeTime = 2.6;
        ps.minSize = 0.015;
        ps.maxSize = 0.07;
        ps.color1 = new Color4(0.6, 1.0, 0.95, 0.85);
        ps.color2 = new Color4(0.95, 0.6, 1.0, 0.55);
        ps.colorDead = new Color4(0.7, 0.95, 1.0, 0);
        ps.blendMode = ParticleSystem.BLENDMODE_ADD;
        ps.emitRate = hydroponics.getBubbleAerationRate();
        ps.updateSpeed = 1;
        ps.start();
        particleSystems.push(ps);
      }
    }

    // -- Colony pantry crate -----------------------------------------------------
    const pantryCrate = put(
      MeshBuilder.CreateBox('hydroponics-colony-pantry-crate', { size: 0.9 }, scene),
      2.6, 1.6, 0.53,
    );
    pantryCrate.material = crateMat;
    put(
      MeshBuilder.CreateBox('hydroponics-pantry-crate-trim', { width: 0.96, depth: 0.96, height: 0.07 }, scene),
      2.6, 1.6, 0.53,
    ).material = crateTrimMat;

    // -- Magenta / cyan growth-glow point lights ---------------------------------
    // Alternating colored sources wash the row so soft ambient bounce bounces
    // off the surrounding basalt chamber walls (Spec 39 §3 Phase 3).
    const lights: PointLight[] = [];
    const glowSpecs: Array<{ name: string; x: number; y: number; z: number; color: Color3 }> = [
      { name: 'hydroponics-glow-magenta-0', x: -1.4, y: 1.1, z: 2.4, color: new Color3(0.92, 0.16, 0.72) },
      { name: 'hydroponics-glow-cyan-0', x: -1.4, y: -1.3, z: 2.4, color: new Color3(0.1, 0.85, 0.9) },
      { name: 'hydroponics-glow-magenta-1', x: 2.1, y: 1.1, z: 2.4, color: new Color3(0.92, 0.16, 0.72) },
      { name: 'hydroponics-glow-cyan-1', x: 2.1, y: -1.3, z: 2.4, color: new Color3(0.1, 0.85, 0.9) },
    ];
    for (const spec of glowSpecs) {
      const light = new PointLight(spec.name, worldToBabylon({ x: spec.x, y: spec.y, z: spec.z }), scene);
      light.diffuse = spec.color;
      light.specular = spec.color;
      light.intensity = 0.9;
      light.range = 14;
      if (this.terrainRoot !== null) light.parent = this.terrainRoot;
      lights.push(light);
    }

    this.hydroponicVats = {
      root,
      meshes,
      materials,
      lights,
      particleSystems,
      bubbleFallbacks,
      pantryCrate,
      worldPosition,
    };
    return { ...this.hydroponicVats, hydroponics };
  }

  /**
   * Procedural soft-sphere bubble sprite (32×32 RGBA typed-array RawTexture,
   * NullEngine-safe upload with zero DOM/canvas dependency) used by the
   * hydroponic swirl-bubble particle systems.
   */
  private makeBubbleSpriteTexture(scene: Scene): RawTexture {
    const size = 32;
    const data = new Uint8Array(size * size * 4);
    const c = (size - 1) / 2;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const d = Math.hypot(x - c, y - c) / (size / 2);
        const core = Math.max(0, 1 - d);
        const rim = Math.exp(-Math.pow((d - 0.82) / 0.14, 2));
        const hlX = Math.max(0, 1 - Math.hypot(x - c * 0.55, y - c * 0.5) / (size * 0.22));
        const a = Math.min(1, Math.pow(core, 1.6) * 0.75 + rim * 0.9 + hlX * 0.8);
        const i4 = (y * size + x) * 4;
        data[i4] = 215;
        data[i4 + 1] = 250;
        data[i4 + 2] = 255;
        data[i4 + 3] = Math.round(a * 255);
      }
    }
    return new RawTexture(
      data,
      size,
      size,
      Constants.TEXTUREFORMAT_RGBA,
      scene,
      true,
      false,
      Constants.TEXTURE_TRILINEAR_SAMPLINGMODE,
    );
  }

  /** The live hydroponic vat state machine, or null before build / after dispose. */
  getHydroponics(): LifeSupportHydroponics | null {
    return this.disposed ? null : this.hydroponics;
  }

  /** The live hydroponic vat row assembly, or null before build / after dispose. */
  getHydroponicVats(): HydroponicVatsAssembly | null {
    return this.disposed ? null : this.hydroponicVats;
  }

  /**
   * Tick the hydroponic vats one frame (Spec 39 Phase 3): advance the growth
   * cycle (pausing automatically when the power grid reports blackout), then
   * modulate the glass-column visuals — algae emissive pulse with growth,
   * magenta/cyan glow intensity, and swirl-bubble emission rate.
   */
  updateHydroponics(
    dtSeconds: number,
    options: { powered?: boolean } = {},
  ): HydroponicsFlow | null {
    if (this.disposed || this.hydroponics === null) return null;
    const powered =
      options.powered ?? (this.powerGrid !== null ? !this.powerGrid.isBlackout() : true);
    const flow = this.hydroponics.update(dtSeconds, { powered });

    // Visual modulation (pure property writes — safe under NullEngine).
    if (this.hydroponicVats !== null) {
      const dt = Number.isFinite(dtSeconds) && dtSeconds > 0 ? dtSeconds : 0;
      this.hydroponicsVisualClockS += dt;
      const g = flow.growthProgressPercent / 100;
      const shimmer = 0.5 + 0.5 * Math.sin(this.hydroponicsVisualClockS * 1.7);
      if (this.hydroponicsAlgaeMat !== null) {
        this.hydroponicsAlgaeMat.emissiveColor.set(
          0.04 + 0.03 * g,
          (0.26 + 0.22 * g) * (0.85 + 0.15 * shimmer),
          0.16 + 0.06 * g,
        );
      }
      const glow = flow.isGrowing ? 0.8 + 0.35 * g + 0.08 * shimmer : 0.45;
      for (const light of this.hydroponicVats.lights) {
        light.intensity = glow;
      }
      const bubbleRate = flow.isGrowing
        ? flow.bubbleRatePerSecond
        : flow.bubbleRatePerSecond * 0.25;
      for (const ps of this.hydroponicVats.particleSystems) {
        ps.emitRate = bubbleRate;
      }
    }
    return flow;
  }

  // -- Spec 37 Phase 5: outpost maintenance bay ----------------------------------

  /**
   * Build the Outpost Maintenance Bay beside the Frontier Trading Post
   * (Spec 37 §1: canonical seat X = 240 m, Y = −160 m). Idempotent — repeat
   * calls return the live assembly.
   *
   * Contents: a diamond-plate hydraulic drive-on lift platform (7 m × 4.5 m
   * × 0.35 m) ringed by yellow/black hazard caution stripes, four overhead
   * steel stanchions whose halogen SpotLights rake crisp local light across
   * the lift bay, a service gantry with hoist trolley, and a tool rack
   * stringing pneumatic hose coils. The whole assembly clamps to the
   * sampled terrain: the pad top sits at the highest ground sample inside
   * its footprint (never below grade), and every structure stands on it.
   */
  buildMaintenanceBay(
    options: { position?: { x: number; y: number }; radiusM?: number } = {},
  ): MaintenanceBayAssembly {
    if (this.maintenanceBay !== null) return this.maintenanceBay;
    const scene = this.requireScene();
    const centerX = options.position?.x ?? MAINTENANCE_BAY_POSITION.x;
    const centerY = options.position?.y ?? MAINTENANCE_BAY_POSITION.y;
    const radiusM = options.radiusM ?? MAINTENANCE_BAY_RADIUS_M;

    // -- Terrain clamp -------------------------------------------------------
    // Sample the centre + the four corners of the 22 m × 14 m pad footprint;
    // the pad deck rides at the HIGHEST sample (never buried by a local
    // high side) and its foundation skirt sinks past the lowest.
    const PAD_W = 22;
    const PAD_D = 14;
    const groundSamples = [
      this.getGroundHeightAt(centerX, centerY),
      this.getGroundHeightAt(centerX - PAD_W / 2, centerY - PAD_D / 2),
      this.getGroundHeightAt(centerX + PAD_W / 2, centerY - PAD_D / 2),
      this.getGroundHeightAt(centerX - PAD_W / 2, centerY + PAD_D / 2),
      this.getGroundHeightAt(centerX + PAD_W / 2, centerY + PAD_D / 2),
    ];
    const padTopZ = Math.max(...groundSamples);
    const padBottomZ = Math.min(...groundSamples) - 0.45;

    const root = new TransformNode('maintenance-bay-root', scene);
    root.position.copyFrom(worldToBabylon({ x: centerX, y: centerY, z: padTopZ }));
    if (this.terrainRoot !== null) root.parent = this.terrainRoot;

    const meshes: Mesh[] = [];
    /** Parent a mesh at local (dx, dy, z) — physics frame → Babylon (x, z↑, −y). */
    const put = (m: Mesh, dx: number, dy: number, z: number): Mesh => {
      m.parent = root;
      m.position.set(dx, z, -dy);
      meshes.push(m);
      return m;
    };

    // -- Materials -----------------------------------------------------------
    const steelMat = new PBRMaterial('bay-steel', scene);
    steelMat.albedoColor = new Color3(0.56, 0.58, 0.6);
    steelMat.metallic = 0.9;
    steelMat.roughness = 0.35;

    const darkSteelMat = new PBRMaterial('bay-dark-steel', scene);
    darkSteelMat.albedoColor = new Color3(0.2, 0.21, 0.23);
    darkSteelMat.metallic = 0.85;
    darkSteelMat.roughness = 0.5;

    const hazardYellowMat = new StandardMaterial('bay-hazard-yellow', scene);
    hazardYellowMat.diffuseColor = new Color3(0.98, 0.78, 0.04);
    hazardYellowMat.emissiveColor = new Color3(0.16, 0.12, 0.005);
    hazardYellowMat.specularColor = new Color3(0.2, 0.2, 0.2);

    const hazardBlackMat = new StandardMaterial('bay-hazard-black', scene);
    hazardBlackMat.diffuseColor = new Color3(0.04, 0.04, 0.045);
    hazardBlackMat.specularColor = new Color3(0.05, 0.05, 0.05);

    const toolRedMat = new StandardMaterial('bay-tool-red', scene);
    toolRedMat.diffuseColor = new Color3(0.75, 0.16, 0.08);
    toolRedMat.specularColor = new Color3(0.2, 0.2, 0.2);

    const hoseMat = new StandardMaterial('bay-pneumatic-hose', scene);
    hoseMat.diffuseColor = new Color3(0.85, 0.45, 0.06);
    hoseMat.specularColor = new Color3(0.35, 0.35, 0.35);

    const lensMat = new StandardMaterial('bay-halogen-lens', scene);
    lensMat.emissiveColor = new Color3(1.0, 0.94, 0.78);
    lensMat.disableLighting = true;

    const signMat = new StandardMaterial('bay-service-cross', scene);
    signMat.emissiveColor = new Color3(0.15, 0.95, 0.35);
    signMat.disableLighting = true;

    // Diamond-plate deck map (procedural RawTexture, NullEngine-safe).
    const plateTex = new RawTexture(
      buildDiamondPlateData(),
      DIAMOND_PLATE_TEX_SIZE,
      DIAMOND_PLATE_TEX_SIZE,
      Constants.TEXTUREFORMAT_RGBA,
      scene,
      true,
      false,
      Constants.TEXTURE_TRILINEAR_SAMPLINGMODE,
    );
    plateTex.wrapU = Constants.TEXTURE_WRAP_ADDRESSMODE;
    plateTex.wrapV = Constants.TEXTURE_WRAP_ADDRESSMODE;
    // ~0.7 m per texture tile across the 7 m deck.
    plateTex.uScale = 10;
    plateTex.vScale = 6.4;
    const deckMat = new PBRMaterial('bay-diamond-plate', scene);
    deckMat.albedoTexture = plateTex;
    deckMat.metallic = 0.85;
    deckMat.roughness = 0.35;

    // -- Pad slab --------------------------------------------------------------
    put(
      MeshBuilder.CreateBox(
        'bay-pad-slab',
        { width: PAD_W, depth: PAD_D, height: padTopZ - padBottomZ },
        scene,
      ),
      0,
      0,
      (padTopZ + padBottomZ) / 2 - padTopZ,
    ).material = darkSteelMat;

    // -- Hydraulic lift platform (7 × 4.5 × 0.35 raised) ----------------------
    const L = MAINTENANCE_BAY_LIFT;
    const RAM_H = 0.17;
    for (const rx of [-2.4, 2.4]) {
      for (const ry of [-1.4, 1.4]) {
        put(
          MeshBuilder.CreateCylinder(
            `bay-lift-ram-${rx}_${ry}`,
            { diameter: 0.5, height: RAM_H, tessellation: 14 },
            scene,
          ),
          rx,
          ry,
          RAM_H / 2,
        ).material = steelMat;
      }
    }
    put(
      MeshBuilder.CreateBox(
        'bay-lift-deck',
        { width: L.width, depth: L.length, height: L.height - RAM_H },
        scene,
      ),
      0,
      0,
      RAM_H + (L.height - RAM_H) / 2,
    ).material = deckMat;

    // Yellow/black caution stripes ringing the deck perimeter.
    const STRIPE_H = 0.05;
    const STRIPE_BAND = 0.55;
    const deckTopZ = L.height;
    let stripeIndex = 0;
    const stripe = (name: string, dx: number, dy: number, w: number, d: number): void => {
      put(
        MeshBuilder.CreateBox(name, { width: w, depth: d, height: STRIPE_H }, scene),
        dx,
        dy,
        deckTopZ + STRIPE_H / 2,
      ).material = stripeIndex % 2 === 0 ? hazardYellowMat : hazardBlackMat;
      stripeIndex++;
    };
    // Long sides run along x (10 × 0.7 m stripes each).
    for (const sy of [-1, 1]) {
      for (let i = 0; i < 10; i++) {
        stripe(
          `bay-stripe-long-${sy}_${i}`,
          -L.width / 2 + 0.35 + i * 0.7,
          sy * (L.length / 2 - STRIPE_BAND / 2),
          0.7,
          STRIPE_BAND,
        );
      }
    }
    // Short sides run along y, inset between the corner stripes (6 each).
    for (const sx of [-1, 1]) {
      for (let i = 0; i < 6; i++) {
        const seg = 3.4 / 12; // 3.4 m clear run between corner stripes
        stripe(
          `bay-stripe-short-${sx}_${i}`,
          sx * (L.width / 2 - STRIPE_BAND / 2),
          -1.7 + seg * (1 + 2 * i),
          STRIPE_BAND,
          seg,
        );
      }
    }

    // -- Four overhead stanchions with halogen floodlights ---------------------
    const lights: SpotLight[] = [];
    const STANCHION_H = 5.6;
    const targetBabylon = worldToBabylon({ x: centerX, y: centerY, z: padTopZ + L.height });
    for (const sx of [-1, 1]) {
      for (const sy of [-1, 1]) {
        const stX = sx * 5.6;
        const stY = sy * 4.2;
        put(
          MeshBuilder.CreateCylinder(
            `bay-stanchion-${sx}_${sy}`,
            { diameter: 0.32, height: STANCHION_H, tessellation: 10 },
            scene,
          ),
          stX,
          stY,
          STANCHION_H / 2,
        ).material = steelMat;
        // Base gusset plate.
        put(
          MeshBuilder.CreateBox(
            `bay-stanchion-base-${sx}_${sy}`,
            { width: 0.8, depth: 0.8, height: 0.08 },
            scene,
          ),
          stX,
          stY,
          0.04,
        ).material = darkSteelMat;

        // Inward-reaching lamp arm + head + emissive lens.
        const inv = 1 / Math.hypot(stX, stY);
        const ux = -stX * inv;
        const uy = -stY * inv;
        const armLen = 1.7;
        const arm = put(
          MeshBuilder.CreateBox(
            `bay-lamp-arm-${sx}_${sy}`,
            { width: armLen, height: 0.18, depth: 0.18 },
            scene,
          ),
          stX + ux * (armLen / 2),
          stY + uy * (armLen / 2),
          STANCHION_H - 0.1,
        );
        arm.material = steelMat;
        arm.rotation.y = Math.atan2(uy, ux);

        const tipX = stX + ux * armLen;
        const tipY = stY + uy * armLen;
        put(
          MeshBuilder.CreateBox(
            `bay-lamp-head-${sx}_${sy}`,
            { width: 0.6, depth: 0.45, height: 0.5 },
            scene,
          ),
          tipX,
          tipY,
          STANCHION_H - 0.35,
        ).material = darkSteelMat;
        put(
          MeshBuilder.CreateBox(
            `bay-lamp-lens-${sx}_${sy}`,
            { width: 0.5, depth: 0.35, height: 0.08 },
            scene,
          ),
          tipX,
          tipY,
          STANCHION_H - 0.62,
        ).material = lensMat;

        // Real halogen SpotLight raking the lift bay from the lamp head.
        const headBabylon = worldToBabylon({ x: centerX + tipX, y: centerY + tipY, z: padTopZ + STANCHION_H - 0.6 });
        const dir = targetBabylon.subtract(headBabylon);
        dir.normalize();
        const flood = new SpotLight(
          `bay-flood-${sx}_${sy}`,
          headBabylon,
          dir,
          1.15,
          1.6,
          scene,
        );
        flood.diffuse = new Color3(1.0, 0.92, 0.72);
        flood.intensity = 14;
        flood.range = 26;
        lights.push(flood);
      }
    }

    // -- Service gantry frame (portal on +x side, cantilever hoist jib) --------
    const GANTRY_H = 4.4;
    for (const gy of [-5.4, 5.4]) {
      put(
        MeshBuilder.CreateBox(
          `bay-gantry-leg-${gy}`,
          { width: 0.32, depth: 0.32, height: GANTRY_H },
          scene,
        ),
        6.0,
        gy,
        GANTRY_H / 2,
      ).material = steelMat;
    }
    put(
      MeshBuilder.CreateBox(
        'bay-gantry-beam',
        { width: 0.35, depth: 11.45, height: 0.35 },
        scene,
      ),
      6.0,
      0,
      GANTRY_H,
    ).material = steelMat;
    // Cantilever jib running inboard toward the lift centreline.
    put(
      MeshBuilder.CreateBox(
        'bay-gantry-jib',
        { width: 5.6, depth: 0.25, height: 0.28 },
        scene,
      ),
      3.2,
      0,
      GANTRY_H - 0.05,
    ).material = steelMat;
    // Hoist trolley + cable + hook block over the bay.
    put(
      MeshBuilder.CreateBox('bay-hoist-trolley', { width: 0.8, depth: 0.6, height: 0.32 }, scene),
      3.0,
      0,
      GANTRY_H - 0.35,
    ).material = toolRedMat;
    put(
      MeshBuilder.CreateCylinder(
        'bay-hoist-cable',
        { diameter: 0.04, height: 1.8, tessellation: 6 },
        scene,
      ),
      3.0,
      0,
      GANTRY_H - 1.4,
    ).material = darkSteelMat;
    put(
      MeshBuilder.CreateBox('bay-hoist-block', { width: 0.3, depth: 0.25, height: 0.35 }, scene),
      3.0,
      0,
      GANTRY_H - 2.4,
    ).material = steelMat;
    // Green service-cross beacon on the jib so the bay reads at a glance.
    put(
      MeshBuilder.CreateBox('bay-sign-cross-h', { width: 1.0, depth: 0.12, height: 0.3 }, scene),
      5.2,
      0,
      GANTRY_H - 0.65,
    ).material = signMat;
    put(
      MeshBuilder.CreateBox('bay-sign-cross-v', { width: 0.3, depth: 0.12, height: 1.0 }, scene),
      5.2,
      0,
      GANTRY_H - 0.65,
    ).material = signMat;

    // -- Tool rack with pneumatic hose coils (−x side) --------------------------
    const rackX = -7.6;
    for (const ry of [1.5, 3.5]) {
      put(
        MeshBuilder.CreateBox(
          `bay-rack-post-${ry}`,
          { width: 0.14, depth: 0.14, height: 2.2 },
          scene,
        ),
        rackX,
        ry,
        1.1,
      ).material = steelMat;
    }
    for (const shelfZ of [0.7, 1.3, 1.9]) {
      put(
        MeshBuilder.CreateBox(
          `bay-rack-shelf-${shelfZ}`,
          { width: 0.6, depth: 2.4, height: 0.08 },
          scene,
        ),
        rackX,
        2.5,
        shelfZ,
      ).material = darkSteelMat;
      // Two tool bins per shelf.
      for (const by of [1.95, 3.05]) {
        put(
          MeshBuilder.CreateBox(
            `bay-tool-bin-${shelfZ}_${by}`,
            { width: 0.45, depth: 0.7, height: 0.3 },
            scene,
          ),
          rackX,
          by,
          shelfZ + 0.19,
        ).material = toolRedMat;
      }
    }
    // Pneumatic air line along the rack header + two hanging hose coils.
    const airLine = put(
      MeshBuilder.CreateCylinder(
        'bay-air-line',
        { diameter: 0.07, height: 2.3, tessellation: 8 },
        scene,
      ),
      rackX - 0.25,
      2.5,
      2.08,
    );
    airLine.material = hoseMat;
    airLine.rotation.x = Math.PI / 2;
    for (const [coilY, coilD, coilZ] of [
      [3.1, 0.8, 1.5],
      [1.95, 0.62, 1.15],
    ] as const) {
      const coil = put(
        MeshBuilder.CreateTorus(
          `bay-hose-coil-${coilY}`,
          { diameter: coilD, thickness: 0.07, tessellation: 18 },
          scene,
        ),
        rackX - 0.35,
        coilY,
        coilZ,
      );
      coil.material = hoseMat;
      coil.rotation.z = Math.PI / 2; // hang the ring vertical, face along x
    }
    const reelHub = put(
      MeshBuilder.CreateCylinder(
        'bay-hose-reel-hub',
        { diameter: 0.22, height: 0.24, tessellation: 10 },
        scene,
      ),
      rackX - 0.3,
      2.5,
      1.5,
    );
    reelHub.material = darkSteelMat;
    reelHub.rotation.z = Math.PI / 2;

    // -- Register everything with the sun's shadow map --------------------------
    for (const m of meshes) {
      this.addEntity(m);
    }

    this.maintenanceBay = {
      root,
      meshes,
      lights,
      center: { x: centerX, y: centerY },
      radiusM,
      padTopZ,
    };
    return this.maintenanceBay;
  }

  /** The outpost maintenance bay assembly, or null before build / after dispose. */
  getMaintenanceBay(): MaintenanceBayAssembly | null {
    return this.disposed ? null : this.maintenanceBay;
  }

  /**
   * True when a world-frame position sits inside the maintenance bay's
   * proximity ring (planar distance ≤ radius, default 12 m of the seat).
   */
  isInMaintenanceBay(
    pos: { x: number; y: number; z?: number },
    radiusM: number = this.maintenanceBay?.radiusM ?? MAINTENANCE_BAY_RADIUS_M,
  ): boolean {
    if (this.disposed || this.maintenanceBay === null) return false;
    return (
      Math.hypot(pos.x - this.maintenanceBay.center.x, pos.y - this.maintenanceBay.center.y) <=
      radiusM
    );
  }

  // -- Spec 38 Phase 2: procedural subterranean base -----------------------------

  /**
   * Build the central vertical shaft plus every unlocked depth-tier chamber
   * (Spec 38 §3 Phase 2). Idempotent — repeat calls return the live builder.
   * The whole system is parented to the terrain root; teardown runs from
   * `dispose()`. Headless-safe: builds fine on a NullEngine scene.
   */
  buildSubterraneanBase(unlockedTier: DepthTierIndex): SubterraneanChamberBuilder {
    if (this.subterraneanBase !== null) return this.subterraneanBase;
    const scene = this.requireScene();
    const builder = new SubterraneanChamberBuilder(scene);
    builder.build(unlockedTier);
    const rootNode = builder.getRootNode();
    if (rootNode !== null) rootNode.parent = this.terrainRoot ?? null;
    this.subterraneanBase = builder;
    return builder;
  }

  /** The procedural subterranean base, or null before build / after dispose. */
  getSubterraneanBase(): SubterraneanChamberBuilder | null {
    return this.disposed ? null : this.subterraneanBase;
  }

  /**
   * Build the 3D rotary core drill machine stationed at the base of `unlockedTier`
   * (Spec 38 §3 Phase 3). Idempotent — repeat calls return the live rig.
   * Headless-safe under NullEngine.
   */
  buildCoreMiningRig(unlockedTier: DepthTierIndex = 1, options?: CoreMiningRigOptions): CoreMiningRig {
    if (this.coreMiningRig !== null) return this.coreMiningRig;
    const scene = this.requireScene();
    const rig = new CoreMiningRig(scene, { ...options, tier: unlockedTier });
    rig.build(unlockedTier);
    const rootNode = rig.getRootNode();
    if (rootNode !== null) rootNode.parent = this.terrainRoot ?? null;
    this.coreMiningRig = rig;
    return rig;
  }

  /** The procedural core mining rig, or null before build / after dispose. */
  getCoreMiningRig(): CoreMiningRig | null {
    return this.disposed ? null : this.coreMiningRig;
  }

  // -- surface detritus & salvage (Spec 21 §2.1) -------------------------------

  /** Get all scrap sites from the world snapshot. */
  getScrapSites(): ScrapSite[] {
    return this.snapshot?.scrapSites ?? [];
  }

  /** Harvest a scrap site by id, updating visual appearance and returning components. */
  salvageScrapSite(siteId: string): ScrapComponent[] | null {
    const res = this.worldGen.salvageScrapSite(siteId);
    if (res !== null) {
      this.markScrapHarvested(siteId);
      const site = this.snapshot?.scrapSites.find((s) => s.id === siteId);
      if (site) {
        site.harvested = true;
        this.spawnSalvageSparks(site.position);
      }
    }
    return res;
  }

  /** Visually mark a scrap site as harvested (shrink frame and disable beacon). */
  markScrapHarvested(siteId: string): void {
    const entry = this.scrapRoots.get(siteId);
    if (!entry) return;
    if (entry.beacon) {
      entry.beacon.setEnabled(false);
    }
    entry.root.scaling.set(0.7, 0.35, 0.7);
  }

  /** Spawn procedural spark/dust effect at salvage position (headless safe). */
  spawnSalvageSparks(pos: Vec3): void {
    if (this.disposed || this.scene === null) return;
    const bPos = worldToBabylon(pos);
    const scene = this.scene;
    const sparkRoot = new TransformNode(`sparks-${Date.now()}`, scene);
    sparkRoot.position.copyFrom(bPos);
    sparkRoot.position.y += 0.8;

    const sparkMat = new StandardMaterial(`spark-mat-${Date.now()}`, scene);
    sparkMat.emissiveColor = new Color3(1.0, 0.9, 0.4);
    sparkMat.disableLighting = true;

    const sparks: Mesh[] = [];
    for (let i = 0; i < 6; i++) {
      const sp = MeshBuilder.CreateSphere(`sp-${i}`, { diameter: 0.12 }, scene);
      sp.material = sparkMat;
      sp.parent = sparkRoot;
      const ang = (i / 6) * Math.PI * 2;
      sp.position.set(Math.cos(ang) * 0.4, (i % 2) * 0.3, Math.sin(ang) * 0.4);
      sparks.push(sp);
    }

    setTimeout(() => {
      try {
        for (const sp of sparks) sp.dispose();
        sparkMat.dispose();
        sparkRoot.dispose();
      } catch {
        // safe ignore
      }
    }, 500);
  }

  /** Procedural composite scrap geometry (Spec 21 §2.1 / ADR-021-1). */
  private buildScrapSites(): void {
    const scene = this.requireScene();
    const sites = this.snapshot?.scrapSites ?? [];

    for (const site of sites) {
      const root = new TransformNode(`scrap-root-${site.id}`, scene);
      const bPos = worldToBabylon(site.position);
      root.position.copyFrom(bPos);
      const meshes: Mesh[] = [];
      let beacon: Mesh | undefined;

      switch (site.archetype) {
        case 'lander_wreck': {
          const foilMat = new PBRMaterial(`foil-${site.id}`, scene);
          foilMat.albedoColor = new Color3(0.92, 0.78, 0.25);
          foilMat.metallic = 0.85;
          foilMat.roughness = 0.25;

          const frame = MeshBuilder.CreateCylinder(
            `lander-frame-${site.id}`,
            { diameter: 3.2, height: 1.0, tessellation: 8 },
            scene,
          );
          frame.material = foilMat;
          frame.parent = root;
          frame.position.y = 0.5;
          meshes.push(frame);

          const tankMat = new PBRMaterial(`tank-${site.id}`, scene);
          tankMat.albedoColor = new Color3(0.8, 0.82, 0.85);
          tankMat.metallic = 0.9;
          tankMat.roughness = 0.2;

          const tank1 = MeshBuilder.CreateSphere(`tank1-${site.id}`, { diameter: 1.1 }, scene);
          tank1.material = tankMat;
          tank1.parent = root;
          tank1.position.set(0.9, 0.9, 0);
          meshes.push(tank1);

          const tank2 = MeshBuilder.CreateSphere(`tank2-${site.id}`, { diameter: 0.9 }, scene);
          tank2.material = tankMat;
          tank2.parent = root;
          tank2.position.set(-0.8, 0.8, 0.4);
          meshes.push(tank2);

          const strut = MeshBuilder.CreateCylinder(`strut-${site.id}`, { diameter: 0.15, height: 2.2 }, scene);
          strut.parent = root;
          strut.position.set(1.4, 0.4, 1.2);
          strut.rotation.z = 0.7;
          strut.material = foilMat;
          meshes.push(strut);

          const beaconMat = new StandardMaterial(`beacon-mat-${site.id}`, scene);
          beaconMat.emissiveColor = new Color3(1.0, 0.6, 0.1);
          beaconMat.disableLighting = true;
          beacon = MeshBuilder.CreateSphere(`beacon-${site.id}`, { diameter: 0.3 }, scene);
          beacon.material = beaconMat;
          beacon.parent = root;
          beacon.position.set(0, 1.3, 0);
          meshes.push(beacon);
          break;
        }
        case 'mining_rig': {
          const rustMat = new PBRMaterial(`rust-${site.id}`, scene);
          rustMat.albedoColor = new Color3(0.72, 0.35, 0.15);
          rustMat.metallic = 0.1;
          rustMat.roughness = 0.9;

          const derrickL = MeshBuilder.CreateBox(
            `derrick-l-${site.id}`,
            { width: 0.3, height: 3.5, depth: 0.3 },
            scene,
          );
          derrickL.material = rustMat;
          derrickL.parent = root;
          derrickL.position.set(-0.9, 1.7, 0);
          derrickL.rotation.z = -0.22;
          meshes.push(derrickL);

          const derrickR = MeshBuilder.CreateBox(
            `derrick-r-${site.id}`,
            { width: 0.3, height: 3.5, depth: 0.3 },
            scene,
          );
          derrickR.material = rustMat;
          derrickR.parent = root;
          derrickR.position.set(0.9, 1.7, 0);
          derrickR.rotation.z = 0.22;
          meshes.push(derrickR);

          const motor = MeshBuilder.CreateCylinder(`motor-${site.id}`, { diameter: 0.9, height: 1.4 }, scene);
          motor.material = rustMat;
          motor.parent = root;
          motor.position.set(0, 1.8, 0);
          meshes.push(motor);

          const hopper = MeshBuilder.CreateBox(`hopper-${site.id}`, { width: 1.8, height: 0.8, depth: 1.4 }, scene);
          hopper.material = rustMat;
          hopper.parent = root;
          hopper.position.set(0, 0.4, 0);
          meshes.push(hopper);

          const beaconMat = new StandardMaterial(`beacon-mat-${site.id}`, scene);
          beaconMat.emissiveColor = new Color3(1.0, 0.7, 0.2);
          beaconMat.disableLighting = true;
          beacon = MeshBuilder.CreateSphere(`beacon-${site.id}`, { diameter: 0.35 }, scene);
          beacon.material = beaconMat;
          beacon.parent = root;
          beacon.position.set(0, 3.4, 0);
          meshes.push(beacon);
          break;
        }
        case 'junk_pile': {
          const junkMat = new PBRMaterial(`junk-${site.id}`, scene);
          junkMat.albedoColor = new Color3(0.5, 0.52, 0.55);
          junkMat.metallic = 0.75;
          junkMat.roughness = 0.45;

          const girder = MeshBuilder.CreateBox(`girder-${site.id}`, { width: 0.4, height: 2.8, depth: 0.4 }, scene);
          girder.material = junkMat;
          girder.parent = root;
          girder.position.set(0.3, 0.5, 0);
          girder.rotation.set(0.3, 0.5, 0.9);
          meshes.push(girder);

          const cyl = MeshBuilder.CreateCylinder(`cyl-${site.id}`, { diameter: 0.7, height: 1.5 }, scene);
          cyl.material = junkMat;
          cyl.parent = root;
          cyl.position.set(-0.5, 0.4, 0.3);
          cyl.rotation.z = 1.2;
          meshes.push(cyl);

          const box = MeshBuilder.CreateBox(`box-${site.id}`, { width: 0.9, height: 0.6, depth: 0.9 }, scene);
          box.material = junkMat;
          box.parent = root;
          box.position.set(0.2, 0.3, -0.4);
          meshes.push(box);

          const beaconMat = new StandardMaterial(`beacon-mat-${site.id}`, scene);
          beaconMat.emissiveColor = new Color3(0.8, 0.4, 1.0);
          beaconMat.disableLighting = true;
          beacon = MeshBuilder.CreateSphere(`beacon-${site.id}`, { diameter: 0.25 }, scene);
          beacon.material = beaconMat;
          beacon.parent = root;
          beacon.position.set(0, 1.1, 0);
          meshes.push(beacon);
          break;
        }
      }

      this.scrapRoots.set(site.id, { root, beacon, meshes });
      for (const m of meshes) {
        this.addEntity(m);
      }
    }
  }

  /** Default spawn point (flat datum spot) in the physics frame. */
  getSpawnPoint(): { x: number; y: number; z: number } {
    const origin = this.options.terrainOrigin ?? { x: 0, y: 0 };
    const cx = origin.x + this.options.terrainSize / 2;
    const cy = origin.y + this.options.terrainSize / 2;
    return { x: cx, y: cy, z: this.getGroundHeightAt(cx, cy) + this.options.spawnClearance };
  }

  // -- dynamic shadow tracking (spec 16 §2.3 / ADR-016-3) ----------------------

  /**
   * Re-centre the sun's tight 120 m shadow box on a world-frame target (the
   * rover / active camera subject). The light *direction* is untouched — only
   * its position slides, dragging the ortho projection box with it:
   *
   *   p_sun = worldToBabylon(target) − 80 · d̂_sun
   *
   * so the target always sits `SUN_FOCUS_DISTANCE` metres down-range of the
   * light origin, inside the frustum. Idempotent per target and safe before
   * `init()` / after `dispose()` (no-op).
   */
  updateShadowFocus(target: { x: number; y: number; z: number }): void {
    if (this.sun === null || this.disposed) return;
    const dir = this.sun.direction;
    const len = dir.length();
    // A zero-length direction would NaN the light matrix; guard and bail.
    if (len < 1e-9) return;
    const back = dir.scale(-SUN_FOCUS_DISTANCE / len);
    this.sun.position = worldToBabylon(target).add(back);
  }

  // -- mining laser VFX (spec 19 §2.2.3) ------------------------------------------

  /**
   * Fire one emissive mining-laser burst between two world-frame points
   * (drill emitter → vein centre): a pulsing beam cylinder plus a spark/dust
   * flare sphere at the impact end. Both meshes are unlit emissive, never
   * shadow casters, and self-destruct after `durationMs` (wall-clock — the
   * burst is a cosmetic effect, not a simulation object). Headless-safe:
   * builds fine on a `NullEngine`, and a silent no-op before `init()` or
   * after `dispose()` so callers never need to guard.
   */
  spawnMiningLaser(
    startPos: { x: number; y: number; z: number },
    endPos: { x: number; y: number; z: number },
    durationMs: number = MINING_LASER_DEFAULT_MS,
    colorHex: string = MINING_LASER_COLOR_HEX,
  ): MiningBeamEffect | null {
    if (this.disposed || this.scene === null) return null;
    const scene = this.scene;

    const start = worldToBabylon(startPos);
    const end = worldToBabylon(endPos);
    const delta = end.subtract(start);
    const length = delta.length();
    // Degenerate burst (emitter on top of the target): skip the beam, keep
    // the flare so the drill still visibly "hit".
    const beamLength = Math.max(0.15, length);

    const color = parseHexColor(colorHex);
    const beam = MeshBuilder.CreateCylinder(
      `mining-laser-${this.miningEffects.length + 1}`,
      { diameter: 0.16, height: beamLength, tessellation: 8 },
      scene,
    );
    const beamMaterial = new StandardMaterial(`${beam.name}-mat`, scene);
    beamMaterial.disableLighting = true;
    beamMaterial.emissiveColor = color;
    beamMaterial.diffuseColor = new Color3(0, 0, 0);
    beamMaterial.specularColor = new Color3(0, 0, 0);
    beamMaterial.alpha = 0.9;
    beam.material = beamMaterial;
    beam.isPickable = false;
    beam.receiveShadows = false;
    // Babylon cylinders run along local +Y; rotate that axis onto the beam
    // direction and park the cylinder mid-span.
    const dirN = delta.scale(length > 1e-9 ? 1 / length : 0);
    if (length > 1e-9) {
      const q = new Quaternion();
      Quaternion.FromUnitVectorsToRef(Vector3.UpReadOnly, dirN, q);
      beam.rotationQuaternion = q;
    }
    beam.position.set(
      (start.x + end.x) / 2,
      (start.y + end.y) / 2,
      (start.z + end.z) / 2,
    );

    const flare = MeshBuilder.CreateSphere(
      `mining-flare-${this.miningEffects.length + 1}`,
      { diameter: 0.9, segments: 8 },
      scene,
    );
    const flareMaterial = new StandardMaterial(`${flare.name}-mat`, scene);
    flareMaterial.disableLighting = true;
    // Spark is a white-hot core of the beam colour.
    flareMaterial.emissiveColor = new Color3(
      Math.min(1, color.r + 0.45),
      Math.min(1, color.g + 0.35),
      Math.min(1, color.b + 0.25),
    );
    flareMaterial.diffuseColor = new Color3(0, 0, 0);
    flareMaterial.specularColor = new Color3(0, 0, 0);
    flareMaterial.alpha = 0.85;
    flare.material = flareMaterial;
    flare.isPickable = false;
    flare.receiveShadows = false;
    flare.position.copyFrom(end);

    const now = miningClockMs();
    const duration = Math.max(80, Math.min(5000, Number.isFinite(durationMs) ? durationMs : MINING_LASER_DEFAULT_MS));
    const record: MiningEffectRecord = {
      startPos: { ...startPos },
      endPos: { ...endPos },
      durationMs: duration,
      colorHex,
      beam,
      flare,
      beamMaterial,
      flareMaterial,
      startedAt: now,
      expiresAt: now + duration,
      timer: null,
    };
    // Belt-and-braces cleanup: `updateMiningEffects()` fades on frames while
    // a render loop runs; this timer guarantees teardown even when nobody
    // renders (headless, tab backgrounded).
    const schedule = (globalThis as { setTimeout?: (fn: () => void, ms: number) => unknown })
      .setTimeout;
    if (typeof schedule === 'function') {
      const handle = schedule(() => this.retireMiningEffect(record), duration);
      record.timer = (handle as ReturnType<typeof setTimeout>) ?? null;
      const unrefable = record.timer as unknown as { unref?: () => void };
      if (typeof unrefable?.unref === 'function') unrefable.unref();
    }
    this.miningEffects.push(record);
    return {
      startPos: record.startPos,
      endPos: record.endPos,
      durationMs: record.durationMs,
      colorHex: record.colorHex,
    };
  }

  /** Live mining-laser bursts right now (harness readback). */
  getActiveMiningEffectCount(): number {
    return this.miningEffects.length;
  }

  /** Per-frame pulse/fade pass over live bursts; retires expired ones. */
  private updateMiningEffects(): void {
    if (this.miningEffects.length === 0) return;
    const now = miningClockMs();
    for (const record of [...this.miningEffects]) {
      const elapsed = now - record.startedAt;
      const progress = clamp01(elapsed / Math.max(1, record.durationMs));
      // Hard edge: retired expired bursts never linger past their window.
      if (now >= record.expiresAt) {
        this.retireMiningEffect(record);
        continue;
      }
      // Pulse the beam fast (≈8 Hz emissive flicker), then fade the last 30 %.
      const pulse = 0.75 + 0.25 * Math.sin(elapsed * 0.05);
      const fade = progress < 0.7 ? 1 : 1 - (progress - 0.7) / 0.3;
      record.beamMaterial.alpha = 0.9 * pulse * fade;
      // Flare flares UP at impact, then burns off faster than the beam.
      const flareScale = (0.7 + 0.6 * Math.min(1, progress * 3)) * fade;
      record.flare.scaling.setAll(Math.max(0.05, flareScale));
      record.flareMaterial.alpha = 0.85 * fade;
    }
  }

  /** Tear one burst down (idempotent; safe after scene/engine teardown). */
  private retireMiningEffect(record: MiningEffectRecord): void {
    const index = this.miningEffects.indexOf(record);
    if (index >= 0) this.miningEffects.splice(index, 1);
    if (record.timer !== null) {
      try {
        clearTimeout(record.timer);
      } catch {
        /* already fired */
      }
      record.timer = null;
    }
    try {
      record.beam.dispose();
      record.flare.dispose();
      record.beamMaterial.dispose();
      record.flareMaterial.dispose();
    } catch {
      /* scene torn down first — Babylon GC follows the engine */
    }
  }

  /** Retire every live burst (dispose path). */
  private disposeMiningEffects(): void {
    for (const record of [...this.miningEffects]) this.retireMiningEffect(record);
    this.miningEffects = [];
  }

  // -- build stages ---------------------------------------------------------------

  private resolveEngine(input?: AbstractEngine | HTMLCanvasElement | null): AbstractEngine {
    if (input instanceof AbstractEngine) return input;
    if (this.isCanvasLike(input)) {
      this.ownsEngine = true;
      return new Engine(input as HTMLCanvasElement, {
        antialias: true,
        stencil: true,
        powerPreference: 'high-performance',
      });
    }
    // No DOM at all → headless NullEngine we own and must dispose.
    if (typeof window === 'undefined') {
      this.ownsEngine = true;
      return new NullEngine({ renderWidth: 1600, renderHeight: 900 });
    }
    throw new Error('WorldScene.init: no canvas, engine, or DOM available');
  }

  private isCanvasLike(input: unknown): boolean {
    return (
      typeof input === 'object' &&
      input !== null &&
      (input as HTMLCanvasElement).tagName === 'CANVAS'
    );
  }

  private canvasFromInput(input?: AbstractEngine | HTMLCanvasElement | null): HTMLCanvasElement | null {
    return this.isCanvasLike(input) ? (input as HTMLCanvasElement) : null;
  }

  private buildLighting(): void {
    const scene = this.requireScene();

    // Sun: single hard key light, low on the horizon for long vacuum shadows.
    const sun = new DirectionalLight(
      'sun',
      new Vector3(
        Math.cos(SUN_DIRECTION.elevation) * Math.cos(SUN_DIRECTION.azimuth),
        -Math.sin(SUN_DIRECTION.elevation),
        Math.cos(SUN_DIRECTION.elevation) * Math.sin(SUN_DIRECTION.azimuth),
      ),
      scene,
    );
    sun.intensity = this.options.sunIntensity;
    sun.diffuse = new Color3(1.0, 0.98, 0.92); // balanced natural sunlight (Spec 21 §2.2)
    sun.specular = new Color3(1, 1, 1);
    this.sun = sun;

    if (this.options.shadowMapSize > 0) {
      const sg = new ShadowGenerator(this.options.shadowMapSize, sun, undefined);
      sg.usePercentageCloserFiltering = true;
      sg.filteringQuality = ShadowGenerator.QUALITY_HIGH;
      // Spec 16 §2.3 / ADR-016-3: tight 120 m ortho box re-centred on the
      // player by `updateShadowFocus()` (driven from `CameraRig.onUpdate`),
      // with `autoUpdateExtends` off so nothing but our explicit focus moves
      // it. Replaces the static 4000 m box that smeared shadow texels to ~2 m.
      sun.shadowFrustumSize = SUN_SHADOW_FRUSTUM_SIZE;
      sun.autoUpdateExtends = false;
      sg.bias = 0.0006;
      sg.normalBias = 0.02;
      this.shadowGen = sg;
    }

    // Earthshine: the only fill. Faint earth-blue from the "up" hemisphere.
    // Spec 23 §2.3 (ADR-023-3): the active optical visor lifts the fill to
    // 0.45 with a brighter dust-bounce ground colour so shadowed crater
    // interiors read like an amplified high-gain camera image, never a
    // pitch-black void.
    const hemi = new HemisphericLight('earthshine', new Vector3(0, 1, 0), scene);
    hemi.intensity = this.options.earthshineIntensity;
    hemi.diffuse = new Color3(0.45, 0.6, 0.85); // earth-lit blue cast
    hemi.groundColor = new Color3(
      VISOR_GROUNDBOUNCE_COLOR.r,
      VISOR_GROUNDBOUNCE_COLOR.g,
      VISOR_GROUNDBOUNCE_COLOR.b,
    ); // deep lunar dust bounce, visor-compensated (Spec 23 §2.3)
    this.earthshine = hemi;
  }

  private buildStarfield(): void {
    const scene = this.requireScene();
    const radius = this.options.starDomeRadius;
    const count = this.options.starCount;

    // Deterministic LCG so stars are identical every boot.
    let s = 0x2f6e2b1;
    const rnd = (): number => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 4294967296;
    };

    const positions: number[] = [];
    const indices: number[] = [];
    const colors: number[] = [];
    const quad = 0.9; // apparent star size (metres at dome radius)

    for (let i = 0; i < count; i++) {
      // Uniform sphere directions, but only keep the sky hemisphere above the
      // local horizon plane (y > -0.05 in Babylon frame keeps everything visible
      // while hiding the under-plane seam).
      const u = rnd() * 2 - 1;
      const theta = rnd() * Math.PI * 2;
      const y = u;
      const rxy = Math.sqrt(Math.max(0, 1 - y * y));
      const cx = rxy * Math.cos(theta) * radius;
      const cz = rxy * Math.sin(theta) * radius;
      const cy = y * radius;

      // Brightness varies; a few bright beacons, most faint.
      const mag = 0.15 + Math.pow(rnd(), 2.2) * 0.85;
      // Slight colour temperature drift (blue-white to warm white).
      const tint = 0.85 + rnd() * 0.15;
      const c = [mag * tint, mag * (0.9 + rnd() * 0.1), mag];

      // Tangent basis for a dome-facing quad.
      const n = new Vector3(cx, cy, cz).normalize();
      const upRef = Math.abs(n.y) > 0.98 ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0);
      const t1 = Vector3.Cross(upRef, n).normalize();
      const t2 = Vector3.Cross(n, t1).normalize();
      const base = positions.length / 3;
      const p = new Vector3(cx, cy, cz);
      for (const [du, dv] of [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ] as const) {
        const v = p
          .add(t1.scale((du * quad) / 2))
          .add(t2.scale((dv * quad) / 2))
          .subtract(n.scale(quad / 2)); // face the dome centre
        positions.push(v.x, v.y, v.z);
        colors.push(c[0], c[1], c[2]);
      }
      indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }

    const material = new StandardMaterial('starfield_unlit', scene);
    material.disableLighting = true;
    material.emissiveColor = new Color3(1, 1, 1);
    material.diffuseColor = new Color3(0, 0, 0);
    material.specularColor = new Color3(0, 0, 0);
    material.backFaceCulling = true;
    this.starMaterial = material;

    const mesh = new Mesh('starfield', scene);
    const vd = new VertexData();
    vd.positions = positions;
    vd.indices = indices;
    vd.colors = colors;
    vd.applyToMesh(mesh, false);
    mesh.material = material;
    mesh.applyFog = false;
    mesh.isPickable = false;
    mesh.freezeWorldMatrix();
    mesh.alwaysSelectAsActiveMesh = true;
    this.starDome = mesh;
  }

  private buildTerrain(): void {
    const scene = this.requireScene();
    const origin = this.options.terrainOrigin ?? { x: 0, y: 0 };
    const size = this.options.terrainSize;
    const res = this.options.terrainResolution;
    const seedHash = seedStringToNumber(this.worldGen.seed);

    const vertexCount = res * res;
    const positions = new Float32Array(vertexCount * 3);
    const heights = new Float32Array(vertexCount);

    for (let iy = 0; iy < res; iy++) {
      for (let ix = 0; ix < res; ix++) {
        const wx = origin.x + (ix / (res - 1)) * size;
        const wy = origin.y + (iy / (res - 1)) * size;
        const macro = this.worldGen.elevationAt(wx, wy);
        const micro = fbm2(wx * 0.09, wy * 0.09, seedHash) * this.options.microRelief;
        // Micro relief fades out inside deep crater shadow zones to keep
        // surveyable floors smooth, and near patch edges to avoid seams.
        const fade = Math.min(1, Math.max(0, 1 + macro / 12)) *
          Math.min(1, Math.min(ix, iy, res - 1 - ix, res - 1 - iy) / 6);
        const z = macro + micro * fade;
        heights[iy * res + ix] = z;
        const b = worldToBabylon({ x: wx, y: wy, z });
        const o = (iy * res + ix) * 3;
        positions[o] = b.x;
        positions[o + 1] = b.y;
        positions[o + 2] = b.z;
      }
    }

    const indices: number[] = [];
    for (let iy = 0; iy < res - 1; iy++) {
      for (let ix = 0; ix < res - 1; ix++) {
        const a = iy * res + ix;
        const b = a + 1;
        const c = a + res;
        const d = c + 1;
        indices.push(a, c, b, b, c, d);
      }
    }

    // UVs span the patch exactly once (0..1); all tiling lives on the bump
    // texture's own uScale/vScale (spec 14 §3.2 = 64× across `terrainSize`),
    // so the grit density is independent of patch size and stays at
    // 1024 m / 64 tiles / 128 texels ≈ 12.5 cm per normal texel.
    const uvs = new Float32Array(vertexCount * 2);
    for (let iy = 0; iy < res; iy++) {
      for (let ix = 0; ix < res; ix++) {
        const o = (iy * res + ix) * 2;
        uvs[o] = ix / (res - 1);
        uvs[o + 1] = iy / (res - 1);
      }
    }

    const normals = new Array<number>(vertexCount * 3);
    // Babylon v9 signature is ComputeNormals(positions, indices, normals) —
    // the old swapped (indices, positions, …) call silently produced an
    // all-zero/NaN normal buffer (the v9 upgrade drift; found via Spec 25).
    VertexData.ComputeNormals(positions, indices.slice(), normals);

    const mesh = new Mesh('lunar-terrain', scene);
    const vd = new VertexData();
    vd.positions = Array.from(positions);
    vd.indices = indices;
    vd.normals = normals;
    vd.uvs = Array.from(uvs);
    vd.applyToMesh(mesh, false);

    mesh.material = this.buildRegolithMaterial();
    mesh.receiveShadows = this.shadowGen !== null;
    if (this.shadowGen !== null) this.shadowGen.addShadowCaster(mesh);
    mesh.isPickable = true;
    mesh.freezeWorldMatrix();

    this.terrainRoot = new TransformNode('world-root', scene);
    mesh.parent = this.terrainRoot;
    this.terrainMesh = mesh;
    this.heightCache = heights;
  }

  // -- Spec 25 §2.1: macro terrain skirt & continuous planetary crust --------

  /**
   * Spec 25 §2.1: build the outer planetary-crust skirt that turns the
   * floating 1024 m patch into a continuous horizon. The central high-res
   * patch is untouched; the skirt is an ADDITIONAL mesh of concentric
   * radial rings from r = 500 m (tucked just under the patch edge at 512)
   * outward to r = 12 000 m, with progressive geometric decimation (128 →
   * 8 angular segments per band). Every vertex sags on the lunar sphere:
   *
   *   z(wx, wy) = elevationAt(wx, wy) − r²/(2·R_moon) − clearance(r)
   *
   * where the extra `clearance` (≤ 0.32 m near the seam, fading out by
   * r = 1500 m) keeps the low-res crust strictly below the patch's fbm
   * micro-relief crests so it can never poke through and z-fight. Far
   * field is the pure Spec law.
   *
   * Material: dedicated regolith-family PBR sharing the patch's micro-grit
   * bump texture with world-scaled UVs (16 m/tile continuity across the
   * seam) and the same washed-out visor emissive floor (ADR-023-3).
   * 100 % headless / NullEngine safe: pure CPU vertex data, no DOM.
   * No-ops when `terrainSkirt: false` is passed in the options.
   */
  private buildTerrainSkirt(): void {
    const flag = this.options.terrainSkirt;
    if (flag === false) return;
    const scene = this.requireScene();
    const origin = this.options.terrainOrigin ?? { x: 0, y: 0 };
    const size = this.options.terrainSize;
    const cx = origin.x + size / 2;
    const cy = origin.y + size / 2;

    const partial = typeof flag === 'object' && flag !== null ? flag : {};
    const radii = (partial.radii ?? DEFAULT_SKIRT_CONFIG.radii).slice();
    let segments = (partial.segments ?? DEFAULT_SKIRT_CONFIG.segments).slice();
    // Contract: one segment count per band (radii.length − 1 bands).
    if (segments.length > radii.length - 1) segments = segments.slice(0, radii.length - 1);
    while (segments.length < radii.length - 1) {
      segments.push(segments[segments.length - 1] ?? 16);
    }
    if (radii.length < 2 || segments.some((s) => !Number.isFinite(s) || s < 3)) return;

    // Vertex rows: band i joins ring i (inner) to ring i+1 (outer) at the
    // band's own angular resolution — decimation lives BETWEEN bands.
    const positions: number[] = [];
    const uvs: number[] = [];
    const indices: number[] = [];
    const ringRows: Array<{ start: number; seg: number }> = [];

    for (let band = 0; band < segments.length; band++) {
      const seg = segments[band];
      for (const radius of [radii[band], radii[band + 1]]) {
        const rowStart = positions.length / 3;
        for (let j = 0; j <= seg; j++) {
          const theta = (j / seg) * Math.PI * 2;
          const wx = cx + Math.cos(theta) * radius;
          const wy = cy + Math.sin(theta) * radius;
          const macro = this.worldGen.elevationAt(wx, wy);
          const drop = lunarCurvatureDropM(radius);
          const clearance =
            SKIRT_UNDER_CLEARANCE_M *
            clamp01((SKIRT_CLEARANCE_FADE_M - radius) / (SKIRT_CLEARANCE_FADE_M - radii[0]));
          const z = macro - drop - clearance;
          const b = worldToBabylon({ x: wx, y: wy, z });
          positions.push(b.x, b.y, b.z);
          // World-scaled UVs (patch periods): with the shared bump texture's
          // uScale = 64 this tiles at exactly the patch's 16 m/tile rhythm.
          uvs.push((wx - origin.x) / size, (wy - origin.y) / size);
        }
        ringRows.push({ start: rowStart, seg });
      }
    }

    // Quads per band. (angle, radius) flips orientation vs world (x, y),
    // so wind opposite to the patch grid; a post-pass below verifies the
    // normals actually face the sky and flips uniformly if not.
    for (let band = 0; band < segments.length; band++) {
      const inner = ringRows[band * 2];
      const outer = ringRows[band * 2 + 1];
      for (let j = 0; j < inner.seg; j++) {
        const a = inner.start + j;
        const b = inner.start + j + 1;
        const c = outer.start + j;
        const d = outer.start + j + 1;
        indices.push(a, b, c, b, d, c);
      }
    }

    // Normals derive from the index winding via ComputeNormals (whose
    // formula IS Babylon's visible-side direction: verified empirically
    // against the production terrain patch). If a majority of faces came
    // out down-facing the ring winding is inside-out — reverse every
    // triangle and recompute, so shading AND back-face culling agree.
    const normals: number[] = new Array<number>(positions.length);
    VertexData.ComputeNormals(positions, indices.slice(), normals);
    let downCount = 0;
    for (let i = 1; i < normals.length; i += 3) {
      if (Number.isFinite(normals[i]) && normals[i] < 0) downCount++;
    }
    if (downCount > normals.length / 6) {
      for (let t = 0; t < indices.length; t += 3) {
        const tmp = indices[t + 1];
        indices[t + 1] = indices[t + 2];
        indices[t + 2] = tmp;
      }
      VertexData.ComputeNormals(positions, indices.slice(), normals);
    }
    for (let i = 0; i < positions.length; i += 3) {
      if (!Number.isFinite(positions[i]) || !Number.isFinite(positions[i + 1]) || !Number.isFinite(positions[i + 2])) {
        positions[i] = 0;
        positions[i + 1] = 0;
        positions[i + 2] = 0;
      }
      if (!Number.isFinite(normals[i]) || !Number.isFinite(normals[i + 1]) || !Number.isFinite(normals[i + 2])) {
        normals[i] = 0;
        normals[i + 1] = 1;
        normals[i + 2] = 0;
      }
    }

    // Regolith-family PBR: mare-basalt albedo, vacuum roughness, shared
    // micro-grit bump (null-safe: absent before the patch built it), and
    // the washed-out visor emissive floor so the horizon never crushes to
    // black (Spec 23 §2.3 contract inherited by Spec 25).
    const mat = new PBRMaterial('regolith-skirt', scene);
    mat.albedoColor = new Color3(0.19, 0.19, 0.2); // mid mare↔highland regolith
    mat.metallic = 0.0;
    mat.roughness = 0.94;
    mat.environmentIntensity = 0.02;
    mat.emissiveColor = new Color3(
      VISOR_EMISSIVE_FLOOR.r,
      VISOR_EMISSIVE_FLOOR.g,
      VISOR_EMISSIVE_FLOOR.b,
    );
    if (this.bumpTexture !== null) {
      mat.bumpTexture = this.bumpTexture;
      this.bumpTexture.level = 2.4;
    }
    this.skirtMaterial = mat;

    const mesh = new Mesh('lunar-terrain-skirt', scene);
    const vd = new VertexData();
    vd.positions = positions;
    vd.indices = indices;
    vd.normals = normals;
    vd.uvs = uvs;
    vd.applyToMesh(mesh, false);
    mesh.material = mat;
    mesh.receiveShadows = this.shadowGen !== null;
    // Receiver-only: the 12 km span inside the tight 120 m shadow box earns
    // the skirt nothing as a caster and self-shadow acne as one.
    mesh.isPickable = false;
    mesh.freezeWorldMatrix();
    if (this.terrainRoot !== null) mesh.parent = this.terrainRoot;
    this.terrainSkirtMesh = mesh;
  }

  /**
   * Spec 25 §2.1: the outer planetary-crust skirt mesh (concentric LOD
   * rings, r = 500 → 12 000 m, sagging on the lunar sphere). Undefined
   * before `init()`, when `terrainSkirt: false`, and after `dispose()`.
   */
  getTerrainSkirtMesh(): Mesh | undefined {
    return this.terrainSkirtMesh;
  }

  // -- Spec 23 §2.2 / ADR-023-2: thin-instance pebble & boulder fields --------

  /**
   * Build the surface clast fields (Spec 23 §2.2, ADR-023-2): three low-poly
   * base meshes — pebble / medium rock / boulder clast — each with faceted
   * (flat-shaded) displaced polyhedron geometry, carrying every scatter
   * placement of its archetype as Babylon **thin instances** in one flat
   * `Float32Array` matrix buffer (`thinInstanceSetBuffer("matrix", …, 16)`).
   * Total draw-call cost: ≤ 3 (one per archetype), regardless of instance
   * count.
   *
   * Placement comes from `LunarWorldGenerator.getRockInstances()` (fully
   * deterministic from the world seed: grid-jitter base field + extra
   * clusters in crater-lip/ejecta-blanket annuli). Each instance is elevated
   * onto the terrain via `getGroundHeightAt(x, y)` and sunk by
   * `ROCK_SINK_RATIO` of its own diameter so it straddles the surface —
   * never floats, never buries — with random yaw, slight tilt, and scale
   * variation.
   *
   * Medium rocks and boulders join the sun's shadow-map render list
   * (receiver + caster); pebbles are receiver-only (too small to earn a
   * shadow texel). Under `NullEngine` the matrices live purely in CPU typed
   * arrays — Babylon's buffer calls are no-ops, so CI never touches WebGL.
   */
  private buildRockFields(): void {
    const scene = this.requireScene();
    const origin = this.options.terrainOrigin ?? { x: 0, y: 0 };
    const size = this.options.terrainSize;
    const seedHash = seedStringToNumber(this.worldGen.seed);

    const field = this.worldGen.getRockInstances(origin.x, origin.y, size);
    this.rockFieldSnapshot = field;

    const root = new TransformNode('rock-fields', scene);
    this.rockFieldRoot = root;

    // One shared faceted-rock PBR: dark basalt clast, matte, non-metallic.
    // Faceted normals from the base geometry carry the raking-sun shading,
    // so no bump texture is needed (keeps the material lifecycle trivial).
    const rockMat = new PBRMaterial('rock-clast', scene);
    rockMat.albedoColor = new Color3(0.34, 0.30, 0.27); // darker than lit regolith highlight side
    rockMat.metallic = 0.0;
    rockMat.roughness = 0.9;
    rockMat.environmentIntensity = 0.02; // vacuum: nothing to reflect
    // Shadow faces of clasts get the same washed-out visor floor (ADR-023-3)
    // so boulder silhouettes stay readable in crater darks.
    rockMat.emissiveColor = new Color3(
      VISOR_EMISSIVE_FLOOR.r * 0.6,
      VISOR_EMISSIVE_FLOOR.g * 0.6,
      VISOR_EMISSIVE_FLOOR.b * 0.6,
    );
    this.rockMaterial = rockMat;

    // Base geometries (diameter 1, flattened to lunar clast proportions).
    const pebbleBase = this.buildClastGeometry(scene, 'rock-base-pebble', 2, 0.06, 0.72, seedHash ^ 0x9e11);
    const rockBase = this.buildClastGeometry(scene, 'rock-base-rock', 12, 0.16, 0.78, seedHash ^ 0x51a2);
    const boulderBase = this.buildClastGeometry(scene, 'rock-base-boulder', 13, 0.22, 0.85, seedHash ^ 0xb0a2);

    const scratchMatrix = new Matrix();
    const scratchScale = new Vector3(1, 1, 1);
    const scratchRot = new Quaternion();
    const scratchPos = new Vector3(0, 0, 0);

    const archetypeMeshes: Array<{
      archetype: RockArchetype;
      base: Mesh;
      instances: typeof field.pebbles;
      castsShadow: boolean;
    }> = [
      { archetype: 'pebble', base: pebbleBase, instances: field.pebbles, castsShadow: false },
      { archetype: 'rock', base: rockBase, instances: field.rocks, castsShadow: true },
      { archetype: 'boulder', base: boulderBase, instances: field.boulders, castsShadow: true },
    ];

    let total = 0;
    for (const { archetype, base, instances, castsShadow } of archetypeMeshes) {
      const buffer = new Float32Array(Math.max(1, instances.length) * 16);
      let n = 0;
      for (const inst of instances) {
        // Ground elevation under the clast, in the physics frame; the centre
        // sits at half the flattened clast height, sunk by SINK_RATIO of its
        // diameter so it straddles the surface line.
        const ground = this.getGroundHeightAt(inst.x, inst.y);
        const s = inst.size * inst.scale; // diameter in metres
        const centreZ = ground + s * (ROCK_HEIGHT_FLATTEN[archetype] * 0.5) - s * ROCK_SINK_RATIO;
        const bPos = worldToBabylon({ x: inst.x, y: inst.y, z: centreZ });
        scratchScale.setAll(s);
        // Random yaw + a slight settle tilt so clasts don't stand at attention.
        const tiltSeed = hash2i(Math.round(inst.x * 8), Math.round(inst.y * 8), seedHash);
        Quaternion.FromEulerAnglesToRef(
          (tiltSeed - 0.5) * 0.22,
          inst.yaw,
          (hash2i(Math.round(inst.y * 8), Math.round(inst.x * 8), seedHash) - 0.5) * 0.22,
          scratchRot,
        );
        scratchPos.copyFrom(bPos);
        Matrix.ComposeToRef(scratchScale, scratchRot, scratchPos, scratchMatrix);
        scratchMatrix.copyToArray(buffer, n * 16);
        n++;
      }
      total += n;

      base.material = rockMat;
      base.isPickable = false;
      base.receiveShadows = this.shadowGen !== null;
      base.parent = root;
      // One flat matrix buffer → one draw call for the whole archetype.
      base.thinInstanceSetBuffer('matrix', buffer, 16, true);
      // Bounding boxes must enclose the instances for frustum culling;
      // `alwaysSelectAsActiveMesh` additionally sidesteps NullEngine culling
      // edge cases so CI renders always include the fields.
      base.thinInstanceRefreshBoundingInfo(true);
      base.alwaysSelectAsActiveMesh = true;
      if (castsShadow && this.shadowGen !== null) {
        this.shadowGen.addShadowCaster(base);
      }
      this.rockMeshes[archetype] = base;
      this.rockMatrixBuffers[archetype] = buffer;
    }
    this.rockTotalInstances = total;
  }

  /**
   * Low-poly faceted clast geometry (Spec 23 Phase 3): a `CreatePolyhedron`
   * shell (unit diameter) whose vertices are displaced radially by a
   * hash-noise fracture field, flattened on the vertical axis to lunar
   * talus proportions, then re-cut with flat per-facet normals so each face
   * catches the raking sun as a distinct plane. Deterministic in `seedHash`
   * (polyhedron vertex order is stable); NullEngine-safe (CPU vertex data).
   */
  private buildClastGeometry(
    scene: Scene,
    name: string,
    polyType: number,
    fractureAmp: number,
    heightFlatten: number,
    seedHash: number,
  ): Mesh {
    const mesh = MeshBuilder.CreatePolyhedron(name, { type: polyType, size: 0.5 }, scene);
    const positions = mesh.getVerticesData('position');
    if (positions !== undefined && positions !== null) {
      for (let i = 0; i < positions.length; i += 3) {
        const vx = positions[i];
        const vy = positions[i + 1];
        const vz = positions[i + 2];
        // Radial fracture displacement keyed to the vertex direction, so the
        // two duplicated verts of a shared corner move identically (no tears).
        const n = hash2i(
          Math.round(vx * 37) + 64,
          Math.round(vy * 37) + Math.round(vz * 53) * 7 + 64,
          seedHash,
        );
        const f = 1 + (n - 0.5) * 2 * fractureAmp;
        positions[i] = vx * f;
        positions[i + 1] = vy * f;
        positions[i + 2] = vz * f;
      }
      // Flatten to a settled-clast profile (wider than tall, like Apollo talus).
      for (let i = 0; i < positions.length; i += 3) {
        positions[i + 1] *= heightFlatten;
      }
      mesh.updateVerticesData('position', positions);
    }
    // Faceted normals: duplicate verts per face with per-face normals.
    mesh.convertToFlatShadedMesh();
    mesh.refreshBoundingInfo();
    return mesh;
  }

  /** The three clast archetype meshes built by `buildRockFields()`. */
  getRockFieldMeshes(): Mesh[] {
    return Object.values(this.rockMeshes).filter((m): m is Mesh => m !== undefined);
  }

  /**
   * Thin-instance clast field summary (harness readback, Spec 23 §5 gate 5):
   * per-archetype instance counts, total count, and base geometry vertex
   * counts. Zeros before `init()` / after `dispose()`.
   */
  getRockFieldInfo(): {
    pebbles: number;
    rocks: number;
    boulders: number;
    total: number;
    meshCount: number;
    thinInstanceMatrixStride: number;
  } {
    const countOf = (a: RockArchetype): number => {
      const mesh = this.rockMeshes[a];
      return mesh !== undefined ? (mesh.thinInstanceCount ?? 0) : 0;
    };
    return {
      pebbles: countOf('pebble'),
      rocks: countOf('rock'),
      boulders: countOf('boulder'),
      total: this.rockTotalInstances,
      meshCount: this.getRockFieldMeshes().length,
      thinInstanceMatrixStride: 16,
    };
  }

  /**
   * The live CPU-side thin-instance matrix buffer for one archetype (16
   * floats, column-major, per instance; translation at offsets 12–14).
   * Exposed for headless verification — under NullEngine this typed array
   * *is* the instance storage. Null before init / after dispose.
   */
  getRockMatrixBuffer(archetype: RockArchetype): Float32Array | null {
    if (this.disposed) return null;
    return this.rockMatrixBuffers[archetype] ?? null;
  }

  /** The generator clast snapshot backing the current fields (harness readback). */
  getRockFieldSnapshot(): RockFieldSnapshot | null {
    return this.rockFieldSnapshot;
  }

  /** Tear down clast meshes, materials, root node, and matrix buffers. */
  private disposeRockFields(): void {
    for (const key of Object.keys(this.rockMeshes) as RockArchetype[]) {
      const mesh = this.rockMeshes[key];
      if (mesh !== undefined) {
        try {
          mesh.dispose();
        } catch {
          /* scene torn down first */
        }
      }
      delete this.rockMeshes[key];
      delete this.rockMatrixBuffers[key];
    }
    try {
      this.rockMaterial?.dispose();
    } catch {
      /* noop */
    }
    this.rockMaterial = null;
    try {
      this.rockFieldRoot?.dispose();
    } catch {
      /* noop */
    }
    this.rockFieldRoot = null;
    this.rockFieldSnapshot = null;
    this.rockTotalInstances = 0;
  }

  /**
   * Regolith PBR — Spec 23 §2.1 three-frequency procedural stack (ADR-023-1):
   *
   *  1. **Macro albedo (512², 1× across the patch)** — mare basalt lowlands
   *     (0.13, 0.13, 0.14) blending into highland anorthosite & crater ejecta
   *     rays (0.28, 0.27, 0.26), keyed to `LunarWorldGenerator` crater
   *     coordinates with radial streak noise. `albedoColor` stays a white
   *     multiplier so the texture carries the physical albedo.
   *  2. **Meso detail map (256², 16× tiling)** — craterlet depressions,
   *     clast mounds and roughness variation through
   *     `PBRMaterial.detailMap` (RNM normal blend).
   *  3. **Micro-grit normal (256², 64× tiling)** — seamless five-octave
   *     multi-scale fbm with craterlet ridges and sharp angular facets;
   *     1024 m / 64 tiles / 256 texels ≈ 6.25 cm per normal texel.
   *
   * Hapke-like backscatter is approximated by keeping base specular low but
   * present (`specularIntensity` 0.25) and lifting it — together with
   * `directIntensity` — toward the sun via `updateOppositionSurge()` at zero
   * phase angle (Spec 23 §2.1.4). The shadow floor sits at the washed-out
   * visor emissive (0.12, 0.12, 0.14) so night faces never crush to black
   * (Spec 23 §2.3 / ADR-023-3).
   */
  private buildRegolithMaterial(): PBRMaterial {
    const scene = this.requireScene();
    const mat = new PBRMaterial('regolith', scene);
    // Physical albedo lives in `albedoTexture` (1× across the patch); the
    // constant is a neutral multiplier — Spec 23 §2.1.1 supersedes the old
    // flat (0.20, 0.19, 0.18) tint criticised in Spec 23 §1.
    mat.albedoColor = new Color3(1, 1, 1);
    mat.metallic = 0.0;
    mat.roughness = 0.94;
    mat.environmentIntensity = 0.02; // vacuum: nothing to reflect

    // --- Spec 23 §2.3 / ADR-023-3: active optical visor shadow lift -------
    // Washed-out slate grey floor instead of the old (0.035, 0.035, 0.038):
    // deep crater basins read like a high-gain camera image, not a void.
    mat.emissiveColor = new Color3(
      VISOR_EMISSIVE_FLOOR.r,
      VISOR_EMISSIVE_FLOOR.g,
      VISOR_EMISSIVE_FLOOR.b,
    );

    // --- Spec 23 §2.1.4: Hapke opposition surge base state ----------------
    // Calibrated so zero-phase viewing peaks directIntensity at 1.35 and
    // specularIntensity at 0.70: velvety ridge fringes without washing out
    // the sunlit-to-shadow transition.
    mat.directIntensity = OPPOSITION_SURGE.baseDirect;
    mat.specularIntensity = OPPOSITION_SURGE.baseSpecular;

    const seedHash = seedStringToNumber(this.worldGen.seed);

    // --- Frequency 1: macro albedo variegation (512², mare vs highland) --
    const albedo = new RawTexture(
      buildMacroAlbedoData(seedHash, this.snapshot?.craters ?? [], this.options.terrainOrigin ?? { x: 0, y: 0 }, this.options.terrainSize),
      MACRO_ALBEDO_TEX_SIZE,
      MACRO_ALBEDO_TEX_SIZE,
      Constants.TEXTUREFORMAT_RGBA,
      scene,
      true,
      false,
      Constants.TEXTURE_TRILINEAR_SAMPLINGMODE,
    );
    albedo.wrapU = Constants.TEXTURE_CLAMP_ADDRESSMODE; // 1× across the patch — no wrap
    albedo.wrapV = Constants.TEXTURE_CLAMP_ADDRESSMODE;
    // Bytes are sRGB-encoded linear albedos → Babylon's default gammaSpace
    // colour path (same convention as a PNG albedo map).
    albedo.uScale = 1;
    albedo.vScale = 1;
    this.albedoTexture = albedo;
    mat.albedoTexture = albedo;

    // --- Frequency 2: meso craterlet/clast detail map (256², 16×) ---------
    const meso = new RawTexture(
      buildMesoDetailData(seedHash ^ 0x0de7),
      MESO_DETAIL_TEX_SIZE,
      MESO_DETAIL_TEX_SIZE,
      Constants.TEXTUREFORMAT_RGBA,
      scene,
      true,
      false,
      Constants.TEXTURE_TRILINEAR_SAMPLINGMODE,
    );
    meso.wrapU = Constants.TEXTURE_WRAP_ADDRESSMODE;
    meso.wrapV = Constants.TEXTURE_WRAP_ADDRESSMODE;
    // Spec 23 §2.1.2: 16× across the patch UVs (0..1) → one detail tile per
    // 64 m of ground; craterlet & clast features land at ~0.25–3 m.
    meso.uScale = 16;
    meso.vScale = 16;
    // Data map (normals + packed masks) — linear upload, no sRGB decode on
    // the normal channels in the browser.
    meso.gammaSpace = false;
    this.mesoDetailTexture = meso;
    mat.detailMap.texture = meso;
    mat.detailMap.isEnabled = true;
    mat.detailMap.normalBlendMethod = Material.MATERIAL_NORMALBLENDMETHOD_RNM;
    mat.detailMap.diffuseBlendLevel = 0.55; // clast mounds visibly mottle the albedo
    mat.detailMap.roughnessBlendLevel = 0.35; // dust-vs-clast roughness variation
    mat.detailMap.bumpLevel = 1.6; // crisp raking-light micro-relief from depressions

    // --- Frequency 3: micro-grit normal (256², 64× tiling) ----------------
    const bump = new RawTexture(
      buildMicroGritNormalData(seedHash ^ 0x5eed),
      MICRO_GRIT_TEX_SIZE,
      MICRO_GRIT_TEX_SIZE,
      Constants.TEXTUREFORMAT_RGBA,
      scene,
      true,
      false,
      Constants.TEXTURE_TRILINEAR_SAMPLINGMODE,
    );
    bump.wrapU = Constants.TEXTURE_WRAP_ADDRESSMODE;
    bump.wrapV = Constants.TEXTURE_WRAP_ADDRESSMODE;
    // Spec 14 §3.2 (kept) — tile the 256² grit map 64× across the patch.
    // With mesh UVs spanning 0..1 this lands one tile on every 1024/64 = 16 m
    // of ground (~6.25 cm per normal texel).
    bump.uScale = 64;
    bump.vScale = 64;
    bump.gammaSpace = false; // raw normal texels — linear upload
    this.bumpTexture = bump;
    mat.bumpTexture = bump;
    bump.level = 2.4; // coarse, airless grit catches the sun harshly
    // Store for `getRegolithMaterial()` readback, the opposition-surge
    // per-frame update, and dispose teardown (Spec 23).
    this.regolithMaterial = mat;
    return mat;
  }

  /**
   * Spec 23 §2.1.4 — per-frame Hapke retroreflective opposition surge. The
   * regolith brightens as the camera view aligns with the sun vector (zero
   * phase angle: particles hide their own shadows). Lifts `directIntensity`
   * and `specularIntensity` on the regolith material by
   * `OPPOSITION_SURGE` gains scaled through `hapkeOppositionSurge()`. No-op
   * before `init()`, after `dispose()`, or without a sun/active camera.
   */
  updateOppositionSurge(): void {
    if (this.disposed || this.scene === null || this.sun === null) return;
    if (this.regolithMaterial === null) return;
    const cam = this.scene.activeCamera;
    if (cam === null || cam === undefined) return;
    const ref = this.scratchSurge;
    // Duck-typed: UniversalCamera / ArcRotateCamera both ship it, but the
    // bare Camera base type in Babylon v9's .d.ts drifts on the signature.
    const getDir = (cam as unknown as {
      getDirectionToRef?: (local: Vector3, result: Vector3) => Vector3;
    }).getDirectionToRef;
    if (typeof getDir !== 'function') return;
    getDir.call(cam, Vector3.Forward(), ref);
    const sunLen = this.sun.direction.length();
    if (sunLen < 1e-9) return;
    // Zero phase angle = looking *toward* the sun, i.e. forward ≈ −d̂_sun.
    const dot =
      -(ref.x * this.sun.direction.x + ref.y * this.sun.direction.y + ref.z * this.sun.direction.z) / sunLen;
    const surge = hapkeOppositionSurge(dot);
    this.regolithMaterial.directIntensity =
      OPPOSITION_SURGE.baseDirect + OPPOSITION_SURGE.directGain * surge;
    this.regolithMaterial.specularIntensity =
      OPPOSITION_SURGE.baseSpecular + OPPOSITION_SURGE.specularGain * surge;
  }

  /** The regolith PBR material (harness readback; null before init). */
  getRegolithMaterial(): PBRMaterial | null {
    return this.regolithMaterial;
  }

  // -- helpers -----------------------------------------------------------------

  private analyticGroundHeight(x: number, y: number): number {
    const macro = this.worldGen.elevationAt(x, y);
    const seedHash = seedStringToNumber(this.worldGen.seed);
    return macro + fbm2(x * 0.09, y * 0.09, seedHash) * this.options.microRelief;
  }

  private spawnAtDefault(): void {
    if (this.rig === null) return;
    const spawn = this.getSpawnPoint();
    // Spec 16 §2.3: shadow box starts locked on the spawn point (the rig loop
    // below re-fires it via onUpdate every seeded frame; this makes the intent
    // explicit and survives changes to the seeding loop).
    this.updateShadowFocus(spawn);
    // Seed the rig with a few frames so the first render is already settled.
    for (let i = 0; i < 20; i++) {
      this.rig.update(spawn, 0, 1 / 30);
    }
  }

  private requireScene(): Scene {
    if (this.scene === null || this.disposed) {
      throw new Error('WorldScene: not initialised — call init() first');
    }
    return this.scene;
  }
}

function seedStringToNumber(seed: string | number): number {
  if (typeof seed === 'number') return Math.floor(seed) >>> 0;
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  h = Math.imul(h ^ (h >>> 16), 2246822507);
  return (h >>> 0) ^ 0x9e3779b9;
}

/** Wall-clock ms for VFX timing (performance.now when present). */
function miningClockMs(): number {
  const perf = (globalThis as { performance?: { now?: () => number } }).performance;
  if (perf !== undefined && typeof perf.now === 'function') return perf.now();
  return Date.now();
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Parse `#rrggbb` (garbage falls back to HUD cyan); alpha always opaque. */
function parseHexColor(hex: string): Color3 {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex));
  if (m === null) return new Color3(0.34, 0.88, 1);
  const n = parseInt(m[1], 16);
  return new Color3(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

// ---------------------------------------------------------------------------
// Default export
// ---------------------------------------------------------------------------

export default WorldScene;
