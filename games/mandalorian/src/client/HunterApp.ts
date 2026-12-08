/**
 * Frontier Bounty: Dustport — Main Application & Combat Wiring
 * (Spec 41 Phase 1 bootstrap + Phase 2 core loop/chase camera/landmark
 * discovery, extended by Spec 42 Phase 4 / TASK-PLAY-089d).
 *
 * `HunterApp` owns the Babylon scene and wires the complete Spec 42 combat
 * stack into one frame loop:
 *
 *   Controls  → LMB / F / Gamepad RT / Touch [🔥 FIRE]     → fireBlaster()
 *               Q    / Gamepad LB / Touch [✨ BIRDS]        → launchMicroMissileSalvo()
 *               E    / Gamepad X  / Touch [🤝 INTERACT]     → quest.tryInteract()
 *               V    / HUD [🎥 VIEW]                        → cycleCameraPreset()
 *               U                                           → toggle HUD
 *               mouse drag / pointer lock                   → camera orbit
 *   Camera    → spring-damped third-person chase (presets chase/wide/close)
 *   Discovery → per-tick `DUSTPORT_LANDMARKS` proximity sweep → chime + banner
 *   HUD       → center reticle (amber hover / white hitmarker),
 *               bottom-left Titanium+HP bars & birds charge, top-right bounty
 *               wave tracker, enemy counter, credits/ingots.
 *   Audio     → procedural HunterAudioSystem voices on every combat event.
 *
 * Strict invariants:
 * - The world construction path is 100% procedural (NullEngine-safe): the app
 *   can be constructed headless with `new HunterApp(new NullEngine(), null)`
 *   and driven frame-by-frame via `update(dt)` in smoke suites. Every
 *   window/document/navigator touch is feature-guarded.
 * - Simulation `dt` is hard-clamped to `MAX_FRAME_DT_S` (0.05 s).
 * - TypeScript strict compliance (verbatimModuleSyntax, import type,
 *   noUncheckedIndexedAccess).
 */

import { Scene } from '@babylonjs/core/scene';
import type { Engine } from '@babylonjs/core/Engines/engine';
import { FreeCamera } from '@babylonjs/core/Cameras/freeCamera.js';
import { Vector3 } from '@babylonjs/core/Maths/math.vector.js';

import {
  DustportWorldScene,
  DUSTPORT_LANDMARKS,
  groundAt,
} from '../world/DustportWorldScene.ts';
import {
  createDustportTown,
  createTownSurfaceQuery,
  getTownColliders,
} from '../DustportTown.ts';
import type { DustportTown } from '../DustportTown.ts';
import type { HunterStructureCollider, SurfaceQueryFn } from '../HunterPhysics.ts';
import { createInitialHunterState, stepHunterPhysics } from '../HunterPhysics.ts';
import type { HunterInputState, HunterPhysicsState } from '../HunterPhysics.ts';
import {
  TITANIUM_SHIELD_MAX,
  HUNTER_MAX_HEALTH,
  MICRO_MISSILE_SALVO_COOLDOWN_S,
  createInitialHunterCombatState,
  fireBlaster,
  launchMicroMissileSalvo,
  stepBlasterBolts,
  stepMicroMissileProjectiles,
  updateHunterCombat,
  updateHunterRespawn,
} from '../combat/BlasterCombat.ts';
import type {
  BlasterBolt,
  HunterCombatState,
  HunterTarget,
  MicroMissile,
} from '../combat/BlasterCombat.ts';
import { DustportEnemyManager } from '../combat/DustportEnemies.ts';
import {
  DustportShootoutQuest,
  isNearForgeTrigger,
  isNearSyndicateHallTrigger,
} from '../quests/DustportShootoutQuest.ts';
import type { QuestEvent } from '../quests/DustportShootoutQuest.ts';
import { BountyHunterAvatar } from '../entities/BountyHunterAvatar.ts';
import { HunterHUD } from '../ui/HunterHUD.ts';
import type {
  HunterCombatHudData,
  HunterHUDData,
  HunterReticleState,
} from '../ui/HunterHUD.ts';
import { HunterAudioSystem } from '../audio/HunterAudioSystem.ts';
import { HunterHaptics } from '../audio/HunterHaptics.ts';
import {
  HunterInputArbiter,
  GAMEPAD_TRIGGER_THRESHOLD,
  gamepadButtonPressed,
} from './HunterInputArbiter.ts';
import type {
  GamepadButtonSource,
  GamepadEdges,
  GamepadSourceLike,
  InputSource,
  MovementIntent,
} from './HunterInputArbiter.ts';
import {
  HunterTouchControls,
  isTouchDevice,
  touchModeRequested,
} from './HunterTouchControls.ts';

// ============================================================================
// CONTROL CONSTANTS
// ============================================================================

/** Standard Gamepad mapping: buttons[7] == right trigger (RT). */
export const GAMEPAD_BUTTON_FIRE = 7;
/** Standard Gamepad mapping: buttons[4] == left bumper (LB). */
export const GAMEPAD_BUTTON_BIRDS = 4;
/** Standard Gamepad mapping: buttons[2] == face-west (X on Xbox). */
export const GAMEPAD_BUTTON_INTERACT = 2;
/** Analog trigger press threshold (RT reports 0..1 in `value`). */
export { GAMEPAD_TRIGGER_THRESHOLD, gamepadButtonPressed };
/** How long the reticle holds the white hitmarker flash after an enemy hit. */
export const HITMARKER_DURATION_S = 0.15;
/** Extra angular slack (radians) on the reticle hover cone test. */
export const RETICLE_HOVER_ANGLE_MARGIN_RAD = 0.02;
/** Muzzle offset ahead of Hunter's feet along facing (meters). */
export const MUZZLE_FORWARD_OFFSET_M = 0.6;

// ----------------------------------------------------------------------------
// Third-person chase camera (Spec 41 §3 Phase 2)
// ----------------------------------------------------------------------------

/** Camera orbit orbit-pitch clamp (radians, physics z-up convention). */
export const CAMERA_PITCH_MIN_RAD = -0.6;
export const CAMERA_PITCH_MAX_RAD = 1.1;
/** Camera look-at height above Hunter's feet: shoulder/torso line (meters). */
export const CAMERA_TARGET_HEIGHT_M = 1.55;
/** Look sensitivity in radians per pixel of mouse drag / pointer-lock delta. */
export const CAMERA_LOOK_SENSITIVITY = 0.0042;
/** Exponential spring rate (1/s) for camera position follow. */
export const CAMERA_FOLLOW_LAMBDA = 9;
/** Exponential spring rate (1/s) for look-target follow (tighter). */
export const CAMERA_TARGET_LAMBDA = 16;
/** Minimum camera clearance above the procedural ground (meters). */
export const CAMERA_GROUND_CLEARANCE_M = 0.4;
/** How long a landmark discovery banner stays on the HUD (seconds). */
export const DISCOVERY_BANNER_DURATION_S = 3.5;
/** Hard simulation delta clamp (Spec 41 Phase 2): dt <= 0.05 s. */
export const MAX_FRAME_DT_S = 0.05;

// ----------------------------------------------------------------------------
// Mobile DPR clamp (Spec 44 §2.3.1)
// ----------------------------------------------------------------------------

/**
 * Spec 44 §2.3.1: maximum device pixel ratio the renderer will follow on
 * touch devices. 3x phones would otherwise raster ~10 MP/frame and thermal
 * throttle below 15 FPS within minutes.
 */
export const MOBILE_DPR_CAP = 1.5;

/**
 * Pure Babylon hardware-scaling law for a given DPR: mobile clamps the
 * device ratio to `MOBILE_DPR_CAP` (`1 / min(dpr, 1.5)`), desktop stays at
 * level 1 (the engine's `adaptToDeviceRatio` already handles crisp HiDPI).
 * Non-finite/non-positive DPRs fall back to 1.
 */
export function hardwareScalingLevel(dpr: number, isMobile: boolean): number {
  if (!isMobile) return 1;
  const d = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  return 1 / Math.min(d, MOBILE_DPR_CAP);
}

/** The three Spec 41 chase-camera presets, cycled by `[V]` / `[VIEW]`. */
export type CameraPresetName = 'chase' | 'wide' | 'close';

/** Chase-camera preset: orbit radius + base pitch offset. */
export interface CameraPreset {
  /** Camera distance from the shoulder target (meters). */
  distanceM: number;
  /** Base orbit pitch above the horizontal plane (radians). */
  pitchRad: number;
}

/** Canonical preset parameter table (Spec 41 §3 Phase 2). */
export const CAMERA_PRESETS: Record<CameraPresetName, CameraPreset> = {
  chase: { distanceM: 6.5, pitchRad: 0.28 },
  wide: { distanceM: 11.0, pitchRad: 0.36 },
  close: { distanceM: 3.8, pitchRad: 0.18 },
};

/** Preset cycle order for `[V]` / `[VIEW]`. */
export const CAMERA_PRESET_ORDER: readonly CameraPresetName[] = [
  'chase',
  'wide',
  'close',
];

/** Clamp an orbit pitch into `[-0.6, 1.1]` rad. */
export function clampCameraPitch(pitchRad: number): number {
  if (!Number.isFinite(pitchRad)) return 0;
  return Math.min(CAMERA_PITCH_MAX_RAD, Math.max(CAMERA_PITCH_MIN_RAD, pitchRad));
}

/** Next preset in the `[V]` cycle: chase → wide → close → chase. */
export function nextCameraPreset(current: CameraPresetName): CameraPresetName {
  const idx = CAMERA_PRESET_ORDER.indexOf(current);
  const next = CAMERA_PRESET_ORDER[(idx + 1) % CAMERA_PRESET_ORDER.length];
  return next ?? 'chase';
}

/**
 * Frame-rate-independent exponential spring ease factor in [0, 1]:
 * `1 − e^(−λ·dt)`. Returns 0 for non-positive dt/lambda.
 */
export function springEase(lambda: number, dt: number): number {
  if (!(dt > 0) || !(lambda > 0)) return 0;
  return 1 - Math.exp(-lambda * dt);
}

/** Desired chase-camera pose in physics coords (x,y lateral, z up). */
export interface ChaseCameraPose {
  position: { x: number; y: number; z: number };
  target: { x: number; y: number; z: number };
}

/**
 * Pure chase-camera pose solver: the camera sits `distanceM` from the
 * shoulder target at orbit `yaw` (same convention as `heading`) and orbit
 * `pitch` (clamped), i.e. behind-and-above Hunter by default.
 */
export function computeChaseCameraPose(
  pos: { x: number; y: number; z: number },
  yaw: number,
  pitchRad: number,
  preset: CameraPreset,
): ChaseCameraPose {
  const p = clampCameraPitch(pitchRad);
  const horiz = preset.distanceM * Math.cos(p);
  const vert = preset.distanceM * Math.sin(p);
  const targetZ = pos.z + CAMERA_TARGET_HEIGHT_M;
  return {
    position: {
      x: pos.x - horiz * Math.cos(yaw),
      y: pos.y - horiz * Math.sin(yaw),
      z: targetZ + vert,
    },
    target: { x: pos.x, y: pos.y, z: targetZ },
  };
}

// ----------------------------------------------------------------------------
// Landmark discovery tracker (Spec 41 §3 Phase 2)
// ----------------------------------------------------------------------------

/** Proximity-relevant subset of a `DUSTPORT_LANDMARKS` registry entry. */
export interface LandmarkProximityLike {
  id: string;
  name: string;
  x: number;
  y: number;
  radius: number;
}

/**
 * Pure discovery test: the first not-yet-visited landmark whose capture
 * circle contains `pos`, or null. Distance is measured in the physics x/y
 * plane so altitude (jetpack flight) never blocks discovery.
 */
export function findUndiscoveredLandmarkAt(
  pos: { x: number; y: number },
  landmarks: readonly LandmarkProximityLike[],
  visited: ReadonlySet<string>,
): LandmarkProximityLike | null {
  for (const lm of landmarks) {
    if (visited.has(lm.id)) continue;
    const d = Math.hypot(pos.x - lm.x, pos.y - lm.y);
    if (d <= lm.radius) return lm;
  }
  return null;
}
/**
 * Muzzle height above feet (meters). Held near the enemy hit-sphere plane:
 * `stepBlasterBolts` tests the swept segment against enemy hit spheres
 * centered on each enemy's foot-plane z with a 0.65 m radius, so a chest- or
 * head-height bolt plane leaves < 0.1 m of vertical capture margin and shots
 * pass over strafing troopers. 0.2 m maximizes the hit window (~0.62 m of
 * horizontal drift tolerance) while staying visually a shoulder-arm shot.
 */
export const MUZZLE_HEIGHT_M = 0.2;

// Gamepad structural source types + edge frame live in HunterInputArbiter.ts
// (Spec 41 Phase 3); re-exported here so existing consumers keep working.
export type { GamepadButtonSource, GamepadSourceLike, GamepadEdges };

// ============================================================================
// PURE CONTROL HELPERS (headless-testable)
// ============================================================================

/**
 * Reticle hover test: returns the nearest living target whose hit sphere
 * subtends the center-facing cone (heading in the physics x/y plane).
 */
export function findReticleHoverTarget(
  pos: { x: number; y: number },
  heading: number,
  targets: readonly HunterTarget[],
  angleMargin: number = RETICLE_HOVER_ANGLE_MARGIN_RAD,
): HunterTarget | null {
  const dirX = Math.cos(heading);
  const dirY = Math.sin(heading);

  let best: HunterTarget | null = null;
  let bestDist = Number.POSITIVE_INFINITY;

  for (let i = 0; i < targets.length; i++) {
    const tgt = targets[i];
    if (!tgt || !tgt.alive) continue;

    const dx = tgt.x - pos.x;
    const dy = tgt.y - pos.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 1e-4) {
      // Practically on top of the target — auto-hover.
      return tgt;
    }

    const dot = (dx * dirX + dy * dirY) / dist;
    const angle = Math.acos(Math.min(1, Math.max(-1, dot)));
    const halfAngle = Math.atan2(tgt.hitRadius, Math.max(0.5, dist));
    if (angle <= halfAngle + angleMargin && dist < bestDist) {
      best = tgt;
      bestDist = dist;
    }
  }
  return best;
}

/**
 * Interact prompt visibility/content for the current stage & proximity
 * (Spec 42: accept Syndicate contract / claim Forge reward).
 */
export function computeInteractPrompt(
  stage: string,
  pos: { x: number; y: number },
): { show: boolean; text: string } {
  const nearSyndicate = isNearSyndicateHallTrigger(pos);
  const nearForge = isNearForgeTrigger(pos);

  if (stage === 'CONTRACT_AVAILABLE' && nearSyndicate) {
    return { show: true, text: '[E] Accept Syndicate Contract' };
  }
  if (stage === 'RETURN_TO_FORGE' && nearForge) {
    return { show: true, text: '[E] Claim Titanium Reward at the Forge' };
  }
  if (stage === 'COMPLETED' && nearSyndicate) {
    return { show: true, text: '[E] New Bounty Hunt' };
  }
  return { show: false, text: '[E] Interact' };
}

// ============================================================================
// APPLICATION
// ============================================================================

/**
 * Bounty Hunter application shell. Owns the Babylon scene, the procedural
 * Dustport world, the Spec 42 combat/quest stack, HUD, audio, and input.
 */
export class HunterApp {
  /** The Babylon engine driving this client. */
  public readonly engine: Engine;
  /** The active Babylon scene. */
  public readonly scene: Scene;
  /** The procedural Dustport world (terrain + town + atmosphere). */
  public readonly world: DustportWorldScene;
  /** Pure town geometry/collider model used for combat occlusion. */
  public readonly town: DustportTown;
  public readonly colliders: readonly HunterStructureCollider[];
  public readonly surfaceQuery: SurfaceQueryFn;

  /** Chase camera tracking Hunter (left-click stays on Fire, no pointer lock). */
  public readonly camera: FreeCamera;
  /** Procedural Titanium avatar rig bound to the physics state. */
  public readonly avatar: BountyHunterAvatar;
  /** Enemy roster manager (Phase 2) driving the quest spawner role. */
  public readonly enemyManager: DustportEnemyManager;
  /** Multi-stage shootout quest (Phase 3). */
  public readonly quest: DustportShootoutQuest;
  /** Titanium combat HUD (Phase 4). */
  public readonly hud: HunterHUD;
  /** Procedural combat audio synth (Phase 4). */
  public readonly audio: HunterAudioSystem;

  /** Live Hunter physics state (x/y horizontal, z up). */
  public hunter: HunterPhysicsState;
  /** Live Hunter combat state (HP/Titanium/cooldowns/respawn). */
  public readonly combat: HunterCombatState;

  /** Player blaster bolts in flight. */
  public bolts: BlasterBolt[] = [];
  /** Micro-Missile missiles in flight. */
  public missiles: MicroMissile[] = [];
  /** Accumulated game time in seconds (drives regen/regen timers). */
  public gameTime = 0;
  public nextBoltId = 1;
  public nextBirdId = 1;

  /** Active chase-camera preset (Spec 41 Phase 2), cycled with `[V]`. */
  public cameraPreset: CameraPresetName = 'chase';
  /** Camera orbit yaw in the physics x/y plane (radians). */
  public cameraYaw: number;
  /** Camera orbit pitch (radians), clamped to `[-0.6, 1.1]`. */
  public cameraPitch = CAMERA_PRESETS.chase.pitchRad;

  /** Ids of landmarks already discovered this session (`X/5` tracker). */
  public readonly visitedLandmarks = new Set<string>();

  /** Most recent frame's quest events (diagnostics/tests). */
  public lastFrameQuestEvents: QuestEvent[] = [];

  private _hitmarkerTimer = 0;
  private _camSmooth: Vector3;
  private _camTargetSmooth: Vector3;
  private readonly _camBabylonTarget = new Vector3(0, 0, 0);
  private _camInitialized = false;
  private _discoveryBannerTimer = 0;
  private _discoveryBannerText: string | null = null;
  private readonly _keys = new Set<string>();
  private _gamepadPrev: GamepadEdges = { fire: false, birds: false, interact: false };
  private _gamepadOverride: GamepadSourceLike | null = null;
  private _detachInput: (() => void) | null = null;

  // -- Unified input arbiter state (Spec 41 §3 Phase 3) ---------------------
  /** Keyboard/gamepad/touch combiner + active-source tracker. */
  private readonly _arbiter = new HunterInputArbiter();
  /** Live left virtual thumbstick vector (deadzoned camera-relative axes). */
  private _touchMove = { forward: 0, strafe: 0 };
  /** Spec 44 §2.1: right floating-stick look angular velocity (rad/s). */
  private _touchLookVelocity = { yaw: 0, pitch: 0 };
  /** One-frame [🔥 FIRE] tap edge from the touch cluster. */
  private _touchFirePressed = false;
  /** One-frame [✨ BIRDS] tap edge from the touch cluster. */
  private _touchBirdsPressed = false;
  /** One-frame [🤝 USE] tap edge from the touch cluster. */
  private _touchInteractPressed = false;
  /** One-frame [👁️ UI] tap edge from the touch cluster. */
  private _touchUiPressed = false;
  /** [⚡ RUN] sprint latch (toggle, persists across frames until re-tap). */
  private _touchSprintLatched = false;
  /** One-shot [🎥 VIEW] tap edge (consumed every `update`). */
  private _touchViewPressed = false;
  /** [🚀 JET] hold state. */
  private _touchJet = false;
  /** True while a finger is actively touching the overlay (no afterglow). */
  private _touchContact = false;
  /** Mobile touch overlay instance, or null while disabled. */
  public touchControls: HunterTouchControls | null = null;

  // -- Tactile haptics + mobile UX surfaces (Spec 44 §2.3–2.4) --------------
  /**
   * Spec 44 §2.4 tactile feedback dispatcher (duck-typed `navigator.vibrate`;
   * silent no-op on Node/NullEngine and iOS Safari). Swappable for smoke
   * suites: `app.haptics = new HunterHaptics({ navigator: mock, ... })`.
   */
  public haptics: HunterHaptics = new HunterHaptics();
  /** Rising-edge tracker for jetpack-ignition haptics. */
  private _wasJetpacking = false;
  /** `.hunter-portrait-hint` overlay element (touch devices only). */
  private portraitHintEl: HTMLElement | null = null;
  /** `#frontier-audio-unlock` tap-pill element (touch devices only). */
  private audioUnlockEl: HTMLElement | null = null;
  /** Detach hook for the audio-unlock pill listener + DOM node. */
  private _detachAudioUnlock: (() => void) | null = null;

  /**
   * Create the application. Headless-safe: pass `null` (or omit) the canvas
   * for NullEngine smoke suites — DOM input/HUD mounting is then skipped.
   * @param engine Babylon engine (WebGL2 in browser, NullEngine in tests).
   * @param canvas The render canvas for mouse input (optional headless).
   * @param hudContainer HUD mount element; defaults to `#hunter-hud` in-browser.
   */
  constructor(
    engine: Engine,
    canvas?: HTMLCanvasElement | null,
    hudContainer?: HTMLElement | null,
  ) {
    this.engine = engine;
    this.scene = new Scene(engine);
    this.world = new DustportWorldScene(this.scene);

    this.town = createDustportTown();
    this.colliders = getTownColliders(this.town);
    this.surfaceQuery = createTownSurfaceQuery(this.town);

    // Spawn just outside the Syndicate Hall contract trigger at (-26, 16).
    this.hunter = createInitialHunterState({ x: -14, y: 14, z: 0 });
    this.hunter.z = this.surfaceQuery(this.hunter.x, this.hunter.y, 10).floorZ;
    this.combat = createInitialHunterCombatState({
      respawnPosition: { x: -14, y: 14, z: this.hunter.z },
    });

    // Orbit yaw starts locked in behind Hunter's facing; the chase-camera
    // smooth state self-initializes on the first `updateChaseCamera` call.
    this.cameraYaw = this.hunter.heading;
    const initialPose = computeChaseCameraPose(
      this.hunter,
      this.cameraYaw,
      this.cameraPitch,
      CAMERA_PRESETS[this.cameraPreset],
    );
    this._camSmooth = new Vector3(
      initialPose.position.x,
      initialPose.position.y,
      initialPose.position.z,
    );
    this._camTargetSmooth = new Vector3(
      initialPose.target.x,
      initialPose.target.y,
      initialPose.target.z,
    );

    this.camera = new FreeCamera(
      'hunter-chase-cam',
      new Vector3(
        initialPose.position.x,
        initialPose.position.z,
        initialPose.position.y,
      ),
      this.scene,
    );
    this.camera.minZ = 0.1;
    this.camera.maxZ = 600;
    this.scene.activeCamera = this.camera;

    this.avatar = new BountyHunterAvatar(this.scene);
    this.enemyManager = new DustportEnemyManager({
      scene: this.scene,
      colliders: this.colliders,
      surfaceQuery: this.surfaceQuery,
    });
    this.quest = new DustportShootoutQuest(this.enemyManager, { scene: this.scene });

    const container =
      hudContainer !== undefined
        ? hudContainer
        : canvas && typeof document !== 'undefined'
          ? document.getElementById('hunter-hud')
          : null;
    this.hud = new HunterHUD(container, {
      onFire: () => {
        this.fire();
      },
      onBirds: () => {
        this.launchBirds();
      },
      onInteract: () => {
        this.interact();
      },
      onJetpackStart: () => {
        // Spec 41 Phase 3: HUD [🚀 JET] press-and-hold ignition.
        this._touchJet = true;
      },
      onJetpackEnd: () => {
        this._touchJet = false;
      },
      onViewToggle: () => {
        // Spec 41 Phase 2: [VIEW] cycles the chase-camera presets.
        this.cycleCameraPreset();
      },
    });

    this.audio = new HunterAudioSystem();

    if (canvas) {
      this.attachInputHandlers(canvas);
      // Spec 44 §2.3.1: cap render resolution at 1.5x DPR on touch devices
      // (no-op on desktop keyboards; re-applied on every `resize`).
      this.applyDprClamp();
      // Spec 41 Phase 3: auto-activate the mobile overlay on touch devices
      // (or when the URL carries the ?touch=1 force flag).
      const search =
        typeof location !== 'undefined' && typeof location.search === 'string'
          ? location.search
          : undefined;
      if (isTouchDevice() || touchModeRequested(search)) {
        this.enableTouchControls();
        // Spec 44 §2.3.3: first-tap Web Audio + Fullscreen unlock pill.
        this.mountAudioUnlockPill();
      }
      // Spec 44 §2.3.2: "rotate to landscape" hint on real touch devices.
      this.mountPortraitHint();
    }
    this.syncAvatar(1 / 60);
    this.pushHudFrame();
  }

  // ==========================================================================
  // INPUT WIRING
  // ==========================================================================

  /**
   * Attach keyboard + mouse listeners (Spec 41 Phase 2 camera orbit:
   * drag-look with either button, optional double-click pointer lock).
   * Idempotent; browser-only.
   */
  public attachInputHandlers(canvas: HTMLCanvasElement): void {
    if (typeof window === 'undefined' || this._detachInput !== null) return;

    const onKeyDown = (e: KeyboardEvent): void => {
      this.handleKey(e.code, true);
    };
    const onKeyUp = (e: KeyboardEvent): void => {
      this.handleKey(e.code, false);
    };

    let dragging = false;
    let lastX = 0;
    let lastY = 0;
    const onMouseDown = (e: MouseEvent): void => {
      if (e.button === 0) this.fire();
      dragging = true;
      lastX = e.clientX;
      lastY = e.clientY;
    };
    const isPointerLocked = (): boolean =>
      typeof document !== 'undefined' && document.pointerLockElement === canvas;
    const onMouseMove = (e: MouseEvent): void => {
      if (isPointerLocked()) {
        this.applyLookDelta(e.movementX, e.movementY);
        return;
      }
      if (!dragging) return;
      this.applyLookDelta(e.clientX - lastX, e.clientY - lastY);
      lastX = e.clientX;
      lastY = e.clientY;
    };
    const onMouseUp = (): void => {
      dragging = false;
    };
    const onDblClick = (e: Event): void => {
      e.preventDefault();
      if (typeof canvas.requestPointerLock === 'function') {
        void canvas.requestPointerLock();
      }
    };
    const onContextMenu = (e: Event): void => {
      e.preventDefault();
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    canvas.addEventListener('mousedown', onMouseDown);
    canvas.addEventListener('dblclick', onDblClick);
    canvas.addEventListener('contextmenu', onContextMenu);

    this._detachInput = () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      canvas.removeEventListener('mousedown', onMouseDown);
      canvas.removeEventListener('dblclick', onDblClick);
      canvas.removeEventListener('contextmenu', onContextMenu);
    };
  }

  /**
   * Map a keyboard code to an action (edge on keydown):
   * F fire, Q birds, E interact, V cycle camera preset, U toggle HUD.
   * WASD/Space feed movement.
   */
  public handleKey(code: string, down: boolean): void {
    if (down) {
      if (this._keys.has(code)) return; // suppress OS auto-repeat
      this._keys.add(code);
      if (code === 'KeyF') this.fire();
      else if (code === 'KeyQ') this.launchBirds();
      else if (code === 'KeyE') this.interact();
      else if (code === 'KeyV') this.cycleCameraPreset();
      else if (code === 'KeyU') this.hud.toggleVisibility();
    } else {
      this._keys.delete(code);
    }
  }

  /** Inject a fake gamepad for headless control tests (null restores live). */
  public setGamepadSource(pad: GamepadSourceLike | null): void {
    this._gamepadOverride = pad;
    this._gamepadPrev = { fire: false, birds: false, interact: false };
  }

  private readNavigatorGamepad(): GamepadSourceLike | null {
    if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') {
      return null;
    }
    const pads = navigator.getGamepads();
    for (let i = 0; i < pads.length; i++) {
      const pad = pads[i];
      if (pad) return pad as unknown as GamepadSourceLike;
    }
    return null;
  }

  /**
   * Poll the active gamepad and emit rising-edge edges for fire/birds/interact
   * (RT / LB / X). Callable directly by smoke suites with an injected pad.
   */
  public pollGamepad(pad?: GamepadSourceLike | null): GamepadEdges {
    const source = pad ?? this._gamepadOverride ?? this.readNavigatorGamepad();
    if (!source) {
      this._gamepadPrev = { fire: false, birds: false, interact: false };
      return { fire: false, birds: false, interact: false };
    }

    const fire = gamepadButtonPressed(source, GAMEPAD_BUTTON_FIRE);
    const birds = gamepadButtonPressed(source, GAMEPAD_BUTTON_BIRDS);
    const interact = gamepadButtonPressed(source, GAMEPAD_BUTTON_INTERACT);

    const edges: GamepadEdges = {
      fire: fire && !this._gamepadPrev.fire,
      birds: birds && !this._gamepadPrev.birds,
      interact: interact && !this._gamepadPrev.interact,
    };
    this._gamepadPrev = { fire, birds, interact };
    return edges;
  }

  // ==========================================================================
  // MOBILE TOUCH CONTROLS (Spec 41 §3 Phase 3)
  // ==========================================================================

  /** The input surface the arbiter currently claims (tests/HUD/diagnostics). */
  public get inputSource(): InputSource {
    return this._arbiter.activeSource;
  }

  /**
   * Enable (idempotent) the mobile virtual dual-stick + Spec 44 §2.2 action
   * cluster ([🔥 FIRE] [✨ BIRDS] [⚡ RUN] [🤝 USE] [🚀 JET] [🎥 VIEW]
   * [👁️ UI]) overlay. Headless-safe: passing a null container builds a
   * state-only `HunterTouchControls` that smoke suites drive programmatically
   * via `pointerDown/pointerMove/pointerUp/pressActionButton/releaseActionButton`.
   */
  public enableTouchControls(container?: HTMLElement | null): HunterTouchControls {
    if (this.touchControls) return this.touchControls;
    const controls = new HunterTouchControls(
      { container: container ?? null },
      {
        onMove: (forward, strafe) => {
          this._touchMove = { forward, strafe };
        },
        // Spec 44 §2.1: continuous right-stick angular velocity (rad/s).
        // Zeroed instantly by the controls on pointerUp — integrate over dt.
        onLookVelocity: (yawRadPerS, pitchRadPerS) => {
          this._touchLookVelocity = { yaw: yawRadPerS, pitch: pitchRadPerS };
        },
        onJetpackHold: (held) => {
          this._touchJet = held;
        },
        onViewPress: () => {
          this._touchViewPressed = true;
        },
        onFirePress: () => {
          this._touchFirePressed = true;
        },
        onBirdsPress: () => {
          this._touchBirdsPressed = true;
        },
        onSprintToggle: (latched) => {
          this._touchSprintLatched = latched;
          // Spec 44 §2.4: [⚡ RUN] latch flip gets a UI tap tick.
          this.haptics.uiTap();
        },
        onInteractPress: () => {
          this._touchInteractPressed = true;
        },
        onUiToggle: () => {
          this._touchUiPressed = true;
        },
        onContactChange: (active) => {
          this._touchContact = active;
        },
      },
    );
    this.touchControls = controls;
    // Spec 45 §2.2.5: the overlay supersedes the legacy HUD touch clusters —
    // suppress duplicates and tag the body for Phase 2 CSS rules
    // (`body.has-touch-controls .hunter-touch-cluster { display: none; }`).
    this.hud.setTouchClusterHidden(true);
    if (typeof document !== 'undefined' && document.body && document.body.classList) {
      document.body.classList.add('has-touch-controls');
    }
    return controls;
  }

  // ==========================================================================
  // MOBILE UX: DPR CLAMP, AUDIO/FULLSCREEN GATE, PORTRAIT HINT (Spec 44 §2.3)
  // ==========================================================================

  /** True when the current viewport should receive mobile treatment (§2.3). */
  private isMobileViewport(): boolean {
    const search =
      typeof location !== 'undefined' && typeof location.search === 'string'
        ? location.search
        : undefined;
    return isTouchDevice() || touchModeRequested(search);
  }

  /**
   * Spec 44 §2.3.1: clamp the engine backbuffer to `1 / min(DPR, 1.5)` on
   * touch devices so 3x phones raster ~2.4 MP instead of ~10 MP per frame.
   * Headless-safe: `NullEngine` accepts scaling calls, the `window` read is
   * feature-guarded, and smoke suites may pass explicit `dprOverride` /
   * `mobileOverride` values. Returns the applied scaling level.
   */
  public applyDprClamp(dprOverride?: number, mobileOverride?: boolean): number {
    const mobile = mobileOverride ?? this.isMobileViewport();
    const dpr =
      dprOverride ??
      (typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio)
        ? window.devicePixelRatio
        : 1);
    const level = hardwareScalingLevel(dpr, mobile);
    this.engine.setHardwareScalingLevel(level);
    return level;
  }

  /**
   * Spec 44 §2.3.3: mount the non-intrusive `#frontier-audio-unlock` tap pill
   * (browser-only, idempotent). First tap resumes the `HunterAudioSystem`
   * Web Audio context, best-effort `requestFullscreen()` on the document
   * element, and hides the pill. Returns the element (tests) or null.
   */
  public mountAudioUnlockPill(): HTMLElement | null {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
      return null;
    }
    if (this.audioUnlockEl) return this.audioUnlockEl;
    const pill = document.createElement('div');
    pill.id = 'frontier-audio-unlock';
    pill.className = 'hunter-audio-unlock-pill';
    pill.textContent = '\u{1F50A} Tap to Enable Audio & Fullscreen';
    pill.setAttribute('role', 'button');
    pill.setAttribute('aria-label', 'Enable audio and fullscreen');

    const onDown = (e: Event): void => {
      e.preventDefault();
      e.stopPropagation();
      this.unlockAudioAndFullscreen();
    };
    pill.addEventListener('pointerdown', onDown, { passive: false });
    document.body.appendChild(pill);
    this.audioUnlockEl = pill;
    this._detachAudioUnlock = () => {
      pill.removeEventListener('pointerdown', onDown);
      if (pill.parentNode) pill.parentNode.removeChild(pill);
    };
    return pill;
  }

  /**
   * Audio + Fullscreen unlock action bound to the pill's first tap:
   * resumes the Web Audio context, requests fullscreen (silently caught —
   * Android Chrome requires the gesture, desktop/unsupported hosts reject),
   * and hides the pill. Also callable programmatically by smoke suites.
   */
  public unlockAudioAndFullscreen(): void {
    this.haptics.uiTap();
    void this.audio.unlock();
    try {
      if (typeof document !== 'undefined') {
        const root = document.documentElement;
        if (
          root &&
          typeof root.requestFullscreen === 'function' &&
          document.fullscreenElement !== root
        ) {
          const req = root.requestFullscreen();
          if (req && typeof req.catch === 'function') req.catch(() => undefined);
        }
      }
    } catch {
      // Fullscreen unsupported/denied — the game stays fully playable.
    }
    this.audioUnlockEl?.classList.add('is-hidden');
  }

  /**
   * Spec 44 §2.3.2: mount the `.hunter-portrait-hint` banner
   * ("Rotate device to landscape for best play") on real touch devices.
   * Visibility is driven by {@link updatePortraitHint} on actual viewport
   * dimensions (re-run on every `resize`). Idempotent; returns the element
   * or null on non-touch / headless hosts.
   */
  public mountPortraitHint(): HTMLElement | null {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
      return null;
    }
    if (!isTouchDevice()) return null;
    if (this.portraitHintEl) return this.portraitHintEl;
    const el = document.createElement('div');
    el.className = 'hunter-portrait-hint';
    el.textContent = 'Rotate device to landscape for best play';
    el.setAttribute('aria-hidden', 'true');
    document.body.appendChild(el);
    this.portraitHintEl = el;
    this.updatePortraitHint();
    return el;
  }

  /**
   * Show the portrait hint while `innerHeight > innerWidth` (touch devices),
   * hide otherwise. Explicit dimensions are injectable for headless tests.
   * Returns whether the hint is currently in portrait state.
   */
  public updatePortraitHint(innerHeight?: number, innerWidth?: number): boolean {
    const el = this.portraitHintEl;
    if (!el) return false;
    const h =
      innerHeight ??
      (typeof window !== 'undefined' && Number.isFinite(window.innerHeight)
        ? window.innerHeight
        : 0);
    const w =
      innerWidth ??
      (typeof window !== 'undefined' && Number.isFinite(window.innerWidth)
        ? window.innerWidth
        : 0);
    const portrait = h > w;
    if (portrait) el.classList.add('is-visible');
    else el.classList.remove('is-visible');
    return portrait;
  }

  // ==========================================================================
  // CHASE CAMERA & LANDMARK DISCOVERY (Spec 41 §3 Phase 2)
  // ==========================================================================

  /**
   * Apply a raw mouse look delta (pixels) to the camera orbit: dragging
   * right orbits the camera around Hunter to the left (yaw decreases) and
   * dragging up raises the camera (pitch increases, clamped to
   * `[-0.6, 1.1]` rad). Headless-testable — no DOM required.
   */
  public applyLookDelta(dxPx: number, dyPx: number): void {
    const dx = Number.isFinite(dxPx) ? dxPx : 0;
    const dy = Number.isFinite(dyPx) ? dyPx : 0;
    this.cameraYaw -= dx * CAMERA_LOOK_SENSITIVITY;
    this.cameraPitch = clampCameraPitch(this.cameraPitch - dy * CAMERA_LOOK_SENSITIVITY);
  }

  /**
   * Advance to the next chase-camera preset (chase → wide → close → chase),
   * resetting the orbit pitch to the preset's base offset. Bound to `[V]`
   * and the HUD `[🎥 VIEW]` button. Returns the newly-active preset name.
   */
  public cycleCameraPreset(): CameraPresetName {
    this.haptics.uiTap();
    this.cameraPreset = nextCameraPreset(this.cameraPreset);
    this.cameraPitch = CAMERA_PRESETS[this.cameraPreset].pitchRad;
    return this.cameraPreset;
  }

  /**
   * Toggle HUD panel visibility ([U] key, touch cluster [👁️ UI]). Touch
   * controls stay active regardless of HUD visibility (Spec 44 §2.2).
   */
  public toggleHud(): void {
    this.haptics.uiTap();
    this.hud.toggleVisibility();
  }

  /** Number of landmarks discovered so far (`X` in the `X/5` tracker). */
  public get discoveredCount(): number {
    return this.visitedLandmarks.size;
  }

  /** Active discovery banner text, or null when no banner is showing. */
  public get discoveryBannerText(): string | null {
    return this._discoveryBannerTimer > 0 ? this._discoveryBannerText : null;
  }

  /**
   * Mark a landmark discovered: records the visit, fires the audio chime,
   * and raises the `DISCOVERED: <NAME>` HUD banner. Idempotent per id.
   */
  public discoverLandmark(landmark: LandmarkProximityLike): boolean {
    if (this.visitedLandmarks.has(landmark.id)) return false;
    this.visitedLandmarks.add(landmark.id);
    this._discoveryBannerText = `DISCOVERED: ${landmark.name.toUpperCase()} (${this.visitedLandmarks.size}/${DUSTPORT_LANDMARKS.length})`;
    this._discoveryBannerTimer = DISCOVERY_BANNER_DURATION_S;
    this.audio.playDiscoveryChime();
    return true;
  }

  /**
   * Per-tick landmark proximity sweep against `DUSTPORT_LANDMARKS`.
   * Returns the landmark newly discovered this tick, if any.
   */
  public tickLandmarkDiscovery(): LandmarkProximityLike | null {
    const found = findUndiscoveredLandmarkAt(
      this.hunter,
      DUSTPORT_LANDMARKS,
      this.visitedLandmarks,
    );
    if (found === null) return null;
    this.discoverLandmark(found);
    return found;
  }

  /**
   * Spring-damped chase camera: exponentially eases the camera position and
   * look target toward `computeChaseCameraPose`, clamped above the terrain.
   */
  private updateChaseCamera(dt: number): void {
    const preset = CAMERA_PRESETS[this.cameraPreset];
    const pose = computeChaseCameraPose(
      this.hunter,
      this.cameraYaw,
      this.cameraPitch,
      preset,
    );

    const groundZ =
      this.surfaceQuery(pose.position.x, pose.position.y, 120).floorZ +
      CAMERA_GROUND_CLEARANCE_M;
    const desiredZ = Math.max(pose.position.z, groundZ);

    if (!this._camInitialized) {
      this._camSmooth.set(pose.position.x, pose.position.y, desiredZ);
      this._camTargetSmooth.set(
        pose.target.x,
        pose.target.y,
        pose.target.z,
      );
      this._camInitialized = true;
    } else {
      const a = springEase(CAMERA_FOLLOW_LAMBDA, dt);
      const at = springEase(CAMERA_TARGET_LAMBDA, dt);
      this._camSmooth.x += (pose.position.x - this._camSmooth.x) * a;
      this._camSmooth.y += (pose.position.y - this._camSmooth.y) * a;
      this._camSmooth.z += (desiredZ - this._camSmooth.z) * a;
      this._camTargetSmooth.x += (pose.target.x - this._camTargetSmooth.x) * at;
      this._camTargetSmooth.y += (pose.target.y - this._camTargetSmooth.y) * at;
      this._camTargetSmooth.z += (pose.target.z - this._camTargetSmooth.z) * at;
    }

    // Physics (x, y, z-up) → Babylon (x, z-up-as-Y, y): camera position.
    this.camera.position.set(
      this._camSmooth.x,
      this._camSmooth.z,
      this._camSmooth.y,
    );
    this._camBabylonTarget.set(
      this._camTargetSmooth.x,
      this._camTargetSmooth.z,
      this._camTargetSmooth.y,
    );
    this.camera.setTarget(this._camBabylonTarget);
  }

  // ==========================================================================
  // COMBAT ACTIONS
  // ==========================================================================

  /** Muzzle position derived from live physics state + facing heading. */
  public getMuzzlePosition(): { x: number; y: number; z: number } {
    const fx = Math.cos(this.hunter.heading);
    const fy = Math.sin(this.hunter.heading);
    return {
      x: this.hunter.x + fx * MUZZLE_FORWARD_OFFSET_M,
      y: this.hunter.y + fy * MUZZLE_FORWARD_OFFSET_M,
      z: this.hunter.z + MUZZLE_HEIGHT_M,
    };
  }

  /**
   * Fire the WB-15 blaster (LMB / F / RT / [🔥 FIRE]).
   * Returns the spawned bolt, or null when on cooldown or respawning.
   */
  public fire(): BlasterBolt | null {
    if (this.combat.isRespawning) return null;
    const dir = {
      x: Math.cos(this.hunter.heading),
      y: Math.sin(this.hunter.heading),
      z: 0,
    };
    const bolt = fireBlaster(
      this.combat,
      this.getMuzzlePosition(),
      dir,
      this.nextBoltId,
    );
    if (!bolt) return null;
    this.nextBoltId += 1;
    this.bolts.push(bolt);
    this.audio.playBlasterBolt();
    this.haptics.blasterFire();
    return bolt;
  }

  /**
   * Launch the Micro-Missile Salvo salvo (Q / LB / [✨ BIRDS]) — locks up to 4
   * nearest living targets within scan radius. Returns launched missiles
   * (empty when on cooldown or no targets).
   */
  public launchBirds(): MicroMissile[] {
    if (this.combat.isRespawning) return [];
    const launched = launchMicroMissileSalvo(
      this.combat,
      this.getMuzzlePosition(),
      this.enemyManager.getLivingEnemies(),
      this.nextBirdId,
    );
    if (launched.length === 0) return launched;
    this.nextBirdId += launched.length;
    this.missiles.push(...launched);
    this.audio.playMicroMissileSalvo();
    this.haptics.birdsSalvo();
    return launched;
  }

  /**
   * Interact (E / X / [🤝 INTERACT]): accept the Syndicate contract at Syndicate Hall
   * or claim the Forge reward when in `RETURN_TO_FORGE`. Routes quest events
   * into audio feedback and returns them to the caller.
   */
  public interact(): QuestEvent[] {
    // Spec 44 §2.4: [🤝 USE] press gets a UI tap tick.
    this.haptics.uiTap();
    const events = this.quest.tryInteract(this.hunter);
    return this.handleQuestEvents(events);
  }

  /** Route quest events to their Spec 42 audio voices. */
  public handleQuestEvents(events: readonly QuestEvent[]): QuestEvent[] {
    for (const ev of events) {
      if (ev.kind === 'enemy_defeated') this.audio.playTrooperDefeat();
      else if (ev.kind === 'reward') this.audio.playForgeAnvil();
    }
    return [...events];
  }

  // ==========================================================================
  // HUD / RETICLE
  // ==========================================================================

  /** Reticle state: white hitmarker flash wins over amber enemy hover. */
  public getReticleState(): HunterReticleState {
    if (this._hitmarkerTimer > 0) return 'hit';
    const hover = findReticleHoverTarget(
      this.hunter,
      this.hunter.heading,
      this.enemyManager.getLivingEnemies(),
    );
    return hover ? 'hover' : 'idle';
  }

  /** Push one HUD frame from live quest/combat/physics state. */
  public pushHudFrame(): void {
    const objective = this.quest.getObjective();
    const prompt = computeInteractPrompt(this.quest.state.stage, this.hunter);

    const data: HunterHUDData = {
      jetpackFuel: this.hunter.jetpackFuel,
      altitudeM: Math.max(0, this.hunter.z - groundAt(this.hunter.x, this.hunter.y)),
      isJetpacking: this.hunter.isJetpacking,
      visitedLandmarks: this.visitedLandmarks,
      landmarks: DUSTPORT_LANDMARKS,
      discoveryText: this.discoveryBannerText,
    };

    const combatData: HunterCombatHudData = {
      health: this.combat.health,
      maxHealth: HUNTER_MAX_HEALTH,
      titaniumShield: this.combat.titaniumShield,
      maxTitaniumShield: TITANIUM_SHIELD_MAX,
      birdsCooldownS: this.combat.birdsCooldownTimer,
      birdsCooldownTotalS: MICRO_MISSILE_SALVO_COOLDOWN_S,
      objectiveTitle: objective.title,
      waveStage: objective.stage,
      enemiesRemaining: objective.remainingEnemies,
      enemiesTotal: objective.totalEnemies,
      credits: this.quest.state.credits,
      titaniumIngots: this.quest.state.titaniumRank,
      reticle: this.getReticleState(),
      showInteractPrompt: prompt.show,
      interactText: prompt.text,
      isRespawning: this.combat.isRespawning,
      respawnSeconds: this.combat.respawnTimer,
    };

    this.hud.update(data, combatData);
  }

  // ==========================================================================
  // FRAME LOOP
  // ==========================================================================

  /**
   * Advance the whole simulation by `dt` seconds (headless-safe; smoke suites
   * drive this directly). Non-positive/NaN deltas are ignored.
   */
  public update(dt: number): void {
    if (!(dt > 0) || !Number.isFinite(dt)) return;
    const step = Math.min(dt, MAX_FRAME_DT_S);
    this.gameTime += step;

    // 1. Gamepad action edges (fire/birds/interact act immediately on press)
    //    + Spec 44 §2.2 touch-cluster action edges.
    const gp = this.pollGamepad();
    if (gp.fire) this.fire();
    if (gp.birds) this.launchBirds();
    if (gp.interact) this.interact();
    if (this._touchFirePressed) this.fire();
    if (this._touchBirdsPressed) this.launchBirds();
    if (this._touchInteractPressed) this.interact();
    if (this._touchUiPressed) this.toggleHud();
    this._touchFirePressed = false;
    this._touchBirdsPressed = false;
    this._touchInteractPressed = false;
    this._touchUiPressed = false;

    // 2. Unified input arbitration (Spec 41 §3 Phase 3): keyboard + gamepad
    //    analog sticks + mobile touch fold into one frame; movement stays
    //    camera-relative via `cameraYaw` (Shift sprint, Space/hold jetpack).
    const kbIntent: MovementIntent = {
      forward:
        (this._keys.has('KeyW') || this._keys.has('ArrowUp') ? 1 : 0) -
        (this._keys.has('KeyS') || this._keys.has('ArrowDown') ? 1 : 0),
      strafe:
        (this._keys.has('KeyD') || this._keys.has('ArrowRight') ? 1 : 0) -
        (this._keys.has('KeyA') || this._keys.has('ArrowLeft') ? 1 : 0),
      sprint: this._keys.has('ShiftLeft') || this._keys.has('ShiftRight'),
      jetpack: this._keys.has('Space'),
      lookDX: 0,
      lookDY: 0,
      lookYawRate: 0,
      lookPitchRate: 0,
      viewPressed: false,
    };
    const touchIntent: MovementIntent = {
      forward: this._touchMove.forward,
      strafe: this._touchMove.strafe,
      sprint: this._touchSprintLatched,
      jetpack: this._touchJet,
      lookDX: 0,
      lookDY: 0,
      lookYawRate: this._touchLookVelocity.yaw,
      lookPitchRate: this._touchLookVelocity.pitch,
      viewPressed: this._touchViewPressed,
    };
    const frame = this._arbiter.arbitrate(
      kbIntent,
      this._gamepadOverride ?? this.readNavigatorGamepad(),
      touchIntent,
      this._touchContact,
      step,
    );
    // Consume the one-shot [🎥 VIEW] tap edge (the look velocity is a
    // continuous hold state — zeroed by the controls on pointerUp).
    this._touchViewPressed = false;

    if (frame.lookDX !== 0 || frame.lookDY !== 0) {
      this.applyLookDelta(frame.lookDX, frame.lookDY);
    }
    // Spec 44 §2.1: integrate the floating right-stick angular velocity over
    // dt. Sign convention matches mouse drag-look: stick-right decreases yaw
    // (orbits around Hunter); the law's ω_pitch is already negated so a
    // positive rate raises the camera.
    if (frame.lookYawRate !== 0 || frame.lookPitchRate !== 0) {
      this.cameraYaw -= frame.lookYawRate * step;
      this.cameraPitch = clampCameraPitch(this.cameraPitch + frame.lookPitchRate * step);
    }
    if (frame.viewPressed) this.cycleCameraPreset();

    const input: HunterInputState = {
      forward: frame.forward,
      strafe: frame.strafe,
      sprint: frame.sprint,
      jetpack: frame.jetpack,
      cameraYaw: this.cameraYaw,
    };
    this.hunter = stepHunterPhysics(
      this.hunter,
      input,
      step,
      this.surfaceQuery,
      groundAt,
      null,
    );

    // Spec 44 §2.4: jetpack-ignition rumble strictly on the rising edge
    // (hold keeps vibrating only the initial [15, 30, 20] pattern).
    if (this.hunter.isJetpacking && !this._wasJetpacking) {
      this.haptics.jetpackIgnite();
    }
    this._wasJetpacking = this.hunter.isJetpacking;

    // 3. Combat timers + kid-friendly respawn state machine.
    updateHunterCombat(this.combat, step, this.gameTime);
    const respawn = updateHunterRespawn(this.combat, step);
    if (respawn.respawned) {
      const rp = this.combat.respawnPosition;
      this.hunter = {
        ...this.hunter,
        x: rp.x,
        y: rp.y,
        z: rp.z,
        vx: 0,
        vy: 0,
        vz: 0,
        isJetpacking: false,
      };
      this.bolts = [];
      this.missiles = [];
      this.quest.resetCurrentWave();
    }

    // 4. Enemy AI + enemy bolts (Titanium deflection audio on absorbed hits).
    if (!this.combat.isRespawning) {
      const enemyStep = this.enemyManager.update(
        step,
        this.hunter,
        this.combat,
        this.gameTime,
      );
      for (const impact of enemyStep.impacts) {
        if (impact.kind === 'hunter' && impact.damageResult?.deflected) {
          this.audio.playTitaniumDeflect();
        } else if (impact.kind === 'hunter') {
          // Spec 44 §2.4: taking an undeflected hit → heavy thump.
          this.haptics.hitImpact();
        }
      }

      // 5. Player bolts & Micro-Missile Salvo vs world + enemies (hitmarkers).
      const targets = this.enemyManager.getLivingEnemies();

      const boltStep = stepBlasterBolts(this.bolts, step, this.colliders, targets);
      this.bolts = boltStep.bolts;
      for (const impact of boltStep.impacts) {
        if (impact.kind === 'enemy') {
          this._hitmarkerTimer = HITMARKER_DURATION_S;
          // Spec 44 §2.4: landed shot → 40 ms thump (throttled ≥200 ms).
          this.haptics.hitImpact();
        }
      }

      const missileStep = stepMicroMissileProjectiles(
        this.missiles,
        step,
        this.colliders,
        targets,
      );
      this.missiles = missileStep.missiles;
      for (const impact of missileStep.impacts) {
        if (impact.kind === 'enemy') {
          this._hitmarkerTimer = HITMARKER_DURATION_S;
          this.haptics.hitImpact();
        }
      }
    }

    // 6. Quest state machine (waves, drops, pickups, walk-in triggers).
    const questEvents = this.quest.update(
      step,
      this.hunter,
      this.combat,
      this.hunter,
    );
    this.lastFrameQuestEvents = questEvents;
    if (questEvents.length > 0) this.handleQuestEvents(questEvents);

    // 7. Landmark discovery sweep + discovery-banner decay (Spec 41 Phase 2).
    this.tickLandmarkDiscovery();
    if (this._discoveryBannerTimer > 0) {
      this._discoveryBannerTimer = Math.max(0, this._discoveryBannerTimer - step);
    }

    // 8. Avatar sync + spring chase camera + HUD push.
    this.syncAvatar(step);
    if (this._hitmarkerTimer > 0) {
      this._hitmarkerTimer = Math.max(0, this._hitmarkerTimer - step);
    }
    this.pushHudFrame();
  }

  /** Mirror physics state onto the avatar rig (physics z-up → Babylon Y-up). */
  private syncAvatar(dt: number): void {
    // Coordinate mapping: HunterPhysics (x,y,z) with z vertical -> Babylon (x,z,y).
    this.avatar.root.position.set(this.hunter.x, this.hunter.z, this.hunter.y);
    this.avatar.root.rotation.y = this.hunter.heading;
    this.avatar.update(this.hunter, dt);

    // Third-person spring-damped chase camera (Spec 41 Phase 2).
    this.updateChaseCamera(dt);
  }

  /** Frame delta helper for avatar animation (engine clock when running). */
  private peekFrameDt(): number {
    const ms = this.engine.getDeltaTime();
    return Number.isFinite(ms) && ms > 0 ? Math.min(ms / 1000, MAX_FRAME_DT_S) : 1 / 60;
  }

  /**
   * Start the render loop (simulation + render each frame).
   */
  run(): void {
    this.engine.runRenderLoop(() => {
      this.update(this.engine.getDeltaTime() / 1000);
      this.scene.render();
    });
  }

  /**
   * Resize the engine backbuffer to its canvas (window-resize hook). The
   * Spec 44 §2.3.1 DPR clamp is re-applied because `engine.resize()` resets
   * hardware scaling to 1, and the portrait hint re-evaluated because the
   * orientation may have flipped.
   */
  resize(): void {
    this.engine.resize();
    this.applyDprClamp();
    this.updatePortraitHint();
  }

  /** Tear down input listeners, meshes, audio, and the scene. */
  public dispose(): void {
    if (this._detachInput) {
      this._detachInput();
      this._detachInput = null;
    }
    if (this._detachAudioUnlock) {
      this._detachAudioUnlock();
      this._detachAudioUnlock = null;
    }
    this.audioUnlockEl = null;
    if (this.portraitHintEl) {
      if (this.portraitHintEl.parentNode) {
        this.portraitHintEl.parentNode.removeChild(this.portraitHintEl);
      }
      this.portraitHintEl = null;
    }
    if (this.touchControls) {
      this.touchControls.dispose();
      this.touchControls = null;
      // Spec 45 §2.2.5: undo the overlay's legacy-cluster suppression tag.
      if (typeof document !== 'undefined' && document.body && document.body.classList) {
        document.body.classList.remove('has-touch-controls');
      }
      this.hud.setTouchClusterHidden(false);
    }
    this.quest.dispose();
    this.enemyManager.clear();
    this.avatar.dispose();
    this.hud.dispose();
    this.audio.dispose();
    this.world.dispose();
    this.scene.dispose();
  }
}
