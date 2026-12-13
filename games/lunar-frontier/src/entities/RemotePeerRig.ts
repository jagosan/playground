/**
 * Lunar Frontier — remote peer rig (Spec 47 Phase 1).
 *
 * `RemotePeerRig` is the client-side puppet for ONE network peer: it owns the
 * peer's visual entity (`EvaSuitAvatar` or `OpenBuggy`), floats a callsign tag
 * over it, and derives all animation from the replicated velocity vector.
 * Physics stays server-side — the rig never re-simulates, it only steers
 * kinematic visuals along the interpolated render position produced by
 * `NetworkClient` (ADR-013-2).
 *
 * Animation channels per mode:
 *  - `suit`  — the puppet's own `EvaSuitAvatar.update()` is pumped with a
 *              synthesized {@link SuitInput} derived from the peer's speed, so
 *              the real Steelpush stride kinematics animate the puppet; plus a
 *              speed-scaled forward lean and gait-synced roll sway.
 *  - `buggy` — road wheels spin-kinematically from `speed / wheelRadius`
 *              (`OpenBuggy.applyRemoteWheelSpin`); the chassis gets a mild
 *              speed lean.
 *
 * Position and yaw channels are NEVER polluted by animation: the root's
 * position is written verbatim from the authoritative render position every
 * frame (harness smoke tests assert exact placement), and lean/sway live on
 * the rotation.x / rotation.z euler channels.
 *
 * NullEngine-safe: the callsign tag's `DynamicTexture` paint path is guarded
 * (no canvas backend in CI) — the emissive backing plane survives and carries
 * the callsign on `mesh.metadata.label`, mirroring the tunnel-beacon pattern.
 */

import { Color3 } from '@babylonjs/core/Maths/math.color.js';
import { DynamicTexture } from '@babylonjs/core/Materials/Textures/dynamicTexture.js';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial.js';
import { Mesh } from '@babylonjs/core/Meshes/mesh.js';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder.js';
import type { Scene } from '@babylonjs/core/scene.js';

import { worldToBabylon } from '../engine/CameraRig.ts';
import type { PlayerHeraldry } from '../cosmetics/HeraldryCatalog.ts';
import {
  IDLE_SUIT_INPUT,
  SUIT_RUN_SPEED,
  SUIT_WALK_SPEED,
  type SuitInput,
} from '../physics/TraversalPhysics.ts';
import type { TravelMode } from '../network/NetworkClient.ts';
import { EvaSuitAvatar } from './AstronautSuit.ts';
import { OpenBuggy } from './OpenBuggy.ts';

// ---------------------------------------------------------------------------
// Tuning constants
// ---------------------------------------------------------------------------

/** Horizontal speed (m/s) below which the velocity heading is ignored. */
export const REMOTE_HEADING_DEADZONE_MPS = 0.08;

/** Distance travelled per full gait cycle (m) driving sway phase. */
export const REMOTE_STRIDE_WAVELENGTH_M = 1.9;

/** Peak forward-lean (rad) at or above {@link SUIT_RUN_SPEED}. */
export const REMOTE_LEAN_MAX_RAD = 0.12;

/** Peak roll sway (rad) of the gait at full speed. */
export const REMOTE_SWAY_MAX_RAD = 0.05;

/** Callsign tag plane size (metres). */
export const REMOTE_TAG_WIDTH_M = 2.4;
export const REMOTE_TAG_HEIGHT_M = 0.55;

/** Tag float height above the puppet root, per travel mode (metres). */
export const REMOTE_TAG_HEIGHT_BY_MODE: Readonly<Record<TravelMode, number>> = {
  suit: 2.15,
  buggy: 1.55,
};

/** Suit speed (m/s) at/above which the synthesized input latches sprint. */
const REMOTE_SPRINT_LATCH_MPS = 2.2;

// ---------------------------------------------------------------------------
// Pure animation laws (scene-free, deterministic — headless-testable)
// ---------------------------------------------------------------------------

/**
 * Velocity-driven heading law: headings only follow the velocity vector while
 * it carries real magnitude; below the deadzone the previous heading is held
 * (a stopped peer never spins).
 */
export function remoteHeadingFromVelocity(
  vx: number,
  vy: number,
  previousHeading: number,
): number {
  if (Math.hypot(vx, vy) <= REMOTE_HEADING_DEADZONE_MPS) return previousHeading;
  return Math.atan2(vy, vx);
}

/** Wrap a phase into [0, 2π). */
function wrapPhase(phase: number): number {
  const tau = Math.PI * 2;
  return ((phase % tau) + tau) % tau;
}

/**
 * Integrate the gait phase from ground speed: one full cycle per
 * {@link REMOTE_STRIDE_WAVELENGTH_M} travelled (0 speed = frozen phase).
 */
export function advanceRemoteStridePhase(
  phaseRad: number,
  speedMps: number,
  dtSeconds: number,
): number {
  if (!(speedMps > 0) || !(dtSeconds > 0)) return wrapPhase(phaseRad);
  const dPhase = (speedMps / REMOTE_STRIDE_WAVELENGTH_M) * Math.PI * 2 * dtSeconds;
  return wrapPhase(phaseRad + dPhase);
}

/** Speed-scaled forward lean (rad, positive euler pitch into the motion). */
export function remoteLeanRad(speedMps: number): number {
  const norm = Math.min(speedMps / SUIT_RUN_SPEED, 1);
  return REMOTE_LEAN_MAX_RAD * norm;
}

/** Gait-synced roll sway (rad); amplitude fades in with speed. */
export function remoteSwayRad(stridePhaseRad: number, speedMps: number): number {
  const norm = Math.min(speedMps / SUIT_RUN_SPEED, 1);
  return REMOTE_SWAY_MAX_RAD * norm * Math.sin(stridePhaseRad);
}

/**
 * Synthesize the suit locomotion input that drives a remote puppet's stride
 * kinematics from the peer's replicated ground speed. Heading/yaw stay at 0 —
 * the authoritative heading is written onto the root transform afterwards.
 */
export function remoteSuitInput(speedMps: number): SuitInput {
  const forward = Math.min(Math.max(speedMps, 0) / SUIT_WALK_SPEED, 1);
  if (forward <= 0) return { ...IDLE_SUIT_INPUT };
  return {
    ...IDLE_SUIT_INPUT,
    forward,
    sprint: speedMps >= REMOTE_SPRINT_LATCH_MPS,
  };
}

/** Tag float height for a puppet of this mode. */
export function remoteTagHeightM(mode: TravelMode): number {
  return REMOTE_TAG_HEIGHT_BY_MODE[mode];
}

// ---------------------------------------------------------------------------
// Frame payload & readback shapes
// ---------------------------------------------------------------------------

/** Construction options for {@link RemotePeerRig}. */
export interface RemotePeerRigOptions {
  /** Stable network peer id (also the map key). */
  id: string;
  /** Travel mode at spawn (default `'suit'`). */
  mode?: TravelMode;
  /** Callsign shown on the floating tag (default: the peer id). */
  callsign?: string;
  /** Heraldry skin applied at spawn (server-replicated). */
  heraldry?: PlayerHeraldry | null;
  /** Buggy puppet headlights (default true). */
  headlights?: boolean;
  /** Node/mesh name prefix (default `remote-<sanitized id>`). */
  namePrefix?: string;
}

/** One render frame of replicated state for {@link RemotePeerRig.update}. */
export interface RemotePeerFrame {
  /** Interpolated world render position (NOT the raw snapshot target). */
  x: number;
  y: number;
  z: number;
  /** Replicated velocity (world frame). */
  vx: number;
  vy: number;
  vz: number;
  /** Authoritative travel mode; a change rebuilds the puppet in place. */
  mode: TravelMode;
  /** Callsign; applied when non-empty and changed (tag repaint). */
  callsign?: string;
  /** Heraldry; applied when the reference changes (re-skin). */
  heraldry?: PlayerHeraldry | null;
}

/** Deterministic animation-channel readback for headless harnesses. */
export interface RemotePeerAnimationState {
  /** Last replicated ground speed (m/s). */
  speedMps: number;
  /** Last heading applied to the root (radians, 0 = +x). */
  heading: number;
  /** Forward-lean pitch applied to the root euler `x` (rad). */
  leanRad: number;
  /** Roll sway applied to the root euler `z` (rad). */
  swayRad: number;
  /** Integrated gait phase (rad, [0, 2π)). */
  stridePhaseRad: number;
  /** Integrated wheel phase (rad, [0, 2π)) — buggy puppets. */
  wheelPhaseRad: number;
}

// ---------------------------------------------------------------------------
// The rig
// ---------------------------------------------------------------------------

/**
 * A single remote peer's client puppet: entity + callsign tag + velocity-driven
 * animation. Create through `WorldScene.spawnRemotePeerRig()` so the scene
 * registry owns lifetime teardown; direct construction + `init(scene)` is also
 * supported (harnesses do this).
 *
 * Structurally satisfies the legacy `RemoteAvatar` interface
 * (`id` / `kind` / `entity` / `heading`).
 */
export class RemotePeerRig {
  /** Network peer id. */
  readonly id: string;

  private readonly namePrefixValue: string;
  private readonly headlightsValue: boolean;

  private scene: Scene | null = null;
  private modeValue: TravelMode;
  private entityValue: EvaSuitAvatar | OpenBuggy | null = null;

  /** Last heading applied to the root (held while the peer is ~stopped). */
  heading = 0;

  private callsignValue: string;
  private lastHeraldryRef: PlayerHeraldry | null | undefined;

  // Authoritative render pose (re-applied after every puppet rebuild).
  private poseX = 0;
  private poseY = 0;
  private poseZ = 0;

  // Animation channels.
  private speedMps = 0;
  private stridePhase = 0;
  private leanRad = 0;
  private swayRad = 0;
  private wheelPhase = 0;

  // Callsign tag.
  private tagMesh: Mesh | null = null;
  private tagMaterial: StandardMaterial | null = null;
  private tagTexture: DynamicTexture | null = null;
  private tagPainted = false;

  private disposedFlag = false;

  constructor(options: RemotePeerRigOptions) {
    this.id = options.id;
    this.modeValue = options.mode ?? 'suit';
    const sanitizedId = options.id.replace(/[^a-zA-Z0-9_-]/g, '_');
    this.namePrefixValue = options.namePrefix ?? `remote-${sanitizedId}`;
    this.headlightsValue = options.headlights ?? true;
    this.callsignValue =
      options.callsign !== undefined && options.callsign.length > 0
        ? options.callsign
        : options.id;
    this.lastHeraldryRef =
      options.heraldry !== undefined && options.heraldry !== null ? options.heraldry : undefined;
  }

  // -- lifecycle ------------------------------------------------------------

  /** Build the puppet + tag into `scene`. Idempotent. */
  init(scene: Scene): this {
    if (this.disposedFlag || this.scene !== null) return this;
    this.scene = scene;
    this.buildEntity();
    this.buildTag();
    this.applyPendingHeraldry();
    return this;
  }

  /** Tear down the puppet and tag. Never throws; idempotent. */
  dispose(): void {
    if (this.disposedFlag) return;
    this.disposedFlag = true;
    this.disposeTag();
    this.disposeEntity();
    this.scene = null;
  }

  get disposed(): boolean {
    return this.disposedFlag;
  }

  // -- state ---------------------------------------------------------------

  /** Current puppet kind (`suit` | `buggy`) — legacy RemoteAvatar shape. */
  get kind(): TravelMode {
    return this.modeValue;
  }

  /** Current puppet entity (null before init / after dispose). */
  get entity(): EvaSuitAvatar | OpenBuggy | null {
    return this.entityValue;
  }

  /** Callsign currently shown on the floating tag. */
  getCallSign(): string {
    return this.callsignValue;
  }

  /** The floating tag plane (null before init / after dispose). */
  getTagMesh(): Mesh | null {
    return this.tagMesh;
  }

  /** Deterministic animation-channel readback for harnesses. */
  getAnimationState(): RemotePeerAnimationState {
    return {
      speedMps: this.speedMps,
      heading: this.heading,
      leanRad: this.leanRad,
      swayRad: this.swayRad,
      stridePhaseRad: this.stridePhase,
      wheelPhaseRad: this.wheelPhase,
    };
  }

  // -- per-frame update ------------------------------------------------------

  /**
   * Steer the puppet with one render frame of replicated state. `dtSeconds`
   * is the frame delta (same clock the client render loop uses). Position and
   * yaw are authoritative; lean/sway/wheel-spin/gait are animation channels.
   */
  update(dtSeconds: number, frame: RemotePeerFrame): void {
    if (this.disposedFlag || this.scene === null) return;

    // Authoritative render pose — stored so a mid-stream mode rebuild respawns
    // the new puppet at the peer's current position, not at spawn datum.
    this.poseX = frame.x;
    this.poseY = frame.y;
    this.poseZ = frame.z;

    // suit ↔ buggy switch: rebuild the puppet in place, keep id/callsign/
    // heading/gait bookkeeping.
    if (frame.mode !== this.modeValue) this.setMode(frame.mode);

    const speed = Math.hypot(frame.vx, frame.vy);
    this.speedMps = speed;
    this.heading = remoteHeadingFromVelocity(frame.vx, frame.vy, this.heading);

    // Drive mode-specific animation before writing the root transform so the
    // authoritative position/yaw always win the frame.
    if (this.modeValue === 'suit') {
      const suit = this.entityValue;
      if (suit instanceof EvaSuitAvatar) suit.update(dtSeconds, remoteSuitInput(speed));
      this.stridePhase = advanceRemoteStridePhase(this.stridePhase, speed, dtSeconds);
    } else {
      const buggy = this.entityValue;
      if (buggy instanceof OpenBuggy) {
        this.wheelPhase = buggy.applyRemoteWheelSpin(speed, dtSeconds);
      }
    }
    this.leanRad = remoteLeanRad(speed);
    this.swayRad = remoteSwayRad(this.stridePhase, speed);

    const root = this.entityValue?.getRootNode() ?? null;
    if (root !== null) {
      root.position.copyFrom(worldToBabylon({ x: this.poseX, y: this.poseY, z: this.poseZ }));
      root.rotation.set(this.leanRad, Math.PI / 2 + this.heading, this.swayRad);
      root.computeWorldMatrix(true);
    }

    // Callsign repaint (string comparison — deltas carry it only on change,
    // but frames repeat the value between changes).
    if (frame.callsign !== undefined && frame.callsign.length > 0 && frame.callsign !== this.callsignValue) {
      this.setCallSign(frame.callsign);
    }
    // Heraldry re-skin on reference change (applyDeltaToRemote mints a fresh
    // reference exactly when the server reports a change).
    if (frame.heraldry !== undefined && frame.heraldry !== this.lastHeraldryRef) {
      this.lastHeraldryRef = frame.heraldry;
      if (frame.heraldry !== null) this.entityValue?.applyHeraldry(frame.heraldry);
    }
  }

  /** Force a travel mode (rebuilds the puppet in place when it differs). */
  setMode(mode: TravelMode): void {
    if (this.disposedFlag || mode === this.modeValue) return;
    this.modeValue = mode;
    if (this.scene === null) return;
    this.disposeEntity();
    this.buildEntity();
    if (this.tagMesh !== null) {
      this.tagMesh.parent = this.entityValue?.getRootNode() ?? null;
      this.tagMesh.position.set(0, remoteTagHeightM(mode), 0);
    }
    this.applyPendingHeraldry();
  }

  /** Repaint the floating tag with a new callsign. */
  setCallSign(callsign: string): void {
    if (callsign.length === 0) return;
    this.callsignValue = callsign;
    this.paintTag();
  }

  // -- internals --------------------------------------------------------------

  private buildEntity(): void {
    if (this.scene === null) return;
    if (this.modeValue === 'buggy') {
      this.entityValue = new OpenBuggy({
        namePrefix: this.namePrefixValue,
        headlights: this.headlightsValue,
      }).init(this.scene);
    } else {
      this.entityValue = new EvaSuitAvatar({
        namePrefix: this.namePrefixValue,
        headlight: false,
      }).init(this.scene);
    }
    const root = this.entityValue.getRootNode();
    if (root !== null) {
      root.position.copyFrom(worldToBabylon({ x: this.poseX, y: this.poseY, z: this.poseZ }));
      root.rotation.set(0, Math.PI / 2 + this.heading, 0);
    }
  }

  private disposeEntity(): void {
    const entity = this.entityValue;
    this.entityValue = null;
    if (entity === null) return;
    try {
      entity.dispose();
    } catch {
      /* engine torn down first — never propagate */
    }
  }

  private buildTag(): void {
    if (this.scene === null || this.tagMesh !== null) return;
    const plane = MeshBuilder.CreatePlane(
      `${this.namePrefixValue}-callsign`,
      {
        width: REMOTE_TAG_WIDTH_M,
        height: REMOTE_TAG_HEIGHT_M,
        sideOrientation: Mesh.DOUBLESIDE,
      },
      this.scene,
    );
    plane.billboardMode = Mesh.BILLBOARDMODE_ALL;
    plane.isPickable = false;
    const material = new StandardMaterial(`${this.namePrefixValue}-callsign-mat`, this.scene);
    material.diffuseColor = new Color3(0, 0, 0);
    material.emissiveColor = new Color3(0.56, 0.98, 1); // cyan fallback until painted
    material.disableLighting = true;
    material.alpha = 0.9;
    plane.material = material;
    this.tagMaterial = material;
    this.tagMesh = plane;

    plane.parent = this.entityValue?.getRootNode() ?? null;
    plane.position.set(0, remoteTagHeightM(this.modeValue), 0);
    this.paintTag();
  }

  /** Paint the callsign text; falls back to the emissive plane + metadata. */
  private paintTag(): void {
    const plane = this.tagMesh;
    const material = this.tagMaterial;
    if (plane === null || material === null || this.scene === null) return;
    plane.metadata = { remotePeerTag: this.id, label: this.callsignValue };
    try {
      if (this.tagTexture === null) {
        this.tagTexture = new DynamicTexture(
          `${this.namePrefixValue}-callsign-text`,
          { width: 512, height: 128 },
          this.scene,
          true,
        );
        material.emissiveTexture = this.tagTexture;
        material.emissiveColor = new Color3(1, 1, 1);
        this.tagPainted = true;
      }
      this.tagTexture.drawText(this.callsignValue, null, 88, 'bold 56px monospace', '#8ff9ff', '#021016');
    } catch {
      // NullEngine / no canvas backend: the emissive panel survives with the
      // callsign on metadata — prompts and harnesses read it from there.
      if (this.tagPainted) {
        material.emissiveTexture = null;
        material.emissiveColor = new Color3(0.56, 0.98, 1);
        this.tagPainted = false;
      }
      this.tagTexture = null;
    }
  }

  private disposeTag(): void {
    const texture = this.tagTexture;
    this.tagTexture = null;
    const plane = this.tagMesh;
    this.tagMesh = null;
    this.tagMaterial = null;
    try {
      plane?.dispose();
    } catch {
      /* already gone */
    }
    try {
      texture?.dispose();
    } catch {
      /* already gone */
    }
  }

  private applyPendingHeraldry(): void {
    if (this.entityValue === null) return;
    if (this.lastHeraldryRef !== null && this.lastHeraldryRef !== undefined) {
      this.entityValue.applyHeraldry(this.lastHeraldryRef);
    }
  }
}

export default RemotePeerRig;
