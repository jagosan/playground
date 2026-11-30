/**
 * Lunar Frontier — Spec 39 Phase 1: procedural 3D Tracking Solar Array.
 *
 * A dual-axis motorized photovoltaic gantry (Spec 39 §2.1): a 12 m × 6 m
 * panel on a yaw/pitch gimbal atop a bedrock-anchored pedestal mast at the
 * Touchdown Alpha solar farm. The module mirrors the two-layer RadioTower
 * (Spec 29) design:
 *
 *  1. A PURE MATHEMATICAL LAYER — {@link gimbalAnglesForNormal} converts a
 *     desired world-frame panel normal into servo yaw/pitch angles without
 *     any scene, engine or DOM, so the tracking law is testable in isolation.
 *
 *  2. A PROCEDURAL MESH LAYER built once inside `init(scene?)` — NullEngine
 *     safe (zero canvas/WebGL context calls): foundation pad, mast, yaw
 *     motor housing, twin yoke arms, the panel with cell-scribe grooves and
 *     a perimeter frame, plus a static emissive status beacon.
 *
 * Orientation contract:
 *  - World frame: metres (x, y lateral, z↑ elevation) → Babylon left-handed
 *    y-up (x, z↑, −y) via the shared `worldToBabylon` from CameraRig.
 *  - The panel's lit face normal is its local +Y axis. Parent `yawNode`
 *    rotates about Babylon Y (servo yaw); child `pitchNode` rotates about
 *    Babylon X (servo pitch). For a target unit direction b in the Babylon
 *    frame the composition Ry(ψ)·Rx(θ) maps local +Y onto b exactly when
 *        θ = acos(b.y),  ψ = atan2(b.x, b.z)
 *    (θ == 0 → ψ arbitrary). {@link gimbalAnglesForNormal} performs this in
 *    the WORLD frame directly: for a world normal n = (nx, ny, nz) the
 *    Babylon target is b = (nx, nz, −ny), so
 *        pitch = acos(nz),  yaw = atan2(nx, −ny).
 *
 * `orient(normalWorld)` is a pure aim command — the SLEW RATE LIMITING lives
 * in {@link BasePowerGrid.update}, which slerps each array normal toward the
 * sun at ω_track before the rig is ever touched. This class never imports
 * BasePowerGrid; the farm host (WorldScene) drives both.
 *
 * Usage:
 *   const array = new TrackingSolarArray({ worldPosition: { x: -25, y: 18, z: 0 } }).init(scene);
 *   array.orient({ x: 0.1, y: -0.2, z: 0.97 });   // per-frame aim from the grid
 *   const n = array.getPanelWorldNormal();        // world-frame reading (z↑)
 */
import { Color3 } from '@babylonjs/core/Maths/math.color.js';
import type { AbstractEngine } from '@babylonjs/core/Engines/abstractEngine.js';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';
import { PBRMaterial } from '@babylonjs/core/Materials/PBR/pbrMaterial.js';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial.js';
import { Mesh } from '@babylonjs/core/Meshes/mesh.js';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder.js';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode.js';
import { Vector3 } from '@babylonjs/core/Maths/math.vector.js';
import { Scene } from '@babylonjs/core/scene.js';

/** Plain world-frame vector (x, y lateral, z↑) — mirrors BasePowerGrid.Vec3. */
export interface RigVec3 {
  x: number;
  y: number;
  z: number;
}

// ---------------------------------------------------------------------------
// Canonical geometry (Spec 39 §2.1: 12 m × 6 m dual-axis truss)
// ---------------------------------------------------------------------------

/** Panel width across the yaw axis (m). */
export const ARRAY_PANEL_WIDTH_M = 12.0;

/** Panel length along the pitch axis (m). */
export const ARRAY_PANEL_LENGTH_M = 6.0;

/** Panel slab thickness (m). */
export const ARRAY_PANEL_THICKNESS_M = 0.18;

/** Pedestal mast height from foundation top to the yaw servo (m). */
export const ARRAY_MAST_HEIGHT_M = 2.6;

/** Foundation pad diameter sunk into the regolith (m). */
export const ARRAY_FOOTING_DIAMETER_M = 2.4;

/** Servo yaw / pitch returned by {@link gimbalAnglesForNormal}. */
export interface GimbalAngles {
  /** Babylon yaw about +Y (rad). */
  yawRad: number;
  /** Babylon pitch about +X (rad, 0 == panel horizontal, face up). */
  pitchRad: number;
}

function clampUnit(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(-1, v));
}

/**
 * Pure dual-axis gimbal law: the servo angles that align the panel normal
 * (local +Y) with a desired WORLD-frame direction n (z↑, any length — it is
 * normalized internally; the zero vector aims straight up).
 *
 *   pitch = acos(n̂.z)          (tilt off zenith, 0…π)
 *   yaw   = atan2(n̂.x, −n̂.y)   (Babylon-y azimuth; arbitrary at pitch ≈ 0)
 */
export function gimbalAnglesForNormal(n: RigVec3): GimbalAngles {
  const len = Math.sqrt(n.x * n.x + n.y * n.y + n.z * n.z);
  if (!Number.isFinite(len) || len < 1e-12) return { yawRad: 0, pitchRad: 0 };
  const ux = n.x / len;
  const uy = n.y / len;
  const uz = n.z / len;
  const pitchRad = Math.acos(clampUnit(uz));
  const yawRad = Math.atan2(ux, -uy);
  return { yawRad, pitchRad };
}

// ---------------------------------------------------------------------------
// Options / defaults
// ---------------------------------------------------------------------------

export interface TrackingSolarArrayOptions {
  /** Foundation top centre in the world frame (z = ground datum, metres). */
  worldPosition: { x: number; y: number; z: number };
  /** Panel width across yaw (m, default 12). */
  widthM: number;
  /** Panel length along pitch (m, default 6). */
  lengthM: number;
  /** Mast height above the footing top (m, default 2.6). */
  mastHeightM: number;
  /** Stable machine id, e.g. 'array_0' (mesh name prefix). */
  id: string;
}

const DEFAULTS: TrackingSolarArrayOptions = {
  worldPosition: { x: 0, y: 0, z: 0 },
  widthM: ARRAY_PANEL_WIDTH_M,
  lengthM: ARRAY_PANEL_LENGTH_M,
  mastHeightM: ARRAY_MAST_HEIGHT_M,
  id: 'array_0',
};

function finiteOr(v: number, fallback: number): number {
  return Number.isFinite(v) ? v : fallback;
}

// ---------------------------------------------------------------------------
// The rig
// ---------------------------------------------------------------------------

/**
 * One procedural tracking solar array. Construct cheap (pure math), `init()`
 * once per scene, aim every frame with {@link orient}, tear down with
 * {@link dispose}. All spatial queries before `init()` / after `dispose()`
 * still answer from the pure layer.
 */
export class TrackingSolarArray {
  private readonly opts: TrackingSolarArrayOptions;
  private readonly shadowCasters: Mesh[] = [];

  private scene: Scene | null = null;
  private ownedEngine: AbstractEngine | null = null;

  private root: TransformNode | null = null;
  private yawNode: TransformNode | null = null;
  private pitchNode: TransformNode | null = null;
  private panel: Mesh | null = null;
  private meshes: Mesh[] = [];
  private materials: (PBRMaterial | StandardMaterial)[] = [];

  /** Last commanded world-frame normal (unit, z↑). */
  private aimedNormal: RigVec3 = { x: 0, y: 0, z: 1 };
  private lastYawRad = 0;
  private lastPitchRad = 0;

  private built = false;
  private disposed = false;

  constructor(options: Partial<TrackingSolarArrayOptions> = {}) {
    const id = options.id ?? DEFAULTS.id;
    const wp = options.worldPosition ?? DEFAULTS.worldPosition;
    this.opts = {
      id,
      worldPosition: {
        x: finiteOr(wp.x, DEFAULTS.worldPosition.x),
        y: finiteOr(wp.y, DEFAULTS.worldPosition.y),
        z: finiteOr(wp.z, DEFAULTS.worldPosition.z),
      },
      widthM:
        options.widthM !== undefined && finiteOr(options.widthM, 0) > 0
          ? options.widthM
          : ARRAY_PANEL_WIDTH_M,
      lengthM:
        options.lengthM !== undefined && finiteOr(options.lengthM, 0) > 0
          ? options.lengthM
          : ARRAY_PANEL_LENGTH_M,
      mastHeightM:
        options.mastHeightM !== undefined && finiteOr(options.mastHeightM, 0) > 0
          ? options.mastHeightM
          : ARRAY_MAST_HEIGHT_M,
    };
  }

  // -- pure / scene-independent API -------------------------------------------

  /** Foundation top centre (world frame). */
  getWorldPosition(): { x: number; y: number; z: number } {
    return { ...this.opts.worldPosition };
  }

  /** Stable machine id. */
  getId(): string {
    return this.opts.id;
  }

  /** Panel size (m): width across yaw, length along pitch. */
  getPanelSizeM(): { widthM: number; lengthM: number } {
    return { widthM: this.opts.widthM, lengthM: this.opts.lengthM };
  }

  /** Last commanded unit normal (world frame, z↑). */
  getAimedNormal(): RigVec3 {
    return { ...this.aimedNormal };
  }

  /** Last servo yaw angle about Babylon +Y (rad). */
  getYawRad(): number {
    return this.lastYawRad;
  }

  /** Last servo pitch angle about Babylon +X (rad). */
  getPitchRad(): number {
    return this.lastPitchRad;
  }

  /** True once `init()` finished the mesh build. */
  isBuilt(): boolean {
    return this.built && !this.disposed;
  }

  /**
   * Aim the panel's lit face (+Y local) along a world-frame direction
   * (any length; normalized). Works before `init()` too — the angles are
   * recorded and replayed onto the nodes when the build happens.
   */
  orient(normal: RigVec3): void {
    const len = Math.sqrt(normal.x * normal.x + normal.y * normal.y + normal.z * normal.z);
    if (!Number.isFinite(len) || len < 1e-12) return; // ignore garbage aim
    this.aimedNormal = { x: normal.x / len, y: normal.y / len, z: normal.z / len };
    const { yawRad, pitchRad } = gimbalAnglesForNormal(this.aimedNormal);
    this.lastYawRad = yawRad;
    this.lastPitchRad = pitchRad;
    if (this.yawNode !== null) this.yawNode.rotation.y = yawRad;
    if (this.pitchNode !== null) this.pitchNode.rotation.x = pitchRad;
  }

  /**
   * Measured panel normal in the WORLD frame (z↑) from the live transform
   * hierarchy. Pre-init falls back to the aimed normal. Forces a world
   * matrix refresh first so NullEngine (which never rasterizes) stays exact.
   */
  getPanelWorldNormal(): RigVec3 {
    if (this.panel === null || this.disposed) return { ...this.aimedNormal };
    this.panel.computeWorldMatrix(true);
    const bn = Vector3.TransformNormal(new Vector3(0, 1, 0), this.panel.getWorldMatrix());
    // Babylon (x, y↑, z) → world (x, y, z↑): world.x = b.x, world.y = -b.z, world.z = b.y
    const len = Math.sqrt(bn.x * bn.x + bn.y * bn.y + bn.z * bn.z);
    if (!Number.isFinite(len) || len < 1e-12) return { ...this.aimedNormal };
    return { x: bn.x / len, y: -bn.z / len, z: bn.y / len };
  }

  // -- scene lifecycle ----------------------------------------------------------

  /**
   * Build the procedural gantry. Idempotent; refuses after `dispose()`.
   * Falls back to a private {@link NullEngine} when no scene is supplied
   * (headless probes), disposed together with `dispose()`.
   */
  init(scene?: Scene): this {
    if (this.disposed) throw new Error('TrackingSolarArray: init() after dispose()');
    if (this.built) return this;
    const target = scene ?? null;
    if (target === null) {
      this.ownedEngine = new NullEngine();
      this.scene = new Scene(this.ownedEngine);
    } else {
      this.scene = target;
    }
    this.buildMeshes();
    this.built = true;
    return this;
  }

  /** Dispose meshes, materials and (if we owned it) the fallback engine. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const m of this.meshes) {
      try {
        m.dispose();
      } catch {
        /* already gone */
      }
    }
    this.meshes = [];
    this.shadowCasters.length = 0;
    for (const mat of this.materials) {
      try {
        mat.dispose();
      } catch {
        /* already gone */
      }
    }
    this.materials = [];
    for (const node of [this.pitchNode, this.yawNode, this.root]) {
      try {
        node?.dispose();
      } catch {
        /* already gone */
      }
    }
    this.panel = null;
    this.pitchNode = null;
    this.yawNode = null;
    this.root = null;
    // Only tear down the scene when WE created it (fallback NullEngine) —
    // a host-provided scene (WorldScene) outlives individual arrays.
    if (this.ownedEngine !== null) {
      try {
        this.scene?.dispose();
      } catch {
        /* already gone */
      }
    }
    this.scene = null;
    try {
      this.ownedEngine?.dispose();
    } catch {
      /* already gone */
    }
    this.ownedEngine = null;
  }

  // -- built-layer reads ---------------------------------------------------------

  /** Root TransformNode at the foundation point (null before init). */
  getRootNode(): TransformNode | null {
    return this.disposed ? null : this.root;
  }

  /** Yaw gimbal node (Babylon +Y servo; null before init). */
  getYawNode(): TransformNode | null {
    return this.disposed ? null : this.yawNode;
  }

  /** Pitch gimbal node (child of yaw, Babylon +X servo; null before init). */
  getPitchNode(): TransformNode | null {
    return this.disposed ? null : this.pitchNode;
  }

  /** The PV panel mesh (null before init). */
  getPanelMesh(): Mesh | null {
    return this.disposed ? null : this.panel;
  }

  /** Every mesh belonging to this gantry (copy). */
  getMeshes(): Mesh[] {
    return [...this.meshes];
  }

  /** Meshes that should cast sun shadows (glow beacon excluded). */
  getShadowCasterMeshes(): Mesh[] {
    return [...this.shadowCasters];
  }

  // -- internals ------------------------------------------------------------------

  private buildMeshes(): void {
    const scene = this.scene;
    if (scene === null) return;
    const { id, widthM, lengthM, mastHeightM } = this.opts;
    const wp = this.opts.worldPosition;

    const root = new TransformNode(`${id}-solar-root`, scene);
    root.position.set(wp.x, wp.z, -wp.y);
    this.root = root;

    // -- materials -----------------------------------------------------------------
    const steel = new PBRMaterial(`${id}-solar-steel`, scene);
    steel.albedoColor = new Color3(0.58, 0.55, 0.52);
    steel.metallic = 0.85;
    steel.roughness = 0.45;

    const darkSteel = new PBRMaterial(`${id}-solar-dark-steel`, scene);
    darkSteel.albedoColor = new Color3(0.22, 0.23, 0.25);
    darkSteel.metallic = 0.8;
    darkSteel.roughness = 0.55;

    const cellMat = new PBRMaterial(`${id}-solar-cells`, scene);
    cellMat.albedoColor = new Color3(0.05, 0.09, 0.24); // gallium-arsenide deep blue
    cellMat.metallic = 0.35;
    cellMat.roughness = 0.12;

    const scribeMat = new StandardMaterial(`${id}-solar-scribe`, scene);
    scribeMat.diffuseColor = new Color3(0.72, 0.74, 0.78); // aluminium busbar scribes
    scribeMat.specularColor = new Color3(0.2, 0.2, 0.2);

    const beaconMat = new StandardMaterial(`${id}-solar-beacon`, scene);
    beaconMat.diffuseColor = new Color3(1, 0.25, 0.1);
    beaconMat.emissiveColor = new Color3(1, 0.28, 0.08); // static glow
    this.materials.push(steel, darkSteel, cellMat, scribeMat, beaconMat);

    const track = (m: Mesh, castShadow = true): Mesh => {
      this.meshes.push(m);
      if (castShadow) this.shadowCasters.push(m);
      return m;
    };

    // -- foundation + mast (scene-local: y == metres above footing datum) ----------
    const pad = MeshBuilder.CreateCylinder(
      `${id}-solar-pad`,
      { diameter: ARRAY_FOOTING_DIAMETER_M, height: 0.35, tessellation: 16 },
      scene,
    );
    pad.parent = root;
    pad.position.y = 0.175;
    pad.material = steel;
    track(pad);

    const mast = MeshBuilder.CreateCylinder(
      `${id}-solar-mast`,
      { diameter: 0.5, height: mastHeightM, tessellation: 12 },
      scene,
    );
    mast.parent = root;
    mast.position.y = 0.35 + mastHeightM / 2;
    mast.material = darkSteel;
    track(mast);

    // -- yaw stage -------------------------------------------------------------------
    const yaw = new TransformNode(`${id}-solar-yaw`, scene);
    yaw.parent = root;
    yaw.position.y = 0.35 + mastHeightM + 0.15;
    this.yawNode = yaw;

    const yawHousing = MeshBuilder.CreateBox(
      `${id}-solar-yaw-housing`,
      { width: 0.9, height: 0.5, depth: 0.9 },
      scene,
    );
    yawHousing.parent = yaw;
    yawHousing.material = darkSteel;
    track(yawHousing);

    // Twin yoke arms carrying the pitch axis (pivot axis along local X).
    const armSpan = 0.85;
    for (const side of [-1, 1]) {
      const arm = MeshBuilder.CreateBox(
        `${id}-solar-yoke-${side > 0 ? 'e' : 'w'}`,
        { width: 0.22, height: 0.9, depth: 0.3 },
        scene,
      );
      arm.parent = yaw;
      arm.position.set(side * armSpan, 0.55, 0);
      arm.material = steel;
      track(arm);
    }

    // -- pitch stage -------------------------------------------------------------------
    const pitch = new TransformNode(`${id}-solar-pitch`, scene);
    pitch.parent = yaw;
    pitch.position.y = 0.95;
    this.pitchNode = pitch;

    const hub = MeshBuilder.CreateCylinder(
      `${id}-solar-pitch-hub`,
      { diameter: 0.42, height: armSpan * 2, tessellation: 10 },
      scene,
    );
    hub.parent = pitch;
    // Cylinder axis is local Y by default — lay it across X (the pitch axis).
    hub.rotation.z = Math.PI / 2;
    hub.material = darkSteel;
    track(hub);

    // PV panel slab: widthM along X, lengthM along Z, normal == local +Y.
    const panel = MeshBuilder.CreateBox(
      `${id}-solar-panel`,
      { width: widthM, height: ARRAY_PANEL_THICKNESS_M, depth: lengthM },
      scene,
    );
    panel.parent = pitch;
    panel.material = cellMat;
    track(panel);
    this.panel = panel;

    // Perimeter frame rails on the panel face.
    const railH = 0.08;
    const faceY = ARRAY_PANEL_THICKNESS_M / 2 + railH / 2;
    const railLongE = MeshBuilder.CreateBox(
      `${id}-solar-frame-n`,
      { width: widthM, height: railH, depth: 0.12 },
      scene,
    );
    railLongE.parent = pitch;
    railLongE.position.set(0, faceY, lengthM / 2 - 0.06);
    railLongE.material = steel;
    track(railLongE);

    const railLongW = MeshBuilder.CreateBox(
      `${id}-solar-frame-s`,
      { width: widthM, height: railH, depth: 0.12 },
      scene,
    );
    railLongW.parent = pitch;
    railLongW.position.set(0, faceY, -lengthM / 2 + 0.06);
    railLongW.material = steel;
    track(railLongW);

    // Cell-scribe busbars: 5 thin strips along the length (evenly across width).
    const strips = 5;
    for (let i = 0; i < strips; i += 1) {
      const x = -widthM / 2 + ((i + 1) * widthM) / (strips + 1);
      const strip = MeshBuilder.CreateBox(
        `${id}-solar-busbar-${String(i)}`,
        { width: 0.05, height: 0.012, depth: lengthM - 0.3 },
        scene,
      );
      strip.parent = pitch;
      strip.position.set(x, ARRAY_PANEL_THICKNESS_M / 2 + 0.006, 0);
      strip.material = scribeMat;
      track(strip, false); // flush detail, not worth a shadow draw
    }

    // Static status beacon on the mast head.
    const beacon = MeshBuilder.CreateBox(
      `${id}-solar-beacon-lamp`,
      { width: 0.16, height: 0.14, depth: 0.16 },
      scene,
    );
    beacon.parent = root;
    beacon.position.set(0, 0.35 + mastHeightM + 0.06, 0.55);
    beacon.material = beaconMat;
    track(beacon, false);

    // Underside diagonal strut (cosmetic truss brace mast → panel back).
    const strut = MeshBuilder.CreateBox(
      `${id}-solar-strut`,
      { width: 0.12, height: 1.15, depth: 0.12 },
      scene,
    );
    strut.parent = yaw;
    strut.position.set(0, 0.15, 0.45);
    strut.rotation.x = -0.6;
    strut.material = steel;
    track(strut);

    // Replay any aim recorded before the build.
    yaw.rotation.y = this.lastYawRad;
    pitch.rotation.x = this.lastPitchRad;
  }
}

// ---------------------------------------------------------------------------
// Farm assembly bundle (WorldScene host)
// ---------------------------------------------------------------------------

/** Live solar farm bundle returned by `WorldScene.buildSolarFarm()`. */
export interface SolarFarmAssembly {
  /** Farm root node (parented under the world terrain root). */
  root: TransformNode;
  /** One rig per installed grid array, index-aligned with grid.getArrays(). */
  arrays: TrackingSolarArray[];
  /** Farm datum centre in the world frame (x, y). */
  center: { x: number; y: number };
}
