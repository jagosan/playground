/**
 * Mandalorian: Nevarro Frontier — Main Application & Combat Wiring
 * (Spec 41 Phase 1 bootstrap, extended by Spec 42 Phase 4 / TASK-PLAY-089d).
 *
 * `MandoApp` owns the Babylon scene and wires the complete Spec 42 combat
 * stack into one frame loop:
 *
 *   Controls  → LMB / F / Gamepad RT / Touch [🔥 FIRE]     → fireBlaster()
 *               Q    / Gamepad LB / Touch [✨ BIRDS]        → launchWhistlingBirds()
 *               E    / Gamepad X  / Touch [🤝 INTERACT]     → quest.tryInteract()
 *   HUD       → center reticle (amber hover / white hitmarker),
 *               bottom-left Beskar+HP bars & birds charge, top-right bounty
 *               wave tracker, enemy counter, credits/ingots.
 *   Audio     → procedural MandoAudioSystem voices on every combat event.
 *
 * Strict invariants:
 * - The world construction path is 100% procedural (NullEngine-safe): the app
 *   can be constructed headless with `new MandoApp(new NullEngine(), null)`
 *   and driven frame-by-frame via `update(dt)` in smoke suites. Every
 *   window/document/navigator touch is feature-guarded.
 * - TypeScript strict compliance (verbatimModuleSyntax, import type,
 *   noUncheckedIndexedAccess).
 */

import { Scene } from '@babylonjs/core/scene';
import type { Engine } from '@babylonjs/core/Engines/engine';
import { FreeCamera } from '@babylonjs/core/Cameras/freeCamera.js';
import { Vector3 } from '@babylonjs/core/Maths/math.vector.js';

import { NevarroWorldScene, groundAt } from '../world/NevarroWorldScene.ts';
import {
  createNevarroTown,
  createTownSurfaceQuery,
  getTownColliders,
} from '../NevarroTown.ts';
import type { NevarroTown } from '../NevarroTown.ts';
import type { MandoStructureCollider, SurfaceQueryFn } from '../MandoPhysics.ts';
import { createInitialMandoState, stepMandoPhysics } from '../MandoPhysics.ts';
import type { MandoInputState, MandoPhysicsState } from '../MandoPhysics.ts';
import {
  BESKAR_SHIELD_MAX,
  MANDO_MAX_HEALTH,
  WHISTLING_BIRDS_COOLDOWN_S,
  createInitialMandoCombatState,
  fireBlaster,
  launchWhistlingBirds,
  stepBlasterBolts,
  stepWhistlingBirdMissiles,
  updateMandoCombat,
  updateMandoRespawn,
} from '../combat/BlasterCombat.ts';
import type {
  BlasterBolt,
  MandoCombatState,
  MandoTarget,
  WhistlingBirdMissile,
} from '../combat/BlasterCombat.ts';
import { NevarroEnemyManager } from '../combat/NevarroEnemies.ts';
import {
  NevarroShootoutQuest,
  isNearForgeTrigger,
  isNearGuildHallTrigger,
} from '../quests/NevarroShootoutQuest.ts';
import type { QuestEvent } from '../quests/NevarroShootoutQuest.ts';
import { MandalorianAvatar } from '../entities/MandalorianAvatar.ts';
import { MandoHUD } from '../ui/MandoHUD.ts';
import type {
  MandoCombatHudData,
  MandoHUDData,
  MandoReticleState,
} from '../ui/MandoHUD.ts';
import { MandoAudioSystem } from '../audio/MandoAudioSystem.ts';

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
export const GAMEPAD_TRIGGER_THRESHOLD = 0.72;
/** How long the reticle holds the white hitmarker flash after an enemy hit. */
export const HITMARKER_DURATION_S = 0.15;
/** Extra angular slack (radians) on the reticle hover cone test. */
export const RETICLE_HOVER_ANGLE_MARGIN_RAD = 0.02;
/** Muzzle offset ahead of Mando's feet along facing (meters). */
export const MUZZLE_FORWARD_OFFSET_M = 0.6;
/** Chase camera distance behind Mando (meters). */
export const CHASE_DISTANCE_M = 9;
/** Chase camera height above Mando (meters). */
export const CHASE_HEIGHT_M = 5;
/**
 * Muzzle height above feet (meters). Held near the enemy hit-sphere plane:
 * `stepBlasterBolts` tests the swept segment against enemy hit spheres
 * centered on each enemy's foot-plane z with a 0.65 m radius, so a chest- or
 * head-height bolt plane leaves < 0.1 m of vertical capture margin and shots
 * pass over strafing troopers. 0.2 m maximizes the hit window (~0.62 m of
 * horizontal drift tolerance) while staying visually a shoulder-arm shot.
 */
export const MUZZLE_HEIGHT_M = 0.2;

/** Minimal structural shape of a `Gamepad.buttons[i]` entry. */
export interface GamepadButtonSource {
  pressed?: boolean;
  value?: number;
}

/** Minimal structural shape of a `Gamepad` (injectable for headless tests). */
export interface GamepadSourceLike {
  buttons: ReadonlyArray<GamepadButtonSource | null>;
}

/** Edge-triggered gamepad action frame. */
export interface GamepadEdges {
  fire: boolean;
  birds: boolean;
  interact: boolean;
}

// ============================================================================
// PURE CONTROL HELPERS (headless-testable)
// ============================================================================

/** True when the gamepad button at `index` is pressed / trigger past threshold. */
export function gamepadButtonPressed(
  source: GamepadSourceLike,
  index: number,
): boolean {
  const btn = source.buttons[index];
  if (!btn) return false;
  return btn.pressed === true || (btn.value ?? 0) >= GAMEPAD_TRIGGER_THRESHOLD;
}

/**
 * Reticle hover test: returns the nearest living target whose hit sphere
 * subtends the center-facing cone (heading in the physics x/y plane).
 */
export function findReticleHoverTarget(
  pos: { x: number; y: number },
  heading: number,
  targets: readonly MandoTarget[],
  angleMargin: number = RETICLE_HOVER_ANGLE_MARGIN_RAD,
): MandoTarget | null {
  const dirX = Math.cos(heading);
  const dirY = Math.sin(heading);

  let best: MandoTarget | null = null;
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
 * (Spec 42: accept Guild contract / claim Forge reward).
 */
export function computeInteractPrompt(
  stage: string,
  pos: { x: number; y: number },
): { show: boolean; text: string } {
  const nearGuild = isNearGuildHallTrigger(pos);
  const nearForge = isNearForgeTrigger(pos);

  if (stage === 'CONTRACT_AVAILABLE' && nearGuild) {
    return { show: true, text: '[E] Accept Guild Contract' };
  }
  if (stage === 'RETURN_TO_FORGE' && nearForge) {
    return { show: true, text: '[E] Claim Beskar Reward at the Forge' };
  }
  if (stage === 'COMPLETED' && nearGuild) {
    return { show: true, text: '[E] New Bounty Hunt' };
  }
  return { show: false, text: '[E] Interact' };
}

// ============================================================================
// APPLICATION
// ============================================================================

const EMPTY_LANDMARKS: readonly { id: string; name: string }[] = [];
const EMPTY_SET: Readonly<Set<string>> = new Set<string>();

/**
 * Mandalorian application shell. Owns the Babylon scene, the procedural
 * Nevarro world, the Spec 42 combat/quest stack, HUD, audio, and input.
 */
export class MandoApp {
  /** The Babylon engine driving this client. */
  public readonly engine: Engine;
  /** The active Babylon scene. */
  public readonly scene: Scene;
  /** The procedural Nevarro world (terrain + town + atmosphere). */
  public readonly world: NevarroWorldScene;
  /** Pure town geometry/collider model used for combat occlusion. */
  public readonly town: NevarroTown;
  public readonly colliders: readonly MandoStructureCollider[];
  public readonly surfaceQuery: SurfaceQueryFn;

  /** Chase camera tracking Mando (left-click stays on Fire, no pointer lock). */
  public readonly camera: FreeCamera;
  /** Procedural Beskar avatar rig bound to the physics state. */
  public readonly avatar: MandalorianAvatar;
  /** Enemy roster manager (Phase 2) driving the quest spawner role. */
  public readonly enemyManager: NevarroEnemyManager;
  /** Multi-stage shootout quest (Phase 3). */
  public readonly quest: NevarroShootoutQuest;
  /** Beskar combat HUD (Phase 4). */
  public readonly hud: MandoHUD;
  /** Procedural combat audio synth (Phase 4). */
  public readonly audio: MandoAudioSystem;

  /** Live Mando physics state (x/y horizontal, z up). */
  public mando: MandoPhysicsState;
  /** Live Mando combat state (HP/Beskar/cooldowns/respawn). */
  public readonly combat: MandoCombatState;

  /** Player blaster bolts in flight. */
  public bolts: BlasterBolt[] = [];
  /** Whistling Bird missiles in flight. */
  public missiles: WhistlingBirdMissile[] = [];
  /** Accumulated game time in seconds (drives regen/regen timers). */
  public gameTime = 0;
  public nextBoltId = 1;
  public nextBirdId = 1;

  /** Most recent frame's quest events (diagnostics/tests). */
  public lastFrameQuestEvents: QuestEvent[] = [];

  private _hitmarkerTimer = 0;
  private readonly _camTarget = new Vector3(0, 0, 0);
  private readonly _keys = new Set<string>();
  private _gamepadPrev: GamepadEdges = { fire: false, birds: false, interact: false };
  private _gamepadOverride: GamepadSourceLike | null = null;
  private _detachInput: (() => void) | null = null;

  /**
   * Create the application. Headless-safe: pass `null` (or omit) the canvas
   * for NullEngine smoke suites — DOM input/HUD mounting is then skipped.
   * @param engine Babylon engine (WebGL2 in browser, NullEngine in tests).
   * @param canvas The render canvas for mouse input (optional headless).
   * @param hudContainer HUD mount element; defaults to `#mando-hud` in-browser.
   */
  constructor(
    engine: Engine,
    canvas?: HTMLCanvasElement | null,
    hudContainer?: HTMLElement | null,
  ) {
    this.engine = engine;
    this.scene = new Scene(engine);
    this.world = new NevarroWorldScene(this.scene);

    this.town = createNevarroTown();
    this.colliders = getTownColliders(this.town);
    this.surfaceQuery = createTownSurfaceQuery(this.town);

    // Spawn just outside the Guild Hall contract trigger at (-26, 16).
    this.mando = createInitialMandoState({ x: -14, y: 14, z: 0 });
    this.mando.z = this.surfaceQuery(this.mando.x, this.mando.y, 10).floorZ;
    this.combat = createInitialMandoCombatState({
      respawnPosition: { x: -14, y: 14, z: this.mando.z },
    });

    this.camera = new FreeCamera(
      'mando-chase-cam',
      new Vector3(this.mando.x, this.mando.z + CHASE_HEIGHT_M, this.mando.y - 1),
      this.scene,
    );
    this.camera.minZ = 0.1;
    this.camera.maxZ = 600;
    this.scene.activeCamera = this.camera;

    this.avatar = new MandalorianAvatar(this.scene);
    this.enemyManager = new NevarroEnemyManager({
      scene: this.scene,
      colliders: this.colliders,
      surfaceQuery: this.surfaceQuery,
    });
    this.quest = new NevarroShootoutQuest(this.enemyManager, { scene: this.scene });

    const container =
      hudContainer !== undefined
        ? hudContainer
        : canvas && typeof document !== 'undefined'
          ? document.getElementById('mando-hud')
          : null;
    this.hud = new MandoHUD(container, {
      onFire: () => {
        this.fire();
      },
      onBirds: () => {
        this.launchBirds();
      },
      onInteract: () => {
        this.interact();
      },
      onViewToggle: () => {
        this.hud.toggleVisibility();
      },
    });

    this.audio = new MandoAudioSystem();

    if (canvas) {
      this.attachInputHandlers(canvas);
    }
    this.syncAvatar();
    this.pushHudFrame();
  }

  // ==========================================================================
  // INPUT WIRING
  // ==========================================================================

  /** Attach keyboard + mouse listeners. Idempotent; browser-only. */
  public attachInputHandlers(canvas: HTMLCanvasElement): void {
    if (typeof window === 'undefined' || this._detachInput !== null) return;

    const onKeyDown = (e: KeyboardEvent): void => {
      this.handleKey(e.code, true);
    };
    const onKeyUp = (e: KeyboardEvent): void => {
      this.handleKey(e.code, false);
    };
    const onMouseDown = (e: MouseEvent): void => {
      if (e.button === 0) this.fire();
    };
    const onContextMenu = (e: Event): void => {
      e.preventDefault();
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    canvas.addEventListener('mousedown', onMouseDown);
    canvas.addEventListener('contextmenu', onContextMenu);

    this._detachInput = () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      canvas.removeEventListener('mousedown', onMouseDown);
      canvas.removeEventListener('contextmenu', onContextMenu);
    };
  }

  /**
   * Map a keyboard code to a combat action (edge on keydown):
   * F fire, Q birds, E interact, V toggle HUD. WASD/Space feed movement.
   */
  public handleKey(code: string, down: boolean): void {
    if (down) {
      if (this._keys.has(code)) return; // suppress OS auto-repeat
      this._keys.add(code);
      if (code === 'KeyF') this.fire();
      else if (code === 'KeyQ') this.launchBirds();
      else if (code === 'KeyE') this.interact();
      else if (code === 'KeyV') this.hud.toggleVisibility();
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
  // COMBAT ACTIONS
  // ==========================================================================

  /** Muzzle position derived from live physics state + facing heading. */
  public getMuzzlePosition(): { x: number; y: number; z: number } {
    const fx = Math.cos(this.mando.heading);
    const fy = Math.sin(this.mando.heading);
    return {
      x: this.mando.x + fx * MUZZLE_FORWARD_OFFSET_M,
      y: this.mando.y + fy * MUZZLE_FORWARD_OFFSET_M,
      z: this.mando.z + MUZZLE_HEIGHT_M,
    };
  }

  /**
   * Fire the WB-15 blaster (LMB / F / RT / [🔥 FIRE]).
   * Returns the spawned bolt, or null when on cooldown or respawning.
   */
  public fire(): BlasterBolt | null {
    if (this.combat.isRespawning) return null;
    const dir = {
      x: Math.cos(this.mando.heading),
      y: Math.sin(this.mando.heading),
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
    return bolt;
  }

  /**
   * Launch the Whistling Birds salvo (Q / LB / [✨ BIRDS]) — locks up to 4
   * nearest living targets within scan radius. Returns launched missiles
   * (empty when on cooldown or no targets).
   */
  public launchBirds(): WhistlingBirdMissile[] {
    if (this.combat.isRespawning) return [];
    const launched = launchWhistlingBirds(
      this.combat,
      this.getMuzzlePosition(),
      this.enemyManager.getLivingEnemies(),
      this.nextBirdId,
    );
    if (launched.length === 0) return launched;
    this.nextBirdId += launched.length;
    this.missiles.push(...launched);
    this.audio.playWhistlingBirds();
    return launched;
  }

  /**
   * Interact (E / X / [🤝 INTERACT]): accept the Guild contract at Guild Hall
   * or claim the Forge reward when in `RETURN_TO_FORGE`. Routes quest events
   * into audio feedback and returns them to the caller.
   */
  public interact(): QuestEvent[] {
    const events = this.quest.tryInteract(this.mando);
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
  public getReticleState(): MandoReticleState {
    if (this._hitmarkerTimer > 0) return 'hit';
    const hover = findReticleHoverTarget(
      this.mando,
      this.mando.heading,
      this.enemyManager.getLivingEnemies(),
    );
    return hover ? 'hover' : 'idle';
  }

  /** Push one HUD frame from live quest/combat/physics state. */
  public pushHudFrame(): void {
    const objective = this.quest.getObjective();
    const prompt = computeInteractPrompt(this.quest.state.stage, this.mando);

    const data: MandoHUDData = {
      jetpackFuel: this.mando.jetpackFuel,
      altitudeM: Math.max(0, this.mando.z - groundAt(this.mando.x, this.mando.y)),
      isJetpacking: this.mando.isJetpacking,
      visitedLandmarks: EMPTY_SET,
      landmarks: EMPTY_LANDMARKS,
    };

    const combatData: MandoCombatHudData = {
      health: this.combat.health,
      maxHealth: MANDO_MAX_HEALTH,
      beskarShield: this.combat.beskarShield,
      maxBeskarShield: BESKAR_SHIELD_MAX,
      birdsCooldownS: this.combat.birdsCooldownTimer,
      birdsCooldownTotalS: WHISTLING_BIRDS_COOLDOWN_S,
      objectiveTitle: objective.title,
      waveStage: objective.stage,
      enemiesRemaining: objective.remainingEnemies,
      enemiesTotal: objective.totalEnemies,
      credits: this.quest.state.credits,
      beskarIngots: this.quest.state.beskarRank,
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
    const step = Math.min(dt, 0.1);
    this.gameTime += step;

    // 1. Gamepad edges (keyboard/mouse/touch act directly via handlers).
    const gp = this.pollGamepad();
    if (gp.fire) this.fire();
    if (gp.birds) this.launchBirds();
    if (gp.interact) this.interact();

    // 2. Movement physics (WASD world-relative, Shift sprint, Space jetpack).
    const input: MandoInputState = {
      forward:
        (this._keys.has('KeyW') || this._keys.has('ArrowUp') ? 1 : 0) -
        (this._keys.has('KeyS') || this._keys.has('ArrowDown') ? 1 : 0),
      strafe:
        (this._keys.has('KeyD') || this._keys.has('ArrowRight') ? 1 : 0) -
        (this._keys.has('KeyA') || this._keys.has('ArrowLeft') ? 1 : 0),
      sprint: this._keys.has('ShiftLeft') || this._keys.has('ShiftRight'),
      jetpack: this._keys.has('Space'),
      cameraYaw: 0,
    };
    this.mando = stepMandoPhysics(
      this.mando,
      input,
      step,
      this.surfaceQuery,
      groundAt,
      null,
    );

    // 3. Combat timers + kid-friendly respawn state machine.
    updateMandoCombat(this.combat, step, this.gameTime);
    const respawn = updateMandoRespawn(this.combat, step);
    if (respawn.respawned) {
      const rp = this.combat.respawnPosition;
      this.mando = {
        ...this.mando,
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

    // 4. Enemy AI + enemy bolts (Beskar deflection audio on absorbed hits).
    if (!this.combat.isRespawning) {
      const enemyStep = this.enemyManager.update(
        step,
        this.mando,
        this.combat,
        this.gameTime,
      );
      for (const impact of enemyStep.impacts) {
        if (impact.kind === 'mando' && impact.damageResult?.deflected) {
          this.audio.playBeskarDeflect();
        }
      }

      // 5. Player bolts & Whistling Birds vs world + enemies (hitmarkers).
      const targets = this.enemyManager.getLivingEnemies();

      const boltStep = stepBlasterBolts(this.bolts, step, this.colliders, targets);
      this.bolts = boltStep.bolts;
      for (const impact of boltStep.impacts) {
        if (impact.kind === 'enemy') this._hitmarkerTimer = HITMARKER_DURATION_S;
      }

      const missileStep = stepWhistlingBirdMissiles(
        this.missiles,
        step,
        this.colliders,
        targets,
      );
      this.missiles = missileStep.missiles;
      for (const impact of missileStep.impacts) {
        if (impact.kind === 'enemy') this._hitmarkerTimer = HITMARKER_DURATION_S;
      }
    }

    // 6. Quest state machine (waves, drops, pickups, walk-in triggers).
    const questEvents = this.quest.update(
      step,
      this.mando,
      this.combat,
      this.mando,
    );
    this.lastFrameQuestEvents = questEvents;
    if (questEvents.length > 0) this.handleQuestEvents(questEvents);

    // 7. Avatar sync + HUD push.
    this.syncAvatar();
    if (this._hitmarkerTimer > 0) {
      this._hitmarkerTimer = Math.max(0, this._hitmarkerTimer - step);
    }
    this.pushHudFrame();
  }

  /** Mirror physics state onto the avatar rig (physics z-up → Babylon Y-up). */
  private syncAvatar(): void {
    // Coordinate mapping: MandoPhysics (x,y,z) with z vertical -> Babylon (x,z,y).
    this.avatar.root.position.set(this.mando.x, this.mando.z, this.mando.y);
    this.avatar.root.rotation.y = this.mando.heading;
    this.avatar.update(this.mando, this.peekFrameDt());

    // Chase camera: trails Mando along facing, slightly elevated.
    const ch = Math.cos(this.mando.heading);
    const sh = Math.sin(this.mando.heading);
    this.camera.position.set(
      this.mando.x - CHASE_DISTANCE_M * ch,
      this.mando.z + CHASE_HEIGHT_M,
      this.mando.y - CHASE_DISTANCE_M * sh,
    );
    this._camTarget.set(this.mando.x, this.mando.z + 1.0, this.mando.y);
    this.camera.setTarget(this._camTarget);
  }

  /** Frame delta helper for avatar animation (engine clock when running). */
  private peekFrameDt(): number {
    const ms = this.engine.getDeltaTime();
    return Number.isFinite(ms) && ms > 0 ? Math.min(ms / 1000, 0.1) : 1 / 60;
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
   * Resize the engine backbuffer to its canvas (window-resize hook).
   */
  resize(): void {
    this.engine.resize();
  }

  /** Tear down input listeners, meshes, audio, and the scene. */
  public dispose(): void {
    if (this._detachInput) {
      this._detachInput();
      this._detachInput = null;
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
