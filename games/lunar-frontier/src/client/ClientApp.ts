/**
 * Lunar Frontier — interactive Babylon.js client application
 * (Spec 13 §1/§2/§3, ADR-013-1/2, TASK-PLAY-054).
 *
 * `ClientApp` is the conductor that owns the whole browser-side stack:
 *
 *   • `WorldScene` (Babylon engine + scene + terrain + lights + `CameraRig`)
 *   • local `EvaSuitAvatar` and `OpenBuggy` entities (physics from
 *     `TraversalPhysics`, meshes from the entity modules — no duplication)
 *   • `TraversalController` — the prospect-node navigator built from the
 *     generated world snapshot (docks, outposts, shaft heads, junctions)
 *   • `NetworkClient` — 20 Hz `sendMove` stream, remote-avatar replication
 *     with ADR-013-2 dead reckoning, market/trade/claim/mine round-trips
 *   • `LunarHUD` — the glassmorphic DOM overlay (ADR-013-1)
 *
 * Frame convention follows the whole codebase: physics metres (x, y lateral,
 * z up) map to Babylon (x, z↑, -y) through the shared `worldToBabylon`; the
 * client never re-derives gravity, speeds, or cargo limits locally.
 *
 * Headless-resilient by construction:
 *   `init(new NullEngine())` runs the full loop with no DOM at all — input
 *   injection goes through `handleKeyInput()`, the HUD is either injected
 *   (`options.hud`) or skipped, and the network is either injected
 *   (`options.network`) or skipped. That is exactly what
 *   `scripts/smoke-client-app.ts` drives.
 *
 * Usage (browser — see main.ts):
 *   const app = new ClientApp({ username: 'jagosan', faction: 'ARTEMIS' });
 *   await app.init(document.querySelector('canvas')!);
 *   app.run();
 * Usage (headless):
 *   const app = new ClientApp({ network: net, hud: fakeHud });
 *   app.init(new NullEngine());
 *   app.handleKeyInput('KeyD', 'down');
 *   app.update(t0 + 50);
 */

import { Vector3 } from '@babylonjs/core/Maths/math.vector.js';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder.js';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial.js';
import { Color3 } from '@babylonjs/core/Maths/math.color.js';
import type { Mesh } from '@babylonjs/core/Meshes/mesh.js';

import { WorldScene, worldToBabylon, babylonToWorld, type CameraMode, type MiningBeamEffect, MAINTENANCE_BAY_POSITION, MAINTENANCE_BAY_RADIUS_M } from '../engine/index.ts';
import { ProvingGroundsScene, type LapTelemetry } from '../engine/ProvingGroundsScene.ts';
import {
  EvaSuitAvatar,
  SUIT_MAX_CARGO_KG,
  acrobaticTuckEnvelope,
  climbInwardHeadingRad,
} from '../entities/AstronautSuit.ts';
import { OpenBuggy, MOUNT_RADIUS_M, type BuggyDashTelemetry } from '../entities/OpenBuggy.ts';
import { TraversalController } from './TraversalController.ts';
import {
  QuestEngine,
  createTutorialQuest,
  createOperationGildedSerpentQuest,
  GILDED_SERPENT_QUEST_ID,
  SECURE_HAUL_TO_TRADING_POST_OBJECTIVE_ID,
  DEFAULT_REACH_RADIUS_M,
  FRONTIER_TRADING_POST_POSITION,
  TRADING_POST_DELIVERY_RADIUS_M,
  TRADING_POST_FUNDS_PROMPT,
  type CommsDialogue,
  type QuestCompletedPayload,
  type QuestStorage,
  type Quest,
} from './QuestEngine.ts';
import { HintArrowSystem, type HintArrowTarget } from './HintArrowSystem.ts';
import { IntroDirector, type IntroPhase } from './IntroDirector.ts';
import { FactionBases } from '../infrastructure/Factions.ts';
// Spec 25 §2.4: derelict rival-team outposts (built inside WorldScene.init;
// ClientApp exposes the accessor and territory query for quests/HUD).
import type { RivalBases, RivalBaseSite } from '../infrastructure/RivalBases.ts';
import { BOT_PUSH_EFFECTIVE_MASS_KG } from '../entities/NPCProspectorBot.ts';
import type { NPCProspectorBot } from '../entities/NPCProspectorBot.ts';
import {
  TunnelNetwork,
  type VaultDoorRecord,
  type VaultLootItem,
  type VaultTerminalRecord,
} from '../infrastructure/TunnelNetwork.ts';
import { RailSystem } from '../infrastructure/RailSystem.ts';
import type { OreCartEntity } from '../infrastructure/RailSystem.ts';
// Spec 26 §3.3 Phase 3: Train Heist Director — velocity-matching envelope,
// relative platform kinematics, vault crack, depot countdown, bailout.
import {
  TrainHeistDirector,
  HEIST_MOON_CARGO,
  SECURE_HAUL_OBJECTIVE_KEY,
  BUGGY_AUTOSTOP_STOP_SPEED_MPS,
  heistLootCargoKg,
  heistMoonCargoValueCredits,
  type CargoAimTelemetry,
  type HeistTelemetry,
  type ReboardCatchResult,
} from '../quests/TrainHeistDirector.ts';
import {
  ExportMinigameDirector,
  SYNDICATE_LAUNDER_COMMS,
  USP_CITATION_FINE_CREDITS,
  type ExportOutcome,
  type ExportSessionState,
} from '../quests/ExportMinigameDirector.ts';
// Spec 27 §3.5 Phase 5: near-arc lead solver driving the gunner HUD's
// "Ghost Target" pip at the live capacitor velocity.
import { BallisticTrajectoryEngine } from '../physics/BallisticTrajectoryEngine.ts';
// Spec 26 §3.5 Phase 5: maglev induction hum speed reference (25 m/s cruise).
import { DEFAULT_CRUISE_SPEED_MPS } from '../infrastructure/HighSpeedMaglev.ts';
import {
  BUGGY_MAX_CARGO,
  BUGGY_SPEED_LIMIT,
  ENV_EARTH_PROVING_GROUNDS,
  ENV_LUNAR_FRONTIER,
  IDLE_BUGGY_INPUT,
  type BuggyInput,
  type GroundElevationFn,
  type SuitInput,
} from '../physics/TraversalPhysics.ts';
import NetworkClient, {
  type BaseUpdatedEvent,
  type ClaimStakedEvent,
  type ClientErrorEvent,
  type ConnectionEvent,
  type DelegationUpdatedEvent,
  type HeraldryUpdatedEvent,
  type MarketSyncEvent,
  type MiningResource,
  type TradeConfirmedEvent,
  type TravelMode,
  type WelcomeEvent,
  type WorldDeltaEvent,
} from '../network/NetworkClient.ts';
import LunarHUD, {
  HUD_TUCK_PILL_MIN_W,
  type HudCompassTargets,
  type HudExportGunnerTelemetry,
  type HudInputSource,
  type HudPrompt,
  type HudRadarContact,
  type HudScannerReadout,
  type HudTradeRequest,
  type HUDMode,
} from '../ui/LunarHUD.ts';
import {
  TouchInputController,
  type ContextualAction,
  type TouchActionId,
  type TouchInputState,
} from './TouchInputController.ts';
import type { ResourceVein, ScrapSite } from '../world/LunarWorldGenerator.ts';
import type { TopoMapPOI, TopoMapState } from '../ui/LunarHUD.ts';
// Spec 25 §2.5: 100% procedural Web Audio engine (zero assets; the module
// imports nothing and falls back to an internal mock context headless, so
// NullEngine smoke suites never touch a real AudioContext).
import { LunarAudioSystem, LADDER_STEP_CADENCE_S } from '../audio/LunarAudioSystem.ts';
// Spec 33 Phase 5 §2.5/§2.6 — mobile performance presets (DPR clamp + FPS
// gate) and the `navigator.vibrate` tactile haptics synthesizer.
import {
  applyHardwareScaling,
  isMobileDevice,
  writeMobileProfile,
  type HardwareScalingOutcome,
  type MobilePerformanceProfile,
} from './MobileSettings.ts';
import { TactileHaptics } from '../audio/TactileHaptics.ts';
// Spec 37 Phase 4: holographic garage terminal modal + client-side upgrade
// facade (localStorage-backed; purchases commit through `hud.setCredits`,
// the server reconciles on the next sync — MarketEngine stays server-side).
import { GarageTerminalUI } from '../ui/GarageTerminalUI.ts';
import { BuggyUpgradeSystem } from '../garage/BuggyUpgradeSystem.ts';
import type { PurchaseResult } from '../garage/BuggyUpgradeSystem.ts';
// Spec 46 Phase 4: avatar customizer modal — 16-color palette grid,
// category-filtered heraldry crests, callsign stencil, and live 3D preview
// on the local EVA suit + open buggy. Apply commits through the Phase 3
// `SET_HERALDRY` replication lane (server validates, persists, broadcasts).
import { AvatarCustomizerUI } from '../ui/AvatarCustomizerUI.ts';
import { sanitizePlayerHeraldry, type PlayerHeraldry } from '../cosmetics/HeraldryCatalog.ts';
// Spec 48 Phase 4: delegation console — queue avatar task orders at one's
// persistent colony ("Mine Regolith & Build Out Base"), toggle auto-repeat,
// take manual control in place, and read the "While You Were Away" briefing.
// The wire lane (DELEGATE / DELEGATE_CANCEL / TAKE_MANUAL_CONTROL outbound,
// base_updated / delegation_* inbound) lives in NetworkClient.
import { DelegationConsoleUI } from '../ui/DelegationConsoleUI.ts';
import type {
  DelegationAwayBriefing,
  DelegationConsoleBase,
  DelegationConsoleOrder,
  DelegationIssueRequest,
} from '../ui/DelegationConsoleUI.ts';
// Spec 47 Phase 1: remote peer puppet rigs (spawn/mode-switch/animation/tag).
import { RemotePeerRig } from '../entities/RemotePeerRig.ts';

/** Structural document handle the garage terminal builds against. */
type GarageTerminalDoc = NonNullable<ConstructorParameters<typeof GarageTerminalUI>[0]['document']>;

/** Structural document handle the delegation console builds against (Spec 48). */
type DelegationConsoleDoc = NonNullable<
  NonNullable<ConstructorParameters<typeof DelegationConsoleUI>[0]>['document']
>;

/** Structural document handle the avatar customizer builds against. */
type AvatarCustomizerDoc = NonNullable<
  ConstructorParameters<typeof AvatarCustomizerUI>[0]['document']
>;

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/** Outbound movement stream cadence — matches the server's 20 Hz tick. */
export const MOVE_INTERVAL_MS = 50;

/**
 * Spec 24 §3.1 / blueprint §5.1 — storage key recording that the first-time
 * arrival intro has been completed (`'1'` when done). Absent ⇒ play the intro;
 * present + not forced ⇒ spawn directly on the surface.
 */
export const INTRO_COMPLETED_KEY = 'lunar_frontier_intro_completed';

/**
 * Spec 24 Phase 5 §3.4 — dev hotkey jump map: `[1]`–`[5]` → orbit /
 * burn / touchdown / depressurize / ramp. Only honoured when `devMode`.
 */
export const INTRO_DEV_PHASE_KEYS: Readonly<Record<string, IntroPhase>> = {
  Digit1: 'orbit',
  Digit2: 'burn',
  Digit3: 'touchdown',
  Digit4: 'depressurize',
  Digit5: 'ramp',
};

/**
 * Spec 28 Phase 2 §2.1 — the arrival lander touches down this far (world m)
 * due east of the spawn beacon with heading 0, so the fully-deployed stern
 * ramp (≈9 m west of the hull root) foots clear of the beacon, the parked
 * buggy and the walkout path.
 */
export const INTRO_LANDING_OFFSET_M = 16;

/** Handheld scanner sweep radius (vein surface distance), metres. */
export const SCAN_RANGE_M = 80;

/**
 * Long-range mineral scanner envelope for the compass nav pin
 * (TASK-PLAY-063c): the HUD steers toward the best qualified vein within
 * this slant distance, not only the handheld-reachable ones.
 */
export const NAV_SCAN_RANGE_M = 1200;

/** Vein surface distance within which the geo-drill reaches, metres. */
export const MINE_RANGE_M = 25;

/**
 * Spec 21 §2.4: how close the prospectors must stand to a vault security
 * terminal before the `[E] / (X) Interface Security Terminal` prompt fires.
 */
export const VAULT_TERMINAL_RANGE_M = 3.5;

/**
 * Spec 21 §2.6: a candidate device needs at least this many buttons and
 * axes before the latch will honour it — kills dead virtual/sensor nodes
 * GPD Win / Steam Deck enumerations park at index 0.
 */
export const GAMEPAD_MIN_BUTTONS = 6;
export const GAMEPAD_MIN_AXES = 2;

// -- Spec 29 Phase 4: observation-deck perimeter collision ---------------------

/** Deck-edge railing radius: 5 m hex steel-grate deck circumradius (m). */
export const DECK_EDGE_RADIUS_M = 2.5;
/**
 * Vertical band below the deck surface where the railing law applies (m):
 * a suit standing on the +48 m gantry sits at deck z, and the law keeps
 * watching for half a metre below the grate so a hop off the edge is
 * railed, not launched. Below the band the regolith owns the fall.
 */
export const DECK_BOUNDARY_BAND_M = 0.5;
/**
 * Half-angle of the ladder-hatch pass-through sector measured around the
 * ladder outward normal (rad): the 0.9 m hatch on the ladder face lets the
 * climber cross the railing line without being pushed back inside.
 */
export const HATCH_SECTOR_HALF_ANGLE_RAD = 0.35;

// -- Spec 29 Phase 5: climbing audio / HUD telemetry pump tunables --------------

/**
 * Summit announcement band (m below the deck line): a boot latch released
 * with upward momentum while the suit sits within this band of the deck is
 * announced as a Relay 04 observation-deck arrival (chime + banner).
 */
export const SUMMIT_ANNOUNCE_BAND_M = 2.0;
/**
 * Landmark-recognition hysteresis (m, 2D to the tower seat): the comms
 * banner fires once inside {@link LANDMARK_ARRIVAL_RADIUS_M} and re-arms
 * only after the player has left the {@link LANDMARK_REARM_RADIUS_M} circle.
 */
export const LANDMARK_ARRIVAL_RADIUS_M = 25.0;
export const LANDMARK_REARM_RADIUS_M = 40.0;
/** Radius (m) widening the ladder-hatch envelopes for HUD altimeter visibility. */
export const CLIMB_HUD_PROXIMITY_M = 8.0;
/** |vz| floor (m/s) below which the rung-step cadence stays silent (Spec 29 §4.2.3). */
export const CLIMB_STEP_MIN_VZ_MPS = 0.1;

export interface DeckPerimeterClampResult {
  x: number;
  y: number;
  /** True when the railing law moved the point back inside the deck edge. */
  clamped: boolean;
}

/**
 * Pure observation-deck railing law (Spec 29 Phase 4): a suit standing on
 * the gantry (z at/above `seat.z − DECK_BOUNDARY_BAND_M`) may not leave the
 * planar disc of radius {@link DECK_EDGE_RADIUS_M} around the tower seat —
 * the perimeter railing stops it — EXCEPT inside the ladder-hatch sector
 * (`|angle(pos − seat) − atan2(ladderNormal)| ≤ HATCH_SECTOR_HALF_ANGLE_RAD`)
 * where the 0.9 m hatch opening opens the railing and stepping outward
 * reaches the ladder. Points already inside, points below the elevation
 * band, and degenerate geometry pass through untouched.
 */
export function deckPerimeterClamp(
  pos: { x: number; y: number; z: number },
  seat: { x: number; y: number; z: number },
  ladderNormal: { x: number; y: number },
  opts: {
    edgeRadiusM?: number;
    hatchHalfAngleRad?: number;
    minZ?: number;
  } = {},
): DeckPerimeterClampResult {
  const edge = opts.edgeRadiusM ?? DECK_EDGE_RADIUS_M;
  const half = opts.hatchHalfAngleRad ?? HATCH_SECTOR_HALF_ANGLE_RAD;
  const minZ = opts.minZ ?? seat.z - DECK_BOUNDARY_BAND_M;
  const pass: DeckPerimeterClampResult = { x: pos.x, y: pos.y, clamped: false };
  if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return pass;
  if (pos.z < minZ) return pass;
  const dx = pos.x - seat.x;
  const dy = pos.y - seat.y;
  const r = Math.hypot(dx, dy);
  if (!Number.isFinite(r) || r <= edge) return pass;
  if (
    typeof ladderNormal?.x === 'number' &&
    typeof ladderNormal?.y === 'number' &&
    (ladderNormal.x !== 0 || ladderNormal.y !== 0)
  ) {
    const ladderAngle = Math.atan2(ladderNormal.y, ladderNormal.x);
    let d = (Math.atan2(dy, dx) - ladderAngle) % (Math.PI * 2);
    if (d > Math.PI) d -= Math.PI * 2;
    if (d < -Math.PI) d += Math.PI * 2;
    // Hatch sector: the railing has a gap; the climber crosses freely.
    // (1e-9 rad tolerance keeps the exact ±half boundary inside the gap
    // despite atan2/cos rounding noise.)
    if (Math.abs(d) <= half + 1e-9) return pass;
  }
  const scale = edge / r;
  return { x: seat.x + dx * scale, y: seat.y + dy * scale, clamped: true };
}


/** Spec 21 §2.5: tactical map refresh cadence (seconds between POI rebuilds). */
export const MAP_REFRESH_INTERVAL_S = 0.5;

/** Units pulled from the vein per trigger pull. */
export const MINE_AMOUNT = 20;

/** Minimum spacing between two MINE frames (trigger discipline). */
export const MINE_COOLDOWN_MS = 350;

/**
 * Spec 25 §2.5: metres of walked regolith per suit footstep (stride grows
 * slightly with speed — the low-g lope). Teleport-guarded like the quest
 * odometer so spawn corrections never thump.
 */
export const FOOTSTEP_STRIDE_BASE_M = 2.0;
export const FOOTSTEP_STRIDE_SPEED_GAIN = 0.35;

/**
 * Spec 25 §2.5: how long the mining-laser audio loop keeps burning after a
 * pull (the visual beam burst is 600 ms; the tail bridges chained pulls so
 * continuous drilling reads as one sustained laser).
 */
export const MINING_AUDIO_TAIL_MS = 650;

/** Scanner re-scan period while running (Hz-wise: 4/s). */
export const SCAN_INTERVAL_MS = 250;

/** Claim radius staked by the [C] hotkey, metres. */
export const CLAIM_RADIUS_M = 20;

/**
 * Analog stick deadzone (spec 14 §3.1). Axis magnitudes at or below this read
 * as centred, so a pad with drift/wander never creeps the suit or the buggy.
 */
export const GAMEPAD_DEADZONE = 0.15;

/**
 * Spec 25 §2.2.3: strict 0.15 deadzone enforced across the STICK-Y axes —
 * left stick Y (throttle demand) and right stick Y (look pitch) — BEFORE any
 * downstream curve, filter, or physics throttle computation. Aliased to the
 * canonical {@link GAMEPAD_DEADZONE}; separated as a named constant so the
 * drive-channel gate reads as its own invariant and a future retune of the
 * generic pad deadzone cannot silently move it.
 */
export const GAMEPAD_STICK_DEADZONE = GAMEPAD_DEADZONE;

/**
 * Spec 28 §2.4 — radial deadzone applied to the MAGNITUDE of each analog
 * stick pair (0.12). Replaces the per-axis deadzone cut on the four stick
 * channels: the cut happens once on ‖(x, y)‖ via
 * {@link gamepadRadialDeadzone} and the surviving deflection is
 * re-normalised to full scale along the original direction, so diagonals
 * reach full magnitude and the dead-zone edge no longer pops per axis.
 */
export const GAMEPAD_RADIAL_DEADZONE = 0.12;

/**
 * Steering deadzone for the exponential stick curve (Spec 17 §2.2.2). Axis
 * magnitudes at or below this read as centred; beyond it the response is
 * re-normalised to (0..1) before the exponent, so a slightly-drifting pad
 * never creeps the buggy and the curve still reaches full lock at |x| = 1.
 */
export const GAMEPAD_STEER_DEADZONE = 0.12;

/** Exponential steering exponent γ_steer (Spec 17 §2.2.2): 1.6. */
export const GAMEPAD_STEER_GAMMA = 1.6;

/**
 * Right-stick look-pitch deadband (Spec 19 §2.1.4): |axes[3]| at or below
 * this reads as centred so a drifting stick never creeps the view.
 */
export const GAMEPAD_LOOK_DEADZONE = 0.15;

/** Look-pitch exponent γ_look (Spec 19 §2.1.4 "exponential smoothing"). */
export const GAMEPAD_LOOK_GAMMA = 1.5;

/**
 * Throttle trigger exponent γ_throttle (Spec 17 §2.3.1):
 * `T_throttle = R2^1.4 · T_max`. The γ > 1 shape spends less travel near
 * zero (0.5 pull → 0.379 torque) killing launch wheelspin, while the last
 * 10 % of travel still hands over full torque when the trigger is mashed.
 */
export const GAMEPAD_THROTTLE_GAMMA = 1.4;

/**
 * Service-brake trigger exponent (Spec 17 §2.3.2 dual-stage progressive
 * braking). γ < 1 front-loads the bite point so the first millimetres of L2
 * modulate the pad gently, then the pedal firms toward full demand.
 */
export const GAMEPAD_BRAKE_GAMMA = 0.8;

/**
 * Anti-jerk smoothing rate (1/s) applied to the analog triggers after the
 * gamma curves (Spec 17 Phase 2 "anti-jerk filter"): a mashed trigger ramps
 * to full in ~1/(rate·dt) frames instead of a discontinuous step, taking the
 * jolt out of launches and panic modulations while staying transparently
 * fast at frame rates (≈125 ms to full at 60 fps).
 */
export const GAMEPAD_TRIGGER_FILTER_RATE = 12.5;

/**
 * Brake-to-reverse stationary threshold (Spec 19 §2.1.3 / ADR-2): with the
 * rover's longitudinal speed at or below this many m/s, a held brake trigger
 * routes LT pressure into proportional REVERSE throttle instead of the
 * service brake. Releasing LT (or pressing RT) returns to forward instantly.
 */
export const B2R_STATIONARY_V_MPS = 0.3;

/**
 * Raw LT demand (0..1, pre-gamma) at or above which brake-to-reverse engages
 * while stationary (Spec 19 §2.1.3: LT ≥ 0.15).
 */
export const B2R_ENGAGE_LT = 0.15;

/**
 * RT demand (0..1, pre-gamma) that vetoes brake-to-reverse while it is
 * engaged: a competing right-foot command means the driver wants forward.
 */
export const B2R_VETO_RT = 0.15;

/**
 * Consecutive idle frames a trigger axis must rest on its negative rail
 * (≤ −0.9 with buttons up and the left stick centred) before the client
 * latches it as a bipolar Linux/DirectInput trigger slider rather than a
 * misbehaving stick (Spec 19 §2.1.2).
 */
export const PAD_RAIL_REST_FRAMES = 8;

/** Emergency-brake haptic threshold: L2 demand at/above this reads as a panic stop. */
export const RUMBLE_EMERGENCY_BRAKE = 0.85;
/** Lateral slip haptic threshold (m/s of body-frame lateral velocity). */
export const RUMBLE_SLIP_VLAT = 2.0;
/** Launch/redline wheelspin cue: throttle demand at/above this low speed (m/s). */
export const RUMBLE_WHEELSPIN_THROTTLE = 0.6;
export const RUMBLE_WHEELSPIN_MAX_V = 6.0;
/** Throttle speed-fraction above which the redline hum hums (90 % of the limiter). */
export const RUMBLE_REDLINE_FRAC = 0.9;
/**
 * Minimum spacing between `playEffect` calls per pad (ms) — ABS pulses at
 * 15 Hz physically, and 40 ms is the shortest window the Gamepad Haptics API
 * guarantees, so the pump never floods the browser event loop.
 */
export const RUMBLE_MIN_INTERVAL_MS = 40;

/**
 * Standard-mapping axis slots (spec 14 §3.1): left stick X → strafe/steer,
 * left stick Y → throttle (inverted: raw up is negative), right stick X → yaw,
 * right stick Y → look pitch (Spec 19 §2.1.4).
 *
 * Spec 19 §2.1.2 adds the Linux/XInput/DirectInput trigger slots: on Linux
 * (xpad) and DirectInput pads the analog triggers report on `axes[4]` (LT)
 * and `axes[5]` (RT). Spec 28 §2.4 rectifies the rail-latch: only axes 4
 * and 5 are ever scanned as bipolar trigger sliders; `axes[2]`/`axes[3]`
 * are ALWAYS trusted as the right stick (yaw / look pitch) and can never
 * be latched away. `altTrigger` remains as the historical alias of the
 * DirectInput RT double-map slot and is no longer read as a trigger.
 */
export const GAMEPAD_AXES: Readonly<{
  strafe: number;
  throttle: number;
  yaw: number;
  pitch: number;
  linuxLtTrigger: number;
  linuxRtTrigger: number;
  altTrigger: number;
}> = {
  strafe: 0,
  throttle: 1,
  yaw: 2,
  pitch: 3,
  linuxLtTrigger: 4,
  linuxRtTrigger: 5,
  altTrigger: 2,
};

/**
 * Standard-mapping button slots. `sprintLeft`/`sprintRight` are LB and L3 —
 * either thumb-spare button runs, since handhelds (GPD Win Max 2, Steam Deck)
 * differ on which is most reachable. Spec 19 §2.1.5 completes the action
 * sheet: RB mines, R3 cycles the camera, D-Pad Up toggles the comms log.
 */
export const GAMEPAD_BUTTONS: Readonly<{
  jump: number;
  trade: number;
  mount: number;
  headlight: number;
  mine: number;
  camera: number;
  brake: number;
  throttle: number;
  sprintLeft: number;
  sprintLeftAlt: number;
  comms: number;
  /** Spec 21 §2.5: View/Back raises the tactical map. */
  map: number;
  /** Spec 21 §2.5: Select also raises the map (handheld reach). */
  mapAlt: number;
  /** Spec 21 §2.5: D-Pad Down raises the map (D-Pad Up is comms). */
  mapDown: number;
}> = {
  jump: 0, // A (jump on foot / handbrake in the buggy)
  trade: 1, // B
  mount: 2, // X
  headlight: 3, // Y
  mine: 5, // RB (spec 19)
  brake: 6, // LT (analog value)
  throttle: 7, // RT (analog value)
  sprintLeft: 4, // LB
  sprintLeftAlt: 10, // L3
  camera: 11, // R3 (spec 19)
  comms: 12, // D-Pad Up (spec 19)
  map: 8, // View / Back (spec 21 §2.5)
  mapAlt: 9, // Select (spec 21 §2.5)
  mapDown: 13, // D-Pad Down (spec 21 §2.5)
};

/**
 * Spec 30 §2.3.2 — gamepad HUD-toggle lanes. A second R3 click landing
 * within this window (ms, `update()`-clock domain) cycles the HUD mode; a
 * single click still runs the Spec 19 camera cycle.
 */
export const GAMEPAD_HUD_DOUBLE_TAP_MS = 350;
/**
 * Spec 30 §2.3.2 — accessible fallback: hold View/Back (buttons[8]) this
 * long (ms) to cycle the HUD. A short tap keeps its Spec 21 map duty.
 */
export const GAMEPAD_HUD_VIEW_HOLD_MS = 500;

/** Buggy parks this far from the spawn collar, metres. */
export const BUGGY_PARK_OFFSET: readonly [number, number] = [9, 4];

/** Waypoint beacon column height (m) — tall enough to spot over crater rims. */
export const BEACON_HEIGHT_M = 18;

/** Beacon alpha pulse period (ms) — the "pulsing" in pulsing beacon. */
export const BEACON_PULSE_MS = 1400;

/**
 * Ordered onboarding progression (spec 14 §3.5). The HUD checklist row at
 * index *i* tracks `TUTORIAL_ORDER[i]`; `complete` is the terminal state
 * once every entry has fired.
 */
export const TUTORIAL_ORDER = ['move', 'scan', 'mine', 'buggy', 'trade'] as const;
export type TutorialProgressStep = (typeof TUTORIAL_ORDER)[number];
export type TutorialStep = TutorialProgressStep | 'complete';

/** Ground distance (m) that satisfies the locomotion step. */
export const TUTORIAL_MOVE_DISTANCE_M = 8;

/**
 * Single-frame displacements above this are teleports (server-authoritative
 * welcome spawn), not footsteps — they never count toward the move step.
 */
export const TUTORIAL_TELEPORT_GUARD_M = 25;

/** Key-sheet actions that fire once per key-down (spec 13 §1). */
export const ACTION_KEYS: Readonly<Record<string, string>> = {
  KeyE: 'mount',
  KeyF: 'headlight',
  KeyV: 'camera',
  // Spec 21 §2.5: [M] raises the holographic topographic map. The geo-drill
  // keeps (RB)/RB, the proximity prompt, and `mineNearestVein()` (public API).
  KeyM: 'map',
  KeyX: 'mine',
  KeyC: 'claim',
  KeyT: 'trade',
  // Spec 39 Phase 5: `[B]` toggles the Base Overview HUD Management Card.
  KeyB: 'base',
  // Spec 37 Phase 4: `[G]` raises/lowers the holographic garage terminal.
  KeyG: 'garage',
  // Spec 46 Phase 4: `[P]` raises/lowers the avatar customizer (palette,
  // crest heraldry, callsign stencil) with live suit/buggy preview.
  KeyP: 'customizer',
  // Spec 48 Phase 4: `[O]` raises/lowers the Delegation Console (operator
  // orders run while the prospector sleeps).
  KeyO: 'delegation',
  // Spec 17 Phase 4: environment toggle — Earth Proving Grounds ⇄ Lunar.
  KeyR: 'track',
  // Spec 18 §6.2: comms log toggle — hide/re-open the last transmission.
  KeyL: 'comms',
  // Spec 30 §2.3.2: HUD visibility cycle (standard → minimal → hidden).
  // [U] = User Interface (primary mnemonic), [H] = Heads-Up Display (alias).
  // Escape keeps its modal-only duty — it NEVER toggles the HUD.
  KeyU: 'toggle-ui',
  KeyH: 'toggle-hud',
  Escape: 'close-ui',
};

const EVA_CAMERA_CYCLE: readonly CameraMode[] = [
  'eva_first_person',
  'eva_third_person',
  'vehicle_chase',
];

/**
 * Generator vein kinds → the server's `ResourceType` vocabulary. The server
 * rejects unknown resources outright, so the client only ever asks for what
 * the wire supports (titanium ore is sold through the commodity market, not
 * the legacy resource ledger).
 */
const VEIN_KIND_TO_RESOURCE: Record<string, MiningResource> = {
  regolith: 'regolith',
  water_ice: 'water_ice',
  helium_3: 'helium3',
  rare_earth: 'rare_earths',
  titanium: 'regolith',
};

// ---------------------------------------------------------------------------
// Options & shapes
// ---------------------------------------------------------------------------

export type EnvironmentMode = 'lunar_frontier' | 'earth_proving_grounds';

export interface ClientAppOptions {
  /** World seed handed to `WorldScene`/`LunarWorldGenerator`. */
  seed?: string | number;
  /** Join identity (used when this app owns its NetworkClient). */
  username?: string;
  faction?: string;
  role?: string;
  /** Inject a prepared NetworkClient (tests / custom transports). */
  network?: NetworkClient | null;
  /** Explicit ws(s):// endpoint for an owned NetworkClient (spec 13 §6). */
  wsUrl?: string;
  /** Inject a prepared HUD (headless harnesses hand in a fake document). */
  hud?: LunarHUD | null;
  /** Set false to never build a HUD (even with a DOM present). */
  createHud?: boolean;
  /** Set false to skip connecting/joining an owned NetworkClient. */
  autoConnect?: boolean;
  /** Override the movement stream interval (ms). */
  moveIntervalMs?: number;
  /** Explicit spawn (physics frame); defaults to the world spawn point. */
  spawn?: { x: number; y: number };
  /** Skip console chatter in CI. */
  silent?: boolean;
  /**
   * Spec 25 §2.3: desired autonomous NPC prospector fleet size (clamped to
   * 3–6 and to available staging spots). Default 4.
   */
  npcBotCount?: number;
  /** Terrain tuning passthrough. */
  terrainSize?: number;
  terrainResolution?: number;
  /**
   * Spec 17 Phase 4: start in Earth Proving Grounds track mode instead of
   * the Lunar Frontier surface (equivalent to calling
   * {@link ClientApp.enableProvingGrounds} right after `init()`).
   */
  startInProvingGrounds?: boolean;
  /**
   * Spec 18 §5: explicit quest storage backend (headless harnesses inject an
   * `InMemoryQuestStorage`; omitting it auto-detects localStorage with an
   * in-memory fallback).
   */
  questStorage?: QuestStorage;
  /**
   * Spec 18 §5: set false to boot WITHOUT the tutorial quest auto-starting
   * (the QuestEngine is still constructed and wired; QA can `startQuest()`
   * manually or restore a saved run).
   */
  startQuest?: boolean;
  /**
   * Spec 24 Phase 4 §2.6: when true AND an IntroDirector is attached, the
   * tutorial quest is NOT started at spawn — it waits for the intro's
   * boots-on-regolith handoff (`notifyIntroCompleted`), so the corporate
   * dispatch comms fire exactly as the player steps off the ramp instead of
   * pinging while still strapped in. Default false (legacy: start at boot).
   */
  deferQuestUntilIntroComplete?: boolean;
  /**
   * Spec 24 Phase 5 §3.1 — injected URL query string (`?intro=1&skip_intro=…`)
   * for intro-launch decisions. Headless harnesses pass a literal; the browser
   * path reads `window.location.search` when this is omitted.
   */
  introQuery?: string;
  /**
   * Spec 24 Phase 5 §3.1 — injected persistence backend for
   * `lunar_frontier_intro_completed`. Defaults to `localStorage`; headless
   * harnesses inject an in-memory {@link Storage}.
   */
  introStorage?: Storage;
  /**
   * Spec 24 Phase 5 §3.4 — when true, dev hotkeys are live: `[F8]` wipes
   * the intro-completion flag and restarts from Beat 1; `[1]`–`[5]` jump
   * directly to orbit / burn / touchdown / depressurize / ramp.
   */
  devMode?: boolean;
  /**
   * Spec 28 Phase 2 §2.1 — FTUE production boot pipeline. When true, `init()`
   * mounts the {@link TransportLander} in WorldScene at the landing site and
   * attaches an {@link IntroDirector} (unless one was already handed in), then
   * resolves the launch decision via {@link ClientApp.launchIntroFromUrl}:
   * a first visit (no `lunar_frontier_intro_completed` flag) or `?intro=1`
   * plays the orbital descent; otherwise the player spawns directly on the
   * surface and Quest 1 starts immediately. Default false keeps the headless
   * smoke harnesses on their manual director attachment and timelines.
   */
  autoAttachIntroDirector?: boolean;
  /**
   * Spec 33 Phase 2 §2.2 — injected {@link TouchInputController} (headless
   * smoke harness hands its own instance and drives synthetic multi-touch
   * events). `undefined` lets `init()` auto-build one on touch-capable
   * browsers only; an explicit `null` disables the mobile deck entirely.
   */
  touchInput?: TouchInputController | null;
  /**
   * Spec 33 Phase 5 §2.5 — force a mobile performance profile regardless of
   * UA sniff (headless harnesses / desktop override). `undefined` resolves
   * the persisted profile from `localStorage['LF_MOBILE_PROFILE']` and only
   * applies scaling when the device UA is mobile.
   */
  mobileProfile?: MobilePerformanceProfile;
}

export interface ClientInputFrame {
  /** -1..1 forward (W/S, gamepad left-stick Y, or right trigger). */
  forward: number;
  /**
   * -1..1 strafe (A/D, gamepad left stick X). `+` is the ridden entity's
   * **right** — physics `strafe` drives the body-frame +y axis, which the
   * `worldToBabylon` + `rotation.y = PI/2 + heading` mapping puts on the
   * right side of the screen.
   */
  strafe: number;
  /**
   * -1..1 yaw steer (Arrow keys, gamepad right stick X). `+` increases
   * `heading`, i.e. turns clockwise / to the right as rendered.
   */
  yaw: number;
  /** -1..1 look pitch (Arrow up/down, gamepad right stick Y). */
  pitch: number;
  /** Shift held — run instead of walk on foot. */
  sprint: boolean;
  /** Space held — hop (physics tracks its own rising edge). */
  jump: boolean;
  /**
   * Spec 32 §2.2 / Spec 35 §2: `[KeyC]`/`[ControlLeft]` or gamepad
   * `[B]`/`[LB]` (or `#btn-touch-tuck`) held — mid-air airborne leg tuck
   * (the fluid low-G fold; the Spec 32 360° somersault is rectified away).
   * Consumed only while airborne; ignored on the ground (B keeps its trade
   * role there).
   */
  roll?: boolean;
  /** 0..1 analog service brake (gamepad left trigger); 0 from the keyboard. */
  brake: number;
  /**
   * Spec 19 §2.1.3 brake-to-reverse: true while the rover is stopped/reversing
   * on a held LT — the LT pressure has been routed into `forward` as negative
   * demand and `brake` reads 0.
   */
  reverse: boolean;
}

/**
 * The structural slice of the Gamepad API this client consumes. Declaring it
 * locally (rather than leaning on lib.dom's `Gamepad`) keeps the headless
 * harness honest: `scripts/smoke-client-app.ts` hands in a plain object of
 * axes + buttons and the code below never touches a browser-only member.
 */
export interface GamepadLike {
  readonly axes: readonly number[];
  readonly buttons: readonly { readonly value: number; readonly pressed: boolean }[];
  /**
   * W3C Gamepad API mapping identifier (Spec 28 §2.4). `'standard'`
   * guarantees left stick on axes[0/1], right stick on axes[2/3], and
   * LT/RT on buttons[6/7]; a pad reporting it skips the heuristic
   * trigger-rail scan entirely. Optional and duck-typed: anonymous pads
   * (and the headless harness) fall through to the Linux heuristics on
   * axes 4/5 only.
   */
  readonly mapping?: string;
  /**
   * Dual-rumble haptics (Spec 17 Phase 2): the structural slice of
   * `GamepadHapticActuator` the client calls. Optional and duck-typed — the
   * harness hands in a recorder, real pads hand in the browser actuator, and
   * pads without one (or a locked-down browser) simply never rumble.
   */
  readonly vibrationActuator?: {
    playEffect?(
      type: string,
      params: { startDelay: number; duration: number; weakMagnitude: number; strongMagnitude: number },
    ): unknown;
  } | null;
}

/** One dual-rumble frame handed to `GamepadHapticActuator.playEffect`. */
export interface RumbleEffect {
  startDelay: number;
  duration: number;
  weakMagnitude: number;
  strongMagnitude: number;
}

// ---------------------------------------------------------------------------
// Spec 17 Phase 2 — input shaping curves (pure, exported for the harness)
// ---------------------------------------------------------------------------

/**
 * Progressive analog throttle trigger (Spec 17 §2.3.1):
 * `f = R2^γ` with γ = 1.4. 0.5 → 0.3789 — torque builds progressively off
 * the bite instead of shocking the regolith into wheelspin.
 */
export function gamepadThrottleCurve(raw: number): number {
  const v = clamp(raw, 0, 1);
  return Math.pow(v, GAMEPAD_THROTTLE_GAMMA);
}

/**
 * Progressive service-brake trigger (Spec 17 §2.3.2 dual-stage):
 * `f = L2^γ` with γ = 0.8 — a soft bite stage for threshold modulation,
 * firming to full demand for the emergency stage.
 */
export function gamepadBrakeCurve(raw: number): number {
  const v = clamp(raw, 0, 1);
  return Math.pow(v, GAMEPAD_BRAKE_GAMMA);
}

/**
 * Exponential steering curve (Spec 17 §2.2.2):
 * `u = sign(x) · ((|x| − dz) / (1 − dz))^γ`, dz = 0.12, γ = 1.6. Dead-band
 * first, re-normalised to full scale, then eased so the centre feels precise
 * and the lock region progressive.
 */
export function gamepadSteerCurve(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  const sign = Math.sign(raw);
  const abs = clamp(Math.abs(raw), 0, 1);
  if (abs <= GAMEPAD_STEER_DEADZONE) return 0;
  const norm = (abs - GAMEPAD_STEER_DEADZONE) / (1 - GAMEPAD_STEER_DEADZONE);
  return sign * Math.pow(norm, GAMEPAD_STEER_GAMMA);
}

/**
 * Right-stick look curve (Spec 19 §2.1.4):
 * `u = sign(x) · ((|x| − 0.15) / (1 − 0.15))^1.5` — dead-band, re-normalise,
 * exponential ease so the neutral band never creeps the camera and full
 * deflection still reaches full pitch rate.
 */
export function gamepadLookCurve(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  const sign = Math.sign(raw);
  const abs = clamp(Math.abs(raw), 0, 1);
  if (abs <= GAMEPAD_LOOK_DEADZONE) return 0;
  const norm = (abs - GAMEPAD_LOOK_DEADZONE) / (1 - GAMEPAD_LOOK_DEADZONE);
  return sign * Math.pow(norm, GAMEPAD_LOOK_GAMMA);
}

/**
 * Spec 28 §2.4 — radial deadzone & re-normalisation for one analog stick
 * pair:
 *
 *   a_norm = max(0, ‖a‖ − dz) / (1 − dz) · a / ‖a‖,  dz = 0.12
 *
 * The dead cut happens ONCE on the pair magnitude (not per axis), the
 * survivor is re-normalised to full scale along the original direction, and
 * the unit vector keeps the output magnitude at most 1 even on corner
 * deflections (‖a‖ is clamped to 1 first). A stick pushed to the edge of
 * the unit circle reads magnitude exactly 1.0 in every direction — the
 * per-axis deadzone "popping" at the diagonal is gone. Pure; exported for
 * the harness.
 */
export function gamepadRadialDeadzone(
  x: number,
  y: number,
  dz: number = GAMEPAD_RADIAL_DEADZONE,
): { x: number; y: number } {
  const cx = Number.isFinite(x) ? clamp(x, -1, 1) : 0;
  const cy = Number.isFinite(y) ? clamp(y, -1, 1) : 0;
  const mag = Math.hypot(cx, cy);
  if (mag <= dz) return { x: 0, y: 0 };
  const reach = Math.min(1, (Math.min(mag, 1) - dz) / (1 - dz));
  return { x: (cx / mag) * reach, y: (cy / mag) * reach };
}

/**
 * Spec 28 §2.4 — pure gamma ease `sign(v)·|v|^γ` for stick channels whose
 * deadzone was already applied upstream by {@link gamepadRadialDeadzone}
 * (steering γ 1.6, look γ 1.5). It must NOT re-apply a per-axis deadband:
 * a deflection just off the radial edge (0.15 → 0.0341) stays a small,
 * smooth, non-zero command. Pure; exported for the harness.
 */
export function gamepadEase(raw: number, gamma: number): number {
  if (!Number.isFinite(raw)) return 0;
  const abs = clamp(Math.abs(raw), 0, 1);
  return Math.sign(raw) * Math.pow(abs, gamma);
}

/**
 * Map one physics frame of buggy telemetry to a dual-rumble effect, or null
 * for silence. Priority order (one effect per frame keeps the haptics API
 * from stacking over itself):
 *   1. ABS modulating          → strong pulse   (the pedal-kick the driver expects)
 *   2. emergency brake demand  → medium rumble  (panic stop building)
 *   3. lateral slip / skid     → weak pulse     (traction budget warning)
 *   4. launch wheelspin / redline → subtle short rumble (motor-overspeed tick)
 */
export function computeBuggyRumble(t: {
  absActive: boolean;
  brakeDemand: number;
  throttleDemand: number;
  speed: number;
  lateralSlip: number;
  speedLimit?: number;
}): RumbleEffect | null {
  const limit = t.speedLimit ?? BUGGY_SPEED_LIMIT;
  const speed = Math.abs(t.speed);
  if (t.absActive) {
    return { startDelay: 0, duration: 45, weakMagnitude: 0.45, strongMagnitude: 0.9 };
  }
  if (t.brakeDemand >= RUMBLE_EMERGENCY_BRAKE) {
    return { startDelay: 0, duration: 90, weakMagnitude: 0.5, strongMagnitude: 0.6 };
  }
  if (Math.abs(t.lateralSlip) >= RUMBLE_SLIP_VLAT) {
    return { startDelay: 0, duration: 70, weakMagnitude: 0.6, strongMagnitude: 0.05 };
  }
  const launching = t.throttleDemand >= RUMBLE_WHEELSPIN_THROTTLE && speed < RUMBLE_WHEELSPIN_MAX_V;
  const redline = speed >= limit * RUMBLE_REDLINE_FRAC;
  if (launching || redline) {
    return { startDelay: 0, duration: 30, weakMagnitude: 0.22, strongMagnitude: 0.0 };
  }
  return null;
}

/**
 * Live remote puppet: physics is network-driven, meshes follow the render pos.
 * Spec 47 Phase 1: this is now the `RemotePeerRig` (entity + floating callsign
 * tag + velocity-driven animation, with in-place `suit` ↔ `buggy` rebuilds).
 */
export type RemoteAvatar = RemotePeerRig;

/**
 * Spec 19 §2.2/§2.3: the full story of the last successful
 * `mineNearestVein()` pull, kept for HUD follow-ups and the smoke harness.
 */
export interface MiningOutcome {
  veinId: string;
  resource: MiningResource;
  /** Kilograms actually credited to the carrier (may be < requested). */
  amount: number;
  /** Which carrier took the haul. */
  carrier: 'suit' | 'buggy';
  /** True when a MINE frame went out (link open), false for offline pulls. */
  online: boolean;
  /** The toast banner text painted for this pull. */
  toast: string;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Spec 24 §3.1 — accepted `intro_phase` values (subset of {@link IntroPhase}). */
const VALID_INTRO_PHASES: ReadonlySet<string> = new Set([
  'orbit',
  'burn',
  'touchdown',
  'depressurize',
  'ramp',
  'walkout',
]);

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Wrap an angle into (−π, +π] (Spec 33 Phase 2 touch-look heading update). */
function wrapSignedAngle(a: number): number {
  let x = a + Math.PI;
  if (x >= 0) {
    x %= Math.PI * 2;
  } else {
    x = Math.PI * 2 - ((-x) % (Math.PI * 2));
  }
  return x - Math.PI;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Wrap degrees to [0, 360). */
function wrap360(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  return ((deg % 360) + 360) % 360;
}

/** Wrap degrees to (-180, 180] — a relative bearing offset from heading. */
function wrap180(deg: number): number {
  const w = wrap360(deg);
  return w > 180 ? w - 360 : w;
}

/**
 * Compass bearing (degrees, 0 = North, clockwise) from one world-frame point
 * to another (Spec 32 §2.4). The physics frame runs yaw clockwise from +x, so
 * the azimuth transform is ADDITIVE: bearing = wrap360(90° + θ) — planar
 * delta only, the z component is irrelevant to a bearing tape. Under this
 * convention turning right (clockwise) strictly INCREASES the reading:
 * W 270° → NW 315° → N 360°/0° → NE 45° → E 90°.
 */
function compassBearingDeg(
  from: { x: number; y: number },
  to: { x: number; y: number },
): number {
  const theta = (Math.atan2(to.y - from.y, to.x - from.x) * 180) / Math.PI;
  return wrap360(90 + theta);
}

// -- Spec 32 §2.6: authoritative POI navigation directory ---------------------

/** One entry of the POI nav directory (Spec 32 §2.6). */
export interface NavPoi {
  /** Stable machine id (`citadel`, `tower`, ...). */
  id: string;
  /** Full display name shown on the HUD nav pin. */
  name: string;
  /** Compact label used inside the gold compass chevron. */
  shortName: string;
  /** World-frame planar position (x, y). */
  position: { x: number; y: number };
  /** Lower-cased fuzzy-match keywords (console `setNavTarget` queries). */
  keywords: readonly string[];
}

/**
 * One settled Frontier Trading Post delivery (Spec 36 §3 Phase 5): the
 * canister counts taken off the buggy's magnetic hopper, the canonical
 * fence payout credited to the player, and the physical mass the post
 * banked into the liquidity pools (`WATER_ICE` / `HELIUM3`; LOX cylinders
 * are value-only intake — see `MarketEngine.FENCED_VOLATILE_MAPPINGS`).
 */
export interface TradingPostSettlement {
  waterCryoCells: number;
  loxCylinders: number;
  he3Flasks: number;
  /** Total canisters transferred (water + LOX + He-3). */
  canisterCount: number;
  /** True when legacy Spec 26 vault contraband fenced in the same visit. */
  legacyLootFenced: boolean;
  /** Credits credited to the player (volatiles + legacy loot). */
  creditsCredited: number;
  /** kg deposited per commodity symbol (WATER_ICE / HELIUM3). */
  depositedKg: Record<string, number>;
  /** Liquidity-mirror reserves immediately after the deposits. */
  reservesAfter: Record<string, number>;
}

/**
 * The authoritative points-of-interest directory (Spec 32 §2.6). Coordinates
 * are fixed by the spec and win over any other landmark source in the game.
 */
export const NAV_POI_DIRECTORY: readonly NavPoi[] = [
  {
    id: 'citadel',
    name: 'X-Corp Citadel Monolith',
    shortName: 'Citadel',
    position: { x: -1850, y: 2400 },
    keywords: ['citadel', 'corp', 'x-corp', 'hq', 'headquarters', 'monolith', 'evil'],
  },
  {
    id: 'tower',
    name: 'Frontier Radio Tower',
    shortName: 'Radio Tower',
    position: { x: -1550, y: 2320 },
    keywords: ['tower', 'radio', 'relay', 'relay 04', 'frontier'],
  },
  {
    id: 'accelerator',
    name: 'Mare Mass Accelerator',
    shortName: 'Mass Accelerator',
    position: { x: -320, y: -1450 },
    keywords: [
      'mass accelerator',
      'accelerator',
      'gauss',
      'gauss needle',
      'needle',
      'mare',
      'railgun',
    ],
  },
  {
    id: 'touchdown',
    name: 'Touchdown Alpha',
    shortName: 'Touchdown Alpha',
    position: { x: 0, y: 0 },
    keywords: ['touchdown', 'landing', 'lander', 'alpha', 'landing site', 'site'],
  },
  {
    id: 'outpost',
    name: 'Canyon Extraction Outpost',
    shortName: 'Outpost',
    position: { x: -920, y: 1150 },
    keywords: ['outpost', 'canyon', 'extraction'],
  },
  {
    // Spec 36 §3 Phase 5: the fence desk — haul destination for the
    // SECURE_HAUL_TO_TRADING_POST objective.
    id: 'trading-post',
    name: 'Frontier Trading Post',
    shortName: 'Trading Post',
    position: { x: 220, y: -180 },
    keywords: [
      'trading',
      'trading post',
      'post',
      'trade',
      'fence',
      'market',
      'exchange',
    ],
  },
  {
    // Spec 37 §3 Phase 5: the Outpost Maintenance Bay beside the Trading
    // Post — hydraulic lift, halogen floodlights, [G] garage terminal.
    // Owns the bare 'garage' keyword intent from here on.
    id: 'outpost-garage',
    name: 'Outpost Maintenance Bay',
    shortName: 'Garage Bay',
    position: { x: MAINTENANCE_BAY_POSITION.x, y: MAINTENANCE_BAY_POSITION.y },
    keywords: [
      'garage',
      'outpost garage',
      'garage bay',
      'maintenance',
      'maintenance bay',
      'workshop',
      'repair',
      'lift',
    ],
  },
];

/**
 * Fuzzy-match a free-text query against {@link NAV_POI_DIRECTORY}. Scoring:
 * exact id (3) > keyword phrase (2) > substring of display name (1); ties
 * break toward the earliest directory entry. Returns `null` when nothing
 * scores above zero.
 */
function matchNavPoi(query: string): NavPoi | null {
  const q = query.trim().toLowerCase().replace(/\s+/g, ' ');
  if (q.length === 0) return null;
  let best: NavPoi | null = null;
  let bestScore = 0;
  for (const poi of NAV_POI_DIRECTORY) {
    let score = 0;
    if (poi.id === q) score = 3;
    else if (poi.keywords.some((k) => k === q || k.includes(q) || q.includes(k))) score = 2;
    else if (poi.name.toLowerCase().includes(q) || poi.shortName.toLowerCase().includes(q)) {
      score = 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = poi;
    }
  }
  return bestScore > 0 ? best : null;
}

// ---------------------------------------------------------------------------
// ClientApp
// ---------------------------------------------------------------------------

// -- Spec 27 Phase 4: Gauss Needle export console (ClientApp side) ---------------

/** Canonical caldera-rim seat of the Mare Mass Accelerator (Spec 27 §3.1). */
const EXPORT_CONSOLE_SEAT = { x: -320, y: -1450 };
/** Console mount radius around the seat (m) — the cupola bunker footprint. */
const EXPORT_CONSOLE_PROXIMITY_M = 14;
/** Gunner aim slew rate while the console is mounted (deg/s per full axis). */
const EXPORT_AIM_SLEW_DPS = 45;
/** Elevation slew clamp — the gun's own hard stops are the authority below. */
const EXPORT_AIM_ELEVATION_MIN_DEG = 20;
const EXPORT_AIM_ELEVATION_MAX_DEG = 89;

export class ClientApp {
  /** The 3D world (constructed eagerly, initialised in `init()`). */
  readonly world: WorldScene;

  private readonly options: ClientAppOptions;
  private readonly moveInterval: number;

  private network: NetworkClient | null;
  private hud: LunarHUD | null;
  private readonly ownsNetwork: boolean;

  /**
   * Spec 18 §5/§7 — narrative quest layer: the staged quest state machine,
   * the 3D hint-arrow visual, and the last comms burst (for the [L] log
   * toggle). Built in `init()`; the quest ships with populated world
   * coordinates (perimeter beacon, mineral vein, buggy spawn, trade
   * terminal) resolved from the live world snapshot.
   */
  private questEngine: QuestEngine | null = null;
  private hintArrowSystem: HintArrowSystem | null = null;
  private lastComms: CommsDialogue | null = null;
  /**
   * Spec 26 §3.3 Phase 3: "Operation Gilded Serpent" heist director. Built
   * on demand by {@link enableTrainHeistDirector} (which stands up the
   * Phase 1 Citadel + Phase 2 Apex Express through WorldScene first); ticked
   * every frame by {@link stepTrainHeistDirector} with the rover's live
   * pose/velocity. Null until enabled and after `dispose()`.
   */
  private trainHeistDirector: TrainHeistDirector | null = null;
  /**
   * Spec 26 Phase 4: true once the cracked-vault loot has moved into the
   * player's cargo for this run (exactly one handoff per heist; cleared
   * when the director returns to INACTIVE, e.g. after a failed retry).
   */
  private heistLootHandedOff = false;
  /**
   * Spec 26 Phase 4: the contraband rides in cargo from the siphon pop
   * until the RustBelt fence takes it — or the depot shield vaporizes it
   * together with the train (director FAILED).
   */
  private heistContrabandSecured = false;
  /**
   * Spec 36 Phase 4: rising-edge latch for the catwalk jump — the leap
   * fires on the frame [SPACE] / gamepad A goes held (the suit hop physics
   * consumes the hold itself; the arbiter never re-arms mid-press).
   */
  private heistJumpHeldPrev = false;
  /**
   * Spec 36 Phase 4: true once the pursuit-drone siren has been announced
   * this run (edge-triggered toast; cleared on reset / stand-down).
   */
  private heistPursuitAnnounced = false;
  /**
   * Spec 36 §3 Phase 5: hysteresis arm for the Frontier Trading Post
   * arrival banner — set once clear of the re-arm ring (2× the delivery
   * envelope), consumed on first entry, re-armed when the heist run resets.
   */
  private tradingPostArrivalArmed = true;
  /**
   * Spec 36 §3 Phase 5: client-side mirror of the station liquidity pools.
   * `MarketEngine` links the sqlite3-backed persistence layer and cannot be
   * pulled into the browser bundle, so this mirror keeps the same baseline
   * reserves as `MarketEngine.BASELINE_RESERVES` (WATER_ICE 5,000 kg /
   * HELIUM3 1,000 kg) in client literals and absorbs fenced volatiles with
   * the same arithmetic as `MarketEngine.depositFencedCargo`; an
   * authoritative market snapshot overwrites it on the next server sync.
   */
  private localLiquidityReserves: Record<string, number> = {
    WATER_ICE: 5_000,
    HELIUM3: 1_000,
  };
  /**
   * Spec 27 §3.4 Phase 4: "The Gauss Needle" export minigame director.
   * Built on demand by {@link enableExportMinigameDirector} (Phase 1 coilgun
   * + Phase 2 orbital traffic first, through WorldScene); ticked every frame
   * by {@link stepExportMinigameDirector} with console-mount state and the
   * gunner's aim/trigger input. Null until enabled and after `dispose()`.
   */
  private exportDirector: ExportMinigameDirector | null = null;
  /** True while the avatar stands inside the caldera console radius. */
  private exportConsoleMounted = false;
  /** Script/quest-driven charge trigger latch (additive with held [SPACE]). */
  private exportChargeTriggerHeld = false;
  /** Gunner fire-control aim (azimuth / elevation, degrees) in the barrel frame. */
  private exportAimDeg = { azimuth: 0, elevation: 62 };
  /** Edge-detect memory for one-shot payout/fine/feedback on outcome frames. */
  private exportLastResolved: ExportOutcome = 'NONE';
  /** Edge-detect memory for the USP radar-siphon alert toast. */
  private exportUspAlertWas = false;
  /** Spec 27 §3.5.2: edge-detect memory for the Lorentz discharge/whistle cue. */
  private exportFireCueWas = false;
  /** Spec 27 §3.5.2: edge-detect memory for the magnetic capture chime. */
  private exportChimeResultWas: ExportOutcome = 'NONE';
  /**
   * Spec 24 §4.2: first-time arrival cinematic director. Owned by the caller
   * (ClientApp doesn't build a `TransportLander` itself) and attached via
   * {@link setIntroDirector}; ticked every frame in `update()`.
   */
  private introDirector: IntroDirector | null = null;
  /**
   * Spec 24 Phase 4: once the attached director reaches `completed`, the
   * boots-on-regolith handoff (full HUD + QuestEngine bridge) fires exactly
   * once. Reset when a new director is attached.
   */
  private introCompletedHandled = false;
  /** Quest reward credited (Spec 18 §5 Stage 5: 500 cr) — harness readback. */
  private questRewardCredits = 0;
  /** Per-frame locomotion accumulators feeding `recordMoveDistance` (m). */
  private questFootPrev: { x: number; y: number } | null = null;
  private questBuggyPrev: { x: number; y: number } | null = null;
  /** Frame counter for the ~10 Hz buggy-dash quest mirror (60 Hz / 6). */
  private questDashFrame = 0;
  /** Teleport guard (same rule as the legacy tutorial): >25 m ≠ footstep. */
  private static readonly QUEST_TELEPORT_GUARD_M = 25;

  private suit: EvaSuitAvatar | null = null;
  private buggy: OpenBuggy | null = null;
  private traversal: TraversalController | null = null;
  // Spec 37 Phase 4: buggy workshop layer. The facade owns the installed
  // build (localStorage), the terminal is the glassmorphic purchase modal,
  // and `garageCreditBalance` mirrors `network.credits` so multi-purchase
  // sessions stay coherent offline / between market syncs.
  private buggyUpgrades: BuggyUpgradeSystem | null = null;
  private garageTerminal: GarageTerminalUI | null = null;
  private garageCreditBalance: number | null = null;
  // Spec 48 Phase 4: delegation console layer. The modal is the glass UI;
  // `delegationDraftQueue` holds composite follow-ups (BUILD_OUT_BASE staged
  // behind a running MINE_REGOLITH — the server allows one open order per
  // player) and `lastIssuedOrderId` anchors when a draft pops.
  // `localPlayerId` scopes the delegation/colony views to the local player.
  private delegationConsole: DelegationConsoleUI | null = null;
  private readonly delegationDraftQueue: Array<{
    kind: 'BUILD_OUT_BASE';
    baseId: string;
    autoRepeat: boolean;
  }> = [];
  private lastIssuedOrderId = '';
  private localPlayerId = '';
  // Spec 46 Phase 4: avatar customizer layer. The modal edits a draft
  // `PlayerHeraldry`; every selection change previews live on the local suit
  // and buggy, Apply commits through `network.setHeraldry` (server validates,
  // persists, broadcasts `heraldry_updated`), and dismiss rolls uncommitted
  // previews back. `localHeraldry` mirrors welcome / broadcast state.
  private customizer: AvatarCustomizerUI | null = null;
  private localHeraldry: PlayerHeraldry | null = null;

  private mode: TravelMode = 'suit';
  /** EVA camera mode to restore when dismounting the buggy. */
  private lastEvaCamera: CameraMode = 'eva_third_person';

  private readonly pressed = new Set<string>();

  /**
   * Gamepad rising-edge bookkeeping (spec 14 §3.1): `sampleInput()` stashes
   * the raw frame snapshot, `pumpGamepadActions()` compares it against the
   * previous frame and fires X/Y/B once per press.
   */
  private prevGamepadButtons: boolean[] = [];
  private lastGamepadButtons: boolean[] = [];
  /**
   * Spec 30 §2.3.2 — HUD-toggle gamepad bookkeeping. `hudTogglePrevButtons`
   * is pumpGamepadActions' OWN fresh-poll snapshot (deliberately NOT the
   * sampleInput stash: the stash lags a frame and can double-count a single
   * press+release as a double-tap). `lastR3TapAtMs` stamps the first R3
   * click in the `update(timestamp)`-clock domain, so harnesses advance the
   * window deterministically. View/Back hold accumulates in `hudViewHoldMs`
   * (frame-counted via dt) and fires once per hold via `hudViewHoldFired`.
   */
  private hudTogglePrevButtons: boolean[] = [];
  private lastR3TapAtMs = Number.NEGATIVE_INFINITY;
  private hudViewHoldMs = 0;
  private hudViewHoldFired = false;
  /** Spec 21 §2.6: hot-plug listener attach flag (attach/detach guard). */
  private gamepadHotplugAttached = false;

  /**
   * Spec 19 §2.1.1 / ADR-1 active-pad slot: the pad demonstrator of the most
   * recent above-deadband activity. `pollGamepad()` scans every connected
   * device each frame and re-locks onto whichever one is moving, so phantom
   * or virtual devices parked at index 0 never swallow the real controller's
   * input. Falls back to this slot while every pad reads neutral.
   */
  private activeGamepadIndex = -1;

  /**
   * Per-pad trigger rest calibration (Spec 19 §2.1.2, rectified by Spec 28
   * §2.4): Linux xpad and DirectInput report analog triggers on bipolar
   * axes resting at −1 (xpad's axes[4]/axes[5]). An axis observed parked on
   * its negative rail is flagged and remapped [−1, +1] → [0, 1]; unflagged
   * axes read standard unipolar (negative travel = released). Only axes 4/5
   * are ever scanned — the historical `altRt`/`pitchRail` flags that could
   * mute axes[2]/axes[3] are gone (a stick is never a trigger) — and pads
   * reporting `mapping === 'standard'` skip the heuristic entirely. Keyed
   * by pad OBJECT (WeakMap), not slot index: a driver hot-swapping
   * controllers mid-run keeps calibration on the device that earned it, and
   * a phantom device re-appearing in a slot never inherits its
   * predecessor's profile.
   */
  private readonly padProfiles = new WeakMap<object, { ltBipolar: boolean; rtBipolar: boolean }>();

  /**
   * Per-pad, per-axis consecutive idle-rail frames driving the latch above
   * (slot order: axes 4, 5). {@link PAD_RAIL_REST_FRAMES} frames of rail
   * rest (with buttons up and the left stick centred) confirm a slider.
   */
  private readonly padRailStreaks = new WeakMap<object, number[]>();

  /**
   * Spec 19 §2.1.6 / Spec 33 §2.3: which device last produced input.
   * `sampleInput()` flips this to `'gamepad'` on any above-deadband pad
   * activity and `'keyboard'` on any latched key; the touch deck flips it
   * to `'touch'` on any processed gesture. The HUD prompt glyphs follow it
   * (`[E]` / `(X)` / `[👆] TAP …`), and the on-screen touch deck auto-hides
   * (`.is-gamepad-hidden`, 300 ms fade) exactly while `'gamepad'` drives.
   */
  private inputSource: HudInputSource = 'keyboard';

  /**
   * Spec 19 §2.1.3 / ADR-2 brake-to-reverse latched state (buggy only).
   * Engaged at |v| ≤ {@link B2R_STATIONARY_V_MPS} with LT ≥
   * {@link B2R_ENGAGE_LT}; released the moment LT falls away or RT competes.
   */
  private reverseEngaged = false;

  /**
   * Spec 17 Phase 2 anti-jerk trigger filter: the gamma-shaped R2/L2 demand
   * smoothed per physics frame so launches and panic modulations ramp
   * continuously instead of stepping. Owned by `stepEntities()` (one advance
   * per frame — `sampleInput()` stays a stateless query).
   */
  private filteredThrottle = 0;
  private filteredBrake = 0;

  /** Frame-driven haptic clock (ms) + last `playEffect` timestamp (rate limit). */
  private rumbleClockMs = 0;

  /**
   * Spec 33 Phase 2 §2.2 — mobile touch deck (floating left virtual stick +
   * floating dynamic right look stick). Null when disabled or on non-touch
   * devices.
   */
  private touchInput: TouchInputController | null = null;

  /**
   * Spec 33 Phase 2: this frame's touch poll, taken ONCE per physics frame
   * in `stepEntities()` (`poll()` consumes the look accumulators, so
   * `sampleInput()` — which harnesses may call any number of times per frame
   * — reads this stash instead of polling again).
   */
  private lastTouchState: TouchInputState | null = null;

  /** Spec 33 Phase 2: unconsumed camera look radians from the touch deck. */
  private touchLookYawRad = 0;
  private touchLookPitchRad = 0;

  /**
   * Spec 33 Phase 5 §2.6 — tactile haptics engine (footfall / RCS / mining /
   * collision pulses over `navigator.vibrate`). Safe no-op on iOS Safari and
   * headless; the enable flag persists in `localStorage['LF_HAPTICS']`.
   */
  readonly haptics: TactileHaptics = new TactileHaptics();

  /** Spec 33 Phase 5 §2.5: last applied mobile scaling (null on desktop). */
  private mobileScaling: HardwareScalingOutcome | null = null;

  /** Spec 33 Phase 5 §2.5: render-loop frame-gate interval (0 = uncapped). */
  private mobileFrameGateMs = 0;

  /** Frame-gate bookkeeping for the `run()` render loop. */
  private lastGateTickMs: number | null = null;

  /** Haptic edge trackers: RCS valve latch, buggy airborne, bump-stop hit. */
  private hapticRcsLatched = false;
  private hapticBuggyAirborne: boolean | null = null;
  private hapticBuggyBottomedOut = false;

  /** Spec 33 §2.6: once-only audio-unlock gesture handlers (for dispose). */
  private audioUnlockHandlers: {
    target: { removeEventListener: (type: string, fn: unknown) => void };
    type: string;
    fn: unknown;
  }[] = [];

  private lastRumbleAt = Number.NEGATIVE_INFINITY;

  /**
   * Gamma-shaped trigger demands from the latest `sampleInput()` (pre-filter
   * driver intent). The haptic pump reads the emergency-brake and launch
   * thresholds off these; physics consumes the anti-jerk-filtered copies.
   */
  private lastThrottleDemand = 0;
  private lastBrakeDemand = 0;

  private lastFrameAt: number | null = null;
  private moveAccumulatorMs = 0;
  private lastScanAt: number | null = null;
  private lastMineAt = -Infinity;
  /**
   * Spec 25 §2.3: timestamp (ms) of the most recent mining-laser pulse — the
   * `isMining` signal fed to the NPC prospector fleet (a pulse keeps bots in
   * harass posture for their own linger window).
   */
  private lastMiningPulseAt = Number.NEGATIVE_INFINITY;
  private pendingTrades = 0;

  /**
   * Spec 19 §2.2: outcome of the most recent `mineNearestVein()` pull —
   * harness readback for vein id, credited mass, carrier and online flag.
   */
  private lastMiningOutcome: MiningOutcome | null = null;
  /** The most recent mining-laser burst payload (null before the first pull). */
  private lastMiningLaser: MiningBeamEffect | null = null;
  /**
   * Spec 19 §2.2.1: local single-player inventory ledger (`REGOLITH`-style
   * uppercase symbols, mirroring the server's `inventory` shape). Online the
   * server's `mine_result`/`trade_confirmed` frames overwrite it authorita-
   * tively; offline it IS the inventory the trade terminal reads.
   */
  private readonly localInventory = new Map<string, number>();

  /**
   * Spec 21 §2.4: nearest vault security terminal inside
   * {@link VAULT_TERMINAL_RANGE_M}, refreshed every HUD tick.
   */
  private nearestVaultTerminal: VaultTerminalRecord | null = null;
  /** Vault doors whose state we've already announced (toasts once per door). */
  private readonly announcedVaults = new Set<string>();

  /**
   * Spec 21 §2.6: has any qualified gamepad produced above-deadband input
   * since boot? Drives the dormant `PRESS ANY BUTTON ON CONTROLLER TO
   * ACTIVATE` prompt and the one-shot `GAMEPAD ACTIVE: <id>` toast.
   */
  private gamepadLatched = false;
  /** Id of the pad currently latched ('' before the first latch). */
  private gamepadLatchedId = '';
  /** Cooldown so the dormant prompt re-shows at most every few seconds. */
  private gamepadPromptCooldown = 0;
  /**
   * Spec 25 §2.3: cooldown gate on the rival-bot comms channel so a fleet of
   * prospectors can't drown the HUD (every broadcast reaches the rolling log;
   * only the on-screen comms popup is rate-limited).
   */
  private npcCommsCooldown = 0;
  /** Rolling log of NPC bot broadcasts (harness readback via {@link getNPCBotCommsLog}). */
  private readonly npcBotCommsLog: CommsDialogue[] = [];
  /** Static POI layer cache (bases/portals/veins/craters — built once). */
  private mapStaticPois: TopoMapPOI[] | null = null;
  /** Seconds since the last full tactical-map POI rebuild. */
  private mapRefreshTimer = 0;

  private readonly remotes = new Map<string, RemoteAvatar>();
  private readonly claimMarkers = new Map<string, Mesh>();
  private factionBases: FactionBases | null = null;
  private tunnelNetwork: TunnelNetwork | null = null;
  private railSystem: RailSystem | null = null;
  private trainState = { mode: 'cruising' as 'cruising' | 'dwelling', timer: 0 };
  private cargoSiphonCooldown = 0;
  /** Spec 17 Phase 4: Earth track environment (built on first enable). */
  private provingGrounds: ProvingGroundsScene | null = null;
  /** Active environment: lunar surface vs. Earth proving grounds. */
  private envMode: EnvironmentMode = 'lunar_frontier';
  /** Terrain mesh hidden (not disposed) while the track mode is active. */
  private lunarTerrainHidden = false;
  private buggyBeacon: Mesh | null = null;
  private baseBeacon: Mesh | null = null;
  private veinBeacon: Mesh | null = null;
  /** Beacon materials, pulsed every frame (alpha sine — spec 14 §3.4). */
  private readonly beaconMaterials = new Map<string, StandardMaterial>();

  /**
   * Onboarding state machine (spec 14 §3.5): a step is done once its trigger
   * has fired; `firstIncomplete()` is the active step shown by the HUD.
   */
  private readonly tutorialDone = new Set<TutorialProgressStep>();
  private tutorialWasAirborne = false;
  private tutorialHopped = false;
  private tutorialTravelM = 0;
  private tutorialPrevPos: { x: number; y: number } = { x: 0, y: 0 };

  private scannerReadout: HudScannerReadout = { found: false, message: 'SCANNING…' };
  private nearestVein: ResourceVein | null = null;
  private nearestVeinRangeM: number | null = null;
  /** Long-range nav target (TASK-PLAY-063c) — best vein within NAV_SCAN_RANGE_M. */
  private navVein: ResourceVein | null = null;
  private navVeinRangeM: number | null = null;
  /** Spec 32 §2.6: selected POI nav target id (`NAV_POI_DIRECTORY`), null = none. */
  private navTargetId: string | null = null;

  private started = false;
  private initialized = false;
  private disposed = false;
  private domAttached = false;

  /**
   * Spec 25 §2.5: the owned procedural audio engine. Constructed eagerly
   * (constructor touches no Web Audio API) and graph-initialised in `init()`;
   * headless runs transparently ride the internal mock context. Null only
   * after `dispose()`.
   */
  private audio: LunarAudioSystem | null = new LunarAudioSystem();
  /** Footfall odometer: last suit position sample (physics frame x/y). */
  private audioFootPrev: { x: number; y: number } | null = null;
  /**
   * Spec 31 Phase 4: previous frame's grounded flag — the bounding touchdown
   * (hydraulic compression) and push-off launch (pneumatic crack) cues are
   * edges, not odometer hits. Null = no baseline yet (spawn / mode change).
   */
  private audioFootPrevGrounded: boolean | null = null;
  /** Metres walked since the last `playFootstep()` thump. */
  private audioFootTravelled = 0;
  /**
   * Spec 35 §2.3: previous frame's airborne-tuck latch (`acrobaticRoll`) —
   * the pneumatic compression hiss fires on the rising edge and re-arms on
   * release or touchdown.
   */
  private tuckCompressPrevLatched = false;
  /**
   * Spec 35 §2.3: extension pre-landing latch click — fires once per arc on
   * the rising edge of `SuitState.hurryPreLanding`, re-armed by the next
   * grounded frame (physics pins the signal false whenever boots are down).
   */
  private preLandingLatchFired = false;
  /**
   * Spec 32 §2.3.3: plume/hiss re-arm clock while `SuitState.rcsBoostActive`
   * holds — the 0.22 s cold-gas burst cadence for the PLSS backpack vents.
   */
  private rcsBoostFxClock = 0;
  private static readonly RCS_BOOST_FX_REARM_S = 0.22;
  /** Wall-clock ms until which the mining-laser loop keeps burning. */
  private miningAudioUntilMs = Number.NEGATIVE_INFINITY;

  // -- Spec 29 Phase 5: climbing cadence / summit / landmark state --------------
  /** Ms elapsed since the last `playLadderStep()` rung-contact click. */
  private climbCadenceMs = 0;
  /** Previous frame's latch state — the summit hand-off is an edge. */
  private climbWasLatched = false;
  /** Landmark banner armed until the player next arrives at Relay 04. */
  private climbLandmarkArmed = true;

  /** Scratch vector for remote-avatar placement (no per-frame allocation). */
  private readonly scratch = new Vector3(0, 0, 0);

  constructor(options: ClientAppOptions = {}) {
    this.options = options;
    this.moveInterval = Math.max(10, options.moveIntervalMs ?? MOVE_INTERVAL_MS);
    this.world = new WorldScene({
      seed: options.seed ?? 'mala-voyage-2431',
      ...(options.terrainSize !== undefined ? { terrainSize: options.terrainSize } : {}),
      ...(options.terrainResolution !== undefined
        ? { terrainResolution: options.terrainResolution }
        : {}),
      silent: options.silent ?? false,
    });
    this.network = options.network ?? null;
    this.ownsNetwork = options.network === undefined && options.autoConnect !== false;
    if (this.network === null && this.ownsNetwork) {
      // Owned client: constructed here, connected in `init()` (endpoint comes
      // from options.wsUrl, else WS_URL / location.host per spec 13 §6).
      this.network =
        options.wsUrl !== undefined && options.wsUrl.length > 0
          ? new NetworkClient({ url: options.wsUrl })
          : new NetworkClient();
    }
    this.hud = options.hud ?? null;
    // Spec 32 §2.6: dev-console hook — `setNavTarget('citadel')` from the
    // browser console selects the HUD gold nav pin target.
    const win = (globalThis as unknown as { window?: Record<string, unknown> }).window;
    if (win !== undefined) {
      win['setNavTarget'] = (query: string | null): boolean => this.setNavTarget(query);
    }
  }

  // -- lifecycle ----------------------------------------------------------------

  /**
   * Boot the stack: engine + scene, local entities, traversal graph, HUD,
   * network wiring, DOM input. `canvasOrEngine` accepts a canvas (browser)
   * or a raw Babylon engine such as `NullEngine` (CI); omitted falls through
   * to WorldScene's own headless fallback.
   */
  async init(canvasOrEngine?: unknown): Promise<this> {
    if (this.disposed) throw new Error('ClientApp: init() after dispose()');
    if (this.initialized) return this;

    this.world.init(canvasOrEngine as never);

    // Spec 33 Phase 5 §2.5 — clamp mobile DPR before the first frame renders:
    // Balanced pins DPR_effective ≤ 1.5, Battery Saver scales to 1.5 (~720p)
    // with a 30 FPS loop gate, High Fidelity allows native DPR up to 2.0.
    // Desktop / headless runs are untouched unless a profile is forced.
    this.applyMobilePerformance();

    const ground: GroundElevationFn = (x, y) => this.groundAt(x, y);
    const scene = this.world.getScene();
    const spawn = this.resolveSpawn();
    this.tutorialPrevPos = { x: spawn.x, y: spawn.y };

    this.suit = new EvaSuitAvatar({
      groundElevation: ground,
      headlight: true,
      namePrefix: 'eva-local',
      initial: { x: spawn.x, y: spawn.y, z: ground(spawn.x, spawn.y) },
    }).init(scene);

    const [bx, by] = BUGGY_PARK_OFFSET;
    this.buggy = new OpenBuggy({
      groundElevation: ground,
      namePrefix: 'buggy-local',
      x: spawn.x + bx,
      y: spawn.y + by,
      heading: 0,
      headlights: true,
    }).init(scene);

    const snapshot = this.world.getSnapshot();
    if (snapshot !== null) {
      // Infrastructure layer (spec 14 §3.3): faction bases, tunnel network,
      // and rail system are built from the generated world snapshot — never
      // invented client-side.
      this.factionBases = new FactionBases(snapshot).init(scene);
      this.tunnelNetwork = new TunnelNetwork(snapshot).init(scene);
      // Spec 25 §2.1: rail roadbeds are clamped against generator terrain
      // truth so ballast berms (never floating steel) fill craters/hollows.
      this.railSystem = new RailSystem(snapshot, {
        elevationAt: (x: number, y: number) => this.world.getWorldGenerator().elevationAt(x, y),
      }).init(scene);
      
      // Spec 21 §2.3: automated freight train consist on primary line
      if (snapshot.railRoutes.length > 0) {
        const routeId = snapshot.railRoutes[0].id;
        const loco = this.railSystem.spawnCart(routeId, { kind: 'locomotive', mass: 12000 });
        if (loco) loco.physics.setDistance(20);
        const h1 = this.railSystem.spawnCart(routeId, { kind: 'hopper', load: 3000 });
        if (h1) h1.physics.setDistance(16.5);
        const h2 = this.railSystem.spawnCart(routeId, { kind: 'hopper', load: 3000 });
        if (h2) h2.physics.setDistance(13);
      }

      // Spec 25 §2.3 / §3.1: autonomous rival-prospector fleet staged across
      // the local resource sectors (3–6 bots, one per fictional faction).
      // Meshes register as world entities + shadow casters inside the spawn
      // call; teardown runs with the world itself (`world.dispose()`).
      this.world.spawnNPCBotFleet({
        around: spawn,
        ...(this.options.npcBotCount !== undefined ? { count: this.options.npcBotCount } : {}),
      });
    }
    this.traversal =
      snapshot !== null
        ? TraversalController.fromSnapshot(snapshot, { startAt: { x: spawn.x, y: spawn.y } })
        : new TraversalController({
            id: 'origin',
            kind: 'junction',
            name: 'Origin',
            position: { x: spawn.x, y: spawn.y, z: 0 },
            links: [],
          });

    // Shadow casters (spec 14 §3.3): local entities and base furniture drop
    // crisp vacuum shadows; registration is idempotent and a no-op when the
    // shadow generator is disabled.
    this.world.registerShadowCasters(this.suit.getMeshes());
    this.world.registerShadowCasters(this.buggy.getMeshes());
    if (this.factionBases !== null) {
      this.world.registerShadowCasters(this.factionBases.getMeshes());
    }

    // Waypoint beacons (spec 14 §3.4): translucent pulsing columns over the
    // three navigation targets. The vein beacon starts disabled — it lights
    // only while the scanner holds a lock.
    this.buggyBeacon = this.buildBeacon('buggy', 0x56 / 255, 0xe0 / 255, 1, this.buggy.getPosition());
    const homeBase = this.nearestBaseTo({ x: spawn.x, y: spawn.y });
    if (homeBase !== null) {
      this.baseBeacon = this.buildBeacon('base', 1, 0xcc / 255, 0x55 / 255, homeBase.position);
    }
    this.veinBeacon = this.buildBeacon('vein', 0x5c / 255, 0xe6 / 255, 0xa4 / 255, { x: spawn.x, y: spawn.y, z: 0 });
    this.veinBeacon.setEnabled(false);

    if (this.hud === null && this.options.createHud !== false) {
      // Browser (or harness with an injected global document) gets the DOM
      // overlay; a headless run without any document simply runs bare.
      const doc = (globalThis as { document?: Document }).document;
      if (doc !== undefined && doc !== null) {
        this.hud = new LunarHUD({
          document: doc,
          onTrade: (request) => this.submitTrade(request),
          // Spec 24 Phase 5 §3.3 — [🔄 Replay] restarts the arrival.
          onReplayIntro: () => this.replayIntro(),
          // Spec 25 §2.5 — the in-HUD audio mixer drives the engine.
          onAudioVolumes: (volumes) => this.audio?.setVolumes(volumes),
        });
      }
    }

    // Spec 37 Phase 4: buggy workshop layer. The upgrade facade restores the
    // persisted build, binds it into the chassis visuals AND the traversal
    // physics (Phase 2/3 contracts), and mounts the holographic garage
    // terminal beside the HUD. Headless runs without any document keep
    // bookkeeping-only state (no modal is constructed).
    if (this.buggyUpgrades === null) this.buggyUpgrades = new BuggyUpgradeSystem();
    this.buggyUpgrades.load();
    const restoredBuild = this.buggyUpgrades.getInstalled();
    const restoredStats = this.buggy.applyUpgrades(restoredBuild);
    // Legacy-constants law (`setUpgradeStats` contract): a rover that has
    // never been bound keeps its pre-Spec-37 physics. A factory-stock save
    // therefore binds nothing at boot — the first non-stock purchase binds
    // through `commitGaragePurchase`. Only restored non-stock builds bind
    // here, so a fresh player's drive laws stay bit-identical to Spec 36.
    if (
      restoredBuild.cargo_bed > 1 ||
      restoredBuild.powertrain > 1 ||
      restoredBuild.suspension > 1 ||
      restoredBuild.mining_suite > 1
    ) {
      this.buggy.physics.setUpgradeStats(restoredStats);
    }

    if (this.hud !== null) {
      const garageDoc = (globalThis as unknown as { document?: Document }).document;
      if (garageDoc !== undefined && garageDoc !== null) {
        this.garageTerminal = new GarageTerminalUI({
          document: garageDoc as unknown as GarageTerminalDoc,
          upgradeSystem: this.buggyUpgrades,
          getBalance: () => this.getCreditBalance(),
          audio: {
            cashRegister: () => this.audio?.playCashRegisterChime(),
            pneumaticClank: () => this.audio?.playPneumaticClank(),
            weldingBuzz: () => this.audio?.playWeldingBuzz(),
          },
          onPurchaseSuccess: (result) => this.commitGaragePurchase(result),
          onClose: () => this.hudFeedback('garage terminal closed — drive safe', 'info'),
        });
      }
    }

    // Spec 46 Phase 4: avatar customizer modal (palette / crest / callsign)
    // with live preview on the local EVA suit + open buggy. Built beside the
    // garage terminal; Apply funnels through the Phase 3 SET_HERALDRY lane.
    const customizerDoc = (globalThis as unknown as { document?: Document }).document;
    if (customizerDoc !== undefined && customizerDoc !== null) {
      this.customizer = new AvatarCustomizerUI({
        document: customizerDoc as unknown as AvatarCustomizerDoc,
        getHeraldry: () => this.localHeraldry,
        onPreviewChange: (heraldry) => this.previewLocalHeraldry(heraldry),
        onApply: (heraldry) => this.commitLocalHeraldry(heraldry),
        onClose: () => {
          // Dismiss after previewing: roll the entities back to the
          // authoritative heraldry — a no-op when Apply already synced.
          this.restoreLocalHeraldryPreview();
          this.hudFeedback('customizer closed — livery kept', 'info');
        },
      });
    }

    // Spec 48 Phase 4: delegation console modal (COLONY selector, order
    // deck with AUTO-REPEAT, OPEN ORDERS / QUEUE, [Take Manual Control],
    // "While You Were Away" briefing). Built beside the garage/customizer;
    // presses funnel through `issueDelegationFromConsole` → the DELEGATE lane.
    const delegationDoc = (globalThis as unknown as { document?: Document }).document;
    if (delegationDoc !== undefined && delegationDoc !== null) {
      this.delegationConsole = new DelegationConsoleUI({
        document: delegationDoc as unknown as DelegationConsoleDoc,
        getBases: () => this.getOwnPersistentBases(),
        getOpenOrders: () => this.getOpenDelegationOrders(),
        getQueuedOrders: () => this.getQueuedDelegationDrafts(),
        getAwayBriefing: () => this.getAwayBriefing(),
        onIssueOrder: (request) => this.issueDelegationFromConsole(request),
        onCancelOrder: () => this.cancelDelegationFromConsole(),
        onTakeControl: () => this.takeManualControlFromConsole(),
        onClose: () => this.hudFeedback('delegation console closed — orders keep working', 'info'),
      });
    }

    // Spec 18 §5/§7 — narrative quest layer. The tutorial quest ships with
    // populated world coordinates: the survey-beacon perimeter (spawn), the
    // nearest surveyed mineral vein, the parked buggy, and the faction
    // exchange terminal (nearest faction base). The hint arrow renders the
    // active objective in 3D / on the screen edge; quest callbacks drive the
    // comms terminal and the mission checklist.
    this.questEngine = new QuestEngine({
      ...(this.options.questStorage !== undefined
        ? { storage: this.options.questStorage }
        : {}),
      ...(this.options.startQuest === false ? { autosave: false } : {}),
    });
    this.questEngine.onCommsReceived((dialogue) => {
      this.lastComms = dialogue;
      this.hud?.showComms(dialogue);
      // Spec 25 §2.5: sonify every narrative transmission on arrival.
      this.playCommsChirp(dialogue.audioTone);
    });
    this.questEngine.onObjectiveUpdated(() => this.pushQuestStageToHud());
    this.questEngine.onStageAdvanced(() => {
      this.pushQuestStageToHud();
      this.syncQuestDashboardTelemetry();
    });
    this.questEngine.onQuestCompleted((payload: QuestCompletedPayload) => {
      this.questRewardCredits = payload.rewardCredits;
      this.hud?.showFeedback(
        `QUEST COMPLETE · +${payload.rewardCredits} cr · +${payload.rewardXp} xp`,
        'success',
      );
      this.pushQuestStageToHud();
    });
    this.hintArrowSystem = new HintArrowSystem({
      scene: this.world.getScene(),
      onHudUpdate: (payload) => this.hud?.updateHintArrow(payload),
    });
    // Spec 28 Phase 2 §2.1 — FTUE production boot pipeline. When configured
    // (the browser entry point passes `autoAttachIntroDirector: true`), mount
    // the transport lander in WorldScene, attach the arrival director, and
    // resolve the URL/storage launch decision through `launchIntroFromUrl()`:
    // first visit (no completion flag) or `?intro=1` → orbit cinematic;
    // otherwise spawn directly on the surface.
    const introAutoAttached = this.autoAttachIntroArrival();
    const introLaunch: 'intro' | 'skipped' | 'manual' = introAutoAttached
      ? this.launchIntroFromUrl()
      : 'manual';
    // Spec 24 Phase 4 §2.6: when the intro director owns the first moments,
    // defer the tutorial quest until boots touch regolith — either via the
    // explicit `deferQuestUntilIntroComplete` option (harness wiring) or an
    // auto-booted cinematic (production FTUE). The boots-on-regolith handoff
    // (`handleIntroCompleted`) bridges Quest 1 with the dispatch comms and
    // the 3D hint arrow the moment the ramp walkout lands.
    const questDeferred =
      this.options.deferQuestUntilIntroComplete === true || introLaunch === 'intro';
    if (this.options.startQuest !== false && !questDeferred) {
      this.questEngine.startQuest(this.buildTutorialQuestOptions());
    }
    this.questFootPrev = { x: spawn.x, y: spawn.y };
    this.questBuggyPrev = null;
    this.pushQuestStageToHud();

    this.wireNetwork();
    this.attachDomInput();
    this.attachGamepadHotplug();
    // Spec 33 Phase 2 §2.2: mount the mobile touch deck (injected harness
    // instance, or auto-built on touch-capable browsers).
    this.initTouchDeck();

    // Spec 25 §2.5: procedural audio boot. Autoplay-policy-safe (the context
    // stays suspended until the first pointer/key gesture in browsers) and
    // mock-backed headless, so smoke suites never touch a real AudioContext.
    // The HUD mixer panel is the single source of truth for fader defaults.
    if (this.audio === null) this.audio = new LunarAudioSystem();
    if (this.hud !== null) this.audio.setVolumes(this.hud.getAudioVolumes());
    this.audio.setAudioMode('vacuum');
    void this.audio.init().catch(() => undefined);
    // Spec 33 Phase 5 §2.6 — first-touch Web Audio unlock (mobile Safari /
    // Chrome refuse playback until a real gesture; the boot banner is the
    // affordance, the tap calls `audio.resume()` exactly once).
    this.attachMobileAudioUnlock();

    if (this.ownsNetwork && this.network !== null) {
      // Fire-and-forget: the `connected` handler performs the JOIN. A failed
      // first connect leaves the client's own backoff retrying.
      void this.network.connect().catch(() => undefined);
    }

    this.initialized = true;
    if (this.options.startInProvingGrounds === true) {
      // Spec 17 Phase 4: cold-start straight into the Earth track environment.
      this.enableProvingGrounds();
    }
    this.hudSay('surface suit');
    this.hud?.setConnection(this.network?.state ?? 'offline');
    this.refreshTutorialHud();
    if (this.network === null && !this.ownsNetwork) {
      this.log('no NetworkClient injected or owned — running single-player');
    }
    return this;
  }

  /**
   * Drive the app from `requestAnimationFrame` (browser) or a manual clock
   * (headless). One call == one frame: physics → camera → move-stream →
   * network interpolation → remote meshes → HUD.
   */
  update(timestamp: number = this.nowMs()): void {
    if (this.disposed || !this.initialized) return;
    if (this.lastFrameAt === null) this.lastFrameAt = timestamp;
    const dt = clamp((timestamp - this.lastFrameAt) / 1000, 0, 0.25);
    this.lastFrameAt = timestamp;

    // Spec 33 Phase 2 / Spec 34 Phase 2: advance the touch deck's damped-
    // spring thumbs and integrate the right look stick's continuous angular
    // velocity (ω·Δt) BEFORE the physics step, so the deltas emitted land in
    // this frame's `stepEntities()` poll.
    this.touchInput?.update(dt * 1000);

    // Gamepad hotkey edges run before the physics step so an X-press mounts
    // this frame rather than the next (stepEntities → sampleInput refreshes
    // the button snapshot for the following frame).
    this.pumpGamepadLatch(dt);
    this.pumpGamepadActions(dt, timestamp);
    // Spec 24 Phase 4 §2.6: during cinematic beats (orbit → ramp) the player
    // is not yet free — avatar input is locked and the suit is tethered to the
    // cabin interior so it rides down with the hull instead of walking off.
    if (this.isIntroCinematic()) {
      this.tetherAvatarToCabin();
    } else {
      this.stepEntities(dt);
    }
    this.stepRailSystem(dt);
    // Spec 25 §2.3: tick the autonomous rival-prospector fleet with this
    // frame's active player coordinates + mining state, then consume any
    // chassis-bump impulses the bots accrued against the player.
    this.stepNPCBots(dt);
    // Spec 26 §3.3 Phase 3: tick the heist director with this frame's rover
    // state (velocity-match envelope, vault timer, depot countdown). No-op
    // until enableTrainHeistDirector() has been called.
    this.stepTrainHeistDirector(dt);
    // Spec 36 §3 Phase 5: trading-post pump — arrival banner and the
    // automatic cargo transfer / credit settlement inside the 15 m delivery
    // envelope at (220, −180). Cheap planar distance; no-op everywhere else.
    this.stepTradingPostDelivery();
    // Spec 27 §3.4 Phase 4: export console pump — mount detection near the
    // caldera seat, gunner aim slew, in-flight canister tracking, and the
    // payout/confiscation bridge. No-op until a director exists.
    this.stepExportMinigameDirector(dt);
    // Spec 24 Phase 2: tick the arrival director with the frame dt so phase
    // transitions, lander effects and intro camera tracks advance in lockstep.
    this.introDirector?.update(dt);
    // Spec 25 §2.5: frame-boundary audio pump — cabin↔vacuum acoustics,
    // motor/crunch driving loop, mining-laser tail, suit footfall cadence.
    this.pumpAudio(dt);
    // Spec 29 Phase 5: ladder rung-step cadence, summit chime, Relay 04
    // landmark recognition, and the climbing altimeter tape.
    this.pumpClimbingTelemetry(dt);
    // Spec 24 §3.2: hold-to-skip — [Space] or Gamepad (B) accumulates a
    // radial skip meter; crossing the 1.2 s threshold skips to the next beat.
    this.pumpIntroSkipInput(dt);
    // Spec 24 Phase 4 §2.6: when boots touch regolith the director flips to
    // `completed` — fire the handoff (retract intro HUD, dust puff, bridge to
    // QuestEngine) exactly once per attached director.
    if (
      this.introDirector !== null &&
      this.introDirector.getPhase() === 'completed' &&
      !this.introCompletedHandled
    ) {
      this.introCompletedHandled = true;
      // Spec 24 §3.1 — persist completion so future boots spawn on the surface.
      this.markIntroCompleted();
      this.handleIntroCompleted();
    }
    // Spec 17 Phase 4: step the circuit lap-timing state machine with the
    // freshly stepped buggy pose and repaint the lap HUD panel.
    this.pumpLapTiming(dt);
    this.syncCamera(dt);
    this.pumpMoveStream(dt);
    // Clock-domain rule (ADR-013-2): NetworkClient interpolates against the
    // SAME clock it stamps snapshots with (its own `options.clock`, default
    // Date.now). Passing this frame's timestamp here would mix domains —
    // `nowMs()` is performance.now()-based in browsers — and the resulting
    // negative `since` extrapolates remote avatars to astronomical positions.
    this.network?.update();
    this.syncRemoteAvatars(dt);
    this.refreshScanner(timestamp);
    this.pumpVaultProximity();
    this.pumpTopoMap(dt);
    this.updateTutorialSensors();
    // Spec 18 §7 — quest sensors (foot/drive odometers + reach probes) run
    // after physics & camera sync so positions, positions-of-record and the
    // hint-arrow projection all consume this frame's state.
    this.updateQuestSensors();
    this.refreshHintArrow(timestamp);
    this.refreshWaypoints(timestamp);
    this.refreshHud();
    this.world.render();
  }

  /**
   * Start the engine render loop feeding `update()`. Idempotent.
   *
   * Spec 33 Phase 5 §2.5: on Battery Saver the loop is gated to the profile's
   * FPS target (30 FPS) — Babylon exposes no per-tier frame cap, so ticks
   * faster than the target interval are skipped outright. `update()` derives
   * its own clamped `dt` from the timestamp, so skipped ticks simply merge
   * into the next frame's step with no simulation drift.
   */
  run(): this {
    if (this.disposed || !this.initialized || this.started) return this;
    this.started = true;
    const gateMs = this.mobileFrameGateMs;
    this.lastGateTickMs = null;
    this.world.getEngine().runRenderLoop(() => {
      const now = this.nowMs();
      if (gateMs > 0 && this.lastGateTickMs !== null && now - this.lastGateTickMs < gateMs) {
        return;
      }
      this.lastGateTickMs = now;
      this.update(now);
    });
    this.log('client render loop running');
    return this;
  }

  /** Stop the render loop (keeping everything else alive; `run()` resumes). */
  stop(): this {
    if (this.disposed || !this.initialized) return this;
    this.started = false;
    try {
      this.world.getEngine().stopRenderLoop();
    } catch {
      /* engine already gone */
    }
    return this;
  }

  /** Resize the engine backbuffer to its canvas (browser window-resize hook). */
  resize(): void {
    if (this.disposed || !this.initialized) return;
    try {
      this.world.getEngine().resize();
    } catch {
      /* headless engines have nothing to resize */
    }
    // Spec 33 Phase 2: keep the touch deck's zone maths glued to the live
    // viewport (rotation / URL-bar collapse change innerWidth/Height).
    const win = (globalThis as {
      window?: { innerWidth?: number; innerHeight?: number };
    }).window;
    if (
      this.touchInput !== null &&
      typeof win?.innerWidth === 'number' &&
      typeof win.innerHeight === 'number'
    ) {
      this.touchInput.setViewport(win.innerWidth, win.innerHeight);
    }
  }

  // -- mobile performance & haptics (Spec 33 Phase 5 §2.5 / §2.6) -------------

  /**
   * Spec 33 Phase 5 §2.5 — resolve the active mobile performance profile
   * (explicit argument > `mobileProfile` option > persisted
   * `localStorage['LF_MOBILE_PROFILE']`) and push the resulting Babylon
   * `hardwareScalingLevel` onto the live engine, arming the render-loop FPS
   * gate with the profile target. Returns null (engine untouched) on
   * desktop/headless runs with no forced profile.
   */
  applyMobilePerformance(profile?: MobilePerformanceProfile): HardwareScalingOutcome | null {
    if (this.disposed) return null;
    const forced = profile ?? this.options.mobileProfile ?? null;
    if (forced === null && !isMobileDevice()) return null;
    const outcome = applyHardwareScaling(this.world.getEngine(), forced);
    this.mobileScaling = outcome;
    this.mobileFrameGateMs = outcome.frameGateMs;
    this.log(
      `mobile perf: ${outcome.profile} · DPR ${outcome.rawDpr} → ${outcome.effectiveDpr} · ` +
        `scaling ${outcome.scalingLevel.toFixed(3)} · ` +
        `fps gate ${outcome.frameGateMs > 0 ? `${Math.round(1000 / outcome.frameGateMs)} Hz` : 'off'}`,
    );
    return outcome;
  }

  /**
   * Spec 33 Phase 5 §2.5 — Settings-sheet entry point: persist the chosen
   * profile to `localStorage['LF_MOBILE_PROFILE']` and re-scale the live
   * engine immediately (no reload required).
   */
  setMobilePerformanceProfile(profile: MobilePerformanceProfile): HardwareScalingOutcome | null {
    writeMobileProfile(profile);
    if (!this.initialized || this.disposed) return null;
    return this.applyMobilePerformance(profile);
  }

  /** Last applied mobile scaling outcome (null before init / on desktop). */
  getMobileScaling(): HardwareScalingOutcome | null {
    return this.mobileScaling;
  }

  /**
   * Spec 33 Phase 5 §2.6 — first-touch Web Audio unlock. On mobile devices
   * reveals the `#audio-unlock` boot banner ("TAP TO ENGAGE…") and arms
   * once-only `touchstart` / `pointerdown` listeners that call
   * `audio.resume()` — the gesture the mobile autoplay policy demands — and
   * hide the banner. Fire-and-forget safe: `resume()` never rejects, so no
   * unhandled promise rejections on pre-gesture Safari.
   *
   * Returns true when unlock listeners were armed (mobile browsers only).
   */
  attachMobileAudioUnlock(): boolean {
    if (this.disposed) return false;
    const doc = (globalThis as { document?: Document }).document;
    if (doc === undefined || doc === null || typeof doc.addEventListener !== 'function') {
      return false;
    }
    const banner =
      typeof doc.getElementById === 'function' ? doc.getElementById('audio-unlock') : null;
    const mobile = isMobileDevice() || this.options.mobileProfile !== undefined;
    if (!mobile) {
      // Desktop: the banner is never relevant — keep it hidden and bail.
      if (banner !== null) banner.setAttribute('hidden', '');
      return false;
    }
    if (banner !== null) banner.removeAttribute('hidden');
    const unlock = (): void => {
      if (banner !== null) banner.setAttribute('hidden', '');
      void this.audio?.resume();
    };
    const handlers: {
      target: { removeEventListener: (type: string, fn: unknown) => void };
      type: string;
      fn: unknown;
    }[] = [];
    for (const type of ['touchstart', 'pointerdown'] as const) {
      try {
        doc.addEventListener(type, unlock, { once: true, passive: true });
        handlers.push({
          target: doc as unknown as {
            removeEventListener: (type: string, fn: unknown) => void;
          },
          type,
          fn: unlock,
        });
      } catch {
        /* hostile document — lazy resume on play calls still applies */
      }
    }
    this.audioUnlockHandlers = handlers;
    return handlers.length > 0;
  }

  // -- proving grounds track mode (Spec 17 Phase 4) --------------------------------

  /**
   * Switch into the Earth Proving Grounds environment (Spec 17 §3/§5):
   * builds the ~1,200 m circuit (lazily, once), hides the lunar terrain,
   * warps the buggy onto the start/finish line, flips the physics profile
   * to `ENV_EARTH_PROVING_GROUNDS` (1 g asphalt), and shows the lap-timing
   * HUD. Idempotent. The reverse is {@link disableProvingGrounds}.
   */
  enableProvingGrounds(): this {
    if (this.disposed || !this.initialized) return this;
    if (this.envMode === 'earth_proving_grounds') return this;

    if (this.provingGrounds === null) {
      this.provingGrounds = new ProvingGroundsScene({
        standaloneAtmosphere: false,
        silent: this.options.silent ?? false,
      }).init(this.world.getScene());
    }

    // Hide (not dispose) the lunar terrain + sky furniture so the track
    // reads as a self-contained Earth site; restoring restores them.
    const terrain = this.world.getTerrainMesh();
    if (terrain !== null) {
      terrain.setEnabled(false);
      this.lunarTerrainHidden = true;
    }

    // Warp the buggy onto the start/finish line, at rest, facing forward —
    // through the physics state itself (the single source of truth), using
    // the duck-typed access pattern established by the smoke harnesses.
    const seat = this.requireBuggy().physics as unknown as {
      state: {
        x: number; y: number; z: number; heading: number;
        vLong: number; vLat: number; vBody: number; yawRate: number;
        roll: number; pitch: number; airborne: boolean; rolled: boolean;
      };
    };
    const pose = this.provingGrounds.getStartPose();
    const st = seat.state;
    st.x = pose.x;
    st.y = pose.y;
    st.z = pose.z + 0.45;
    st.heading = pose.headingRad;
    st.vLong = 0;
    st.vLat = 0;
    st.vBody = 0;
    st.yawRate = 0;
    st.roll = 0;
    st.pitch = 0;
    st.airborne = false;
    st.rolled = false;

    // Terrestrial gravity + asphalt (Spec 17 §2.1) from the next substep.
    this.requireBuggy().physics.setEnvironment(ENV_EARTH_PROVING_GROUNDS);
    // Zero-dt update: refreshes the entity's cached state snapshot + mesh
    // transform without stepping physics (dt 0 executes no substeps).
    this.requireBuggy().update(0);

    this.provingGrounds.resetLapTiming();
    this.envMode = 'earth_proving_grounds';
    this.hud?.setLapPanelVisible(true);
    this.log('proving grounds: track mode live (earth gravity, lap timer armed)');
    return this;
  }

  /**
   * Switch back to the Lunar Frontier surface environment: restore the
   * terrain, put the buggy back on the lunar datum under lunar gravity, and
   * hide the lap-timing HUD. The circuit itself stays built (cheap toggle).
   */
  disableProvingGrounds(): this {
    if (this.disposed || !this.initialized) return this;
    if (this.envMode !== 'earth_proving_grounds') return this;
    this.envMode = 'lunar_frontier';

    const terrain = this.world.getTerrainMesh();
    if (terrain !== null && this.lunarTerrainHidden) {
      terrain.setEnabled(true);
      this.lunarTerrainHidden = false;
    }

    const spawn = this.resolveSpawn();
    const seat = this.requireBuggy().physics as unknown as {
      state: {
        x: number; y: number; z: number; heading: number;
        vLong: number; vLat: number; vBody: number; yawRate: number;
        roll: number; pitch: number; airborne: boolean; rolled: boolean;
      };
    };
    const st = seat.state;
    const [bx, by] = BUGGY_PARK_OFFSET;
    st.x = spawn.x + bx;
    st.y = spawn.y + by;
    st.z = this.world.getGroundHeightAt(st.x, st.y) + 0.45;
    st.heading = 0;
    st.vLong = 0;
    st.vLat = 0;
    st.vBody = 0;
    st.yawRate = 0;
    st.roll = 0;
    st.pitch = 0;
    st.airborne = false;
    st.rolled = false;

    // Restore the lunar preset (gravity 1.62, regolith μ, vacuum).
    this.requireBuggy().physics.setEnvironment(ENV_LUNAR_FRONTIER);
    this.requireBuggy().update(0);
    this.hud?.setLapPanelVisible(false);
    this.log('proving grounds: back on the lunar surface');
    return this;
  }

  /** Which environment the buggy is currently simulated in. */
  getEnvironmentMode(): EnvironmentMode {
    return this.envMode;
  }

  /** The track mode telemetry stream (null while lunar mode is active). */
  getLapTelemetry(): LapTelemetry | null {
    return this.envMode === 'earth_proving_grounds'
      ? this.provingGrounds?.getLapTelemetry() ?? null
      : null;
  }

  /** The built circuit (null until either mode method has built it). */
  getProvingGrounds(): ProvingGroundsScene | null {
    return this.provingGrounds;
  }

  /**
   * Ground the entities ride: the track surface in proving-grounds mode,
   * the lunar heightfield otherwise. Both buggy and suit read elevation
   * through this single seam.
   */
  private groundAt(x: number, y: number): number {
    if (this.envMode === 'earth_proving_grounds' && this.provingGrounds !== null) {
      return this.provingGrounds.getTrackElevation(x, y);
    }
    const surface = this.world.getGroundHeightAt(x, y);
    // Elevation of whichever physics body sits horizontally closest to the
    // sampled point (the buggy and the suit share this single ground seam;
    // `null` only before entities exist).
    const probeBodyZ = (): number | null => {
      const suit = this.suit;
      const buggy = this.buggy;
      if (suit !== null && buggy !== null) {
        const sp = suit.getPosition();
        const bp = buggy.getPosition();
        return Math.hypot(sp.x - x, sp.y - y) <= Math.hypot(bp.x - x, bp.y - y) ? sp.z : bp.z;
      }
      if (suit !== null) return suit.getPosition().z;
      if (buggy !== null) return buggy.getPosition().z;
      return null;
    };
    // Spec 29 Phase 3: the radio tower's +48 m observation gantry is walkable
    // floor while a body stands up at deck level — without it the summit
    // step-off pops the suit off the steel grating on the next physics
    // frame. The footprint is the 5 m hex deck (circumradius 2.5 + grate
    // edge tolerance); a surface walker under the spire is never floored 48 m
    // into the sky, and falling below the slab releases the floor so the
    // hatch descent keeps working. (Phase 4 refines hatch pass-through.)
    const tower = this.world.getRadioTower();
    if (tower !== null) {
      const seat = tower.getWorldPosition();
      if (Math.hypot(x - seat.x, y - seat.y) <= 2.6) {
        const deckZ = tower.getDeckElevation();
        const bodyZ = probeBodyZ();
        if (bodyZ !== null && bodyZ >= deckZ - 0.6) return Math.max(surface, deckZ);
      }
    }
    
    // Spec 38 Phase 5: Central Vertical Elevator Platform
    const rig = this.world.getCoreMiningRig();
    if (rig !== null) {
      const elevator = rig.getElevator();
      if (elevator !== null) {
        const deckZ = elevator.getPlatformGroundElevation(x, y, probeBodyZ() ?? undefined);
        if (deckZ !== null) return Math.max(surface, deckZ);
      }
    }

    // Spec 21 §2.4: once a body has descended into the tunnel/bunker
    // interior, the walkable floor is the bore/chamber interior, not the
    // surface heightfield overhead — otherwise one physics frame pops the
    // suit back into the sky and the vault terminal (3.5 m reach) can never
    // latch. The query body is the one horizontally closest to (x, y); a
    // surface body never sees the interior floor of the column beneath it.
    const network = this.tunnelNetwork;
    if (network === null) return surface;
    const z = probeBodyZ();
    if (z !== null && z < surface - 0.5) {
      const interior = network.getInteriorFloor({ x, y, z });
      if (interior !== null) return interior;
    }
    return surface;
  }

  /**
   * Per-frame lap-timing pump: step the circuit's state machine with the
   * buggy's live pose/speed and push the snapshot to the HUD.
   */
  private pumpLapTiming(dt: number): void {
    if (this.envMode !== 'earth_proving_grounds' || this.provingGrounds === null) return;
    const buggy = this.requireBuggy();
    const p = buggy.getPosition();
    const telemetry = this.provingGrounds.stepLapTiming(dt, p.x, p.y, buggy.getSpeed());
    this.hud?.updateLapTelemetry(telemetry);
  }

  /** Full teardown: entities, world, network, HUD, DOM listeners. Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stop();
    this.detachDomInput();
    this.detachGamepadHotplug();
    // Spec 33 §2.6: release the once-only audio-unlock gesture listeners
    // (already gone if they fired; guard mock DOMs lacking the remover).
    for (const handler of this.audioUnlockHandlers) {
      try {
        handler.target.removeEventListener?.(handler.type, handler.fn);
      } catch {
        /* listener already detached by the environment */
      }
    }
    this.audioUnlockHandlers = [];
    // Spec 33 Phase 2: tear the touch deck down (listeners + glass visuals).
    this.touchInput?.dispose();
    this.touchInput = null;
    this.lastTouchState = null;

    // Spec 47 Phase 1: rig.dispose() is idempotent and never throws; the
    // scene registry drops its refs right after (the world disposes next).
    for (const remote of this.remotes.values()) remote.dispose();
    this.remotes.clear();

    if (this.network !== null) {
      if (this.ownsNetwork) this.network.destroy();
    }
    this.network = null;

    for (const marker of this.claimMarkers.values()) {
      try {
        marker.material?.dispose();
        marker.dispose();
      } catch {
        /* world already gone */
      }
    }
    this.claimMarkers.clear();

    for (const beacon of [this.buggyBeacon, this.baseBeacon, this.veinBeacon]) {
      try {
        beacon?.material?.dispose();
        beacon?.dispose();
      } catch {
        /* world already gone */
      }
    }
    this.buggyBeacon = null;
    this.baseBeacon = null;
    this.veinBeacon = null;
    this.beaconMaterials.clear();

    this.suit?.dispose();
    this.buggy?.dispose();
    this.suit = null;
    this.buggy = null;
    // Spec 18 quest layer teardown: the hint-arrow meshes live in the world
    // scene; the engine is pure state. Both idempotent.
    this.hintArrowSystem?.dispose();
    this.hintArrowSystem = null;
    this.questEngine = null;
    this.lastComms = null;
    // Spec 26 §3.3: heist director teardown (state-only; the Citadel and
    // the Apex Express meshes go with their own systems / the world below).
    this.trainHeistDirector?.dispose();
    this.trainHeistDirector = null;
    // Spec 27 §3.4: export director teardown (state-only; the coilgun and
    // the traffic meshes go with their own systems / the world below).
    this.exportDirector?.dispose();
    this.exportDirector = null;
    // Infrastructure teardown before the world itself goes away (their meshes
    // live in the world scene; dispose() unparents and releases materials).
    this.factionBases?.dispose();
    this.tunnelNetwork?.dispose();
    this.railSystem?.dispose();
    this.factionBases = null;
    this.tunnelNetwork = null;
    this.railSystem = null;
    // Track mode teardown (meshes live in the world scene; its own dispose
    // unparents them — idempotent even after the world is gone).
    this.provingGrounds?.dispose();
    this.provingGrounds = null;
    // Spec 25 §2.5: tear the synthesis graph down before the HUD overlay
    // (idempotent; the mock context headless closes without a browser).
    this.audio?.dispose();
    this.audio = null;
    this.world.dispose();
    // Spec 37 Phase 4: garage modal first (its DOM lives beside the HUD),
    // then the facade handle (state-only, idempotent).
    this.garageTerminal?.dispose();
    this.garageTerminal = null;
    this.buggyUpgrades = null;
    // Spec 46 Phase 4: avatar customizer modal tears down beside the garage.
    this.customizer?.dispose();
    this.customizer = null;
    // Spec 48 Phase 4: delegation console modal tears down beside them.
    this.delegationConsole?.dispose();
    this.delegationConsole = null;
    this.hud?.dispose();
    this.hud = null;
  }

  // -- accessors ------------------------------------------------------------------

  getSuit(): EvaSuitAvatar {
    return this.requireSuit();
  }

  getBuggy(): OpenBuggy {
    return this.requireBuggy();
  }

  getHud(): LunarHUD | null {
    return this.hud;
  }

  /**
   * Spec 25 §2.5: the owned procedural audio engine (null after `dispose()`).
   * Headless runs get the mock-backed instance — every public call is safe.
   */
  getAudio(): LunarAudioSystem | null {
    return this.audio;
  }

  /** The attached arrival director, or null before {@link setIntroDirector}. */
  getIntroDirector(): IntroDirector | null {
    return this.introDirector;
  }

  /**
   * Attach (or clear) the Spec 24 first-time-arrival director. ClientApp owns
   * no `TransportLander`, so the caller constructs both and hands them in; once
   * attached, `update()` ticks the director every frame.
   */
  setIntroDirector(director: IntroDirector | null): this {
    if (this.disposed) return this;
    this.introDirector = director;
    // Spec 24 Phase 4 §2.6 — a fresh director gets a fresh handoff latch and,
    // when it animates the transport lander, a live avatar reader so walkout
    // completes on boots-on-regolith contact rather than by wall-clock.
    this.introCompletedHandled = false;
    if (director !== null) {
      director.setAvatarPositionProvider(() => this.activePosition());
    }
    return this;
  }

  /**
   * Spec 24 §3.1 / blueprint §5.1 — parse the intro-launch decision from URL
   * query params (or the injected `introQuery`):
   *
   *   • `intro=1`            → force playback regardless of storage.
   *   • `skip_intro=1` / `intro=0` → suppress the intro entirely.
   *   • `intro_phase=…`     → jump to a specific beat (`orbit`, `burn`,
   *                            `touchdown`, `depressurize`, `ramp`, `walkout`).
   *   • `intro_speed=…`     → timeScale multiplier (default 1.0).
   *
   * Returns whether the intro should play, plus the requested phase / speed.
   */
  parseIntroLaunch(): {
    play: boolean;
    phase?: IntroPhase;
    speed: number;
  } {
    const query = this.options.introQuery ?? this.readLocationSearch();
    const params = new URLSearchParams(query);
    const forceIntro = params.get('intro') === '1';
    const skipIntro =
      params.get('skip_intro') === '1' || params.get('intro') === '0';
    const alreadyCompleted = this.isIntroCompleted();

    const phaseRaw = params.get('intro_phase');
    const phase =
      phaseRaw !== null && VALID_INTRO_PHASES.has(phaseRaw as IntroPhase)
        ? (phaseRaw as IntroPhase)
        : undefined;

    const speedRaw = Number.parseFloat(params.get('intro_speed') ?? '1.0');
    const speed = Number.isFinite(speedRaw) && speedRaw > 0 ? speedRaw : 1.0;

    return {
      play: !skipIntro && (forceIntro || !alreadyCompleted),
      phase,
      speed,
    };
  }

  /** Spec 24 §3.1 — has the intro been completed in storage? */
  isIntroCompleted(): boolean {
    return this.introStorageBackend()?.getItem(INTRO_COMPLETED_KEY) === '1';
  }

  /** Spec 24 §3.1 — write `'1'` on completion (idempotent, headless-safe). */
  markIntroCompleted(): void {
    try {
      this.introStorageBackend()?.setItem(INTRO_COMPLETED_KEY, '1');
    } catch {
      /* storage unavailable / quota — persistence is advisory. */
    }
  }

  /** Spec 24 §3.4 [F8] — wipe the intro-completion flag (restart from Beat 1). */
  clearIntroCompletion(): void {
    try {
      this.introStorageBackend()?.removeItem(INTRO_COMPLETED_KEY);
    } catch {
      /* storage unavailable — nothing to clear. */
    }
  }

  /**
   * Spec 24 §3.1 — resolve the URL flags + storage and either start the intro
   * (attached director) or spawn the player directly on the surface.
   *
   * Returns `'intro'` when it started a cinematic, `'skipped'` when the
   * player spawned straight onto regolith. No-op (returns `'skipped'`) with
   * no attached director.
   */
  launchIntroFromUrl(): 'intro' | 'skipped' {
    const d = this.introDirector;
    if (d === null) return 'skipped';
    const decision = this.parseIntroLaunch();
    if (!decision.play) {
      this.spawnPlayerDirectly();
      return 'skipped';
    }
    d.timeScale = decision.speed;
    d.start(decision.phase ?? 'orbit');
    return 'intro';
  }

  /**
   * Spec 24 Phase 5 §3.3 — replay the arrival sequence: reset the director,
   * teleport the avatar back into the cabin spawn, and restart from 'orbit'.
   * Returns false when no director is attached.
   */
  replayIntro(): boolean {
    const d = this.introDirector;
    if (d === null || !this.initialized) return false;
    // §5.2 clean teardown — stop tweens/particles, close the ramp, idle.
    d.reset();
    // Teleport the avatar back into the cabin jump-seat spawn point.
    try {
      const anchor = babylonToWorld(d.getLander().getCabinSpawnPoint());
      this.requireSuit().setState({
        x: anchor.x,
        y: anchor.y,
        z: anchor.z,
        vx: 0,
        vy: 0,
        vz: 0,
        jumpImpulse: 0,
        isGrounded: true,
      });
    } catch {
      /* lander/hull absent — avatar stays put; the cinematic still restarts. */
    }
    this.introCompletedHandled = false;
    d.start('orbit');
    return true;
  }

  /**
   * Spec 28 Phase 2 §2.1 — production FTUE boot: mount the CEC transport
   * lander in WorldScene at the landing site (east of the spawn beacon, ramp
   * facing back across it) and attach an {@link IntroDirector} wired to the
   * lander, the CameraRig and the HUD. Idempotent, and a deliberate no-op
   * when a director has already been handed in via {@link setIntroDirector}
   * (manual / harness wiring always wins). Returns true when this call
   * performed the attachment.
   */
  private autoAttachIntroArrival(): boolean {
    if (this.options.autoAttachIntroDirector !== true) return false;
    if (this.disposed || this.introDirector !== null) return false;
    const spawn = this.resolveSpawn();
    // World frame (x, y, z-up) maps into the Babylon y-up frame as
    // (x, z, −y) — the inverse of CameraRig.babylonToWorld. The root is
    // planted exactly on the sampled terrain elevation so the deployed ramp
    // foot rests on the regolith datum.
    const lx = spawn.x + INTRO_LANDING_OFFSET_M;
    const ly = spawn.y;
    const lander = this.world.mountTransportLander({
      position: new Vector3(lx, this.groundAt(lx, ly), -ly),
      headingRad: 0,
    });
    const director = new IntroDirector({
      scene: this.world.getScene(),
      cameraRig: this.world.getCameraRig(),
      lander,
      ...(this.hud !== null ? { hud: this.hud as unknown } : {}),
      ...(this.options.introStorage !== undefined
        ? { storage: this.options.introStorage }
        : {}),
    });
    // setIntroDirector also arms the live avatar reader, so the walkout beat
    // completes on boots-on-regolith contact (WALKOUT_REACHED_REGOLITH_M).
    this.setIntroDirector(director);
    this.log('FTUE boot — transport lander mounted, intro director attached');
    return true;
  }

  getNetwork(): NetworkClient | null {
    return this.network;
  }

  getTraversal(): TraversalController | null {
    return this.traversal;
  }

  /** Faction base assemblies, or null before `init()`/without a snapshot. */
  getFactionBases(): FactionBases | null {
    return this.factionBases;
  }

  /** Tunnel network assembly, or null before `init()`/without a snapshot. */
  getTunnelNetwork(): TunnelNetwork | null {
    return this.tunnelNetwork;
  }

  /** Rail system assembly, or null before `init()`/without a snapshot. */
  getRailSystem(): RailSystem | null {
    return this.railSystem;
  }

  /**
   * Spec 25 §2.4: the derelict rival-team outpost system, or null before
   * `init()`/without a snapshot. Ruins are built inside `WorldScene.init()`;
   * this exposes the roster, territory query and surveyables for quests/HUD.
   */
  getRivalBases(): RivalBases | null {
    return this.world.getRivalBases();
  }

  /**
   * Spec 25 §2.4: which rival outpost's territory contains this world point
   * (null when none). `thresholdM` overrides every site's own perimeter.
   */
  isNearRivalBase(pos: { x: number; y: number }, thresholdM?: number): RivalBaseSite | null {
    return this.world.getRivalBases()?.isNearRivalBase(pos, thresholdM) ?? null;
  }

  /**
   * Spec 25 §2.3: the live autonomous NPC prospector fleet ([] before init /
   * after dispose). Telemetry per bot via `getTelemetry()`.
   */
  getNPCBots(): NPCProspectorBot[] {
    return this.world.getNPCBots();
  }

  /** Spec 25 §2.3: rolling log of rival-bot broadcasts (contest claims etc.). */
  getNPCBotCommsLog(): readonly CommsDialogue[] {
    return this.npcBotCommsLog;
  }

  isMounted(): boolean {
    return this.mode === 'buggy';
  }

  /** Which entity the local player currently drives. */
  getMode(): TravelMode {
    return this.mode;
  }

  /**
   * Spec 19 §2.2: the last successful mining pull (vein, credited kg,
   * carrier, online flag, toast text) — null before the first pull.
   */
  getLastMiningOutcome(): MiningOutcome | null {
    return this.lastMiningOutcome;
  }

  /** The most recent mining-laser burst payload (null before the first pull). */
  getLastMiningLaser(): MiningBeamEffect | null {
    return this.lastMiningLaser;
  }

  /**
   * Spec 19 §2.2.1: the local inventory ledger as a plain object keyed by
   * uppercase commodity symbol (server-vocabulary shape). Offline this IS
   * the player's inventory; online `mine_result`/`trade_confirmed` frames
   * overwrite entries authoritatively as they land.
   */
  getLocalInventory(): Record<string, number> {
    return Object.fromEntries(this.localInventory);
  }

  /** Credit `amountKg` of `resource` into the local ledger + HUD holdings. */
  private creditLocalInventory(resource: string, amountKg: number): void {
    if (!Number.isFinite(amountKg) || amountKg <= 0) return;
    const symbol = resource.toUpperCase();
    this.localInventory.set(symbol, (this.localInventory.get(symbol) ?? 0) + amountKg);
    this.hud?.updateInventory({ [symbol]: this.localInventory.get(symbol) ?? 0 });
  }

  /**
   * Overwrite local ledger entries from an authoritative server inventory
   * (welcome / mine_result / trade_confirmed payloads) — the server wins.
   */
  private syncLocalInventory(inventory: Record<string, number>): void {
    for (const [symbol, amount] of Object.entries(inventory)) {
      if (typeof amount === 'number' && Number.isFinite(amount)) {
        this.localInventory.set(String(symbol).toUpperCase(), amount);
      }
    }
  }

  isRunning(): boolean {
    return this.started;
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  remoteAvatarCount(): number {
    return this.remotes.size;
  }

  getRemoteAvatar(id: string): RemoteAvatar | undefined {
    return this.remotes.get(id);
  }

  /** Current scanner panel content (last computed readout). */
  getScannerReadout(): HudScannerReadout {
    return this.scannerReadout;
  }

  /** Closest vein to the active entity, or null when nothing is in range. */
  getNearestVein(): { vein: ResourceVein; rangeM: number } | null {
    if (this.nearestVein === null || this.nearestVeinRangeM === null) return null;
    return { vein: this.nearestVein, rangeM: this.nearestVeinRangeM };
  }

  /**
   * Long-range nav target (TASK-PLAY-063c): nearest non-regolith vein within
   * NAV_SCAN_RANGE_M, falling back to the nearest regolith; null when nothing
   * qualifies.
   */
  getNavVein(): { vein: ResourceVein; rangeM: number } | null {
    return this.navVein !== null && this.navVeinRangeM !== null
      ? { vein: this.navVein, rangeM: this.navVeinRangeM }
      : null;
  }

  /**
   * Spec 32 §2.6: select the persistent gold HUD nav pin target by fuzzy
   * text query against {@link NAV_POI_DIRECTORY} (`'citadel'`, `'corp'`,
   * `'hq'`, `'tower'`, `'radio'`, `'mass accelerator'`, `'gauss'`,
   * `'needle'`, `'landing'`, `'touchdown'`, `'outpost'`, `'canyon'`, …).
   * Passing `null`, an empty/whitespace string, or `'clear'` unsets the
   * target. Returns `true` when the query resolved (target set or cleared),
   * `false` when nothing matched — the previous target then stays armed.
   */
  setNavTarget(query: string | null | undefined): boolean {
    const q = (query ?? '').trim().toLowerCase();
    if (q.length === 0 || q === 'clear' || q === 'none' || q === 'unset') {
      this.navTargetId = null;
      return true;
    }
    const poi = matchNavPoi(q);
    if (poi === null) return false;
    this.navTargetId = poi.id;
    return true;
  }

  /** The armed POI nav target, or `null` when none is selected. */
  getNavTarget(): { id: string; name: string; position: { x: number; y: number } } | null {
    const poi = NAV_POI_DIRECTORY.find((p) => p.id === this.navTargetId) ?? null;
    if (poi === null) return null;
    return { id: poi.id, name: poi.name, position: { ...poi.position } };
  }

  /** The frame the movement stream would send right now. */
  currentMoveState() {
    return this.buildMoveState();
  }

  /**
   * Spec 19 §2.1.6 / Spec 33 §2.3: the device that produced the most recent
   * input — drives the HUD's `[E]` vs `(X)` vs `[👆] TAP` prompt glyph
   * choice and the touch-deck auto-hide arbiter.
   */
  getInputSource(): HudInputSource {
    return this.inputSource;
  }

  /** Active gamepad slot from the last scan (−1 = none). */
  getActiveGamepadIndex(): number {
    return this.activeGamepadIndex;
  }

  /** Spec 19 §2.1.3: whether brake-to-reverse currently drives the buggy. */
  isReverseEngaged(): boolean {
    return this.reverseEngaged;
  }

  // -- input ------------------------------------------------------------------------

  /**
   * Inject one key event (also what the DOM listeners call). Movement keys
   * latch into the held set; action keys fire once on down. Returns true
   * when the key belongs to the client (useful for `preventDefault`).
   */
  handleKeyInput(code: string, phase: 'down' | 'up'): boolean {
    if (this.disposed || typeof code !== 'string') return false;
    if (!this.initialized) return false;

    // Spec 28 Phase 2 §2.1 — [F8] is an always-available accessibility
    // hotkey (paired with the HUD [🔄 Replay] button): it wipes the intro
    // completion flag and replays the arrival from Beat 1 (orbit) with a
    // clean teardown, honouring the replay button's `replayIntro()` path.
    if (code === 'F8' && phase === 'down') {
      this.clearIntroCompletion();
      const d = this.introDirector;
      if (d !== null && !this.replayIntro()) {
        // Defensive fallback: `replayIntro` only refuses with no attached
        // loop state — restart the orbit beat by hand if it ever does.
        d.reset();
        d.start('orbit');
      }
      return true;
    }
    // Spec 24 Phase 5 §3.4 — beat-jump dev hotkeys (only when `devMode`):
    // `[1]`–`[5]` jump directly to orbit / burn / touchdown / depressurize /
    // ramp. Honoured on key-down, before any gameplay routing.
    if (this.options.devMode === true && phase === 'down') {
      const d = this.introDirector;
      const jumpPhase = INTRO_DEV_PHASE_KEYS[code];
      if (jumpPhase !== undefined) {
        if (d !== null) d.jumpToPhase(jumpPhase);
        return true;
      }
    }

    // Spec 37 Phase 4: while the garage terminal owns the screen it routes
    // every key (branch/tier navigation, purchase, dismissal). World inputs
    // stay parked exactly like the trade-terminal convention.
    const garageTerm = this.garageTerminal;
    if (garageTerm !== null && garageTerm.isOpen()) {
      return garageTerm.handleKey(code, phase);
    }

    // Spec 46 Phase 4: while the avatar customizer owns the screen it routes
    // every key (section cycling, palette/crest navigation, apply, dismiss) —
    // world inputs stay parked exactly like the garage terminal convention.
    const customizer = this.customizer;
    if (customizer !== null && customizer.isOpen()) {
      return customizer.handleKey(code, phase);
    }

    const tradeOpen = this.hud?.isTradeDialogOpen() ?? false;

    if (code === 'Escape') {
      // Spec 30 §2.3.1 — Escape is DECOUPLED from HUD duty for good: browsers
      // cancel pointer lock on Escape, so an Escape-driven UI toggle could
      // never work while looking around. It stays strictly modal dismissal
      // (intro skip, trade dialog, topo map, prompt clear). The HUD cycle
      // lives on [U]/[H] and the gamepad lanes below.
      if (phase === 'down') {
        // Spec 24 §3.2 — Escape immediately skips straight to Beat 6 /
        // completed while the intro is running.
        const d = this.introDirector;
        if (d !== null && d.isRunning()) {
          d.skipToFinish();
          return true;
        }
        if (tradeOpen) this.hud?.hideTradeDialog();
        else if (this.hud?.isBaseOverviewVisible() ?? false) this.hud?.hideBaseOverview();
        // Spec 21 §2.5: Escape dismisses the tactical map first.
        else if (this.hud?.isMapVisible() ?? false) this.hud?.hideMap();
        else this.hud?.clearPrompts();
      }
      return true;
    }

    // While the trade terminal is open the page-level keys are parked —
    // typing "REGOLITH" into the commodity select must not drive the suit.
    if (tradeOpen) return false;

    if (phase === 'up') {
      this.pressed.delete(code);
      return true;
    }

    const action = ACTION_KEYS[code];
    if (action !== undefined) {
      this.runAction(action);
      return true;
    }

    switch (code) {
      case 'KeyW':
      case 'KeyS':
      case 'KeyA':
      case 'KeyD':
      case 'Space':
      case 'ShiftLeft':
      case 'ShiftRight':
      case 'ArrowUp':
      case 'ArrowDown':
      case 'ArrowLeft':
      case 'ArrowRight':
        this.pressed.add(code);
        return true;
      default:
        return false;
    }
  }

  /**
   * Poll held keys + gamepad into one movement frame (public for tests).
   * Keyboard is digital; the gamepad adds analog axes on top (a stick inside
   * {@link GAMEPAD_DEADZONE} reads as centred, so the two never fight). The
   * pad's raw button snapshot is stashed for {@link pumpGamepadActions},
   * which owns rising-edge detection.
   *
   * Spec 19 additions (all idempotent — calling twice in a frame with the
   * same pad state yields the same result, so the harness may still sample
   * freely): active-pad re-locking + trigger rest-calibration (per-pad),
   * right-stick look pitch, brake-to-reverse latch (buggy), and the
   * keyboard-vs-gamepad input-source flip.
   */
  sampleInput(): ClientInputFrame {
    const p = this.pressed;
    // Right = +1, left = -1: physics `strafe` drives body-frame +y, which the
    // render mapping (worldToBabylon + rotation.y = PI/2 + heading) shows on
    // the right (spec 14 §3.1 — rectifies the old inverted A/D).
    // In buggy mode, ArrowUp/ArrowDown drive forward/reverse and ArrowLeft/ArrowRight steer.
    const keyForward = this.mode === 'buggy'
      ? (p.has('KeyW') || p.has('ArrowUp') ? 1 : 0) - (p.has('KeyS') || p.has('ArrowDown') ? 1 : 0)
      : (p.has('KeyW') ? 1 : 0) - (p.has('KeyS') ? 1 : 0);
    const keyStrafe = this.mode === 'buggy'
      ? (p.has('KeyD') || p.has('ArrowRight') ? 1 : 0) - (p.has('KeyA') || p.has('ArrowLeft') ? 1 : 0)
      : (p.has('KeyD') ? 1 : 0) - (p.has('KeyA') ? 1 : 0);
    // Right/ArrowRight increases heading = clockwise turn (spec 14 §3.1).
    const keyYaw = (p.has('ArrowRight') ? 1 : 0) - (p.has('ArrowLeft') ? 1 : 0);
    const keyPitch = (p.has('ArrowUp') ? 1 : 0) - (p.has('ArrowDown') ? 1 : 0);
    if (p.size > 0) this.inputSource = 'keyboard';

    const frame: ClientInputFrame = {
      forward: keyForward,
      strafe: keyStrafe,
      yaw: keyYaw,
      pitch: keyPitch,
      sprint: p.has('ShiftLeft') || p.has('ShiftRight'),
      jump: p.has('Space'),
      // Spec 32 §2.2: mid-air crouch/roll latch ([C] or left Ctrl).
      roll: p.has('KeyC') || p.has('ControlLeft'),
      brake: 0,
      reverse: false,
    };

    // Spec 33 Phase 2 §2.2: merge the touch deck's analog movement demand on
    // top of the keyboard base (the gamepad stages downstream read
    // `frame.forward/strafe/sprint`, so a touch gesture flows through the
    // same shaping). `lastTouchState` is the once-per-frame stash taken by
    // `pumpTouchInput()` — sampleInput() itself never consumes.
    const touch = this.lastTouchState;
    if (touch !== null && touch.isActive) {
      frame.forward = clamp(frame.forward + touch.forward, -1, 1);
      frame.strafe = clamp(frame.strafe + touch.strafe, -1, 1);
      if (touch.sprint) frame.sprint = true;
      // Spec 33 §2.2.4 (Phase 3): the action cluster's hold channels ride
      // the same frame. Jump follows the button press exactly, so a mid-air
      // re-tap is a clean rising edge for the Spec 32 PLSS boost (pitfall
      // #48), and roll feeds the acrobatic tuck valve unmodified.
      if (touch.jump) frame.jump = true;
      if (touch.roll) frame.roll = true;
    }

    // Poll the pad unconditionally so `pumpGamepadActions()` always has this
    // frame's button snapshot; while the trade terminal is parked the analog
    // axes sleep with the page keys (B still closes via the edge pump).
    const pad = this.pollGamepad();
    this.lastGamepadButtons = pad === null ? [] : pad.buttons.map((b) => b.pressed);
    if (
      pad === null ||
      (this.hud?.isTradeDialogOpen() ?? false) ||
      (this.garageTerminal?.isOpen() ?? false) ||
      (this.customizer?.isOpen() ?? false)
    ) {
      // Pad asleep (or absent): no driver demand, no haptic cue, no reverse.
      this.lastThrottleDemand = 0;
      this.lastBrakeDemand = 0;
      this.reverseEngaged = false;
      return frame;
    }
    // Spec 19 §2.1.2 rest-calibration runs before this frame's profile read
    // so a slider that completed its rail streak on the previous frame takes
    // effect immediately.
    this.calibratePadTriggers(pad);
    const profile = this.padProfiles.get(pad);

    const rawAxis = (index: number): number => {
      const v = pad.axes[index];
      if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
      return clamp(v, -1, 1);
    };
    // Spec 28 §2.4 — radial deadzone & re-normalisation on BOTH stick pairs
    // (dz 0.12, direction-preserving). Every stick channel below consumes the
    // re-normalised pair, so the dead cut happens once on the pair magnitude
    // instead of per axis, and a full push to the unit circle reads
    // magnitude 1.0 in every direction (diagonals included).
    const leftStick = gamepadRadialDeadzone(
      rawAxis(GAMEPAD_AXES.strafe),
      rawAxis(GAMEPAD_AXES.throttle),
    );
    const rightStick = gamepadRadialDeadzone(
      rawAxis(GAMEPAD_AXES.yaw),
      rawAxis(GAMEPAD_AXES.pitch),
    );
    const buttonValue = (index: number): number => {
      const v = pad.buttons[index]?.value;
      if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
      return clamp(v, 0, 1);
    };
    // Spec 19 §2.1.2 normalisation: a trigger axis whose rest was calibrated
    // on the negative rail (Linux xpad parks LT/RT at −1 when released) is
    // remapped [−1, +1] → [0, 1]; otherwise standard unipolar travel applies.
    //
    // Spec 25 §2.2.3 defensive trigger clamping: every axis trigger channel
    // resolves against the safe resting baseline {@link
    // TRIGGER_REST_BASELINE} (0.0 — matching the 0.0 initialisation of the
    // gamma-shaped demands and the anti-jerk filter state). An axis NOT yet
    // qualified as a bipolar slider reads pure unipolar travel ABOVE that
    // baseline with the strict 0.15 deadzone applied first, so a Linux
    // bipolar axis parked on its rail, or a slider drifting inside its rest
    // band, emits exactly 0.0 demand while untouched — never a forward-
    // throttle creep.
    const TRIGGER_REST_BASELINE = 0;
    const triggerFromAxis = (index: number, bipolar: boolean | undefined): number => {
      const v = rawAxis(index);
      if (bipolar === true) return clamp((v + 1) / 2, 0, 1);
      if (Math.abs(v) <= GAMEPAD_STICK_DEADZONE) return TRIGGER_REST_BASELINE;
      return clamp(v - TRIGGER_REST_BASELINE, 0, 1);
    };

    // Spec 19 §2.1.2 / Spec 28 §2.4: RT spans buttons[7].value and axes[5];
    // LT spans buttons[6].value and axes[4]. The historical axes[2] alt-RT
    // branch is gone — right-stick X is a stick, never a trigger.
    const rawThrottleTrigger = Math.max(
      buttonValue(GAMEPAD_BUTTONS.throttle),
      triggerFromAxis(GAMEPAD_AXES.linuxRtTrigger, profile?.rtBipolar),
    );
    const rawBrakeTrigger = Math.max(
      buttonValue(GAMEPAD_BUTTONS.brake),
      triggerFromAxis(GAMEPAD_AXES.linuxLtTrigger, profile?.ltBipolar),
    );

    // Spec 19 §2.1.6: any above-deadband pad command claims the HUD glyphs.
    // The radial output (Spec 28 §2.4) is non-zero exactly outside the dead
    // zone, so a zero-test on the re-normalised pairs IS the above-deadband
    // predicate — rail-parked pseudo-axes no longer count either.
    const stickActivity =
      leftStick.x !== 0 || leftStick.y !== 0 || rightStick.x !== 0 || rightStick.y !== 0;
    const anyButton = pad.buttons.some((b) => b.pressed === true || b.value > GAMEPAD_DEADZONE);
    if (stickActivity || anyButton) this.inputSource = 'gamepad';

    // Spec 17 §2.3.1 progressive trigger curves: T = R2^1.4, L2^0.8. The
    // shaped demand is stashed for the haptic pump (driver-intent threshold,
    // e.g. L2 ≥ 0.85 = emergency stop) while stepEntities() runs it through
    // the anti-jerk filter before the physics sees it.
    this.lastThrottleDemand = gamepadThrottleCurve(rawThrottleTrigger);
    this.lastBrakeDemand = gamepadBrakeCurve(rawBrakeTrigger);

    // Spec 25 §2.2.3 / Spec 28 §2.4: the throttle demand reads the radially
    // re-normalised left-stick pair — inside the radial dead zone it is
    // exactly 0 (never a scaled creep value feeding the physics throttle),
    // outside it is the re-normalised stick-Y (raw up is negative).
    const baseForward = frame.forward + leftStick.y * -1;

    // Spec 19 §2.1.3 / ADR-2 — brake-to-reverse (buggy only): stopped with a
    // held LT, LT pressure becomes proportional REVERSE throttle instead of
    // the service brake. It latches while LT is held (a rolling-back rover
    // keeps its throttle); LT release or a competing RT snaps back forward.
    if (this.mode === 'buggy') {
      const speed = this.buggy !== null ? this.buggy.getSpeed() : Number.POSITIVE_INFINITY;
      if (this.reverseEngaged) {
        if (rawBrakeTrigger < B2R_ENGAGE_LT || rawThrottleTrigger >= B2R_VETO_RT) {
          this.reverseEngaged = false;
        }
      } else if (
        rawBrakeTrigger >= B2R_ENGAGE_LT &&
        rawThrottleTrigger < B2R_VETO_RT &&
        speed <= B2R_STATIONARY_V_MPS
      ) {
        this.reverseEngaged = true;
      }
    } else {
      this.reverseEngaged = false;
    }

    if (this.reverseEngaged) {
      // The service brake reads 0 (physics would otherwise brake-veto the
      // drive torque at demand ≥ 0.5) and the haptic pump stops reading the
      // reverse pressure as an emergency stop.
      frame.forward = clamp(baseForward - gamepadBrakeCurve(rawBrakeTrigger), -1, 1);
      frame.brake = 0;
      frame.reverse = true;
      this.lastBrakeDemand = 0;
    } else {
      frame.forward = clamp(baseForward + this.lastThrottleDemand, -1, 1);
      frame.brake = this.lastBrakeDemand;
    }

    // Spec 17 §2.2.2 / Spec 28 §2.4: exponential steering ease (γ 1.6) on the
    // radially re-normalised left-stick X — the dead-band cut already
    // happened upstream on the PAIR magnitude, so this stage is pure ease.
    // Keyboard steering is digital and never passes through it.
    frame.strafe = clamp(
      frame.strafe + (keyStrafe === 0 ? gamepadEase(leftStick.x, GAMEPAD_STEER_GAMMA) : 0),
      -1,
      1,
    );
    // Right-stick yaw (Spec 14 §3.1, Spec 28 §2.4): the re-normalised X
    // passes through linearly. axes[2] is ALWAYS a stick — the historical
    // alt-RT mute is gone, a full-left hold is a real yaw command, not a
    // resting trigger.
    frame.yaw = clamp(frame.yaw + rightStick.x, -1, 1);
    // Spec 19 §2.1.4 / Spec 28 §2.4 — right-stick look pitch: exponential
    // ease (γ 1.5) on the radially re-normalised Y (deadband handled
    // upstream at 0.12 on the pair magnitude); stick-back (axes[3] negative)
    // looks UP (+pitch), the same sign ArrowUp produces. axes[3] is ALWAYS a
    // stick — the historical pitchRail mute is gone.
    frame.pitch = clamp(
      frame.pitch - gamepadEase(rightStick.y, GAMEPAD_LOOK_GAMMA),
      -1,
      1,
    );
    frame.sprint =
      frame.sprint ||
      (pad.buttons[GAMEPAD_BUTTONS.sprintLeft]?.pressed ?? false) ||
      (pad.buttons[GAMEPAD_BUTTONS.sprintLeftAlt]?.pressed ?? false);
    frame.jump = frame.jump || (pad.buttons[GAMEPAD_BUTTONS.jump]?.pressed ?? false);
    // Spec 32 §2.2: aloft, B/LB double as the acrobatic-roll latch — on the
    // ground the same buttons keep their trade/sprint roles, and the roll
    // channel is only ever consumed while the suit is airborne.
    frame.roll =
      (frame.roll ?? false) ||
      (pad.buttons[GAMEPAD_BUTTONS.trade]?.pressed ?? false) ||
      (pad.buttons[GAMEPAD_BUTTONS.sprintLeft]?.pressed ?? false);
    return frame;
  }

  // -- spec 33 mobile touch deck ---------------------------------------------------

  /**
   * Spec 33 Phase 2 §2.2 — mount the mobile touch deck. An injected
   * {@link ClientAppOptions.touchInput} instance wins (headless harness);
   * `null` disables the deck entirely; `undefined` auto-builds one ONLY on a
   * touch-capable browser (`ontouchstart` / `maxTouchPoints`), so desktop and
   * NullEngine runs never allocate or attach it. The viewport is seeded from
   * `window.innerWidth/Height` (refreshed by {@link resize}).
   */
  private initTouchDeck(): void {
    const injected = this.options.touchInput;
    if (injected === null) return;
    if (injected !== undefined) {
      this.touchInput = injected;
    } else {
      const win = (globalThis as {
        window?: {
          addEventListener?: unknown;
          innerWidth?: number;
          innerHeight?: number;
          ontouchstart?: unknown;
        };
      }).window;
      if (win === undefined || typeof win.addEventListener !== 'function') return;
      const nav = (globalThis as { navigator?: { maxTouchPoints?: number } }).navigator;
      const touchCapable =
        win.ontouchstart !== undefined || (nav?.maxTouchPoints ?? 0) > 0;
      if (!touchCapable) return;
      this.touchInput = new TouchInputController({
        viewportWidth: win.innerWidth ?? 1280,
        viewportHeight: win.innerHeight ?? 800,
      });
    }
    const win = (globalThis as {
      window?: { innerWidth?: number; innerHeight?: number };
    }).window;
    if (
      this.options.touchInput !== undefined &&
      typeof win?.innerWidth === 'number' &&
      typeof win.innerHeight === 'number'
    ) {
      this.touchInput.setViewport(win.innerWidth, win.innerHeight);
    }
    // Spec 33 §2.3: any processed touch instantly re-claims the input
    // source for `'touch'` and re-illuminates the deck (the gamepad
    // auto-hide is a suggestion, the thumb always wins it back).
    this.touchInput.onTouchActivity = (): void => {
      if (this.disposed) return;
      this.inputSource = 'touch';
      this.touchInput?.setVisible(true);
    };
    this.touchInput.attach();
    this.touchInput.setVisible(this.inputSource !== 'gamepad');
  }

  /**
   * Spec 33 Phase 2 / Phase 3 §2.3: the once-per-physics-frame touch poll.
   * Stashes the movement/sprint/hold state for `sampleInput()` and the look
   * radians for {@link applyTouchLookDeltas}, drains the cluster's one-shot
   * taps (smart ACTION / MAP / UI), and runs the tri-state arbiter: any
   * active touch claims `'touch'`, and the on-screen deck fades out
   * (`.is-gamepad-hidden`, 300 ms) exactly while a gamepad drives. Safe to
   * call with no deck (clears stash).
   */
  private pumpTouchInput(): void {
    if (this.touchInput === null) {
      this.lastTouchState = null;
      this.touchLookYawRad = 0;
      this.touchLookPitchRad = 0;
      return;
    }
    const state = this.touchInput.poll();
    this.lastTouchState = state;
    this.touchLookYawRad = state.yawDelta;
    this.touchLookPitchRad = state.pitchDelta;

    // Tri-state arbiter (§2.3): a REAL finger down on the deck claims the
    // glyph domain for touch. Passive afterglow (thumb spring settling)
    // deliberately does NOT re-claim — otherwise settling from
    // last screen swipe would keep stealing the source back from a
    // Bluetooth pad for a second after release. Fresh presses arrive via
    // `hasFingerDown()` plus the synchronous `onTouchActivity` callback;
    // gamepad / keyboard flips happen in `sampleInput()` / `runAction()`.
    if (this.touchInput.hasFingerDown()) this.inputSource = 'touch';

    // Phase 3: dispatch the discrete cluster taps. The smart ACTION button
    // re-derives its verb from live proximity at execution time, mirroring
    // the keyboard [E]/[X] priority chain, so a stale label can never fire
    // a stale action. While the trade terminal owns the screen only the
    // dismissal lane stays live (MAP closes it like [M]; parked buttons do
    // nothing else — mirroring the gamepad convention).
    const taps = this.touchInput.consumeActions();
    if (taps.length > 0) {
      this.inputSource = 'touch';
      const tradeOpen =
        (this.hud?.isTradeDialogOpen() ?? false) ||
        (this.garageTerminal?.isOpen() ?? false) ||
        (this.customizer?.isOpen() ?? false);
      for (const tap of taps) {
        this.dispatchTouchAction(tap, tradeOpen);
      }
    }

    // Auto-hide law: show the deck unless the gamepad is the live device.
    this.touchInput.setVisible(this.inputSource !== 'gamepad');
  }

  /**
   * Execute one discrete cluster tap (Spec 33 §2.2.4). Hold channels (jump
   * / roll) never arrive here — they ride the `ClientInputFrame`.
   */
  private dispatchTouchAction(tap: TouchActionId, tradeOpen: boolean): void {
    switch (tap) {
      case 'action':
        if (!tradeOpen) this.runContextualTouchAction();
        break;
      case 'map':
        this.toggleMap();
        break;
      case 'ui':
        // Spec 30 §2.3.2: same cycle lane as [U]/[H] and double-tap R3.
        if (!tradeOpen) this.cycleHudMode();
        break;
      case 'camera':
        // Spec 34 §2.2.2: `[🎥 VIEW]` — first / third / chase cycle with a
        // crisp 15 ms haptic tick confirming the perspective swap.
        if (!tradeOpen) {
          this.cycleCamera();
          this.haptics.uiTap();
        }
        break;
      default:
        // jump / roll: consumed through the analog frame.
        break;
    }
  }

  /**
   * Spec 33 §2.2.4 item 3: the top interactive target right now, in the
   * same priority order the keyboard [E]/[X] chain uses inside `runAction`
   * (ladder → security terminal → siphon → salvage → board/stow → mine →
   * trade), rendered as the smart button's label + icon. `null` parks the
   * button. `refreshHud()` mirrors this onto the deck every HUD frame.
   */
  private contextualTouchAction(suit: EvaSuitAvatar): ContextualAction | null {
    if (this.mode === 'buggy') {
      if (this.getSiphonableCart() !== null) {
        return { icon: '\u{1F4E6}', label: 'INTERCEPT', active: true };
      }
      return { icon: '\u{1F6B6}', label: 'DISMOUNT', active: true };
    }
    // Radio tower ladder (Spec 29): latch state outranks everything on foot.
    if (suit.getState().ladderLatchActive === true) {
      return { icon: '\u{1FA9C}', label: 'RELEASE', active: true };
    }
    const radioTower = this.world.getRadioTower();
    if (radioTower !== null) {
      if (radioTower.isNearLadderBase(suit.getPosition())) {
        return { icon: '\u{1FA9C}', label: 'CLIMB', active: true };
      }
      if (radioTower.isNearTopHatch(suit.getPosition())) {
        return { icon: '\u{1FA9C}', label: 'DESCEND', active: true };
      }
    }
    if (this.mode === 'suit' && this.nearestVaultTerminal !== null) {
      return { icon: '\u{1F5A5}️', label: 'INTERFACE', active: true };
    }
    // Spec 36 Phase 2: vault-car catwalk cargo verbs — the smart button
    // becomes 🔓 UNCLAMP CARGO at a cradle and 🎯 THROW CARGO in the
    // carry stance (the touch lane of the fire button).
    const heistDirector = this.trainHeistDirector;
    if (heistDirector !== null && heistDirector.isPlayerOnBoard()) {
      if (heistDirector.isCarryingCargo()) {
        return { icon: '\u{1F3AF}', label: 'THROW CARGO', active: true };
      }
      if (heistDirector.nearestCargoPickup() !== null) {
        return { icon: '\u{1F513}', label: 'UNCLAMP CARGO', active: true };
      }
    }
    if (this.getSalvageableScrap() !== null) {
      return { icon: '♻️', label: 'SALVAGE', active: true };
    }
    if (this.suitBuggyDistance() <= MOUNT_RADIUS_M) {
      return { icon: '\u{1F697}', label: 'BOARD', active: true };
    }
    const vein = this.getNearestVein();
    if (vein !== null && vein.rangeM <= MINE_RANGE_M) {
      return {
        icon: '⛏',
        label: `MINE ${vein.vein.kind.replace(/_/g, ' ').toUpperCase()}`,
        active: true,
      };
    }
    if (this.network !== null) {
      return { icon: '\u{1F4CA}', label: 'TRADE', active: true };
    }
    return null;
  }

  /**
   * Fire the smart ACTION tap (Spec 33 §2.2.4): executes
   * {@link contextualTouchAction}'s chain against live proximity — the exact
   * verb routing of the keyboard [E]/[X] keys, thumb-sized. Returns true
   * when a world action actually fired.
   */
  private runContextualTouchAction(): boolean {
    if (this.disposed) return false;
    if (this.mode === 'buggy') {
      const cart = this.getSiphonableCart();
      if (cart !== null) {
        this.siphonFreight(cart);
        return true;
      }
      this.toggleMount();
      return true;
    }
    // Ladder latch / latch / release (mirrors keyboard [E] + [C] cancel).
    if (this.tryLadderInteraction()) return true;
    if (this.tryElevatorInteraction()) return true;
    if (this.mode === 'suit' && this.nearestVaultTerminal !== null) {
      this.interfaceVaultTerminal(this.nearestVaultTerminal.vaultId);
      return true;
    }
    // Spec 36 Phase 2: catwalk cargo verbs — the carry stance turns the
    // smart button into the fire trigger (throw); otherwise it unclamps.
    if (this.trainHeistDirector?.isCarryingCargo() === true) {
      return this.requestHeistCargoThrow();
    }
    if (this.requestHeistCargoPickup()) return true;
    const scrap = this.getSalvageableScrap();
    if (scrap !== null) {
      this.salvageScrap(scrap);
      return true;
    }
    if (this.suitBuggyDistance() <= MOUNT_RADIUS_M) {
      // Loaded backpack beside the rover: first tap stows, next boards
      // (Spec 19 §2.3.3 two-tap convention).
      const suit = this.requireSuit();
      if (suit.getCargoMass() > 0 && this.stowCargoToBuggy() > 0) return true;
      this.toggleMount();
      return true;
    }
    const vein = this.getNearestVein();
    if (vein !== null && vein.rangeM <= MINE_RANGE_M) {
      this.mineNearestVein();
      return true;
    }
    if (this.network !== null) {
      this.toggleTradeTerminal();
      return true;
    }
    return false;
  }

  /**
   * Spec 33 Phase 2 §2.2.3 / Spec 34 §2.1: rotate the ridden EVA suit by
   * the radians integrated this frame from the floating right look stick's
   * continuous angular velocity (yaw → heading, pitch → look attitude with
   * the TraversalPhysics ±1.2 rad clamp). Consumes the pending radians; a
   * no-op on a quiet frame — and, since the stick's ω drops to exactly zero
   * on finger release, never a drift after the lift.
   */
  private applyTouchLookDeltas(suit: EvaSuitAvatar): void {
    const yawRad = this.touchLookYawRad;
    const pitchRad = this.touchLookPitchRad;
    this.touchLookYawRad = 0;
    this.touchLookPitchRad = 0;
    if (yawRad === 0 && pitchRad === 0) return;
    const s = suit.getState();
    const patch: { heading?: number; pitch?: number } = {};
    if (yawRad !== 0) patch.heading = wrapSignedAngle(s.heading + yawRad);
    if (pitchRad !== 0) patch.pitch = clamp(s.pitch + pitchRad, -1.2, 1.2);
    suit.setState(patch);
  }

  /**
   * Active gamepad (Spec 19 §2.1.1 / ADR-1): scans every connected device
   * each frame and locks onto whichever one demonstrates above-deadband
   * stick or button activity, so phantom/virtual devices parked at index 0
   * never swallow the real controller. While everything reads neutral the
   * lock sticks to its slot (and degrades to the first valid pad when the
   * locked device vanished). Defensive against Node (navigator without
   * `getGamepads`), locked-down browsers (getter throws), and null holes.
   */
  private pollGamepad(): GamepadLike | null {
    const nav = (globalThis as {
      navigator?: { getGamepads?: () => (GamepadLike | null)[] | undefined };
    }).navigator;
    if (nav === undefined || typeof nav.getGamepads !== 'function') {
      this.activeGamepadIndex = -1;
      return null;
    }
    let pads: (GamepadLike | null)[] | undefined;
    try {
      pads = nav.getGamepads();
    } catch {
      this.activeGamepadIndex = -1;
      return null;
    }
    if (!Array.isArray(pads)) {
      this.activeGamepadIndex = -1;
      return null;
    }
    const valid = (pad: GamepadLike | null | undefined): pad is GamepadLike =>
      pad !== null && pad !== undefined && Array.isArray(pad.axes) && Array.isArray(pad.buttons);

    let firstValid: GamepadLike | null = null;
    let firstValidIndex = -1;
    let activeIndex = -1;
    for (let i = 0; i < pads.length; i++) {
      const pad = pads[i];
      if (!valid(pad)) continue;
      if (firstValid === null) {
        firstValid = pad;
        firstValidIndex = i;
      }
      if (this.gamepadHasActivity(pad)) {
        activeIndex = i;
        break;
      }
    }
    if (activeIndex >= 0) {
      this.activeGamepadIndex = activeIndex;
      return pads[activeIndex];
    }
    // Everything neutral: keep the lock if its device is still present.
    if (
      this.activeGamepadIndex >= 0 &&
      this.activeGamepadIndex < pads.length &&
      valid(pads[this.activeGamepadIndex])
    ) {
      return pads[this.activeGamepadIndex];
    }
    this.activeGamepadIndex = firstValidIndex;
    return firstValid;
  }

  /**
   * Above-deadband activity on a pad (Spec 19 §2.1.1). Only the four stick
   * axes are magnitude-checked (against the Spec 28 §2.4 radial threshold) —
   * bipolar trigger rails (xpad rests at −1) would read as permanent
   * activity, so on NON-standard pads an axes[2]/axes[3] parked hard on its
   * negative rail is treated as a slider for the active-slot scan ONLY: it
   * never mutes anything (`sampleInput()` still reads it as a stick). A pad
   * reporting W3C standard mapping never skips stick axes — a right stick
   * held full-over is real activity and claims the lock. Trigger pulls
   * still surface through `buttons[6/7]` pressed/value on the same frame.
   */
  private gamepadHasActivity(pad: GamepadLike): boolean {
    const standard = pad.mapping === 'standard';
    for (let i = 0; i <= GAMEPAD_AXES.pitch; i++) {
      if (
        !standard &&
        (i === GAMEPAD_AXES.yaw || i === GAMEPAD_AXES.pitch) &&
        this.rawAxisAt(pad, i) <= -0.9
      ) {
        continue;
      }
      const v = pad.axes[i];
      if (
        typeof v === 'number' &&
        Number.isFinite(v) &&
        Math.abs(v) > GAMEPAD_RADIAL_DEADZONE
      ) {
        return true;
      }
    }
    return pad.buttons.some((b) => b.pressed === true || b.value > GAMEPAD_DEADZONE);
  }

  /**
   * Trigger rest rest-calibration (Spec 19 §2.1.2, rectified by Spec 28
   * §2.4). On a frame with no button presses and the left stick centred,
   * `axes[4]` (Linux LT) or `axes[5]` (Linux RT) parked on its negative rail
   * for {@link PAD_RAIL_REST_FRAMES} consecutive idle frames is a bipolar
   * trigger slider, not a stick. Axes 2 and 3 (right-stick yaw / look pitch)
   * are NEVER scanned and NEVER latched — extreme deflections there are
   * player commands, not resting positions, and latching them used to mute
   * the camera. Pads reporting `mapping === 'standard'` skip the heuristic
   * scan entirely: W3C standard mapping already guarantees LT/RT on
   * buttons[6/7] and both sticks on axes[0..3]. Left stick centredness is
   * the idle gate for anonymous pads — it is the one axis guaranteed to rest
   * centred on every pad class, so a slider at −1 can never block its own
   * detection.
   */
  private calibratePadTriggers(pad: GamepadLike): void {
    const entry = this.padProfiles.get(pad) ?? {
      ltBipolar: false,
      rtBipolar: false,
    };
    // Spec 28 §2.4 — W3C standard-mapping protection: trust the contract,
    // run no heuristic scanning at all on a standard pad.
    if (pad.mapping === 'standard') {
      this.padProfiles.set(pad, entry);
      return;
    }
    const buttonsUp = pad.buttons.every((b) => !b.pressed && b.value <= 0.2);
    const leftStickCentred =
      Math.abs(this.rawAxisAt(pad, GAMEPAD_AXES.strafe)) <= 0.2 &&
      Math.abs(this.rawAxisAt(pad, GAMEPAD_AXES.throttle)) <= 0.2;
    const stored = this.padRailStreaks.get(pad);
    const railStreak = stored !== undefined && stored.length === 2 ? stored.slice() : [0, 0];
    if (buttonsUp && leftStickCentred) {
      const checks = [
        { axis: GAMEPAD_AXES.linuxLtTrigger, latch: (): void => { entry.ltBipolar = true; } },
        { axis: GAMEPAD_AXES.linuxRtTrigger, latch: (): void => { entry.rtBipolar = true; } },
      ];
      for (let i = 0; i < checks.length; i++) {
        const v = this.rawAxisAt(pad, checks[i].axis);
        if (v <= -0.9) {
          railStreak[i] += 1;
          if (railStreak[i] >= PAD_RAIL_REST_FRAMES) checks[i].latch();
        } else {
          railStreak[i] = 0;
        }
      }
    } else {
      railStreak.fill(0);
    }
    this.padRailStreaks.set(pad, railStreak);
    this.padProfiles.set(pad, entry);
  }

  private rawAxisAt(pad: GamepadLike, index: number): number {
    const v = pad.axes[index];
    if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
    return clamp(v, -1, 1);
  }

  /**
   * Spec 24 §3.2 — hold-to-skip: while the intro director is running, feed
   * [Space] / Gamepad (B) into `updateSkipInput` so a 1.2 s hold skips to
   * the next beat. Also surfaces the skip progress to the HUD radial ring.
   */
  private pumpIntroSkipInput(dt: number): void {
    const d = this.introDirector;
    if (d === null || !d.isRunning()) return;
    const holding =
      this.pressed.has('Space') ||
      this.gamepadButtonHeld(GAMEPAD_BUTTONS.trade); // B / button 1
    d.updateSkipInput(holding, dt);
  }

  /** True while the given gamepad button is pressed on the active pad. */
  private gamepadButtonHeld(index: number): boolean {
    const pad = this.pollGamepad();
    if (pad === null) return false;
    return pad.buttons[index]?.pressed === true;
  }

  /**
   * Rising-edge gamepad actions (spec 14 §3.1 + spec 19 §2.1.5): X mounts,
   * Y toggles lamps, B toggles the trade terminal, RB mines, R3 cycles the
   * camera, D-Pad Up toggles the comms log. Runs once per `update()` frame
   * against the snapshot stashed by `sampleInput()`. While the terminal is
   * open only B responds (it closes) — the console "back" convention,
   * mirroring how the keyboard parks every key except Escape.
   */
  private pumpGamepadActions(dt: number, timestamp: number): void {
    const now = this.lastGamepadButtons;
    const prev = this.prevGamepadButtons;
    const rising = (index: number): boolean =>
      now[index] === true && prev[index] !== true;
    // Spec 21 §2.5: the tactical map answers its buttons ON the press
    // frame (the legacy sheet keeps its Spec 19 sample-then-fire frame).
    // Poll a raw snapshot for the map edges only — `sampleInput()` stays
    // the single shaping/stash point for everything else.
    const mapPad = this.pollGamepad();
    const mapNow = mapPad === null ? [] : mapPad.buttons.map((b) => b.pressed);
    const risingMap = (index: number): boolean =>
      mapNow[index] === true && now[index] !== true;
    const tradeOpen = this.hud?.isTradeDialogOpen() ?? false;
    try {
      // Spec 21 §2.6: button edges belong to QUALIFIED devices only. A dead
      // virtual/sensor node (< 6 buttons / < 2 axes) that enumerates live
      // must never fire the action sheet — its phantom presses used to open
      // the trade dialog behind the player's back before any real pad latch.
      if (!this.gamepadLatched || !ClientApp.qualifiesAsGamepad(mapPad)) {
        // Spec 30: no qualified pad → no stale HUD-toggle bookkeeping.
        this.hudTogglePrevButtons = [];
        this.hudViewHoldMs = 0;
        this.hudViewHoldFired = false;
        return;
      }
      // Spec 37 Phase 4: while the garage terminal owns the screen the world
      // lane sleeps and the qualified pad drives the terminal instead
      // (bumpers / D-Pad ←/→ switch branches, ↑/↓ move tiers, (A) installs,
      // (B) dismisses) — same modal convention the trade terminal follows,
      // with self-contained rising edges inside the UI.
      const garageTerm = this.garageTerminal;
      if (garageTerm !== null && garageTerm.isOpen()) {
        if (garageTerm.pumpGamepad(now, timestamp)) this.inputSource = 'gamepad';
        this.hudTogglePrevButtons = [];
        this.hudViewHoldMs = 0;
        this.hudViewHoldFired = false;
        return;
      }
      // Spec 46 Phase 4: the avatar customizer follows the same modal
      // convention — LB/RB cycle sections, D-Pad moves the palette/crest
      // selection, (A) applies, (B) cancels — with self-contained rising
      // edges inside the UI.
      const customizer = this.customizer;
      if (customizer !== null && customizer.isOpen()) {
        if (customizer.pumpGamepad(now, timestamp)) this.inputSource = 'gamepad';
        this.hudTogglePrevButtons = [];
        this.hudViewHoldMs = 0;
        this.hudViewHoldFired = false;
        return;
      }
      // Spec 30 §2.3.2 — HUD visibility-toggle lanes (double-tap R3, long-
      // press View/Back). Runs BEFORE the map branch so a held View answers
      // regardless of overlay state, but parks while the trade terminal owns
      // the screen (mirrors the keyboard Escape-only convention). Both lanes
      // only touch LunarHUD DOM classes — pointer lock and window focus are
      // never released (Gate 4).
      if (!tradeOpen) {
        const prevHud = this.hudTogglePrevButtons;
        if (
          mapNow[GAMEPAD_BUTTONS.camera] === true &&
          prevHud[GAMEPAD_BUTTONS.camera] !== true
        ) {
          if (timestamp - this.lastR3TapAtMs <= GAMEPAD_HUD_DOUBLE_TAP_MS) {
            // Second click inside the window: cycle the HUD, re-arm cold so
            // a third click starts a fresh pair instead of chaining cycles.
            this.lastR3TapAtMs = Number.NEGATIVE_INFINITY;
            this.inputSource = 'gamepad';
            this.hud?.cycleHUDMode();
          } else {
            this.lastR3TapAtMs = timestamp;
          }
        }
        if (mapNow[GAMEPAD_BUTTONS.map] === true) {
          this.hudViewHoldMs += Math.max(0, dt) * 1000;
          if (
            !this.hudViewHoldFired &&
            this.hudViewHoldMs >= GAMEPAD_HUD_VIEW_HOLD_MS
          ) {
            this.hudViewHoldFired = true;
            this.inputSource = 'gamepad';
            this.hud?.cycleHUDMode();
          }
        } else {
          this.hudViewHoldMs = 0;
          this.hudViewHoldFired = false;
        }
        this.hudTogglePrevButtons = mapNow.slice();
      } else {
        // Terminal open: drop bookkeeping so the close frame cannot inherit
        // a half-pressed tap or hold from behind the dialog.
        this.hudTogglePrevButtons = [];
        this.hudViewHoldMs = 0;
        this.hudViewHoldFired = false;
      }
      if (tradeOpen) {
        if (rising(GAMEPAD_BUTTONS.trade)) {
          this.inputSource = 'gamepad';
          this.toggleTradeTerminal();
        }
      } else {
        // Spec 21 §2.5: while the map is up, View/Back/Select/D-Down and (B)
        // all dismiss it; the rest of the sheet stays parked (the map owns
        // the screen, mirroring the trade-terminal convention).
        if (this.hud?.isMapVisible() ?? false) {
          if (
            risingMap(GAMEPAD_BUTTONS.map) ||
            risingMap(GAMEPAD_BUTTONS.mapAlt) ||
            risingMap(GAMEPAD_BUTTONS.mapDown) ||
            risingMap(GAMEPAD_BUTTONS.trade)
          ) {
            this.inputSource = 'gamepad';
            this.hud?.hideMap();
          }
          return;
        }
        const padAction =
          rising(GAMEPAD_BUTTONS.mount) ||
          rising(GAMEPAD_BUTTONS.headlight) ||
          rising(GAMEPAD_BUTTONS.trade) ||
          rising(GAMEPAD_BUTTONS.mine) ||
          rising(GAMEPAD_BUTTONS.camera) ||
          rising(GAMEPAD_BUTTONS.comms);
        if (padAction) this.inputSource = 'gamepad';
        // Spec 21 §2.5: View/Back/Select/D-Pad Down RAISE the tactical map
        // while the world owns the screen (the hide direction lives in the
        // map-visible branch above). Fresh-edge so a press answers on its
        // own frame; `rising` on the stash would double-fire next frame.
        if (
          risingMap(GAMEPAD_BUTTONS.map) ||
          risingMap(GAMEPAD_BUTTONS.mapAlt) ||
          risingMap(GAMEPAD_BUTTONS.mapDown)
        ) {
          this.inputSource = 'gamepad';
          this.toggleMap();
        }
        // Spec 36 Phase 2: on the vault-car catwalk the throttle trigger
        // doubles as the cargo release — with a canister in hand the RT
        // edge throws it (dormant with free hands: RT stays pure throttle).
        if (rising(GAMEPAD_BUTTONS.throttle) && this.requestHeistCargoThrow()) {
          this.inputSource = 'gamepad';
        }
        if (rising(GAMEPAD_BUTTONS.mount)) {
          // Spec 29 Phase 3: a radio-tower ladder latch/release under the
          // thumb outranks all (mirrors the keyboard [E] routing).
          // Spec 21 §2.4: a security terminal under the thumb outranks all.
          // Spec 19 §2.1.5/§2.3.3: otherwise (X) stows a loaded backpack into
          // a nearby rover first; with an empty pack (or no rover) it mounts.
          const padSuit = this.suit;
          if (this.tryLadderInteraction()) {
            // ladder handled — no other action this press
          } else if (this.tryElevatorInteraction()) {
            // elevator handled
          } else if (this.mode === 'suit' && this.nearestVaultTerminal !== null) {
            this.interfaceVaultTerminal(this.nearestVaultTerminal.vaultId);
          } else if (this.requestHeistCargoPickup()) {
            // Spec 36 Phase 2: roof-cradle cargo unclamp consumed the press.
          } else if (
            this.mode === 'suit' &&
            padSuit !== null &&
            padSuit.getCargoMass() > 0 &&
            this.stowCargoToBuggy() > 0
          ) {
            // stow handled — no mount this press
          } else {
            this.toggleMount();
          }
        }
        if (rising(GAMEPAD_BUTTONS.headlight)) this.toggleHeadlights();
        // Spec 29 §3.2.4: (B) is the climbing cancel — it releases the boot
        // latch instead of opening the trade terminal while on the ladder.
        if (rising(GAMEPAD_BUTTONS.trade)) {
          if (this.mode === 'suit' && this.suit !== null && this.suit.getState().ladderLatchActive === true) {
            this.tryLadderInteraction();
          } else {
            this.toggleTradeTerminal();
          }
        }
        if (rising(GAMEPAD_BUTTONS.mine)) this.mineNearestVein();
        if (rising(GAMEPAD_BUTTONS.camera)) this.cycleCamera();
        if (rising(GAMEPAD_BUTTONS.comms)) this.toggleCommsLog();
      }
    } finally {
      this.prevGamepadButtons = now.slice();
    }
  }

  private runAction(action: string): void {
    // Spec 19 §2.1.6: a hotkey press claims the prompt-glyph domain for the
    // keyboard (pad actions flip it back to the controller).
    this.inputSource = 'keyboard';
    switch (action) {
      case 'mount':
        if (this.mode === 'buggy') {
          const cart = this.getSiphonableCart();
          if (cart) {
            this.siphonFreight(cart);
            break;
          }
        } else {
          // Spec 29 Phase 3: a radio-tower ladder at the player's boots
          // outranks everything on [E] — latch on, or release while climbing.
          if (this.tryLadderInteraction()) break;
          // Spec 38 Phase 5: central vertical elevator call stations & car panel.
          if (this.tryElevatorInteraction()) break;
          const terminal = this.mode === 'suit' ? this.nearestVaultTerminal : null;
          if (terminal !== null) {
            this.interfaceVaultTerminal(terminal.vaultId);
            break;
          }
          // Spec 36 Phase 2: a vault-car roof cradle at the boots unclamps
          // cargo ahead of the legacy mount-chain verbs.
          if (this.requestHeistCargoPickup()) break;
          const scrap = this.getSalvageableScrap();
          if (scrap) {
            this.salvageScrap(scrap);
            break;
          }
          if (this.requireSuit().getCargoMass() > 0) {
            const stowed = this.stowCargoToBuggy();
            if (stowed > 0) break;
          }
        }
        this.toggleMount();
        break;
      case 'headlight':
        this.toggleHeadlights();
        break;
      case 'camera':
        this.cycleCamera();
        break;
      case 'mine':
        this.mineNearestVein();
        break;
      case 'map': {
        // Spec 21 §2.5: [M] raises/lowers the holographic topo overlay.
        if (this.hud?.isMapVisible() ?? false) {
          this.toggleMap();
          break;
        }
        // When within reach of a vein, [M] fires the geo-drill as indicated by the prompt.
        const target = this.getNearestVein();
        if (target !== null && target.rangeM <= MINE_RANGE_M) {
          this.mineNearestVein();
          break;
        }
        this.toggleMap();
        break;
      }
      case 'claim':
        // Spec 29 §3.2.4: [C] is the climbing cancel — releasing the boot
        // latch takes precedence over staking a claim.
        if (this.mode === 'suit' && this.suit !== null && this.suit.getState().ladderLatchActive === true) {
          this.tryLadderInteraction();
          break;
        }
        this.stakeClaimAtCurrentPosition();
        break;
      case 'trade':
        this.toggleTradeTerminal();
        break;
      case 'track':
        // Spec 17 Phase 4: R toggles Earth Proving Grounds ⇄ Lunar surface.
        if (this.envMode === 'earth_proving_grounds') this.disableProvingGrounds();
        else this.enableProvingGrounds();
        break;
      case 'comms':
        // Spec 18 §6.2: [L] toggles the narrative comms terminal.
        this.toggleCommsLog();
        break;
      case 'toggle-ui':
      case 'toggle-hud':
        // Spec 30 §2.3.2: [U]/[H] cycle standard → minimal → hidden.
        this.cycleHudMode();
        break;
      case 'garage':
        this.toggleGarageTerminal();
        break;
      case 'customizer':
        this.toggleCustomizer();
        break;
      case 'delegation':
        // Spec 48 Phase 4: [O] raises/lowers the Delegation Console.
        this.toggleDelegationConsole();
        break;
      case 'base':
        this.toggleBaseOverview();
        break;
      case 'close-ui':
        this.hud?.hideTradeDialog();
        this.hud?.hideBaseOverview();
        this.customizer?.hide();
        this.delegationConsole?.hide();
        break;
      default:
        break;
    }
  }

  /**
   * Spec 30 §2.3 — cycle the HUD visibility mode
   * (standard → minimal → hidden → standard). Keyboard `[U]`/`[H]`, gamepad
   * double-tap R3, and long-press View/Back all funnel here. This is a pure
   * DOM-class toggle on the `#lunar-hud` overlay: it never calls
   * `document.exitPointerLock()`, never blurs the canvas, and never moves
   * focus — the browser pointer lock survives every mode switch (Gate 4).
   * Returns the mode now active, or null with no HUD attached / disposed.
   */
  cycleHudMode(): HUDMode | null {
    if (this.disposed) return null;
    return this.hud?.cycleHUDMode() ?? null;
  }

  /** Active HUD visibility mode (harness readback), null with no HUD. */
  getHudMode(): HUDMode | null {
    return this.hud?.getHUDMode() ?? null;
  }

  // -- Spec 37 Phase 4: garage terminal ------------------------------------------------

  /**
   * Spec 37 Phase 5: true when EITHER the rover OR the avatar sits inside
   * the outpost maintenance bay's proximity ring (planar distance ≤ radius,
   * default {@link MAINTENANCE_BAY_RADIUS_M} = 12 m of the bay seat at
   * (240, −160)). Drives the `[G] OPEN GARAGE TERMINAL` HUD prompt; safe to
   * call before avatars spawn (returns false).
   */
  isNearMaintenanceBay(radiusM: number = MAINTENANCE_BAY_RADIUS_M): boolean {
    if (this.disposed) return false;
    const near = (q: { x: number; y: number; z: number } | null): boolean =>
      q !== null &&
      Math.hypot(q.x - MAINTENANCE_BAY_POSITION.x, q.y - MAINTENANCE_BAY_POSITION.y) <= radiusM;
    return near(this.suit?.getPosition() ?? null) || near(this.buggy?.getPosition() ?? null);
  }

  /** Garage terminal visibility (harness readback). */
  isGarageOpen(): boolean {
    return this.garageTerminal?.isOpen() ?? false;
  }

  /**
   * `[G]` / UI trigger — raise or lower the holographic garage terminal.
   * Opening parks the world: held keys are dropped and competing overlays
   * (trade dialog, topo map) are dismissed, so nothing drives behind the
   * modal. Returns the new visibility, or `null` with no display surface.
   */
  toggleGarageTerminal(): boolean | null {
    if (this.disposed) return null;
    const term = this.garageTerminal;
    if (term === null) {
      this.hudFeedback('garage terminal unavailable — no display surface', 'error');
      return null;
    }
    if (term.isOpen()) {
      term.hide();
      return false;
    }
    this.pressed.clear();
    const hud = this.hud;
    if (hud !== null && hud.isTradeDialogOpen()) hud.hideTradeDialog();
    if (hud !== null && hud.isMapVisible()) hud.hideMap();
    term.refresh();
    term.show();
    this.hudFeedback(
      'BUGGY WORKSHOP · TAB switch branch · ↑↓ select tier · ENTER install · ESC exit',
      'info',
    );
    return true;
  }

  /** Client-facing buggy upgrade facade (harness readback), null after dispose. */
  getBuggyUpgrades(): BuggyUpgradeSystem | null {
    return this.buggyUpgrades;
  }

  /** Mounted garage terminal (harness readback), null headless / after dispose. */
  getGarageTerminal(): GarageTerminalUI | null {
    return this.garageTerminal;
  }

  // -- Spec 48 Phase 4: delegation console & persistent colonies ------------------

  /**
   * Raise/lower the holographic Delegation Console ([O]). Like the garage
   * terminal, opening parks the world: held keys drop and competing overlays
   * (trade dialog, topo map) are dismissed. Returns new visibility, or `null`
   * with no display surface.
   */
  toggleDelegationConsole(): boolean | null {
    if (this.disposed) return null;
    const term = this.delegationConsole;
    if (term === null) {
      this.hudFeedback('delegation console unavailable — no display surface', 'error');
      return null;
    }
    if (term.isOpen()) {
      term.hide();
      return false;
    }
    this.pressed.clear();
    const hud = this.hud;
    if (hud !== null && hud.isTradeDialogOpen()) hud.hideTradeDialog();
    if (hud !== null && hud.isMapVisible()) hud.hideMap();
    this.syncPersistentColoniesFromNetwork();
    term.refresh();
    term.show();
    this.hudFeedback(
      'DELEGATION CONSOLE · pick colony · issue order · orders run while you sleep · [O]/ESC exit',
      'info',
    );
    return true;
  }

  /** Mounted delegation console (harness readback), null headless / after dispose. */
  getDelegationConsole(): DelegationConsoleUI | null {
    return this.delegationConsole;
  }

  /** Re-render the console from live NetworkClient state (no-op headless). */
  private refreshDelegationConsole(): void {
    this.delegationConsole?.refresh();
  }

  /** The local player's own persistent colonies — the COLONY selector rows. */
  private getOwnPersistentBases(): DelegationConsoleBase[] {
    const net = this.network;
    if (net === null || this.localPlayerId.length === 0) return [];
    const out: DelegationConsoleBase[] = [];
    for (const base of net.persistentBasesView()) {
      if (base.ownerId !== this.localPlayerId) continue;
      out.push({ baseId: base.baseId, name: base.name, x: base.x, y: base.y });
    }
    return out;
  }

  /** The local player's open (PENDING/RUNNING/PAUSED) delegation orders. */
  private getOpenDelegationOrders(): DelegationConsoleOrder[] {
    const net = this.network;
    if (net === null || this.localPlayerId.length === 0) return [];
    const out: DelegationConsoleOrder[] = [];
    for (const order of net.delegationsView(this.localPlayerId)) {
      if (order.status !== 'PENDING' && order.status !== 'RUNNING' && order.status !== 'PAUSED') {
        continue;
      }
      out.push({
        orderId: order.orderId,
        kind: order.kind,
        status: order.status,
        phase: order.phase,
        progress: order.progress,
        autoRepeat: order.autoRepeat,
      });
    }
    return out;
  }

  /** Locally queued composite drafts waiting on the single server slot. */
  private getQueuedDelegationDrafts(): DelegationConsoleOrder[] {
    return this.delegationDraftQueue.map((draft) => ({
      orderId: `draft:${draft.kind}:${draft.baseId}`,
      kind: draft.kind,
      status: 'PENDING',
      phase: '',
      progress: 0,
      autoRepeat: draft.autoRepeat,
    }));
  }

  /**
   * The "While You Were Away" briefing from the last welcome (Spec 48 §3.2).
   * An all-zero summary with no activity reads as noise on a fresh join, so
   * it collapses to null and the console renders its silent state.
   */
  private getAwayBriefing(): DelegationAwayBriefing | null {
    const net = this.network;
    const summary = net?.offlineSummaryView ?? null;
    if (summary === null) return null;
    const { regolithMinedKg, modulesBuilt, creditsEarned } = summary.totals;
    if (
      summary.recent.length === 0 &&
      regolithMinedKg === 0 &&
      modulesBuilt === 0 &&
      creditsEarned === 0
    ) {
      return null;
    }
    return {
      regolithMinedKg,
      modulesBuilt,
      creditsEarned,
      recent: summary.recent.map((entry) => ({ ...entry })),
    };
  }

  /**
   * Action-deck press → wire send. The server keeps ONE open order per
   * player, so the composite "Mine Regolith & Build Out Base" issues the
   * MINE now and stages the BUILD in the local QUEUE; {@link onDelegationUpdated}
   * pops it the moment this exact order COMPLETES.
   */
  private issueDelegationFromConsole(request: DelegationIssueRequest): void {
    const term = this.delegationConsole;
    const net = this.network;
    if (net === null || net.state !== 'open') {
      term?.setFeedback('link offline — order not queued', 'error');
      return;
    }
    const baseId = request.baseId.trim();
    if (baseId.length === 0) {
      term?.setFeedback('select a colony first', 'error');
      return;
    }
    try {
      if (request.composite) {
        net.delegateOrder({ kind: 'MINE_REGOLITH', baseId, autoRepeat: request.autoRepeat });
        this.delegationDraftQueue.push({
          kind: 'BUILD_OUT_BASE',
          baseId,
          autoRepeat: request.autoRepeat,
        });
        term?.setFeedback('⛏️ mining delegated — build queued behind it', 'ok');
      } else {
        net.delegateOrder({ kind: request.kind, baseId, autoRepeat: request.autoRepeat });
        term?.setFeedback(`${request.kind} delegated`, 'ok');
      }
    } catch (err) {
      term?.setFeedback(`rejected — ${(err as Error).message}`, 'error');
      return;
    }
    this.refreshDelegationConsole();
  }

  /**
   * `[✕]` on an open order. The server's DELEGATE_CANCEL terminates every
   * open order for the player, so locally queued drafts go with them — an
   * explicit cancel means "stop all autonomous work".
   */
  private cancelDelegationFromConsole(): void {
    const net = this.network;
    if (net !== null && net.state === 'open') {
      net.cancelDelegation();
    }
    this.delegationDraftQueue.length = 0;
    this.lastIssuedOrderId = '';
    this.delegationConsole?.setFeedback('delegation cancelled — manual control', 'info');
    this.refreshDelegationConsole();
  }

  /** `[Take Manual Control]` (§3.2): pause the running order in place. */
  private takeManualControlFromConsole(): void {
    const net = this.network;
    if (net !== null && net.state === 'open') {
      net.takeManualControl();
    }
    this.pressed.clear();
    this.delegationConsole?.setFeedback('manual control engaged', 'ok');
  }

  /** Track the newest order id so composite drafts pop on ITS completion. */
  private onDelegationIssued(ev: DelegationUpdatedEvent): void {
    if (ev.delegation.playerId === this.localPlayerId) {
      this.lastIssuedOrderId = ev.delegation.orderId;
    }
    this.refreshDelegationConsole();
  }

  /**
   * Order transition: when the last-issued order COMPLETES and a composite
   * BUILD draft waits, pop it and issue it now (the slot just freed). Any
   * other transition just refreshes the console rows.
   */
  private onDelegationUpdated(ev: DelegationUpdatedEvent): void {
    const order = ev.delegation;
    if (
      order.playerId === this.localPlayerId &&
      order.status === 'COMPLETED' &&
      order.orderId === this.lastIssuedOrderId &&
      this.delegationDraftQueue.length > 0
    ) {
      const net = this.network;
      if (net !== null && net.state === 'open') {
        const draft = this.delegationDraftQueue.shift();
        if (draft !== undefined) {
          try {
            net.delegateOrder({
              kind: draft.kind,
              baseId: draft.baseId,
              autoRepeat: draft.autoRepeat,
            });
            this.delegationConsole?.setFeedback(`follow-up delegated — ${draft.kind}`, 'ok');
          } catch (err) {
            this.delegationConsole?.setFeedback(`follow-up rejected — ${(err as Error).message}`, 'error');
          }
        }
      }
    }
    this.refreshDelegationConsole();
  }

  /**
   * Rebuild the WorldScene's persistent colony set from NetworkClient's live
   * registry (welcome seed + `base_updated` frames). `syncPersistentColonies`
   * is fingerprint-diffed, so re-syncing every frame would be safe — we only
   * do it on join + colony mutations. NullEngine-safe (pure procedural geo).
   */
  private syncPersistentColoniesFromNetwork(): void {
    const net = this.network;
    if (net === null || this.disposed) return;
    const ownId = this.localPlayerId;
    this.world.syncPersistentColonies(
      net.persistentBasesView().map((base) => ({
        baseId: base.baseId,
        ownerId: base.ownerId,
        name: base.name,
        x: base.x,
        y: base.y,
        z: base.z,
        isOwn: ownId.length > 0 && base.ownerId === ownId,
        modules: base.modules.map((module) => ({
          moduleId: module.moduleId,
          kind: module.kind,
          x: module.x,
          y: module.y,
          z: module.z,
          yaw: module.yaw,
        })),
      })),
    );
  }

  /** True while the local player has a RUNNING delegation order. */
  private hasRunningDelegation(): boolean {
    const net = this.network;
    if (net === null || this.localPlayerId.length === 0) return false;
    return net.delegationsView(this.localPlayerId).some((order) => order.status === 'RUNNING');
  }

  // -- Spec 46 Phase 4: avatar customizer ------------------------------------------------

  /** Avatar customizer visibility (harness readback). */
  isCustomizerOpen(): boolean {
    return this.customizer?.isOpen() ?? false;
  }

  /**
   * `[P]` / UI trigger — raise or lower the avatar customizer. Opening parks
   * the world and dismisses competing overlays (garage terminal, trade
   * dialog, topo map) so exactly one modal owns the screen. Returns the new
   * visibility, or `null` with no display surface.
   */
  toggleCustomizer(): boolean | null {
    if (this.disposed) return null;
    const ui = this.customizer;
    if (ui === null) {
      this.hudFeedback('avatar customizer unavailable — no display surface', 'error');
      return null;
    }
    if (ui.isOpen()) {
      ui.hide();
      return false;
    }
    this.pressed.clear();
    const hud = this.hud;
    if (hud !== null && hud.isTradeDialogOpen()) hud.hideTradeDialog();
    if (hud !== null && hud.isMapVisible()) hud.hideMap();
    const term = this.garageTerminal;
    if (term !== null && term.isOpen()) term.hide();
    ui.show();
    this.hudFeedback(
      'AVATAR CUSTOMIZER · TAB section · ↑↓←→ select · ENTER apply · ESC cancel',
      'info',
    );
    return true;
  }

  /** Mounted avatar customizer (harness readback), null headless / after dispose. */
  getAvatarCustomizer(): AvatarCustomizerUI | null {
    return this.customizer;
  }

  /** Local player's authoritative heraldry (welcome / broadcast / Apply), or null. */
  getLocalHeraldry(): PlayerHeraldry | null {
    return this.localHeraldry !== null ? { ...this.localHeraldry } : null;
  }

  /**
   * Spec 46 Phase 4: live-preview hook — re-skin the local EVA suit + open
   * buggy with an uncommitted draft (every customizer selection change
   * funnels here; nothing is persisted until Apply).
   */
  private previewLocalHeraldry(heraldry: PlayerHeraldry): void {
    if (this.disposed) return;
    this.suit?.applyHeraldry(heraldry);
    this.buggy?.applyHeraldry(heraldry);
  }

  /** Roll the entities back to the authoritative heraldry (customizer dismiss). */
  private restoreLocalHeraldryPreview(): void {
    if (this.disposed) return;
    const heraldry = this.localHeraldry;
    if (heraldry === null) return; // stock skin — nothing was ever applied
    this.suit?.applyHeraldry(heraldry);
    this.buggy?.applyHeraldry(heraldry);
  }

  /**
   * Spec 46 Phase 4: commit hook — Apply pushes the draft through
   * `network.setHeraldry` (server validates against the catalog, persists to
   * SQLite, and broadcasts `heraldry_updated` to the shard) and re-skins the
   * local entities immediately so the preview never flickers on the
   * broadcast round-trip.
   */
  private commitLocalHeraldry(heraldry: PlayerHeraldry): void {
    if (this.disposed) return;
    this.localHeraldry = sanitizePlayerHeraldry(heraldry);
    this.previewLocalHeraldry(this.localHeraldry);
    const net = this.network;
    if (net !== null) {
      try {
        net.setHeraldry(this.localHeraldry);
        this.hudFeedback('heraldry synced to the shard', 'success');
      } catch {
        this.hudFeedback('heraldry sync failed — kept locally', 'error');
      }
    } else {
      this.hudFeedback('offline — heraldry kept for this session', 'info');
    }
  }

  /**
   * Spec 37 Phase 4: credit balance visible to the garage wallet. The
   * server identity owns the wallet online (same client law as vault loot
   * and export payouts: debits push through `hud.setCredits`, MarketEngine
   * stays server-authoritative and is never imported client-side); the
   * local mirror keeps multi-purchase sessions coherent and lets offline
   * runs transact until the next market sync overwrites it.
   */
  private getCreditBalance(): number {
    if (this.garageCreditBalance !== null) return this.garageCreditBalance;
    return this.network?.credits ?? 0;
  }

  /**
   * Commit a successful garage purchase atomically: debit the wallet, mount
   * the new components on the live chassis (`applyUpgrades`), and re-bind
   * the drive / suspension / nitro / RCS laws (`setUpgradeStats`).
   */
  private commitGaragePurchase(result: PurchaseResult): void {
    if (this.disposed) return;
    this.garageCreditBalance = result.newBalance;
    this.hud?.setCredits(result.newBalance);
    const buggy = this.buggy;
    if (buggy !== null) {
      const stats = buggy.applyUpgrades(result.installed);
      buggy.physics.setUpgradeStats(stats);
    }
  }

  // -- gameplay actions ----------------------------------------------------------------

  /**
   * Spec 29 Phase 3 — radio-tower ladder edge for `[E]` / Gamepad `(X)`
   * (mount / release) and `[C]` / Gamepad `(B)` (climbing cancel). While the
   * boots are clamped the press releases the latch into the low-g push-off
   * arc; on foot beside the base cylinder (`isNearLadderBase`, 1.8 m) it
   * latches at ground datum; on the observation deck inside the hatch radius
   * (`isNearTopHatch`, 1.0 m) it latches at deck − 0.2 m facing the tower
   * (Spec 29 §3.2.6). Returns true when the press was consumed by the
   * ladder, false → the caller falls through to its legacy action (buggy
   * mount, claim, trade ...).
   */
  private tryLadderInteraction(): boolean {
    if (this.disposed) return false;
    const suit = this.suit;
    if (this.mode !== 'suit' || suit === null) return false;
    const physics = suit.getPhysics();
    if (physics.isOnLadder()) {
      physics.dismountLadder();
      // Spec 29 Phase 5: the magnetic clamp breaking open is the same heavy
      // 180 Hz boot-clamp voice as the latch-on strike.
      this.audio?.playLadderLatch();
      this.climbCadenceMs = 0;
      this.hudSay('ladder released');
      return true;
    }
    const tower = this.world.getRadioTower();
    if (tower === null) return false;
    const pos = suit.getPosition();
    if (tower.isNearLadderBase(pos)) {
      if (physics.mountLadder(tower.getLadderBounds(), tower.getLadderBounds().basePosition.z)) {
        // Spec 29 Phase 4: face the truss on latch — the avatar heading (and
        // with it the first-person camera) snaps opposite the ladder's
        // outward normal so the first frame reads "hands on the rungs".
        suit.setState({ heading: climbInwardHeadingRad(tower.getLadderBounds().facingNormal) });
        // Spec 29 Phase 5: magnetic boot-clamp clang + fresh step cadence.
        this.audio?.playLadderLatch();
        this.climbCadenceMs = 0;
        this.hudSay('ladder latched');
        return true;
      }
      return false;
    }
    if (tower.isNearTopHatch(pos)) {
      if (physics.mountLadder(tower.getLadderBounds(), tower.getDeckElevation() - 0.2)) {
        // Spec 29 §3.2.6 / Phase 4: deck-to-ladder mount faces the tower.
        suit.setState({ heading: climbInwardHeadingRad(tower.getLadderBounds().facingNormal) });
        // Spec 29 Phase 5: deck-side latch clang + fresh step cadence.
        this.audio?.playLadderLatch();
        this.climbCadenceMs = 0;
        this.hudSay('ladder latched — descending');
        return true;
      }
    }
    return false;
  }

  /**
   * Spec 29 Phase 4 — observation-deck railing boundary. Once per physics
   * frame while the suit mode is active: a climber who stepped off onto the
   * +48 m gantry (z at/above deck − 0.5 m) is held inside the 2.5 m deck
   * radius by the perimeter railing, EXCEPT in the ±0.35 rad ladder-hatch
   * sector where the 0.9 m opening lets them walk out to the rungs (see
   * {@link deckPerimeterClamp} for the pure law). A latched suit is skipped
   * — the ladder kinematics own that frame's position outright.
   */
  private clampToDeckBoundary(): void {
    if (this.mode !== 'suit' || this.suit === null) return;
    const tower = this.world.getRadioTower();
    if (tower === null) return;
    const state = this.suit.getState();
    if (state.ladderLatchActive === true) return;
    const deckZ = tower.getDeckElevation();
    if (state.z < deckZ - DECK_BOUNDARY_BAND_M) return;
    const fixed = deckPerimeterClamp(
      state,
      tower.getWorldPosition(),
      tower.getLadderBounds().facingNormal,
      { minZ: deckZ - DECK_BOUNDARY_BAND_M },
    );
    if (fixed.clamped) this.suit.setState({ x: fixed.x, y: fixed.y });
  }

  // -- Spec 38 Phase 5: Elevator Interaction ----------------------------------

  /** 
   * `[E]` — elevator proximity interactions:
   * 1. Check if near any floor call station. If so, call elevator to that floor.
   * 2. Check if inside elevator car. If so, cycle to next floor.
   */
  tryElevatorInteraction(): boolean {
    if (this.disposed) return false;
    const rig = this.world.getCoreMiningRig();
    if (rig === null) return false;
    const elevator = rig.getElevator();
    if (elevator === null) return false;

    const suit = this.suit;
    if (suit === null) return false;
    const playerPos = this.mode === 'buggy' && this.buggy !== null ? this.buggy.getPosition() : suit.getPosition();

    // 1. Check if inside elevator car
    if (elevator.isInsidePlatform(playerPos)) {
      if (elevator.isMoving()) {
        this.hudFeedback('Elevator is already in transit', 'error');
        return true;
      }
      const nextFloor = elevator.cycleFloor();
      this.hudFeedback(`Elevator dispatched to Floor ${nextFloor}`, 'info');
      return true;
    }

    // 2. Check if near any floor call station
    const nearest = elevator.getNearestCallStation(playerPos);
    // ELEVATOR_CALL_STATION_RANGE_M = 3.2
    if (nearest !== null && nearest.distanceM <= 3.2) {
      const ok = elevator.pressCallButton(nearest.station.floorTier);
      if (ok) {
        this.hudFeedback(`Elevator called to Floor ${nearest.station.floorTier}`, 'info');
      } else {
        this.hudFeedback(`Elevator call failed — tier ${nearest.station.floorTier} locked`, 'error');
      }
      return true;
    }

    return false;
  }

  /** `[E]` — climb into the buggy when near it, climb out when mounted. */
  toggleMount(): boolean {
    if (this.disposed) return false;
    const suit = this.requireSuit();
    const buggy = this.requireBuggy();

    if (this.mode === 'suit') {
      if (!buggy.canMount(suit)) {
        this.hudFeedback(`buggy is out of reach (>${MOUNT_RADIUS_M} m)`, 'error');
        return false;
      }
      if (!buggy.mount(suit)) return false;
      this.mode = 'buggy';
      // Spec 19 §2.3.3 / ADR-4: boarding auto-transfers the backpack haul to
      // the flatbed (what will not physically fit stays on the suit).
      const haul = suit.getCargoMass();
      let stowed = 0;
      if (haul > 0) {
        stowed = buggy.addCargo(haul);
        if (stowed > 0) suit.setCargoMass(haul - stowed);
      }
      this.lastEvaCamera = this.world.getCameraRig().getMode();
      // Spec 18 §7: the board event feeds `board_buggy` objectives, and the
      // dash lights up with the current quest telemetry the instant the
      // driver sits down (Spec 18 §6.3 / ADR-18-3).
      this.questEngine?.recordBuggyBoarded();
      this.syncQuestDashboardTelemetry();
      // Spec 16 §2.1: the rover beacon guides the EVA astronaut on foot — it
      // must never shine up into the driver's field of view from the roof.
      this.buggyBeacon?.setEnabled(false);
      for (const mesh of suit.getMeshes()) mesh.setEnabled(false);
      this.hud?.setBuggyPanelVisible(true);
      this.world.getCameraRig().setMode('vehicle_chase');
      // Onboarding: boarding the rover completes the vehicle step.
      this.tutorialTrigger('buggy');
      if (stowed > 0) {
        this.hudSay('buggy engaged');
        this.hudFeedback(
          `Auto-stowed ${Math.round(stowed)} kg to flatbed (${Math.round(buggy.getCargoMass())}/${BUGGY_MAX_CARGO} kg)`,
          'success',
        );
      } else {
        this.hudSay('buggy engaged');
      }
      return true;
    }

    if (!buggy.dismount(suit)) return false;
    this.mode = 'suit';
    // Spec 16 §2.1: back on foot, the beacon re-arms to guide the astronaut
    // home to the rover (placement/refresh happens in refreshWaypoints).
    this.buggyBeacon?.setEnabled(true);
    for (const mesh of suit.getMeshes()) mesh.setEnabled(true);
    this.hud?.setBuggyPanelVisible(false);
    const rig = this.world.getCameraRig();
    rig.setMode(this.lastEvaCamera === 'vehicle_chase' ? 'eva_third_person' : this.lastEvaCamera);
    this.hudSay('on foot');
    return true;
  }

  /** `[F]` — lamps on the entity you are riding (suit or buggy). */
  toggleHeadlights(): boolean {
    if (this.disposed) return false;
    if (this.mode === 'buggy') return this.requireBuggy().setHeadlights();
    return this.requireSuit().setHeadlight();
  }

  /**
   * Spec 19 §2.3.3 / ADR-4 — transfer the backpack haul into the parked
   * rover's flatbed. Requires: on foot, within mount radius, backpack non-
   * empty, flatbed with room. Returns the kilograms moved (0 = nothing
   * happened, with a reason on the HUD toast when the transfer was asked
   * for and refused).
   */
  stowCargoToBuggy(): number {
    if (this.disposed) return 0;
    const suit = this.requireSuit();
    const buggy = this.requireBuggy();
    if (this.mode !== 'suit') return 0;
    const haul = suit.getCargoMass();
    if (haul <= 0) return 0;
    if (this.suitBuggyDistance() > MOUNT_RADIUS_M) {
      this.hudFeedback(`buggy is out of reach (>${MOUNT_RADIUS_M} m)`, 'error');
      return 0;
    }
    const moved = buggy.addCargo(haul);
    if (moved <= 0) {
      this.hudFeedback(
        `Buggy flatbed full (${Math.round(buggy.getCargoMass())}/${BUGGY_MAX_CARGO} kg) — sell at the exchange`,
        'error',
      );
      return 0;
    }
    suit.setCargoMass(suit.getCargoMass() - moved);
    this.hudFeedback(
      moved >= haul
        ? `Stowed ${Math.round(moved)} kg to buggy flatbed (${Math.round(buggy.getCargoMass())}/${BUGGY_MAX_CARGO} kg)`
        : `Partial stow ${Math.round(moved)} kg — flatbed full (${Math.round(buggy.getCargoMass())}/${BUGGY_MAX_CARGO} kg)`,
      'success',
    );
    return moved;
  }

  /** `[V]` — first person → third person → chase → first person. */
  cycleCamera(): CameraMode {
    if (this.disposed) return 'eva_first_person';
    const rig = this.world.getCameraRig();
    const index = EVA_CAMERA_CYCLE.indexOf(rig.getMode());
    const next = EVA_CAMERA_CYCLE[(index + 1) % EVA_CAMERA_CYCLE.length];
    rig.setMode(next);
    if (this.mode === 'suit') this.lastEvaCamera = next;
    return next;
  }

  /** `[M]` — fire a MINE frame at the closest vein the drill can reach.
   *
   * Spec 19 §2.2: the drill never aborts on a dead link again. When the
   * network is open the pull rides a `MINE` frame (server stays
   * authoritative); offline single-player extracts straight against the
   * local `LunarWorldGenerator` survey. Either way the haul lands in the
   * carrier the player is riding — suit backpack (50 kg cap, ADR-4) or
   * buggy flatbed (500 kg) — feeds the quest engine, paints the floating
   * HUD toast (ADR-3), and fires the 3D mining-laser burst (§2.2.3).
   *
   * Returns true when ore was pulled. {@link getLastMiningOutcome} carries
   * the details (vein, resource, credited kg, carrier, online flag).
   */
  mineNearestVein(amount: number = MINE_AMOUNT): boolean {
    if (this.disposed) return false;
    const requested = Math.max(1, Math.floor(Number.isFinite(amount) ? amount : MINE_AMOUNT));
    const now = this.nowMs();
    if (now - this.lastMineAt < MINE_COOLDOWN_MS) {
      this.hudFeedback('Drill cooling down...', 'info');
      return false;
    }

    const target = this.getNearestVein();
    if (target === null) {
      this.hudFeedback('No mineral signatures in drill range', 'error');
      return false;
    }
    if (target.rangeM > MINE_RANGE_M) {
      this.hudFeedback(`Vein out of drill reach (${Math.round(target.rangeM)} m)`, 'error');
      return false;
    }

    // -- capacity gate (spec 19 §2.3.2 / ADR-4): foot 50 kg, flatbed 500 kg.
    const onFoot = this.mode === 'suit';
    const suit = this.requireSuit();
    const buggy = this.requireBuggy();
    const suitCargo = onFoot ? suit.getCargoMass() : 0;
    const buggyCargo = buggy.getCargoMass();
    let extract = requested;
    let cappedByBackpack = false;
    let cappedByFlatbed = false;
    if (onFoot) {
      const room = suit.getCargoCapacity() - suitCargo;
      if (room < 1) {
        this.hudFeedback(
          `Suit backpack full (${Math.round(suitCargo)}/${SUIT_MAX_CARGO_KG} kg) — stow in buggy or sell`,
          'error',
        );
        return false;
      }
      if (room < extract) {
        extract = Math.floor(room);
        cappedByBackpack = true;
      }
    } else {
      const room = BUGGY_MAX_CARGO - buggyCargo;
      if (room < 1) {
        this.hudFeedback(
          `Buggy flatbed full (${Math.round(buggyCargo)}/${BUGGY_MAX_CARGO} kg) — sell at the exchange`,
          'error',
        );
        return false;
      }
      if (room < extract) {
        extract = Math.floor(room);
        cappedByFlatbed = true;
      }
    }

    const resource = VEIN_KIND_TO_RESOURCE[target.vein.kind] ?? 'regolith';

    // -- online leg (server authoritative when the link is open); either
    // way the pull below also lands locally for instant feedback.
    const net = this.network;
    const online = net !== null && net.state === 'open';
    if (online && net !== null) {
      try {
        net.mine(target.vein.id, extract, resource);
      } catch (err) {
        this.hudFeedback(`mine failed: ${(err as Error).message}`, 'error');
        return false;
      }
    }
    this.lastMineAt = now;
    // Spec 25 §2.3: pulse signal for the NPC prospector fleet (harass trigger).
    this.lastMiningPulseAt = now;

    // -- local extraction (spec 19 §2.2.1): survey mutation + inventory +
    // quest bookkeeping run on EVERY pull, online or offline. Online the
    // server remains authoritative and its `mine_result` replaces the
    // terminal ledger wholesale; the local credit just makes the moment
    // feel instant (optimistic feedback) and keeps single-player honest.
    let harvested = 0;
    try {
      const result = this.world
        .getWorldGenerator()
        .harvest(
          target.vein.kind,
          target.vein.center.x,
          target.vein.center.y,
          target.vein.center.z,
          extract,
          onFoot ? 'suit' : 'buggy',
        );
      harvested = result.harvested;
    } catch {
      /* survey model may reject the rig/kind pair — carry the request anyway */
    }
    const credited = harvested > 0 ? Math.min(harvested, extract) : extract;

    if (onFoot) suit.addCargo(credited);
    else buggy.addCargo(credited);
    this.creditLocalInventory(resource, credited);

    // Spec 18 §7: extraction success feeds the quest engine's
    // `extract_mineral` objectives (kind-matched; the tutorial vein is
    // regolith-grade by construction).
    this.questEngine?.recordMineralMined(resource, credited);

    // Onboarding: a fired drill frame completes the extraction step.
    this.tutorialTrigger('mine');

    // -- 3D mining laser (spec 19 §2.2.3): emitter on the rider's chest,
    // target at the vein centre. NullEngine-safe / no-ops without a scene.
    try {
      const emitter = this.activePosition();
      this.lastMiningLaser = this.world.spawnMiningLaser(
        { x: emitter.x, y: emitter.y, z: emitter.z + 1.0 },
        { x: target.vein.center.x, y: target.vein.center.y, z: target.vein.center.z },
      );
    } catch {
      this.lastMiningLaser = null;
    }

    // Spec 25 §2.5: sonify the burst — laser loop (square + tremolo + crackle)
    // burns for the beam's lifetime, mineral chime credits the pull. Fires on
    // the optimistic local leg, online or offline, exactly like the toast.
    {
      const intensity = 0.6 + 0.4 * (credited / Math.max(1, extract));
      this.audio?.setMiningAudioActive(true, intensity);
      this.miningAudioUntilMs = now + MINING_AUDIO_TAIL_MS;
      this.audio?.playOreCollectChime();
      // Spec 33 Phase 5 §2.6: 25 ms mining-laser buzz — the haptics engine
      // self-throttles to one pulse per 150 ms while drilling continues.
      this.haptics.miningPulse();
    }

    const carrierLabel = onFoot ? 'backpack' : 'flatbed';
    const carrierNow = onFoot ? suit.getCargoMass() : buggy.getCargoMass();
    const capped = cappedByBackpack || cappedByFlatbed;
    const toast =
      `Drilling ${target.vein.id} (+${credited} kg ${resource})` +
      (capped
        ? ` · ${carrierLabel} full (${Math.round(carrierNow)}/${onFoot ? suit.getCargoCapacity() : BUGGY_MAX_CARGO} kg)`
        : '');
    this.lastMiningOutcome = {
      veinId: target.vein.id,
      resource,
      amount: credited,
      carrier: onFoot ? 'suit' : 'buggy',
      online,
      toast,
    };
    this.hudFeedback(toast, 'success');
    this.hudSay(`drilling ${target.vein.id} …`);
    return true;
  }

  /** `[C]` — stake a claim where the player stands (server debits credits). */
  stakeClaimAtCurrentPosition(radius: number = CLAIM_RADIUS_M): boolean {
    if (this.disposed) return false;
    const net = this.network;
    if (net === null || net.state !== 'open') {
      this.hudFeedback('offline — cannot stake a claim', 'error');
      return false;
    }
    const p = this.activePosition();
    try {
      net.stakeClaim({
        x: p.x,
        y: p.y,
        z: p.z,
        radius,
        kind: p.z < 0 ? 'subterranean' : 'surface',
      });
    } catch (err) {
      this.hudFeedback(`claim failed: ${(err as Error).message}`, 'error');
      return false;
    }
    this.hudSay('staking claim …');
    return true;
  }

  /** `[T]` — open/close the commodity terminal (book refreshes on open). */
  toggleTradeTerminal(): boolean {
    if (this.disposed) return false;
    if (this.hud === null) return false;
    const open = this.hud.toggleTradeDialog();
    if (open) {
      // Onboarding: cracking the terminal open completes the commerce step.
      this.tutorialTrigger('trade');
      this.network?.marketQuery();
      const market = this.network?.marketView as
        | { prices?: Record<string, number>; sellPrices?: Record<string, number>; basePrices?: Record<string, number>; reserves?: Record<string, number> }
        | null
        | undefined;
      if (market !== null && market !== undefined) {
        const book = (market.prices ?? {}) as Record<string, number>;
        this.hud.updateMarketPrices(book, {
          sellPrices: market.sellPrices,
          basePrices: market.basePrices,
          reserves: market.reserves,
          holdings: this.network?.inventoryView,
        });
      }
    }
    return open;
  }

  /**
   * Spec 39 §3 Phase 5 — `[B]` or base terminal: toggle the Colony Base
   * Overview HUD Management Card and refresh its live telemetry from the
   * world's power grid, water purifier, and hydroponics bioreactors.
   */
  toggleBaseOverview(): boolean {
    if (this.disposed || this.hud === null) return false;
    const open = this.hud.toggleBaseOverview();
    if (open) this.refreshBaseOverviewHud();
    return open;
  }

  /**
   * Open the Base Overview HUD Management Card via a base terminal interaction
   * (Spec 39 §3 Phase 5).
   */
  openBaseTerminal(): boolean {
    if (this.disposed || this.hud === null) return false;
    const open = this.hud.openBaseTerminal();
    if (open) this.refreshBaseOverviewHud();
    return open;
  }

  /** True while the Base Overview HUD Management Card is visible. */
  isBaseOverviewVisible(): boolean {
    return this.hud?.isBaseOverviewVisible() ?? false;
  }

  /**
   * Push live Spec 39 colony life-support telemetry (`BasePowerGrid`,
   * `WaterPurifier`, `LifeSupportHydroponics`) into the HUD Base Overview card.
   */
  refreshBaseOverviewHud(): void {
    if (this.disposed || this.hud === null) return;
    const grid = this.world.getPowerGrid();
    const purifier = this.world.getWaterPurifier();
    const hydro = this.world.getHydroponics();
    const flow = grid?.peekFlow();
    const hydroFlow = hydro?.peekFlow();
    const hydroState = hydro?.getState();
    const pGenKw = flow?.pGenKw ?? 0;
    const pLoadKw = flow?.pLoadKw ?? (hydroFlow?.powerDrawKw ?? 0);
    const batteryPercent = flow?.socPercent ?? 100;
    const storedEnergyKwh = flow?.storedEnergyKwh ?? 500;
    const capacityKwh = flow?.capacityKwh ?? 500;
    const isBlackout = flow?.isBlackout ?? false;
    const waterReservoirL = purifier?.getWaterReservoirL() ?? 0;
    const waterReservoirCapacityL = purifier?.getWaterReservoirCapacityL() ?? 1000;
    const waterBufferL = hydro?.getWaterBufferL() ?? 50;
    const waterBufferCapacityL = hydro?.getWaterBufferCapacityL() ?? 50;
    const activeColumnCount = hydroState?.activeColumnCount ?? 4;
    const hydroponicGrowthPercent = hydro?.getGrowthProgressPercent() ?? 0;
    const foodPackCount = hydro?.getFoodPackCount() ?? 0;
    const pantryCapacity = hydro?.getPantryCapacity() ?? 64;
    const hydroponicsPhase = hydro?.getPhase() ?? (isBlackout ? 'unpowered' : 'growing');

    this.hud.updateBaseOverview({
      pGenKw,
      pLoadKw,
      batteryPercent,
      storedEnergyKwh,
      capacityKwh,
      isBlackout,
      waterReservoirL,
      waterReservoirCapacityL,
      waterBufferL,
      waterBufferCapacityL,
      activeColumnCount,
      hydroponicGrowthPercent,
      foodPackCount,
      pantryCapacity,
      hydroponicsPhase,
    });
  }

  /** Order form submit (HUD `onTrade`) → `TRADE` frame + instant feedback. */
  submitTrade(request: HudTradeRequest): boolean {
    if (this.disposed) return false;
    const net = this.network;
    if (net === null || net.state !== 'open') {
      this.hud?.showFeedback('offline — station exchange unreachable', 'error');
      return false;
    }
    try {
      net.trade(request.commodity, request.amount, request.isBuy);
    } catch (err) {
      this.hud?.showFeedback(`order rejected: ${(err as Error).message}`, 'error');
      return false;
    }
    this.pendingTrades++;
    this.hud?.showFeedback(
      `${request.isBuy ? 'BUY' : 'SELL'} ${request.amount} ${request.commodity} sent — awaiting fill`,
      'info',
    );
    return true;
  }

  // -- render internals -----------------------------------------------------------------

  private stepEntities(dt: number): void {
    // Spec 33 Phase 2: take this frame's single touch poll BEFORE sampling —
    // `poll()` consumes the look accumulators, and `sampleInput()` reads the
    // stashed movement state (keeping it idempotent for the harnesses).
    this.pumpTouchInput();
    const frame = this.sampleInput();
    // Spec 17 Phase 2 anti-jerk filter: one exponential approach per frame on
    // the shaped trigger demands (rate-limited slew, never a step). Advanced
    // here — the single physics-step site — so repeated sampleInput() calls
    // cannot double-filter.
    const slew = clamp(GAMEPAD_TRIGGER_FILTER_RATE * dt, 0, 1);
    this.filteredThrottle += (frame.forward - this.filteredThrottle) * slew;
    this.filteredBrake += (frame.brake - this.filteredBrake) * slew;
    if (Math.abs(this.filteredThrottle) < 1e-4) this.filteredThrottle = 0;
    if (Math.abs(this.filteredBrake) < 1e-4) this.filteredBrake = 0;
    if (this.mode === 'buggy') {
      const buggy = this.requireBuggy();
      // Spec 25 §2.2.3 hard decoupling: the buggy steering channel reads the
      // steering axis ONLY. The legacy `frame.strafe !== 0 ? frame.strafe
      // : frame.yaw` fallback bled camera-yaw (right stick X) into the rack
      // whenever steering was centred, so looking around while driving
      // steered the rover. `frame.yaw` remains exclusively camera/look.
      const steerInput = frame.strafe;
      const handbrake = frame.jump; // Space on keyboard, Button A on pad
      const physicsThrottle = clamp(this.filteredThrottle, -1, 1);
      const input: BuggyInput = {
        throttle: physicsThrottle,
        brake: clamp(this.filteredBrake, 0, 1),
        // Regen bleeds speed when the driver lifts off — but NOT while
        // brake-to-reverse is driving the pack backwards (Spec 19 §2.1.3):
        // regen would point against the intentional reverse torque.
        regen: physicsThrottle < 0 && buggy.getSpeed() > 0.5 && !frame.reverse ? 1 : 0,
        steer: clamp(steerInput, -1, 1),
        parkBrake: handbrake,
      };
      buggy.update(dt, input);
      // Spec 33 Phase 2: free-look deltas are consumed-but-dropped while
      // driving — the chase camera is locked to chassis heading, and Spec 25
      // §2.2.3 forbids bleeding camera yaw into the steering rack.
      this.touchLookYawRad = 0;
      this.touchLookPitchRad = 0;
      if (buggy.getState().rolled) buggy.getPhysics().right();
      this.pumpHaptics(dt, buggy);
    } else {
      // EVA path is untouched by the trigger filter (no analog triggers on
      // foot — keep the legacy digital keyboard feel byte-for-byte).
      const suit = this.requireSuit();
      // Spec 29 Phase 3: while latched to a radio-tower ladder the rungs own
      // the vertical channel — the keyboard speed-scale must not throttle
      // the climb (physics drives vz from the raw input), the sprint latch
      // passes through for the 3.6 m/s boost, and the RCS/jump softening
      // channel stands down (Space is the rung-hop, not a thruster).
      const latched = suit.getState().ladderLatchActive === true;
      const speedScale = frame.sprint ? 1 : 0.55;
      const moveScale = latched ? 1 : speedScale;
      // Spec 32 §2.2 / Spec 35 §2: the airborne-tuck latch (KeyC / Ctrl /
      // B / LB / #btn-touch-tuck) is live only on free-airborne frames —
      // grounded and ladder-latched frames deactivate the leg-tuck envelope.
      const acrobaticRoll =
        frame.roll === true && !suit.getState().isGrounded && !latched;
      const input: SuitInput = {
        forward: clamp(frame.forward, -1, 1) * moveScale,
        strafe: clamp(frame.strafe, -1, 1) * moveScale,
        yaw: clamp(frame.yaw, -1, 1),
        pitch: clamp(frame.pitch, -1, 1),
        jump: frame.jump,
        acrobaticRoll,
        sprint: latched ? frame.sprint : undefined,
        rcs: frame.jump && !latched && !suit.getState().isGrounded,
        rcsForward: 0,
        rcsStrafe: 0,
        rcsUp: frame.jump && !latched ? 0.5 : 0,
      };
      suit.update(dt, input);
      // Spec 33 Phase 2 §2.2.3 / Spec 34 §2.1: apply this frame's look-stick
      // deltas (ω·Δt integrated by the deck pump) to the suit's heading /
      // look pitch after the physics step, mirroring the ±1.2 rad attitude
      // clamp TraversalPhysics uses for RCS pointing.
      this.applyTouchLookDeltas(suit);
      // Spec 32 §2.2: mirror the latch onto the rig (self-clearing every
      // frame — grounded or released rolls deactivate immediately).
      suit.setAcrobaticRoll(acrobaticRoll);
      // Spec 32 §2.3.3: while the PLSS cold-gas RCS jump boost fires, fire
      // the twin backpack upper-port vapor plumes + thruster hiss.
      this.pumpRcsBoostFx(dt, suit);
      // Spec 35 §2.3: tuck compression hiss (latch rising edge) + extension
      // pre-touchdown latch click (SuitState.hurryPreLanding rising edge).
      this.pumpTuckAudioFx(suit);
      // Spec 29 Phase 4: after the step, the gantry railing holds the
      // climber on the deck (hatch sector excepted). Latched frames skip.
      this.clampToDeckBoundary();
      // Spec 36 Phase 4: the catwalk jump — a rising [SPACE] / (A) edge
      // while riding the vault car fires the moving re-boarding leap
      // (heading toward the tracking buggy) or the Leap of Faith bailout.
      this.stepHeistJumpEdge(frame.jump);
      // Parked buggy still settles on its suspension while abandoned.
      // Spec 36 Phase 4: after a missed re-boarding the abandoned rover
      // coasts smoothly down to a stop on the service road instead of
      // parking on the spot.
      const heistAutoStop = this.trainHeistDirector?.isBuggyAutoStopActive() === true;
      if (heistAutoStop) {
        this.buggy?.update(dt, { throttle: 0, brake: 0.35, regen: 1, steer: 0, parkBrake: false });
        if (
          this.buggy !== null &&
          this.buggy.getSpeed() <= BUGGY_AUTOSTOP_STOP_SPEED_MPS
        ) {
          this.buggy.update(0.001, { ...IDLE_BUGGY_INPUT, parkBrake: true });
          this.trainHeistDirector?.completeBuggyAutoStop();
        }
      } else {
        this.buggy?.update(dt, { ...IDLE_BUGGY_INPUT, parkBrake: true });
      }
      this.rumbleClockMs += dt * 1000;
    }
    
    // Spec 38 Phase 5: Elevator kinematics & platform physics
    this.pumpElevatorKinematics(dt);
  }

  // -- elevator -------------------------------------------------------------------

  private pumpElevatorKinematics(dt: number): void {
    const rig = this.world.getCoreMiningRig();
    if (rig === null) return;
    const elevator = rig.getElevator();
    if (elevator === null) return;

    // Build onboard candidates map so the elevator can couple passenger transforms
    const candidates: import('../base/CoreMiningRig.ts').ElevatorPassenger[] = [];
    if (this.suit !== null) {
      candidates.push({
        id: 'suit-local',
        kind: 'suit',
        getPosition: () => this.suit!.getPosition(),
        setPosition: (pos) => this.suit!.setPosition(pos),
        setVelocity: (vel) => {
          if (vel.vz !== undefined) this.suit!.setState({ vz: vel.vz });
        }
      });
    }
    if (this.buggy !== null) {
      candidates.push({
        id: 'buggy-local',
        kind: 'buggy',
        getPosition: () => this.buggy!.getPosition(),
        setPosition: (pos) => this.buggy!.setPosition(pos),
        setVelocity: (vel) => {
          if (vel.vz !== undefined) this.buggy!.setState({ vBody: vel.vz });
        }
      });
    }

    elevator.update(dt, candidates);
  }

  // -- haptics --------------------------------------------------------------------

  /**
   * Frame-rate haptic pump (Spec 17 Phase 2): reads the buggy telemetry
   * (ABS modulation, brake demand, lateral slip, launch/redline), decides on
   * one dual-rumble effect via {@link computeBuggyRumble}, and hands it to
   * the pad's `GamepadHapticActuator`.
   *
   * Defensive by construction — a pad without `vibrationActuator`, an
   * actuator without `playEffect`, a synchronous throw, or a rejected
   * promise are all swallowed: haptics must never break a driving frame.
   * Effects are rate-limited to one per {@link RUMBLE_MIN_INTERVAL_MS} per
   * pad so a 15 Hz ABS pulse cannot flood the browser event loop.
   */
  private pumpHaptics(dt: number, buggy: OpenBuggy): void {
    this.rumbleClockMs += dt * 1000;
    const state = buggy.getState();
    const effect = computeBuggyRumble({
      absActive: buggy.physics.absActive,
      brakeDemand: this.lastBrakeDemand,
      throttleDemand: this.lastThrottleDemand,
      speed: state.vLong,
      lateralSlip: state.vLat,
    });
    if (effect === null) return;
    if (this.rumbleClockMs - this.lastRumbleAt < RUMBLE_MIN_INTERVAL_MS) return;
    const pad = this.pollGamepad();
    const actuator = pad?.vibrationActuator;
    if (actuator === undefined || actuator === null || typeof actuator.playEffect !== 'function') return;
    this.lastRumbleAt = this.rumbleClockMs;
    try {
      const result = actuator.playEffect('dual-rumble', effect);
      if (result !== null && typeof result === 'object' && typeof (result as Promise<unknown>).then === 'function') {
        (result as Promise<unknown>).catch(() => undefined);
      }
    } catch {
      /* haptics are advisory — a pad that refuses to rumble still drives */
    }
  }

  // -- audio (Spec 25 §2.5) -----------------------------------------------------------

  /**
   * Frame-boundary audio pump. Cabin↔vacuum acoustics follow the intro
   * director while it owns the cinematic beats (Spec 24 §2.4 acoustic cut at
   * <5 kPa), then settle to vacuum for the lunar surface. The driving loop
   * reads this frame's buggy speed + filtered throttle demand; the mining
   * loop burns until its post-beam tail expires; footfalls fire on walking
   * cadence while the suit is grounded.
   */
  private pumpAudio(dt: number): void {
    const audio = this.audio;
    if (audio === null || this.disposed) return;

    if (this.isIntroCinematic()) {
      const tele = this.introDirector?.getTelemetry();
      audio.setAudioMode(tele?.audioMode === 'vacuum' ? 'vacuum' : 'cabin');
    } else {
      // Airless surface — suit-conducted acoustics only (drone ducked,
      // world loops attenuated; one-shots survive at full level).
      audio.setAudioMode('vacuum');
    }

    if (this.mode === 'buggy') {
      const buggy = this.requireBuggy();
      const buggyState = buggy.getState();
      audio.updateDrivingAudio(
        buggy.getSpeed(),
        Math.abs(this.filteredThrottle),
        !buggyState.airborne,
      );
      // Spec 33 Phase 5 §2.6 — rover ground shock haptics: a heavy 60 ms
      // thump on the airborne → grounded touchdown edge and on the frame
      // the suspension crosses the bump stop (bottoming out). Both pulses
      // share the haptics engine's impact throttle, so hammering a washboard
      // cannot buzz-saw the thumb.
      if (this.hapticBuggyAirborne === true && !buggyState.airborne) {
        this.haptics.collisionImpact();
      }
      // Mean wheel compression straight off the physics frame (0 drooped ..
      // 1 bump stop) — `BuggyState` carries the wheels, telemetry is derived.
      let meanCompression = 0;
      for (const wheel of buggyState.wheels) meanCompression += wheel.compression;
      meanCompression /= buggyState.wheels.length;
      const bottomedOut = !buggyState.airborne && meanCompression >= 0.995;
      if (bottomedOut && !this.hapticBuggyBottomedOut) {
        this.haptics.collisionImpact();
      }
      this.hapticBuggyBottomedOut = bottomedOut;
      this.hapticBuggyAirborne = buggyState.airborne;
    } else {
      audio.updateDrivingAudio(0, 0, false);
      this.hapticBuggyAirborne = null;
      this.hapticBuggyBottomedOut = false;
    }

    // Spec 26 §3.5.2: linear induction guideway hum — carrier tracks the
    // Apex Express speed fraction (0 while the line is unbuilt or parked).
    const maglev = this.world.getHighSpeedMaglev();
    audio.setMaglevInductionHum(
      maglev === null
        ? 0
        : Math.min(1, Math.abs(maglev.getTrainState().speedMps) / DEFAULT_CRUISE_SPEED_MPS),
    );

    // Mining-laser tail: silence the loop once the burst window closes.
    if (
      this.miningAudioUntilMs !== Number.NEGATIVE_INFINITY &&
      this.nowMs() >= this.miningAudioUntilMs
    ) {
      this.miningAudioUntilMs = Number.NEGATIVE_INFINITY;
      audio.setMiningAudioActive(false);
    }

    this.pumpFootstepAudio();
    void dt;
  }

  /**
   * Suit footfall cadence. For non-bounding gaits: accumulate grounded
   * walking distance and thump once per stride (2.0 m base, stretched by
   * speed for the low-g lope). Spec 31 Phase 4: while `gaitMode ===
   * 'bounding'` the distance odometer is SUPPRESSED entirely — the
   * ballistic arc carries no contact, so mid-flight odometer footsteps
   * would machine-gun — and cues fire on the true ground-contact edges
   * instead: the touchdown edge into `ground_brace` rings
   * `playHydraulicCompression()` + `playFootstep()`, and the push-off edge
   * into `flight_arc` cracks `playPneumaticLaunch()` (the visual twin vapor
   * plumes are triggered inside `EvaSuitAvatar` on the same edge). Mirrors
   * the quest odometer's teleport guard — a >25 m single-frame jump is a
   * spawn correction, never a footstep.
   */
  private pumpFootstepAudio(): void {
    const audio = this.audio;
    if (audio === null || this.disposed) return;
    if (this.mode !== 'suit') {
      this.audioFootPrev = null;
      this.audioFootPrevGrounded = null;
      return;
    }
    const suit = this.requireSuit();
    const state = suit.getState();
    const pos = suit.getPosition();
    const prev = this.audioFootPrev;
    const prevGrounded = this.audioFootPrevGrounded;
    this.audioFootPrev = { x: pos.x, y: pos.y };
    const grounded = state.isGrounded;
    this.audioFootPrevGrounded = grounded;
    if (prev === null) return;
    const step = Math.hypot(pos.x - prev.x, pos.y - prev.y);
    if (step >= ClientApp.QUEST_TELEPORT_GUARD_M) {
      // Spawn correction, not locomotion — re-baseline without firing cues.
      this.audioFootTravelled = 0;
      return;
    }
    if (state.gaitMode === 'bounding') {
      // Spec 31 Phase 4: edge-driven assist-boot cues only — the odometer
      // stays parked for the whole stride, footsteps mean true contact.
      if (prevGrounded === false && grounded) {
        // Touchdown edge: hydraulics compress under the landing load.
        audio.playHydraulicCompression();
        audio.playFootstep();
        // Spec 33 §2.6: 12 ms boot-impact micro-tap on the same edge.
        this.haptics.footfall();
        this.audioFootTravelled = 0;
      } else if (prevGrounded === true && !grounded) {
        // Push-off launch edge: the pneumatic boots fire into the flight arc.
        audio.playPneumaticLaunch();
      }
      return;
    }
    if (step <= 0.005) return;
    if (!grounded) return;
    const stride =
      FOOTSTEP_STRIDE_BASE_M + FOOTSTEP_STRIDE_SPEED_GAIN * suit.getSpeed();
    this.audioFootTravelled += step;
    if (this.audioFootTravelled >= stride) {
      this.audioFootTravelled = 0;
      audio.playFootstep();
      // Spec 33 §2.6: haptic micro-tap rides every footfall audio cue.
      this.haptics.footfall();
    }
  }

  /**
   * Spec 35 §2.3 — airborne tuck audio pump, one call per frame on the EVA
   * path. Fires the pneumatic tuck compression hiss (`playAirborneTuckCompress`)
   * on the rising edge of the mid-air crouch/roll latch, and the hydraulic
   * extension latch click (`playTuckExtensionLatch`) on the rising edge of
   * {@link SuitState.hurryPreLanding} (u ≥ 0.90, boots locking into the
   * landing claw). Both hooks are pure per-frame edges: the compression
   * re-arms on release/touchdown, and the latch click re-arms on the next
   * grounded frame — exactly one click per bounding arc, never during the
   * grounded brace itself.
   */
  private pumpTuckAudioFx(suit: EvaSuitAvatar): void {
    const st = suit.getState();
    const tucking = st.acrobaticRoll === true && !st.isGrounded;
    if (tucking && !this.tuckCompressPrevLatched) {
      this.audio?.playAirborneTuckCompress();
    }
    this.tuckCompressPrevLatched = tucking;

    const preLanding = st.hurryPreLanding === true;
    if (preLanding && !this.preLandingLatchFired) {
      this.audio?.playTuckExtensionLatch();
      this.preLandingLatchFired = true;
    }
    if (st.isGrounded) this.preLandingLatchFired = false;
  }

  /**
   * Spec 32 §2.3.3 — PLSS cold-gas RCS jump-boost FX pump, one call per
   * frame on the EVA path. While `SuitState.rcsBoostActive` is high (the
   * physics valve open after a mid-air jump press), fires the twin PLSS
   * backpack upper-port vapor plumes (`triggerBackpackRcsVent()`) plus the
   * procedural cold-gas thruster hiss (`playRcsThrust()`) — immediately on
   * the boost ignition frame, then re-armed every
   * {@link ClientApp.RCS_BOOST_FX_REARM_S} (0.22 s ≈ one plume lifespan)
   * while the valve holds. The clock parks the moment the state lets go, so
   * the next burst always starts flush with the ignition edge.
   */
  private pumpRcsBoostFx(dt: number, suit: EvaSuitAvatar): void {
    const rcsActive = suit.getState().rcsBoostActive;
    if (rcsActive) {
      // Spec 33 Phase 5 §2.6: crisp [15, 30, 20] double-tap on the ignition
      // rising edge only — holding the valve re-arms plumes, never thumbs.
      if (!this.hapticRcsLatched) this.haptics.rcsBoost();
      this.rcsBoostFxClock -= dt;
      if (this.rcsBoostFxClock <= 0) {
        this.rcsBoostFxClock = ClientApp.RCS_BOOST_FX_REARM_S;
        suit.triggerBackpackRcsVent();
        this.audio?.playRcsThrust();
      }
    } else {
      this.rcsBoostFxClock = 0;
    }
    this.hapticRcsLatched = rcsActive;
  }

  /**
   * Spec 29 Phase 5 — vertical-traversal audio & altimeter pump, one call
   * per frame while the suit mode is active:
   *
   *   • Rung-contact cadence — while latched with |vz| > 0.1 m/s,
   *     `playLadderStep()` fires on the canonical 0.35 s boot rhythm
   *     (the clock resets on every latch, release, and neutral hold).
   *   • Summit hand-off — the frame where the latch let go *upward* into a
   *     grounded WALK inside {@link SUMMIT_ANNOUNCE_BAND_M} of the deck
   *     rings `playSummitChime()` and floats the Relay 04 observation-deck
   *     landmark banner (chirped through the helmet comms).
   *   • Landmark recognition — first entry of the
   *     {@link LANDMARK_ARRIVAL_RADIUS_M} circle around the tower seat
   *     announces "FRONTIER RELAY 04" once per visit (hysteresis re-arm
   *     past {@link LANDMARK_REARM_RADIUS_M}).
   *   • Altimeter — every frame the suit is latched or near the tower, a
   *     fresh {@link ClimbingTelemetry} frame feeds
   *     `LunarHUD.setClimbingTelemetry`; leaving the tower retracts it.
   */
  private pumpClimbingTelemetry(dt: number): void {
    if (this.disposed) return;
    if (this.mode !== 'suit' || this.suit === null) {
      this.climbWasLatched = false;
      return;
    }
    const tower = this.world.getRadioTower();
    if (tower === null) {
      this.climbWasLatched = false;
      return;
    }
    const audio = this.audio;
    const hud = this.hud;
    const state = this.suit.getState();
    const pos = this.suit.getPosition();
    const latched = state.ladderLatchActive === true;
    const seat = tower.getWorldPosition();
    const deckZ = tower.getDeckElevation();

    // Rung-contact cadence: one 240 Hz boot click per 0.35 s of climb.
    if (latched && Math.abs(state.vz) > CLIMB_STEP_MIN_VZ_MPS) {
      this.climbCadenceMs += dt * 1000;
      if (this.climbCadenceMs >= LADDER_STEP_CADENCE_S * 1000) {
        this.climbCadenceMs = 0;
        audio?.playLadderStep();
      }
    } else {
      // Neutral mechanical hold / off-ladder frames never click.
      this.climbCadenceMs = 0;
    }

    // Summit hand-off edge: last frame on the rails, this frame free and
    // grounded at deck height (§3.2.5 step-to-deck only fires with vz > 0;
    // a mid-ladder dismount lands in AIRBORNE, never WALK).
    if (
      this.climbWasLatched &&
      !latched &&
      state.isGrounded &&
      state.locomotionMode === 'WALK' &&
      pos.z >= deckZ - SUMMIT_ANNOUNCE_BAND_M
    ) {
      audio?.playSummitChime();
      audio?.playCommsChirp('incoming');
      hud?.showLandmarkArrival('FRONTIER RELAY 04 — OBSERVATION DECK');
      this.climbLandmarkArmed = false;
      this.hudSay('summit — observation deck');
    }

    // Landmark recognition: announce the spire once per approach.
    const distToSeat = Math.hypot(pos.x - seat.x, pos.y - seat.y);
    if (this.climbLandmarkArmed && !latched && distToSeat <= LANDMARK_ARRIVAL_RADIUS_M) {
      this.climbLandmarkArmed = false;
      audio?.playCommsChirp('incoming');
      hud?.showLandmarkArrival('FRONTIER RELAY 04');
    } else if (distToSeat > LANDMARK_REARM_RADIUS_M) {
      this.climbLandmarkArmed = true;
    }

    // Altimeter tape: live while on the ladder or near the tower, retracted
    // the frame the player walks out of the envelopes.
    const nearTower =
      latched ||
      tower.isNearLadderBase(pos, CLIMB_HUD_PROXIMITY_M) ||
      tower.isNearTopHatch(pos, CLIMB_HUD_PROXIMITY_M) ||
      tower.isWithinClimbEnvelope(pos);
    if (nearTower) {
      hud?.setClimbingTelemetry({
        altitudeM: pos.z - seat.z,
        deckElevationM: deckZ - seat.z,
        climbRateMps: state.climbRate ?? 0,
        isLatched: latched,
      });
    } else {
      hud?.setClimbingTelemetry(null);
    }

    this.climbWasLatched = latched;
  }

  /**
   * Map a comms dialogue tone onto a chirp flavour (Spec 25 §2.5): corporate
   * bursts chirp fast-and-wide, alerts bite, everything else is the calm
   * three-note incoming cadence.
   */
  private playCommsChirp(tone?: string): void {
    const kind = tone === 'burst' ? 'burst' : tone === 'alert' ? 'alert' : 'incoming';
    this.audio?.playCommsChirp(kind);
  }

  private syncCamera(dt: number): void {
    const rig = this.world.getCameraRig();
    if (this.mode === 'buggy') {
      const buggy = this.requireBuggy();
      // Spec 17 §2.4: v/22 drives the 60°→78° FOV band; the body-frame
      // velocity pair engages the chase camera's velocity-vector lookahead so
      // the view swings into drifts instead of locking to chassis yaw.
      const speedFrac = buggy.getSpeed() / 22;
      rig.update(
        buggy.getPosition(),
        buggy.getHeading(),
        dt,
        buggy.getPitch(),
        speedFrac,
        buggy.getVelocity(),
      );
    } else {
      const suit = this.requireSuit();
      rig.update(suit.getPosition(), suit.getHeading(), dt, suit.getPitch(), 0);
    }
    // Spec 23 Phase 5 (Pillar 4 polish): once the rig's per-mode smoothing
    // has settled this frame, re-centre the sun's tight 120 m shadow box on
    // the rig's jitter-RELAXED focus point (subject position eased at
    // SHADOW_FOCUS_RATE_PER_S, snapped on teleports). Across high-density
    // rock fields and terrain detail the shadow field then glides with the
    // camera instead of strobing at suspension frequency, while the subject
    // always stays well inside the box (easing lag ≪ 120 m frustum).
    this.world.updateShadowFocus(rig.getShadowFocusPosition());
  }

  /** 20 Hz `MOVE` stream while connected (deterministic accumulator). */
  private pumpMoveStream(dt: number): void {
    const net = this.network;
    if (net === null || net.state !== 'open') {
      this.moveAccumulatorMs = 0;
      return;
    }
    this.moveAccumulatorMs += dt * 1000;
    let budget = 4;
    while (this.moveAccumulatorMs >= this.moveInterval && budget-- > 0) {
      this.moveAccumulatorMs -= this.moveInterval;
      try {
        // Spec 48 §3.2: seamless takeover. While a delegation order is
        // RUNNING, any manual input (held keys) stamps `manualOverride`
        // on the MOVE frame — the server pauses the order *before* applying
        // the position, so control hands over from the delegated spot with
        // no teleport and the engine never fights the player.
        if (this.hasRunningDelegation() && this.pressed.size > 0) {
          net.sendMove({ ...this.buildMoveState(), manualOverride: true });
        } else {
          net.sendMove(this.buildMoveState());
        }
      } catch (err) {
        this.log(`sendMove dropped: ${(err as Error).message}`);
        this.moveAccumulatorMs = 0;
      }
    }
  }

  private buildMoveState() {
    if (this.mode === 'buggy') {
      const buggy = this.requireBuggy();
      const s = buggy.getState();
      const ch = Math.cos(s.heading);
      const sh = Math.sin(s.heading);
      return {
        x: s.x,
        y: s.y,
        z: s.z,
        vx: s.vLong * ch - s.vLat * sh,
        vy: s.vLong * sh + s.vLat * ch,
        vz: s.vBody,
        yaw: s.heading,
        mode: 'buggy' as const,
      };
    }
    const suit = this.requireSuit();
    const s = suit.getState();
    return {
      x: s.x,
      y: s.y,
      z: s.z,
      vx: s.vx,
      vy: s.vy,
      vz: s.vz,
      yaw: s.heading,
      pitch: s.pitch,
      mode: 'suit' as const,
    };
  }

  // -- remote avatars (ADR-013-2) ----------------------------------------------------------

  /**
   * Materialise / steer remote peer rigs from `NetworkClient`'s interpolated
   * render positions (ADR-013-2). Spec 47 Phase 1: each rig owns its puppet
   * entity, floating callsign tag, and velocity-driven animation channels
   * (Steelpush stride on suits, wheel spin on buggies); `suit` ↔ `buggy`
   * switches rebuild the puppet in place. Remote entities are pure kinematic
   * meshes — physics is server-side; the client never re-simulates them.
   */
  private syncRemoteAvatars(dt: number): void {
    const net = this.network;
    if (net === null) return;

    for (const [id] of net.remotePlayers) {
      const render = net.getRenderPosition(id);
      const remote = net.getRemote(id);
      if (render === null || remote === undefined) continue;

      // Idempotent by id: spawns once, then hands back the live rig.
      const rig = this.world.spawnRemotePeerRig({
        id,
        mode: remote.mode,
        callsign: remote.username,
        ...(remote.heraldry !== undefined ? { heraldry: remote.heraldry } : {}),
      });
      if (rig === null) continue;
      this.remotes.set(id, rig);

      rig.update(dt, {
        x: render.x,
        y: render.y,
        z: render.z,
        vx: remote.vx,
        vy: remote.vy,
        vz: remote.vz,
        mode: remote.mode,
        callsign: remote.username,
        ...(remote.heraldry !== undefined ? { heraldry: remote.heraldry } : {}),
      });
    }

    // Sweep puppets whose peers vanished (covers frames that raced the
    // `player_left` event).
    for (const [id] of this.remotes) {
      if (!net.remotePlayers.has(id)) {
        this.remotes.delete(id);
        this.world.removeRemotePeerRig(id);
      }
    }
  }

  // -- scanner & HUD ------------------------------------------------------------------------

  /** Nearest-vein survey over the generated snapshot (throttled while running). */
  private refreshScanner(now: number): void {
    if (this.lastScanAt !== null && now - this.lastScanAt < SCAN_INTERVAL_MS) return;
    this.lastScanAt = now;

    const snapshot = this.world.getSnapshot();
    if (snapshot === null) return;
    const p = this.activePosition();

    let best: ResourceVein | null = null;
    let bestRange = Number.POSITIVE_INFINITY;
    // Long-range nav survey (TASK-PLAY-063c): nearest non-regolith within
    // NAV_SCAN_RANGE_M wins the compass pin; nearest regolith is fallback.
    let nav: ResourceVein | null = null;
    let navRange = Number.POSITIVE_INFINITY;
    let regolith: ResourceVein | null = null;
    let regolithRange = Number.POSITIVE_INFINITY;
    for (const vein of snapshot.veins) {
      const d =
        Math.sqrt(
          (vein.center.x - p.x) ** 2 + (vein.center.y - p.y) ** 2 + (vein.center.z - p.z) ** 2,
        ) - vein.radius;
      if (d < bestRange) {
        bestRange = d;
        best = vein;
      }
      if (d <= NAV_SCAN_RANGE_M) {
        if (vein.kind !== 'regolith') {
          if (d < navRange) {
            navRange = d;
            nav = vein;
          }
        } else if (d < regolithRange) {
          regolithRange = d;
          regolith = vein;
        }
      }
    }
    const navTarget = nav ?? regolith;
    this.navVein = navTarget;
    this.navVeinRangeM =
      navTarget !== null ? Math.max(0, nav !== null ? navRange : regolithRange) : null;

    if (best !== null && bestRange <= SCAN_RANGE_M) {
      this.nearestVein = best;
      this.nearestVeinRangeM = Math.max(0, bestRange);
      this.scannerReadout = {
        found: true,
        veinId: best.id,
        kind: best.kind,
        purity: best.purity,
        remaining: best.remaining,
        rangeM: Math.max(0, bestRange),
      };
      // Onboarding: scanner lock on a deposit completes the recon step.
      this.tutorialTrigger('scan');
    } else {
      this.nearestVein = null;
      this.nearestVeinRangeM = null;
      this.scannerReadout = { found: false, message: 'NO SIGNATURES' };
    }
    this.hud?.setScanner(this.scannerReadout);
  }

  /** Repaint telemetry panels + proximity prompts from live state. */
  private refreshHud(): void {
    const hud = this.hud;
    if (hud === null || this.disposed) return;

    // Spec 19 §2.1.6: prompt glyphs follow the last-active device.
    hud.setInputSource(this.inputSource);

    const suit = this.requireSuit();
    const buggy = this.requireBuggy();
    // Spec 35 §3 Phase 3: feed the `AERODYNAMIC TUCK` pill from the live
    // quintic envelope W_tuck(u). Non-zero only while the airborne tuck
    // latch holds (physics self-clears it on release/touchdown), so the
    // pill folds in at u ≈ 0.22, holds through the glide, and drops well
    // before the landing handoff.
    const suitState = suit.getState();
    const tuckWeight =
      suitState.acrobaticRoll === true && !suitState.isGrounded
        ? acrobaticTuckEnvelope(suitState.hurryAirPhase ?? 0)
        : 0;
    hud.updateSuitTelemetry({
      ...suit.getTelemetry(),
      speed: suit.getSpeed(),
      tuckWeight,
      airborneTuck: tuckWeight > HUD_TUCK_PILL_MIN_W,
    });

    const buggyTelemetry = buggy.getTelemetry();
    hud.updateBuggyTelemetry({
      speed: buggyTelemetry.speed,
      cargoMass: buggyTelemetry.cargoMass,
      cargoCapacity: 500,
      batteryFraction: buggyTelemetry.batteryFraction,
      headlightsOn: buggyTelemetry.headlightsOn,
      mounted: this.mode === 'buggy',
      rolled: buggyTelemetry.rolled,
      airborne: buggyTelemetry.airborne,
    });

    hud.setConnection(this.network?.state ?? 'offline', this.network?.latencyMs ?? null);
    if (this.network?.credits !== undefined) hud.setCredits(this.network.credits);

    const prompts: HudPrompt[] = [];
    if (this.mode === 'buggy') {
      prompts.push({ key: 'E', kind: 'dismount' });
      const targetCart = this.getSiphonableCart();
      if (targetCart !== null) {
        prompts.push({ key: 'E', label: 'Intercept Freight Cargo' });
      }
    } else {
      const d = this.suitBuggyDistance();
      if (d <= MOUNT_RADIUS_M) {
        prompts.push({ key: 'E', kind: 'drive' });
        // Spec 19 §2.3.3: a loaded backpack beside the rover adds the stow
        // action on the same key — the first [E]/(X) press moves the haul to
        // the flatbed, the next one boards (see runAction('mount')).
        if (suit.getCargoMass() > 0) prompts.push({ key: 'E', kind: 'stow' });
      }
      
      const targetScrap = this.getSalvageableScrap();
      if (targetScrap !== null) {
        prompts.push({ key: 'E', label: 'Salvage Scrap Component' });
      }
      // Spec 36 Phase 2: vault-car catwalk cargo verbs — pick up at a
      // cradle, fire to throw once a canister rides in the hands.
      const heistCargoDirector = this.trainHeistDirector;
      if (heistCargoDirector !== null && heistCargoDirector.isPlayerOnBoard()) {
        if (heistCargoDirector.isCarryingCargo()) {
          prompts.push({ key: 'LMB', label: 'Throw Cargo to Buggy', order: 2 });
        } else if (heistCargoDirector.nearestCargoPickup() !== null) {
          prompts.push({ key: 'E', label: 'Unclamp & Pick Up Cargo', order: 2 });
        }
        // Spec 36 Phase 4: the movie beat — leap back onto the moving
        // cockpit, or bail clear while the depot clock burns.
        if (heistCargoDirector.canReboardBuggy()) {
          prompts.push({ key: 'SPACE', label: 'Leap to Buggy — Re-Board', order: 2 });
        } else if (
          heistCargoDirector.getPhase() === 'DEPOT_COUNTDOWN' &&
          !heistCargoDirector.isReboardLeapActive()
        ) {
          prompts.push({ key: 'SPACE', label: 'Bail Out Now', order: 2 });
        }
      }
      // Spec 21 §2.4: security terminal beside a vault bulkhead.
      if (this.nearestVaultTerminal !== null) {
        prompts.push({ key: 'E', kind: 'vault' });
      }
      // Spec 29 Phase 3: radio tower ladder proximity — Climb at the base
      // cylinder, Descend at the summit hatch, Release while latched.
      const radioTower = this.world.getRadioTower();
      if (radioTower !== null) {
        if (suit.getState().ladderLatchActive === true) {
          prompts.push({ key: 'C', label: 'Release Ladder', order: 11 });
        } else if (radioTower.isNearLadderBase(suit.getPosition())) {
          prompts.push({ key: 'E', label: 'Climb Ladder', order: 11 });
        } else if (radioTower.isNearTopHatch(suit.getPosition())) {
          prompts.push({ key: 'E', label: 'Descend Ladder', order: 11 });
        }
      }
    }
    const target = this.getNearestVein();
    if (target !== null && target.rangeM <= MINE_RANGE_M) {
      prompts.push({ key: 'M', kind: 'mine', label: `Mine ${target.vein.kind.replace(/_/g, ' ')}` });
    }
    // Spec 37 Phase 5: maintenance bay proximity — with the rover parked on
    // (or the avatar standing in) the lift bay, the [G] garage terminal
    // prompt lights up. Works from either mount state: the workshop travels
    // with the buggy.
    if (this.isNearMaintenanceBay()) {
      prompts.push({ key: 'G', label: 'OPEN GARAGE TERMINAL', order: 6 });
    }
    if (this.network !== null) {
      prompts.push({ key: 'C', kind: 'claim' });
      prompts.push({ key: 'T', kind: 'trade' });
    }
    hud.setPrompts(prompts);

    // Spec 33 Phase 3 §2.2.4: mirror the top proximity target onto the
    // mobile smart button (label + icon + active glow) with the same
    // proximity data the prompt strip just consumed.
    this.touchInput?.setContextualAction(this.contextualTouchAction(suit));

    // Bearing tape last — it reads the freshest scanner lock + entity poses.
    this.refreshCompass();

    const node = this.traversal?.nearestNode(this.activePosition());
    if (node !== undefined) {
      this.hudSay(`${node.name} · ${Math.round(node.distance)} m`);
    }
  }

  private suitBuggyDistance(): number {
    const a = this.requireSuit().getPosition();
    const b = this.requireBuggy().getPosition();
    return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  }

  // -- waypoint beacons & compass (spec 14 §3.4) -----------------------------------

  /**
   * Build one translucent pulsing waypoint column at a world-frame site.
   * Columns are emissive/emissive-only, never shadow casters (they're light,
   * not furniture), and ride above the terrain by half their height.
   */
  private buildBeacon(
    kind: string,
    r: number,
    g: number,
    b: number,
    at: { x: number; y: number; z?: number },
  ): Mesh {
    const scene = this.world.getScene();
    const mesh = MeshBuilder.CreateCylinder(
      `beacon-${kind}`,
      { diameter: 1.4, height: BEACON_HEIGHT_M, tessellation: 12 },
      scene,
    );
    const material = new StandardMaterial(`beacon-mat-${kind}`, scene);
    material.diffuseColor = new Color3(r, g, b);
    material.emissiveColor = new Color3(r, g, b);
    material.alpha = 0.4;
    material.disableLighting = true;
    mesh.material = material;
    mesh.isPickable = false;
    mesh.receiveShadows = false;
    this.beaconMaterials.set(kind, material);
    const groundZ = at.z ?? this.world.getGroundHeightAt(at.x, at.y);
    mesh.position.copyFrom(worldToBabylon({ x: at.x, y: at.y, z: groundZ + BEACON_HEIGHT_M / 2 }));
    this.world.addEntity(mesh);
    return mesh;
  }

  /** Reposition an existing beacon column (base of the column on the terrain). */
  private placeBeacon(mesh: Mesh, x: number, y: number): void {
    const groundZ = this.world.getGroundHeightAt(x, y);
    mesh.position.copyFrom(worldToBabylon({ x, y, z: groundZ + BEACON_HEIGHT_M / 2 }));
  }

  /** Nearest faction base to a world-frame point, or null without bases. */
  private nearestBaseTo(p: { x: number; y: number }) {
    const bases = this.factionBases?.getBases() ?? [];
    let best: (typeof bases)[number] | null = null;
    let bestD = Number.POSITIVE_INFINITY;
    for (const base of bases) {
      const d = Math.hypot(base.position.x - p.x, base.position.y - p.y);
      if (d < bestD) {
        bestD = d;
        best = base;
      }
    }
    return best;
  }

  /**
   * Spec 25 §2.3: one fleet tick. Feeds every NPC prospector bot the active
   * player coordinates + mining pulse, applies chassis-bump impulses back to
   * the rider (on-foot: velocity kick; driving: a shove on the buggy body),
   * and drains bot broadcasts into the comms log / HUD popup.
   */
  private stepNPCBots(dt: number): void {
    if (this.disposed) return;
    const bots = this.world.getNPCBots();
    if (bots.length === 0) return;

    const player = this.activePosition();
    const isMining =
      this.nowMs() - this.lastMiningPulseAt < 2500 ||
      this.world.getActiveMiningEffectCount() > 0;
    this.world.updateNPCBots(dt, { x: player.x, y: player.y, z: player.z, isMining });

    // Chassis pushback: 1 500 N·s per bump (Spec 25 §2.3) → Δv against the
    // rider's effective mass. On foot the suit takes a velocity kick along
    // the bot→player line; driving, the buggy gets the same Δv on vLong/vLat.
    for (const bot of bots) this.applyBotBump(bot);

    // Broadcasts → rolling log + rate-limited comms popup.
    this.npcCommsCooldown = Math.max(0, this.npcCommsCooldown - dt);
    for (const bot of bots) {
      for (const b of bot.consumeBroadcasts()) {
        const dialogue: CommsDialogue = {
          sender: `${bot.getTelemetry().id} · ${bot.getId()}`,
          callsign: bot.getId(),
          transmission: b.text,
          audioTone: 'alert',
        };
        this.npcBotCommsLog.push(dialogue);
        if (this.npcBotCommsLog.length > 32) this.npcBotCommsLog.shift();
        if (this.npcCommsCooldown <= 0) {
          this.npcCommsCooldown = 4;
          this.hud?.showComms(dialogue);
          // Spec 25 §2.5: rival-bot chatter chirps on the same comms channel.
          this.playCommsChirp(dialogue.audioTone);
        }
      }
    }
  }

  /**
   * Spec 26 §3.3 Phase 3: stand up "Operation Gilded Serpent". Idempotent:
   * ensures the Phase 1 Citadel and the Phase 2 Apex Express exist in the
   * world (built through `WorldScene` so meshes, shadow casters and the
   * render-loop kinematics all engage), then constructs the
   * {@link TrainHeistDirector} against them. The director starts INACTIVE —
   * call `startHeist()` (Phase 4's QuestEngine will) to open the hunt.
   */
  enableTrainHeistDirector(): TrainHeistDirector {
    if (this.trainHeistDirector !== null && !this.trainHeistDirector.isDisposed()) {
      return this.trainHeistDirector;
    }
    const citadel = this.world.buildXCorpCitadel();
    const maglev = this.world.buildHighSpeedMaglev();
    this.trainHeistDirector = new TrainHeistDirector(maglev, citadel);
    return this.trainHeistDirector;
  }

  /** The heist director, or null before {@link enableTrainHeistDirector} / after dispose. */
  getTrainHeistDirector(): TrainHeistDirector | null {
    return this.disposed ? null : this.trainHeistDirector;
  }

  /**
   * Per-frame heist pump: feed the director this frame's rover pose and
   * world-frame velocity (body-frame vLong/vLat rotated by heading, the same
   * law the bot-bump solver uses). While the avatar is riding the deck the
   * suit becomes the rover proxy so telemetry keeps tracking the train.
   * No-op before {@link enableTrainHeistDirector} and after `dispose()`.
   */
  private stepTrainHeistDirector(dt: number): void {
    const director = this.trainHeistDirector;
    if (this.disposed || director === null) return;
    const buggy = this.buggy;
    if (buggy === null) return;
    let roverPos = buggy.getPosition();
    let roverVel: { x: number; y: number; z: number };
    if (this.mode === 'buggy') {
      const v = buggy.getVelocity();
      const ch = Math.cos(buggy.getHeading());
      const sh = Math.sin(buggy.getHeading());
      // Body (long, lat) → world (x, y): the applyBotBump law, forward-mapped.
      roverVel = { x: v.vLong * ch - v.vLat * sh, y: v.vLong * sh + v.vLat * ch, z: 0 };
    } else {
      roverVel = { x: 0, y: 0, z: 0 };
    }
    if (director.isPlayerOnBoard()) {
      // Deck-riding: the suit anchors to the car frame; keep telemetry live.
      roverPos = director.getPlayerWorldPos();
      roverVel = director.getBailoutExitVelocity();
    }
    const telemetry = director.update(dt, roverPos, roverVel);
    // Spec 36 Phase 4: while the moving re-boarding leap is airborne, the
    // catch arbiter owns the frame — feed it the live suit pose (R_board
    // seat capture vs. regolith rollout).
    if (director.isReboardLeapActive()) {
      this.resolveHeistReboardCatch(director);
    }
    // Spec 26 §3.5 Phase 5: paint the heist HUD overlay and keep the
    // intrusion klaxon in lockstep with the depot clock. STATE-driven and
    // idempotent per frame (the alarm setter de-dupes), so the LOOT_SECURED
    // → DEPOT_COUNTDOWN handoff collapsing inside one tick can never miss.
    this.hud?.updateHeistTelemetry(telemetry);
    this.audio?.setCitadelAlarmActive(telemetry.phase === 'DEPOT_COUNTDOWN');
    // Spec 36 Phase 4: corporate pursuit drone threat once 3+ volatile
    // canisters are siphoned — the emergency klaxon rides the alert state
    // (idempotent per frame), the inbound toast is edge-triggered and
    // re-arms when the drones stand down (escape complete / run reset).
    const pursuitDronesInbound = director.isPursuitDroneAlertActive();
    this.audio?.setUspKlaxonAlert(pursuitDronesInbound);
    if (pursuitDronesInbound && !this.heistPursuitAnnounced) {
      this.heistPursuitAnnounced = true;
      this.hudFeedback(
        'CORPORATE PURSUIT DRONES INBOUND — volatile haul tagged, warning siren',
        'error',
      );
    } else if (!pursuitDronesInbound && this.heistPursuitAnnounced) {
      this.heistPursuitAnnounced = false;
    }
    this.syncHeistWithQuest(director, telemetry);
  }

  /**
   * Spec 26 Phase 4: state-driven bridge from the {@link TrainHeistDirector}
   * into the "operation-gilded-serpent" quest. Idempotent per frame and
   * ordered intercept → board → crack → bailout, so a phase the pump
   * transitions through inside a single frame (LOOT_SECURED hands off and
   * drains within the same update tick) can never strand a quest stage.
   * Loot moves into cargo exactly once per run; the contraband survives
   * until the RustBelt fence takes it or FAILED vaporizes it with the train.
   * Questless runs (tutorial, sandbox) pay zero cost beyond the id check.
   */
  private syncHeistWithQuest(director: TrainHeistDirector, telemetry: HeistTelemetry): void {
    if (this.disposed) return;

    // -- loot handoff: 0 → 6 items at the clamshell pop, once per run -------
    const stolen = director.getStolenCargoCount();
    if (!this.heistLootHandedOff && stolen > 0) {
      this.heistLootHandedOff = true;
      this.heistContrabandSecured = true;
      // Spec 26 §3.5.2: the clamshell pop earns its sub-bass thud + hiss.
      this.audio?.playMagLockDisengage();
      this.stowHeistLoot(director);
    }
    if (telemetry.phase === 'FAILED' && this.heistContrabandSecured) {
      // Depot shield / countdown expiry: the haul burns with the consist.
      this.heistContrabandSecured = false;
      this.hudFeedback('DEPOT SHIELD STRIKE — heist contraband vaporized with the train', 'error');
    }
    if (director.getPhase() === 'INACTIVE') {
      // Reset (QA or failed-run retry): the next crack hands loot off again.
      this.heistLootHandedOff = false;
      this.heistContrabandSecured = false;
      // Spec 36 Phase 4: the leap latch and drone-siren toast re-arm too.
      this.heistJumpHeldPrev = false;
      this.heistPursuitAnnounced = false;
      // Spec 36 Phase 5: fresh run — the trading-post arrival banner re-arms.
      this.tradingPostArrivalArmed = true;
    }

    const engine = this.questEngine;
    if (engine === null) return;
    const quest = engine.getActiveQuest();
    if (quest === null || quest.id !== GILDED_SERPENT_QUEST_ID || quest.isCompleted) return;

    // Stage 2: envelope telemetry (canBoard / proven-phase) completes it.
    engine.recordHeistTelemetry(telemetry);
    // Stage 3: the avatar riding the deck proves the jump landed.
    if (!ClientApp.questObjectiveCompleted(quest, 'BOARD_TRANSPORT') && director.isPlayerOnBoard()) {
      engine.recordHeistBoarded();
    }
    // Stage 4: secured cargo proves the Mag-Lock bypass + siphon.
    if (!ClientApp.questObjectiveCompleted(quest, 'CRACK_VAULT') && stolen > 0) {
      engine.recordHeistVaultCracked(stolen);
    }
    // Stage 5: the director's Leap of Faith states prove the bailout.
    if (
      !ClientApp.questObjectiveCompleted(quest, 'LEAP_TO_SAFETY') &&
      (telemetry.phase === 'BAILOUT_SUCCESS' || telemetry.phase === 'ESCAPE_COMPLETE')
    ) {
      engine.recordHeistBailout();
    }
    // Spec 36 Phase 4: re-boarded or safely dismounted — the objective
    // transitions to SECURE_HAUL_TO_TRADING_POST (the opt-in
    // `heist_secure_haul` objective; a canonical Spec 26 quest carries no
    // such objective and the hook answers false, state untouched).
    if (
      !ClientApp.questObjectiveCompleted(quest, SECURE_HAUL_TO_TRADING_POST_OBJECTIVE_ID) &&
      (telemetry.phase === 'BAILOUT_SUCCESS' || telemetry.phase === 'ESCAPE_COMPLETE')
    ) {
      engine.recordHeistHaulSecured();
    }
    // Stage 6 (`heist_deliver`) closes via {@link deliverHeistContraband};
    // its `reach_target` half rides the per-frame recordPosition sensor.
  }

  /** Is the quest's objective with this id completed (true when absent)? */
  private static questObjectiveCompleted(quest: Quest, objectiveId: string): boolean {
    for (const stage of quest.stages) {
      for (const objective of stage.objectives) {
        if (objective.id === objectiveId) return objective.completed;
      }
    }
    return true;
  }

  /**
   * Spec 26 §3.3.3 loot → cargo: the siphoned contraband (3× He-3 cryo-
   * flasks, 1× quantum cipher slate, 2× superconducting coils — 24 kg for
   * the canonical table, {@link heistLootCargoKg}) is stowed on the carrier
   * that holds it: on-foot suits first (that is who cracked the vault on
   * the deck), otherwise the buggy flatbed. `addCargo` clamps to capacity
   * and reports what it actually took, so an over-capacity remainder is
   * reported on the feedback line, never silently eaten.
   */
  private stowHeistLoot(director: TrainHeistDirector): void {
    const kg = heistLootCargoKg(director.getLootPayload());
    if (kg <= 0) return;
    const onFoot = this.mode !== 'buggy';
    const suit = this.suit;
    const buggy = this.buggy;
    let moved = 0;
    if (onFoot && suit !== null) {
      moved = suit.addCargo(kg);
    } else if (!onFoot && buggy !== null) {
      const room = BUGGY_MAX_CARGO - buggy.getCargoMass();
      moved = buggy.addCargo(Math.min(kg, Math.max(0, room)));
    }
    if (moved >= kg - 1e-9) {
      this.hudFeedback(`Heist loot secured: ${Math.round(kg)} kg of contraband aboard`, 'success');
    } else {
      this.hudFeedback(
        `Heist loot partially stowed: ${Math.round(moved)}/${Math.round(kg)} kg — carrier near capacity`,
        'info',
      );
    }
  }

  /**
   * Spec 26 Phase 4: launch "Operation Gilded Serpent". Stands up the
   * heist director (idempotent through {@link enableTrainHeistDirector}),
   * opens the interception phase, and installs the six-stage Spec 26 §3.4
   * quest — seating the stage-6 fence at the live `FactionBases` RUSTBELT
   * claim when the roster has one. A running tutorial/sandbox quest is
   * replaced (the heist is the mid-game narrative pivot); heist run state
   * (loot handoff, contraband) is cleared for the fresh operation.
   */
  startOperationGildedSerpent(): Quest | null {
    if (this.disposed) return null;
    const engine = this.questEngine;
    if (engine === null) return null;
    this.enableTrainHeistDirector().startHeist();
    const rustbelt = this.factionBases?.getBase('RUSTBELT') ?? null;
    this.heistLootHandedOff = false;
    this.heistContrabandSecured = false;
    // Spec 36 Phase 4: fresh operation — leap latch and siren toast re-arm.
    this.heistJumpHeldPrev = false;
    this.heistPursuitAnnounced = false;
    return engine.startQuest(
      createOperationGildedSerpentQuest(
        rustbelt !== null
          ? {
              dockworksPosition: {
                x: rustbelt.position.x,
                y: rustbelt.position.y,
                z: rustbelt.position.z,
              },
              secureHaulObjective: true,
            }
          : { secureHaulObjective: true },
      ),
    );
  }

  /** Spec 26 Phase 4: true while stolen cargo rides as un-fenced contraband. */
  hasHeistContraband(): boolean {
    return this.heistContrabandSecured && !this.disposed;
  }

  /** Spec 26 §3.3.1: drive the High-Speed Jump ([E] / Gamepad X). */
  requestHeistBoarding(): boolean {
    if (this.disposed) return false;
    return this.trainHeistDirector?.executeBoardingJump() ?? false;
  }

  /**
   * Spec 26 §3.3.3: hold the Cyber-Lock terminal for dt seconds. The
   * CRACK_VAULT objective and the loot handoff follow on the next heist
   * pump frame ({@link syncHeistWithQuest}), keeping one single code path.
   */
  interactHeistVaultLock(dt: number): boolean {
    if (this.disposed) return false;
    return this.trainHeistDirector?.interactVaultLock(dt) ?? false;
  }

  /** Spec 26 §3.3.4: the Leap of Faith ([SPACE] / Gamepad A). */
  requestHeistBailout(): boolean {
    if (this.disposed) return false;
    return this.trainHeistDirector?.executeBailoutJump() ?? false;
  }

  /**
   * Spec 36 Phase 2: `[E]` / `(X)` Unclamp & Pick Up Cargo at the vault-car
   * roof cradle. Returns true when a canister came away with the avatar
   * (clamp-pop cue + toast fire on the winning frame).
   */
  requestHeistCargoPickup(): boolean {
    if (this.disposed) return false;
    const director = this.trainHeistDirector;
    if (director === null) return false;
    const picked = director.interactCargoPickUp();
    if (picked === null) return false;
    this.audio?.playMagLockDisengage();
    this.hudFeedback(
      `${HEIST_MOON_CARGO[picked].label} unclamped — aim for the buggy flatbed`,
      'info',
    );
    return true;
  }

  /**
   * Spec 36 Phase 2: release the ballistic cargo throw — the fire button
   * (`[Left Click]` / gamepad RT / the touch action verb). The impulse is
   * player-directed along the avatar heading at the canonical ≈25° pitch
   * elevation, launching v_cargo = v_train + v_throw into the vacuum gap;
   * a clean moving-frame gap cross is credited to the buggy's magnetic
   * hopper. Returns true when a canister was released.
   */
  requestHeistCargoThrow(): boolean {
    if (this.disposed) return false;
    const director = this.trainHeistDirector;
    if (director === null || !director.isCarryingCargo()) return false;
    // Player-directed aim heading: the avatar's facing in the world
    // horizontal plane (the same (cos h, sin h) law as buildMoveState).
    const suit = this.suit;
    if (suit !== null) {
      const heading = suit.getState().heading;
      director.setCargoAimHeading({ x: Math.cos(heading), y: Math.sin(heading) });
    }
    const thrown = director.executeCargoThrow();
    if (thrown === null) return false;
    this.audio?.playCanisterVacuumWhistle();
    if (thrown.caught) {
      this.audio?.playMagneticCaptureChime();
      // Spec 36 Phase 3: the magnetic catch mounts the canister into the
      // buggy's physical flatbed hopper — grid slot, PBR bed mesh and the
      // caught mass (inertia + suspension compression follow).
      const hopper = this.buggy?.getCargoHopper() ?? null;
      const latched = hopper?.addCargo(thrown.cargoType) ?? null;
      const stack =
        latched !== null && hopper !== null
          ? ` [${hopper.getCargoItems().length}/${hopper.getCapacity()}]`
          : '';
      this.hudFeedback(
        `${thrown.label} CAUGHT — magnetic hopper secured the haul${stack}`,
        'success',
      );
    } else {
      this.hudFeedback(`${thrown.label} away — missed the hopper envelope`, 'error');
    }
    return true;
  }

  /** Spec 36 Phase 2: predictive throw aim for the HUD lead reticle. */
  getHeistCargoAim(): CargoAimTelemetry | null {
    if (this.disposed) return null;
    return this.trainHeistDirector?.getCargoThrowAim() ?? null;
  }

  // -- Spec 36 Phase 4: moving re-boarding leap & escape countdown ----------------

  /**
   * Catwalk jump edge pump (Spec 36 §3 Phase 4): on the rising [SPACE] /
   * gamepad (A) frame while the avatar rides the vault car, a heading that
   * points at the tracking buggy's seat fires the moving re-boarding leap
   * (v_launch = v_train + v_jump·n̂_buggy, handed to the suit over its own
   * lunar hop); any other jump during the depot countdown is the classic
   * Leap of Faith bailout. The catch itself is resolved per frame by
   * {@link resolveHeistReboardCatch} from the heist pump.
   */
  private stepHeistJumpEdge(jumpHeld: boolean): void {
    const director = this.trainHeistDirector;
    const held = jumpHeld === true;
    const rising = held && !this.heistJumpHeldPrev;
    this.heistJumpHeldPrev = held;
    if (!rising || this.disposed || director === null) return;
    if (!director.isPlayerOnBoard()) return;
    const suit = this.suit;
    if (suit === null) return;
    // "Toward the buggy": the avatar's facing must close the bearing to
    // the driver-seat datum rather than open it (dot of heading · d̂ > 0).
    const seat = director.getBuggySeatDatum();
    const p = suit.getPosition();
    const dx = seat.x - p.x;
    const dy = seat.y - p.y;
    const dl = Math.hypot(dx, dy);
    const heading = suit.getState().heading;
    const dot = dl > 1e-6 ? (Math.cos(heading) * dx + Math.sin(heading) * dy) / dl : 1;
    if (dot > 0 && director.canReboardBuggy()) {
      const launch = director.executeReboardingJump();
      if (launch !== null) {
        // Hand the avatar the §2.3 launch velocity — the vacuum arc owns
        // the gap from here; the arbiter books catch vs. rollout.
        suit.setState({
          vx: launch.launchVelocity.x,
          vy: launch.launchVelocity.y,
          vz: launch.launchVelocity.z,
        });
        this.audio?.playPneumaticLaunch();
        this.hudFeedback('RE-BOARD — dive for the buggy cockpit', 'info');
      }
      return;
    }
    if (director.getPhase() === 'DEPOT_COUNTDOWN' && this.requestHeistBailout()) {
      this.audio?.playPneumaticLaunch();
      this.hudFeedback('Leap of Faith — clear the shield line!', 'info');
    }
  }

  /**
   * Per-frame re-boarding catch arbiter drive (Spec 36 §2.3): feeds the
   * avatar's live world pose into the director's R_board = 2.2 m seat-catch
   * test. On the capture frame the avatar is snapped to the driver seat,
   * the buggy takes the player (manual steering restored, autopilot tether
   * released by the director); on the miss frame the suit physics owns the
   * regolith rollout and the abandoned rover coasts to a stop on the
   * service road (deck pump). Ticked from {@link stepTrainHeistDirector}.
   */
  private resolveHeistReboardCatch(director: TrainHeistDirector): void {
    const suit = this.suit;
    if (suit === null) return;
    const s = suit.getState();
    const result: ReboardCatchResult | null = director.resolveReboardingCatch(
      { x: s.x, y: s.y, z: s.z },
      { x: s.vx, y: s.vy, z: s.vz },
    );
    if (result === null) return;
    if (result.caught) {
      this.landReboardCatch();
      return;
    }
    if (director.getReboardOutcome() === 'MISSED') {
      // One-shot miss bookkeeping; the rollout itself is the suit's
      // lunar-gravity landing (no further steering — the leap is over).
      this.hudFeedback('Missed the cockpit — rolled out in the regolith', 'error');
      this.audio?.playHydraulicCompression();
      return;
    }
    // Still arcing: steer the avatar along the closing line toward the
    // moving seat datum (Spec 36 §2.3 capture premise — vacuum guidance).
    const guide = director.getReboardGuidanceVelocity({ x: s.x, y: s.y, z: s.z });
    if (guide !== null) {
      suit.setState({ vx: guide.x, vy: guide.y, vz: guide.z });
    }
  }

  /**
   * Seat capture landing (Spec 36 §2.3 steps 1–4): cancel the relative
   * kinetic impulse (velocity zeroed into the chassis frame), snap the
   * avatar to the driver seat, hand the player state to driving the buggy
   * with full manual steering — the director released the autopilot tether
   * on the capture frame, so the rack answers the wheel instantly.
   */
  private landReboardCatch(): void {
    const buggy = this.buggy;
    const suit = this.suit;
    if (buggy === null || suit === null) return;
    // Snap smoothly to the driver seat transform.
    const b = buggy.getPosition();
    suit.setState({ x: b.x, y: b.y, z: b.z, vx: 0, vy: 0, vz: 0 });
    if (this.mode !== 'buggy') {
      // The catch arbiter already ruled on reach — mount without the
      // static proximity gate, then mirror the toggleMount boarding chain.
      buggy.mount();
      this.mode = 'buggy';
      const haul = suit.getCargoMass();
      if (haul > 0) {
        const stowed = buggy.addCargo(haul);
        if (stowed > 0) suit.setCargoMass(haul - stowed);
      }
      this.lastEvaCamera = this.world.getCameraRig().getMode();
      this.questEngine?.recordBuggyBoarded();
      this.syncQuestDashboardTelemetry();
      this.buggyBeacon?.setEnabled(false);
      for (const mesh of suit.getMeshes()) mesh.setEnabled(false);
      this.hud?.setBuggyPanelVisible(true);
      this.world.getCameraRig().setMode('vehicle_chase');
    }
    this.audio?.playMagneticCaptureChime();
    this.hudFeedback('RE-BOARDED — full manual control, run the haul', 'success');
  }

  /**
   * Spec 26 §3.4 stage 6: fence the haul at RustBelt Dockworks. Requires
   * secured contraband and, while stage 6 is live, the quest's own
   * `reach_target` marker in radius (the same distance the REACH_DOCKWORKS
   * objective uses — the fence only takes deliveries face to face). On
   * success the contraband changes hands, the director's escape closes out
   * (BAILOUT_SUCCESS → ESCAPE_COMPLETE), and `DELIVER_CONTRABAND` completes
   * — the quest-completion reward is paid by the existing quest callback.
   */
  deliverHeistContraband(): boolean {
    if (this.disposed || !this.heistContrabandSecured) return false;
    const engine = this.questEngine;
    if (engine === null) return false;
    const quest = engine.getActiveQuest();
    if (quest === null || quest.id !== GILDED_SERPENT_QUEST_ID || quest.isCompleted) return false;

    const stage = engine.getActiveStage();
    if (stage !== null) {
      const marker = stage.objectives.find(
        (o) => o.type === 'reach_target' && o.targetPosition !== undefined,
      );
      if (marker?.targetPosition !== undefined) {
        const p = this.activePosition();
        const d = Math.hypot(p.x - marker.targetPosition.x, p.y - marker.targetPosition.y);
        if (d > (marker.proximityM ?? DEFAULT_REACH_RADIUS_M)) return false;
      }
    }

    this.heistContrabandSecured = false;
    this.trainHeistDirector?.finishEscape();
    const delivered = engine.recordHeistContrabandDelivered();
    if (delivered) this.hudFeedback('Contraband fenced to the RustBelt fixer — the sector is yours', 'success');
    return delivered;
  }

  // -- Spec 36 Phase 5: trading post delivery & economy fencing ------------------

  /**
   * One settled Frontier Trading Post delivery (Spec 36 §3 Phase 5): the
   * canister counts taken off the flatbed, the credit payout, and the
   * liquidity-pool deposits the post banked in exchange.
   */
  settleCargoAtTradingPost(): TradingPostSettlement | null {
    if (this.disposed) return null;

    // 1. Inventory the hopper (inbound + latched canisters both transfer —
    //    the post's intake claw does not care which frame latched them).
    const buggy = this.buggy;
    const items = buggy?.getHopperCargoItems() ?? [];
    let waterCryoCells = 0;
    let loxCylinders = 0;
    let he3Flasks = 0;
    for (const item of items) {
      if (item.type === 'WATER_CRYO_CELL') waterCryoCells += 1;
      else if (item.type === 'LOX_CYLINDER') loxCylinders += 1;
      else if (item.type === 'HE3_FLASK') he3Flasks += 1;
    }
    const canisterCount = waterCryoCells + loxCylinders + he3Flasks;

    // 2. Price the haul. Moon volatiles at the canonical fence table
    //    (water 1,200 / LOX 950 / He-3 4,500 via heistMoonCargoValueCredits);
    //    any legacy Spec 26 contraband still riding the run is fenced in the
    //    same visit — its payload prices through the same fold semantics
    //    (legacy he3CryoFlasks via the He-3 line; slates/coils carry no
    //    canonical credit value yet and read 0, per the Phase 1 contract).
    const volatileCredits = heistMoonCargoValueCredits({
      waterCryoCells,
      loxCylinders,
      he3Flasks,
    });
    const legacyPayload =
      this.heistContrabandSecured ? this.trainHeistDirector?.getLootPayload() ?? null : null;
    const legacyLootCredits =
      legacyPayload !== null ? heistMoonCargoValueCredits(legacyPayload) : 0;
    const totalCredits = volatileCredits + legacyLootCredits;
    if (canisterCount === 0 && legacyPayload === null) return null;

    // 3. Credit the player — same law as the export-minigame payout:
    //    online the identity balance drives the HUD readout (the server
    //    settles the ledger); offline reports the number and the server
    //    reconciles on the next market sync.
    const identity = this.network?.credits;
    if (identity !== undefined) this.hud?.setCredits(identity + totalCredits);

    // 4. Transfer the cargo: the flatbed empties (meshes disposed, caught
    //    mass back off the physics loader) and the legacy ride closes out
    //    the director's escape exactly like the RustBelt handoff.
    if (canisterCount > 0) buggy?.clearHopperCargo();
    if (legacyPayload !== null) {
      this.heistContrabandSecured = false;
      this.trainHeistDirector?.finishEscape();
    }

    // 5. Quest bridge: SECURE_HAUL_TO_TRADING_POST and DELIVER_CONTRABAND
    //    close through the existing heist hooks (idempotent per objective;
    //    answer false when no Gilded Serpent quest is live, state untouched).
    this.questEngine?.recordHeistHaulSecured();
    this.questEngine?.recordHeistContrabandDelivered();

    // 6. Liquidity: the post banks the physical mass into the pool mirror —
    //    water cryo-cells melt into WATER_ICE (10 kg/vessel) and He-3 flasks
    //    into HELIUM3 (4 kg/vessel); LOX cylinders are value-only intake
    //    (the six-line station board lists no OXYGEN commodity — see
    //    MarketEngine.FENCED_VOLATILE_MAPPINGS for the canonical mapping).
    const deposits: Record<string, number> = {};
    const pushDeposit = (symbol: string, kg: number): void => {
      if (kg > 0) deposits[symbol] = (deposits[symbol] ?? 0) + kg;
    };
    pushDeposit('WATER_ICE', waterCryoCells * HEIST_MOON_CARGO.WATER_CRYO_CELL.unitMassKg);
    pushDeposit('HELIUM3', he3Flasks * HEIST_MOON_CARGO.HE3_FLASK.unitMassKg);
    for (const [symbol, kg] of Object.entries(deposits)) {
      this.localLiquidityReserves[symbol] = (this.localLiquidityReserves[symbol] ?? 0) + kg;
    }

    // 7. Terminal feedback: break-down toast, then the canonical prompt.
    this.audio?.playCommsChirp('incoming');
    if (canisterCount > 0) this.audio?.playMagneticCaptureChime();
    this.hudFeedback(
      `+${Math.round(totalCredits)} CR — ${canisterCount} canister${
        canisterCount === 1 ? '' : 's'
      } fenced at the Frontier Trading Post${
        legacyPayload !== null ? ' (+ legacy vault loot)' : ''
      }`,
      'success',
    );
    this.hudFeedback(TRADING_POST_FUNDS_PROMPT, 'success');

    return {
      waterCryoCells,
      loxCylinders,
      he3Flasks,
      canisterCount,
      legacyLootFenced: legacyPayload !== null,
      creditsCredited: totalCredits,
      depositedKg: deposits,
      reservesAfter: { ...this.localLiquidityReserves },
    };
  }

  /**
   * Is the active carrier (buggy when driven, suit otherwise) inside the
   * trading post's 15 m delivery envelope at (220, −180)?
   */
  isNearTradingPost(radiusM: number = TRADING_POST_DELIVERY_RADIUS_M): boolean {
    if (this.disposed) return false;
    const p = this.activePosition();
    return (
      Math.hypot(p.x - FRONTIER_TRADING_POST_POSITION.x, p.y - FRONTIER_TRADING_POST_POSITION.y) <=
      radiusM
    );
  }

  /**
   * What the fence would take right now (no state touched): hopper
   * canister counts, the canonical fence valuation, and the legacy-loot
   * flag. Harness/terminal readback for the Phase 6 smoke gate.
   */
  getTradingPostCargoPreview(): {
    waterCryoCells: number;
    loxCylinders: number;
    he3Flasks: number;
    canisterCount: number;
    volatileCredits: number;
    legacyLootCredits: number;
    totalCredits: number;
    legacyLootPresent: boolean;
  } {
    const items = this.disposed ? [] : (this.buggy?.getHopperCargoItems() ?? []);
    let waterCryoCells = 0;
    let loxCylinders = 0;
    let he3Flasks = 0;
    for (const item of items) {
      if (item.type === 'WATER_CRYO_CELL') waterCryoCells += 1;
      else if (item.type === 'LOX_CYLINDER') loxCylinders += 1;
      else if (item.type === 'HE3_FLASK') he3Flasks += 1;
    }
    const volatileCredits = heistMoonCargoValueCredits({
      waterCryoCells,
      loxCylinders,
      he3Flasks,
    });
    const legacyPayload =
      this.heistContrabandSecured ? this.trainHeistDirector?.getLootPayload() ?? null : null;
    const legacyLootCredits =
      legacyPayload !== null ? heistMoonCargoValueCredits(legacyPayload) : 0;
    return {
      waterCryoCells,
      loxCylinders,
      he3Flasks,
      canisterCount: waterCryoCells + loxCylinders + he3Flasks,
      volatileCredits,
      legacyLootCredits,
      totalCredits: volatileCredits + legacyLootCredits,
      legacyLootPresent: legacyPayload !== null,
    };
  }

  /** Live copy of the client liquidity mirror (harness/terminal readback). */
  getLocalLiquidityReserves(): Record<string, number> {
    return { ...this.localLiquidityReserves };
  }

  /**
   * Per-frame trading-post pump: landmark-recognition banner on first entry
   * of the envelope (hysteresis re-arm past 2× the radius, same law as the
   * Relay 04 spire), and the automatic cargo transfer + credit settlement
   * every frame spent inside it — arrival with a loaded hopper fences the
   * haul without a button press, and a bed that fills while parked settles
   * the next frame. No cargo, no cost: the settlement bails out null.
   */
  private stepTradingPostDelivery(): void {
    if (this.disposed) return;
    const p = this.activePosition();
    const distM = Math.hypot(
      p.x - FRONTIER_TRADING_POST_POSITION.x,
      p.y - FRONTIER_TRADING_POST_POSITION.y,
    );
    const inside = distM <= TRADING_POST_DELIVERY_RADIUS_M;
    if (this.tradingPostArrivalArmed && inside) {
      this.tradingPostArrivalArmed = false;
      this.audio?.playCommsChirp('incoming');
      this.hud?.showLandmarkArrival('FRONTIER TRADING POST');
    } else if (!inside && distM > TRADING_POST_DELIVERY_RADIUS_M * 2) {
      this.tradingPostArrivalArmed = true;
    }
    if (inside) this.settleCargoAtTradingPost();
  }

  // -- Spec 27 Phase 4: The Gauss Needle export minigame ---------------------------------

  /**
   * Spec 27 §3.4 Phase 4: stand up "The Gauss Needle". Idempotent: ensures
   * the Phase 1 Mare Mass Accelerator and the Phase 2 Orbital Transport
   * System exist in the world (built through `WorldScene` so meshes, shadow
   * casters and the render-loop kinematics all engage), then constructs the
   * {@link ExportMinigameDirector} against them. The director starts
   * INACTIVE — open the console through {@link startExportSession}.
   */
  enableExportMinigameDirector(): ExportMinigameDirector {
    if (this.exportDirector !== null && !this.exportDirector.isDisposed()) {
      return this.exportDirector;
    }
    const accelerator = this.world.buildMassAccelerator();
    const orbitalSystem = this.world.buildOrbitalTransportSystem();
    this.exportDirector = new ExportMinigameDirector(accelerator, orbitalSystem);
    return this.exportDirector;
  }

  /** The export director, or null before {@link enableExportMinigameDirector} / after dispose. */
  getExportMinigameDirector(): ExportMinigameDirector | null {
    return this.disposed ? null : this.exportDirector;
  }

  /** True while the avatar stands inside the caldera console radius (§3.4.1 docking zone). */
  isExportConsoleMounted(): boolean {
    return this.exportConsoleMounted && !this.disposed;
  }

  /**
   * Dock a cargo lot at the fire-control console (INACTIVE → DOCKING_CONSOLE
   * inside the director). Stands the chain up on demand; `cargoType` is any
   * casing of REGOLITH / TITANIUM / HELIUM3 / STOLEN_CONTRABAND. Contraband
   * arms the 45 s USP intercept clock the moment the coil starts spooling.
   */
  startExportSession(cargoType: string, amountKg: number, isContraband?: boolean): boolean {
    if (this.disposed) return false;
    return this.enableExportMinigameDirector().startSession(cargoType, amountKg, isContraband);
  }

  /** Abort the docked/export session; loaded cargo returns to the yard. */
  cancelExportSession(): void {
    if (this.disposed) return;
    this.exportChargeTriggerHeld = false;
    this.exportDirector?.cancelSession();
  }

  /** Fire command (Spec 27 §4): release the bank mid-spool on demand. */
  fireExportLaunch(): boolean {
    if (this.disposed) return false;
    return this.exportDirector?.fireLaunch() ?? false;
  }

  /** Script/quest charge-trigger latch; held [SPACE] at the console adds on top. */
  setExportChargeTrigger(held: boolean): void {
    this.exportChargeTriggerHeld = held === true;
  }

  /** Steer the export fire-control solution (deg deltas; elevation clamped 20–89°). */
  nudgeExportAim(deltaAzimuthDeg: number, deltaElevationDeg: number): void {
    const az = this.exportAimDeg.azimuth + (Number.isFinite(deltaAzimuthDeg) ? deltaAzimuthDeg : 0);
    const el = this.exportAimDeg.elevation + (Number.isFinite(deltaElevationDeg) ? deltaElevationDeg : 0);
    this.exportAimDeg.azimuth = ((az % 360) + 360) % 360;
    this.exportAimDeg.elevation = Math.min(
      EXPORT_AIM_ELEVATION_MAX_DEG,
      Math.max(EXPORT_AIM_ELEVATION_MIN_DEG, el),
    );
  }

  /**
   * Per-frame export-console pump: console-mount detection near the caldera
   * seat (-320, -1450) auto-raises the fire-control chain, arrow/pad axes
   * slew the aim solution while mounted, held [SPACE] (or the script latch)
   * rides the capacitor trigger, and every outcome frame flows through
   * {@link syncExportWithQuest}. No-op after `dispose()`; a null director
   * still runs mount detection so walking up to the cupola builds the gun.
   */
  private stepExportMinigameDirector(dt: number): void {
    if (this.disposed) return;
    const seat = this.world.getMassAccelerator()?.getWorldSeat() ?? EXPORT_CONSOLE_SEAT;
    const stance = this.activePosition();
    const mounted =
      Math.hypot(stance.x - seat.x, stance.y - seat.y) <= EXPORT_CONSOLE_PROXIMITY_M;
    if (mounted && this.exportDirector === null) {
      this.enableExportMinigameDirector();
      this.hudSay('GAUSS NEEDLE fire-control online — capacitor cold, dock cargo to launch');
    } else if (mounted && !this.exportConsoleMounted) {
      this.hudSay('Gauss Needle console — hold [SPACE] to spool the coils, release to fire');
    }
    this.exportConsoleMounted = mounted;

    const director = this.exportDirector;
    if (director === null) return;

    if (mounted && Number.isFinite(dt) && dt > 0) {
      // sampleInput() is a stateless per-frame query (Spec 19 §2.1) — safe
      // to sample again here; the physics step above already consumed it.
      const frame = this.sampleInput();
      this.nudgeExportAim(frame.yaw * EXPORT_AIM_SLEW_DPS * dt, frame.pitch * EXPORT_AIM_SLEW_DPS * dt);
    }
    const chargeHeld =
      this.exportChargeTriggerHeld || (mounted && this.pressed.has('Space'));
    const state = director.update(dt, {
      aimX: this.exportAimDeg.azimuth,
      aimY: this.exportAimDeg.elevation,
      chargeHeld,
    });
    this.syncExportWithQuest(director, state);
    // Spec 27 §3.5 Phase 5: fire-control HUD + procedural audio ride the
    // same frame the director resolves, so telemetry never lags a frame.
    this.syncExportGunnerHud(mounted, state);
    this.syncExportGunnerAudio(state);
  }

  /**
   * Spec 27 §3.5 Phase 5: paint the Gauss Needle fire-control suite from
   * live data. Barrel angles come from the Mass Accelerator's articulated
   * gantry state (slew lag included), the "Ghost Target" lead pip from the
   * near-arc {@link BallisticTrajectoryEngine} solver at the CURRENT
   * capacitor velocity, the sky-track from the Orbital Transport System's
   * active vessel, and the USP banner from the session state. The suite is
   * retracted while the console is unmounted with no session running.
   */
  private syncExportGunnerHud(mounted: boolean, state: ExportSessionState): void {
    const hud = this.hud;
    if (hud === null) return;
    if (this.disposed || (!mounted && !state.isActive)) {
      hud.hideExportGunnerOverlay();
      return;
    }
    hud.renderExportGunnerOverlay(this.buildExportGunnerTelemetry(state));
  }

  /** Assemble one gunner frame from the live subsystems (never throws). */
  private buildExportGunnerTelemetry(state: ExportSessionState): HudExportGunnerTelemetry {
    const director = this.exportDirector;
    const accel = this.world.getMassAccelerator();
    const ots = this.world.getOrbitalTransportSystem();
    const seatPos = accel?.getWorldSeat() ?? EXPORT_CONSOLE_SEAT;
    const seat = { x: seatPos.x, y: seatPos.y, z: 0 };
    const muzzle = accel?.getMuzzleWorldPosition() ?? { x: seat.x, y: seat.y, z: seat.z + 22 };
    const gantry = accel?.getState() ?? null;
    const muzzleVelocityMps = director?.getMuzzleVelocityMps() ?? 180;

    // -- active vessel + sky-track contacts ----------------------------------
    const contacts: HudRadarContact[] = [];
    let targetName: string | null = null;
    let targetClass: string | null = null;
    let targetRangeM: number | null = null;
    let leadAzimuthDeg: number | null = null;
    let leadElevationDeg: number | null = null;
    let timeToTargetS: number | null = null;
    let solutionAvailable = false;
    let optimalMinMps = 0;
    let optimalMaxMps = 0;
    const active = ots?.getActiveTarget() ?? null;
    if (active !== null) {
      const dx = active.position.x - muzzle.x;
      const dy = active.position.y - muzzle.y;
      const dz = active.position.z - muzzle.z;
      const horiz = Math.hypot(dx, dy);
      const range = Math.hypot(horiz, dz);
      // Barrel-frame compass: az 0 = +x, increasing toward +y (aimVector law).
      const az = ((((Math.atan2(dy, dx) * 180) / Math.PI) % 360) + 360) % 360;
      const el = horiz > 1e-9 ? (Math.atan2(dz, horiz) * 180) / Math.PI : 90;
      // Radial velocity sign buckets the transit phase (closing / opening);
      // anything straight overhead (>75°) reads as the overhead leg.
      const radial =
        range > 1e-9 ? (active.velocity.x * dx + active.velocity.y * dy + active.velocity.z * dz) / range : 0;
      const phaseBucket =
        el > 75 ? 'overhead' : radial < 0 ? 'approaching' : 'departing';
      targetName = active.name;
      targetClass = active.transportClass;
      targetRangeM = Number.isFinite(range) ? range : null;
      contacts.push({
        id: active.id,
        label: active.name,
        transportClass: active.transportClass,
        phase: phaseBucket,
        azimuthDeg: az,
        elevationDeg: el,
        rangeM: Number.isFinite(range) ? range : undefined,
      });
      // Ghost Target pip: near-arc intercept at the current capacitor speed.
      if (state.isActive) {
        const sol = BallisticTrajectoryEngine.calculateLead(
          muzzle,
          active.position,
          active.velocity,
          muzzleVelocityMps,
        );
        if (sol.hasSolution && Number.isFinite(sol.leadAzimuthDeg) && Number.isFinite(sol.leadElevationDeg)) {
          solutionAvailable = true;
          leadAzimuthDeg = sol.leadAzimuthDeg;
          leadElevationDeg = sol.leadElevationDeg;
          timeToTargetS = Number.isFinite(sol.estimatedFlightTimeS)
            ? sol.estimatedFlightTimeS
            : null;
          if (Number.isFinite(sol.recommendedMuzzleSpeedMps) && sol.recommendedMuzzleSpeedMps > 0) {
            const rec = sol.recommendedMuzzleSpeedMps;
            optimalMinMps = Math.min(420, Math.max(180, rec * 0.92));
            optimalMaxMps = Math.min(420, Math.max(180, rec * 1.08));
          }
        }
      }
    }

    return {
      phase: director?.getPhase() ?? 'INACTIVE',
      azimuthDeg: gantry?.azimuthDeg ?? this.exportAimDeg.azimuth,
      elevationDeg: gantry?.elevationDeg ?? this.exportAimDeg.elevation,
      leadAzimuthDeg,
      leadElevationDeg,
      solutionAvailable,
      muzzleVelocityMps,
      capacitorChargeRatio: accel?.getCapacitorChargeRatio() ?? 0,
      optimalMinMps,
      optimalMaxMps,
      targetName,
      targetClass,
      targetRangeM,
      timeToTargetS,
      contacts,
      contraband: state.isContraband,
      uspAlertActive: state.uspAlertActive,
      uspCountdownRemainingS: state.uspCountdownRemainingS,
      canisterInFlight: state.canisterInFlight,
    };
  }

  /**
   * Spec 27 §3.5.2: procedural audio bed for the export run. The capacitor
   * spool whine rides the live bank ratio (cold when no session runs), the
   * USP klaxon mirrors the siphon countdown, the Lorentz discharge blast +
   * vacuum whistle fire on the canister's rising edge, and the magnetic
   * capture chime on the SUCCESS outcome edge. All setters are idempotent,
   * so the whole pump is safe to call every frame.
   */
  private syncExportGunnerAudio(state: ExportSessionState): void {
    const audio = this.audio;
    if (audio === null || this.disposed) return;
    const accel = this.world.getMassAccelerator();
    const ratio =
      state.isActive && accel !== null ? accel.getCapacitorChargeRatio() : 0;
    audio.setCapacitorSpoolWhine(ratio);
    // Spec 36 Phase 4: the heist pursuit-drone siren shares this klaxon
    // voice — OR it in so the two pumps (export USP clock, heist pursuit
    // alert) can never flicker the shared voice by racing to write false.
    audio.setUspKlaxonAlert(
      state.uspAlertActive === true ||
        this.trainHeistDirector?.isPursuitDroneAlertActive() === true,
    );
    if (state.canisterInFlight && !this.exportFireCueWas) {
      audio.playLorentzDischargeBlast();
      audio.playCanisterVacuumWhistle();
    }
    this.exportFireCueWas = state.canisterInFlight;
    if (state.lastResult !== this.exportChimeResultWas) {
      if (state.lastResult === 'SUCCESS') audio.playMagneticCaptureChime();
      this.exportChimeResultWas = state.lastResult;
    }
  }

  /**
   * Spec 27 Phase 4: state-driven bridge from {@link ExportMinigameDirector}
   * into credits, comms, and the quest hooks. Edge-triggered on
   * `lastResult` transitions, so payout, citation, and toasts fire exactly
   * once per outcome; a fresh session resets the outcome to NONE and
   * re-arms every edge. Online runs move `network.credits` through
   * `hud.setCredits` (same law as vault loot); offline runs report the
   * number and let the server reconcile on the next market sync.
   */
  private syncExportWithQuest(
    director: ExportMinigameDirector,
    state: { lastResult: ExportOutcome; lastPayoutCredits: number; uspAlertActive: boolean },
  ): void {
    if (this.disposed) return;
    const engine = this.questEngine;

    if (state.uspAlertActive && !this.exportUspAlertWas) {
      this.hudFeedback(
        'USP RADAR SIPHON tripped — intercept inbound. Get the package airborne before the clock hits zero.',
        'error',
      );
    }
    this.exportUspAlertWas = state.uspAlertActive;

    const result = state.lastResult;
    if (result === this.exportLastResolved) return;
    this.exportLastResolved = result;

    if (result === 'SUCCESS') {
      const paid = state.lastPayoutCredits;
      const identity = this.network?.credits;
      if (identity !== undefined) this.hud?.setCredits(identity + paid);
      engine?.recordExportLaunch(paid);
      if (director.isContrabandLaundered()) {
        engine?.recordExportLaundered();
        this.hudFeedback(`LAUNDERED — ${SYNDICATE_LAUNDER_COMMS} (+${paid} CR)`, 'success');
      } else {
        this.hudFeedback(`Catch confirmed — freight credit wire +${paid} CR`, 'success');
      }
    } else if (result === 'CONFISCATED') {
      const identity = this.network?.credits;
      if (identity !== undefined) {
        this.hud?.setCredits(Math.max(0, identity - USP_CITATION_FINE_CREDITS));
      }
      this.hudFeedback(
        `USP INTERCEPT — cargo confiscated, ${USP_CITATION_FINE_CREDITS} CR citation levied`,
        'error',
      );
    } else if (result === 'MISSED') {
      this.hudFeedback('Canister missed the catch envelope — cargo destroyed on impact', 'error');
    } else if (result === 'OVERCHARGED') {
      this.hudFeedback('Coil bank thermal breaker tripped — 5 s safety lockout', 'error');
    }
  }

  /** Convert one pending bot bump impulse into a rider velocity change. */
  private applyBotBump(bot: NPCProspectorBot): void {
    const impulse = bot.consumePlayerImpulse();
    if (impulse === null) return;
    const dvx = impulse.x / BOT_PUSH_EFFECTIVE_MASS_KG;
    const dvy = impulse.y / BOT_PUSH_EFFECTIVE_MASS_KG;
    if (!Number.isFinite(dvx) && !Number.isFinite(dvy)) return;
    if (this.mode === 'buggy') {
      const buggy = this.buggy;
      if (buggy === null) return;
      const v = buggy.getVelocity();
      const heading = buggy.getHeading();
      const ch = Math.cos(heading);
      const sh = Math.sin(heading);
      // World (x, y) Δv → body frame (long, lat).
      const wvx = v.vLong * ch - v.vLat * sh + dvx;
      const wvy2 = v.vLong * sh + v.vLat * ch + dvy;
      const vLong = clamp(wvx * ch + wvy2 * sh, -22, 22);
      const vLat = clamp(-wvx * sh + wvy2 * ch, -3, 3);
      // `setStateFromMount` rides on LunarBuggy's prototype (physics module);
      // the structural cast mirrors OpenBuggy's own seat-state interface.
      const seat = buggy.getPhysics() as unknown as {
        setStateFromMount?: (vLong: number, vLat: number) => void;
      };
      if (typeof seat.setStateFromMount === 'function') {
        seat.setStateFromMount(vLong, vLat);
      }
    } else {
      const suit = this.suit;
      if (suit === null) return;
      const p = suit.getPosition();
      const state = suit.getState();
      suit.setState({
        vx: state.vx + dvx,
        vy: state.vy + dvy,
        x: p.x + dvx * 0.05,
        y: p.y + dvy * 0.05,
      });
    }
  }

  private stepRailSystem(dt: number): void {
    if (this.railSystem === null || !this.railSystem.isBuilt()) return;
    
    const carts = this.railSystem.getCarts();
    if (carts.length >= 3) {
      const loco = carts[0];
      const h1 = carts[1];
      const h2 = carts[2];
      const L = loco.physics.routeLength;
      const state = loco.physics.getState();

      let speed = state.speed;
      let direction = state.direction;
      let dist = state.distance;

      if (this.trainState.mode === 'cruising') {
        speed = Math.min(12, speed + 1.5 * dt);
        dist += speed * dt * direction;

        const buffer = 48; // deceleration zone for 12 m/s @ 1.5 m/s^2
        if (direction === 1 && dist > L - buffer) {
           speed = Math.max(0, 12 * ((L - dist) / buffer));
           if (dist >= L - 2) {
             speed = 0;
             this.trainState.mode = 'dwelling';
             this.trainState.timer = 15.0;
           }
        } else if (direction === -1 && dist < buffer) {
           speed = Math.max(0, 12 * (dist / buffer));
           if (dist <= 2) {
             speed = 0;
             this.trainState.mode = 'dwelling';
             this.trainState.timer = 15.0;
           }
        }
      } else if (this.trainState.mode === 'dwelling') {
        speed = 0;
        this.trainState.timer -= dt;
        if (this.trainState.timer <= 0) {
          this.trainState.mode = 'cruising';
          direction = direction === 1 ? -1 : 1;
          loco.triggerAlarm(false); // clear alarm on departure
        }
      }

      loco.physics.setDistance(dist, speed, direction);
      h1.physics.setDistance(Math.max(0, Math.min(L, dist - direction * 3.5)), speed, direction);
      h2.physics.setDistance(Math.max(0, Math.min(L, dist - direction * 7.0)), speed, direction);
    }
    
    // Cargo Siphoning cooldown update
    if (this.cargoSiphonCooldown > 0) {
      this.cargoSiphonCooldown -= dt;
    }

    this.railSystem.update(dt);
  }

  private getSiphonableCart(): OreCartEntity | null {
    if (!this.railSystem) return null;
    const buggy = this.requireBuggy();
    const bp = buggy.getPosition();
    const bv = buggy.getSpeed(); 
    
    for (const cart of this.railSystem.getCarts()) {
      if (cart.kind !== 'hopper') continue;
      const cp = cart.getPosition();
      const cv = cart.getSpeed();
      
      const dx = bp.x - cp.x;
      const dy = bp.y - cp.y;
      const dz = bp.z - cp.z;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      
      if (dist <= 4.0 && Math.abs(bv - cv) < 3.0) {
        return cart;
      }
    }
    return null;
  }

  private siphonFreight(cart: OreCartEntity): void {
    if (this.cargoSiphonCooldown > 0) return;
    const amount = Math.min(250, 500 - this.requireBuggy().getCargoMass());
    if (amount <= 0) {
      this.hudFeedback('Flatbed full (500/500 kg) — sell before siphoning!', 'error');
      return;
    }
    
    cart.setCargoMass(Math.max(0, cart.getCargoMass() - amount));
    this.requireBuggy().addCargo(amount);
    
    // Auto-credit titanium (simulating high-value refined ore)
    this.localInventory.set('TITANIUM', (this.localInventory.get('TITANIUM') ?? 0) + amount);
    
    this.cargoSiphonCooldown = 5.0; // 5 seconds cooldown

    // Trigger locomotive alarm
    const loco = this.railSystem?.getCart('ore-loco-1');
    if (loco) loco.triggerAlarm(true);
    
    this.hudFeedback(`Intercepted ${amount} kg freight! Security alarm active.`, 'info');
  }

  private getSalvageableScrap(): ScrapSite | null {
    const pos = this.mode === 'buggy' ? this.requireBuggy().getPosition() : this.requireSuit().getPosition();
    const reach = this.mode === 'buggy' ? 4.5 : 3.5;
    
    const sites = this.world.getScrapSites();
    for (const site of sites) {
      if (site.harvested) continue;
      const dx = pos.x - site.position.x;
      const dy = pos.y - site.position.y;
      const dz = pos.z - site.position.z;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      
      if (dist - site.boundingRadiusM <= reach) {
        return site;
      }
    }
    return null;
  }

  private salvageScrap(site: ScrapSite): void {
    const comps = this.world.salvageScrapSite(site.id);
    if (!comps) return;
    
    const compNames: string[] = [];
    let totalValue = 0;
    for (const c of comps) {
      compNames.push(c.name);
      totalValue += c.valueCredits;
      // Add one unit to inventory per component
      const cur = this.localInventory.get(c.name) ?? 0;
      this.localInventory.set(c.name, cur + 1);
    }
    this.hudFeedback(`Salvaged from ${site.archetype.replace('_', ' ')}: ${compNames.join(', ')} (${totalValue} cr)`, 'info');
  }

  /**
   * Per-frame beacon book: the green vein beacon snaps to (and hides with)
   * the scanner lock, the cyan rover beacon trails the parked/driven buggy,
   * and every beacon material breathes on the shared pulse clock.
   */
  private refreshWaypoints(now: number): void {
    if (this.disposed) return;
    const vein = this.getNearestVein();
    if (this.veinBeacon !== null) {
      if (vein !== null) {
        this.placeBeacon(this.veinBeacon, vein.vein.center.x, vein.vein.center.y);
        this.veinBeacon.setEnabled(true);
      } else {
        this.veinBeacon.setEnabled(false);
      }
    }
    if (this.buggyBeacon !== null) {
      if (this.mode === 'buggy') {
        // Spec 16 §2.1: never light the beacon while mounted — the column sits
        // at the vehicle origin, straight into the driver's field of view.
        this.buggyBeacon.setEnabled(false);
      } else {
        const b = this.requireBuggy().getPosition();
        this.placeBeacon(this.buggyBeacon, b.x, b.y);
        this.buggyBeacon.setEnabled(true);
      }
    }
    // Alpha sine, phase-offset per beacon so triple-pulses never sync flat.
    let phaseIndex = 0;
    for (const material of this.beaconMaterials.values()) {
      const phase = (phaseIndex++ * Math.PI) / 3;
      material.alpha =
        0.42 + 0.28 * Math.sin((2 * Math.PI * now) / BEACON_PULSE_MS + phase);
    }
  }

  /**
   * Feed the HUD compass tape: heading of the ridden entity (Spec 32 §2.4:
   * physics yaw runs clockwise, compass bearing = wrap360(90° + θ), so a
   * right turn strictly increases the reading: W 270° → NW 315° → N 0° →
   * NE 45° → E 90°) plus relative pins for the rover (on foot only),
   * nearest faction base, scanner-locked vein, and the Spec 32 §2.6 POI
   * navigation target (persistent gold chevron).
   */
  private refreshCompass(): void {
    const hud = this.hud;
    if (hud === null || this.disposed) return;

    const headingRad =
      this.mode === 'buggy' ? this.requireBuggy().getHeading() : this.requireSuit().getHeading();
    const headingDeg = wrap360(90 + (headingRad * 180) / Math.PI);

    const p = this.activePosition();
    const targets: HudCompassTargets = {};

    if (this.mode !== 'buggy') {
      const b = this.requireBuggy().getPosition();
      targets.buggy = { bearing: compassBearingDeg(p, b), dist: this.suitBuggyDistance() };
    }

    const base = this.nearestBaseTo(p);
    if (base !== null) {
      targets.base = {
        name: base.factionName,
        bearing: compassBearingDeg(p, base.position),
        dist: Math.hypot(base.position.x - p.x, base.position.y - p.y),
      };
    }

    const nav = this.getNavVein() ?? this.getNearestVein();
    if (nav !== null) {
      const bearingDeg = compassBearingDeg(p, nav.vein.center);
      const relBearing = wrap180(bearingDeg - headingDeg);
      let arrow = '▲';
      if (relBearing < -15) arrow = '◀';
      else if (relBearing > 15) arrow = '▶';
      targets.vein = {
        kind: nav.vein.kind,
        bearing: bearingDeg,
        dist: nav.rangeM,
        relBearing,
        arrow,
      };
    }

    // Spec 32 §2.6: persistent gold POI nav chevron with live distance.
    const navPoi = NAV_POI_DIRECTORY.find((poi) => poi.id === this.navTargetId);
    if (navPoi !== undefined) {
      const navBearingDeg = compassBearingDeg(p, navPoi.position);
      const navRel = wrap180(navBearingDeg - headingDeg);
      let navArrow = '▲';
      if (navRel < -15) navArrow = '◀';
      else if (navRel > 15) navArrow = '▶';
      targets.nav = {
        name: navPoi.shortName,
        bearing: navBearingDeg,
        dist: Math.hypot(navPoi.position.x - p.x, navPoi.position.y - p.y),
        relBearing: navRel,
        arrow: navArrow,
      };
    }

    hud.updateCompass(headingDeg, targets);
  }

  // -- onboarding state machine (spec 14 §3.5) --------------------------------------

  /** Current onboarding state: first incomplete step, or `'complete'`. */
  getTutorialStep(): TutorialStep {
    for (const step of TUTORIAL_ORDER) {
      if (!this.tutorialDone.has(step)) return step;
    }
    return 'complete';
  }

  /** Authoritative per-step flags + first-incomplete index (0-based). */
  getTutorialProgress(): { step: TutorialStep; index: number; completed: boolean[] } {
    const completed = TUTORIAL_ORDER.map((step) => this.tutorialDone.has(step));
    const firstOpen = completed.indexOf(false);
    const index = firstOpen < 0 ? TUTORIAL_ORDER.length : firstOpen;
    return { step: this.getTutorialStep(), index, completed };
  }

  /** Fire a step trigger (idempotent) and repaint the checklist when it lands. */
  private tutorialTrigger(step: TutorialProgressStep): void {
    if (this.tutorialDone.has(step)) return;
    this.tutorialDone.add(step);
    this.refreshTutorialHud();
  }

  /** Push the state machine into the HUD checklist. */
  private refreshTutorialHud(): void {
    const { index, completed } = this.getTutorialProgress();
    this.hud?.updateTutorial(index, completed);
  }

  /**
   * Passive triggers polled every frame: enough ground distance walked AND
   * at least one low-g hop complete the locomotion step. The remaining
   * triggers (scan lock, mine, mount, trade-open) fire from their action
   * sites directly.
   */
  private updateTutorialSensors(): void {
    if (this.disposed || this.mode !== 'suit') return;
    const suit = this.requireSuit();
    if (this.tutorialDone.has('move')) return;

    const p = suit.getPosition();
    const step = Math.hypot(p.x - this.tutorialPrevPos.x, p.y - this.tutorialPrevPos.y);
    // Guard the teleport teleport-jump (welcome spawn) from counting as foot
    // travel: displacements over a render frame can only be a teleport.
    if (step < TUTORIAL_TELEPORT_GUARD_M) this.tutorialTravelM += step;
    this.tutorialPrevPos = { x: p.x, y: p.y };

    const airborne = !suit.getState().isGrounded;
    if (airborne && !this.tutorialWasAirborne) this.tutorialHopped = true;
    this.tutorialWasAirborne = airborne;

    if (this.tutorialTravelM >= TUTORIAL_MOVE_DISTANCE_M && this.tutorialHopped) {
      this.tutorialTrigger('move');
    }
  }

  // -- narrative quest layer (spec 18 §5/§7, ADR-18-1/2/3) ------------------------

  /** The wired quest state machine (null before `init()` / after dispose). */
  getQuestEngine(): QuestEngine | null {
    return this.questEngine;
  }

  /** The wired 3D hint-arrow system (null before `init()` / after dispose). */
  getHintArrowSystem(): HintArrowSystem | null {
    return this.hintArrowSystem;
  }

  /** Credits awarded by the last `QUEST_COMPLETED` (Spec 18 §5: 500 cr). */
  getQuestRewardCredits(): number {
    return this.questRewardCredits;
  }

  /** Last comms burst delivered by the quest engine (for the [L] log). */
  getLastComms(): CommsDialogue | null {
    return this.lastComms;
  }

  /**
   * `[L]` — toggle the narrative comms terminal (Spec 18 §6.2: the comms log
   * stays accessible after the auto-dismiss collapse). Re-shows the last
   * transmission verbatim; returns the post-toggle visibility.
   */
  toggleCommsLog(): boolean {
    const hud = this.hud;
    if (hud === null || this.disposed) return false;
    if (hud.isCommsVisible()) {
      hud.hideComms();
      return false;
    }
    if (this.lastComms !== null) {
      hud.showComms(this.lastComms);
      return true;
    }
    return false;
  }

  /**
   * Per-frame quest sensors (Spec 18 §7): accumulate foot vs buggy-drive
   * odometers into `recordMoveDistance(meters, isBuggy)`, feed the live
   * position into `recordPosition` (drives `reach_target` objectives), and
   * keep the buggy dash telemetry warm at ~10 Hz. The teleport guard mirrors
   * the legacy tutorial rule — a single-frame displacement larger than 25 m
   * is a server spawn correction, not a footstep.
   */
  private updateQuestSensors(): void {
    const engine = this.questEngine;
    if (engine === null || this.disposed) return;

    const suitPos = this.requireSuit().getPosition();
    const buggyPos = this.requireBuggy().getPosition();

    if (this.questFootPrev !== null && this.mode === 'suit') {
      const step = Math.hypot(suitPos.x - this.questFootPrev.x, suitPos.y - this.questFootPrev.y);
      if (step > 0 && step < ClientApp.QUEST_TELEPORT_GUARD_M) {
        engine.recordMoveDistance(step, false);
      }
    }
    this.questFootPrev = { x: suitPos.x, y: suitPos.y };

    if (this.questBuggyPrev !== null && this.mode === 'buggy') {
      const roll = Math.hypot(buggyPos.x - this.questBuggyPrev.x, buggyPos.y - this.questBuggyPrev.y);
      if (roll > 0 && roll < ClientApp.QUEST_TELEPORT_GUARD_M) {
        engine.recordMoveDistance(roll, true);
      }
    }
    this.questBuggyPrev = { x: buggyPos.x, y: buggyPos.y };

    engine.recordPosition(this.activePosition());

    // Dash telemetry mirror: ~10 Hz while mounted (frame-counted so it is
    // deterministic under virtual-clock harnesses — no wall clock involved).
    if (this.mode === 'buggy' && ++this.questDashFrame % 6 === 0) {
      this.syncQuestDashboardTelemetry();
    }
  }

  /**
   * Spec 18 §6.1 / §7 — steer the hint arrow from the active objective and
   * emit the screen-space payload into `hud.updateHintArrow()`. The camera is
   * the scene's active camera (already pose-synced this frame by
   * `syncCamera`); the viewport is the live backbuffer size, so NullEngine
   * harnesses with an explicit render size get real projection results.
   */
  private refreshHintArrow(_now: number): void {
    const hints = this.hintArrowSystem;
    const engine = this.questEngine;
    if (hints === null || engine === null || this.disposed) return;
    const target: HintArrowTarget | null = engine.getHintArrowTarget();
    hints.setTarget(target);
    const camera = this.world.getScene().activeCamera;
    const engineGfx = this.world.getEngine();
    hints.update(camera, target, engineGfx.getRenderWidth(), engineGfx.getRenderHeight());
  }

  /**
   * Push the active QuestEngine stage into the LunarHUD mission panel
   * (Spec 18 §6.2 / Phase 3 contract): quest title, stage title, stage
   * counter and the live objective rows. With no active quest the legacy
   * checklist is restored unchanged.
   */
  private pushQuestStageToHud(): void {
    const hud = this.hud;
    if (hud === null || this.disposed) return;
    const quest = this.questEngine?.getActiveQuest() ?? null;
    const stage = this.questEngine?.getActiveStage() ?? null;
    const legacy = this.getTutorialProgress();
    if (quest === null || stage === null || quest.isCompleted) {
      hud.setQuestStage(legacy.index, legacy.completed);
      return;
    }
    hud.setQuestStage(legacy.index, legacy.completed, {
      questTitle: quest.title,
      stageTitle: stage.stageTitle,
      stageNumber: stage.stageNumber,
      stageTotal: quest.stages.length,
      objectives: stage.objectives.map((o) => ({
        id: o.id,
        description: o.description,
        completed: o.completed,
      })),
    });
  }

  /**
   * Mirror quest + contractor telemetry onto the buggy cockpit dash
   * (Spec 18 §6.3, ADR-18-3): quest title/objective strip, nav pip bearing,
   * target range, cargo capacity, faction insignia tag and radio link state.
   * Safe on NullEngine — the raster is pure RGBA.
   */
  private syncQuestDashboardTelemetry(): void {
    const engine = this.questEngine;
    if (engine === null || this.disposed) return;
    const quest = engine.getActiveQuest();
    const stage = engine.getActiveStage();
    const pendingObjective = stage?.objectives.find((o) => !o.completed) ?? null;
    const reading = engine.computeHintReading(this.activePosition());
    const net = this.network;
    const data: BuggyDashTelemetry = {
      ...(quest !== null && !quest.isCompleted
        ? { questTitle: quest.title }
        : {}),
      objectiveText:
        stage !== null && quest !== null && !quest.isCompleted
          ? pendingObjective?.description ?? stage.stageTitle
          : 'ALL OBJECTIVES COMPLETE',
      ...(reading !== null
        ? { targetDistanceM: reading.distanceM, targetBearingDeg: reading.bearingDeg }
        : {}),
      cargoKg: this.requireBuggy().getCargoMass(),
      maxCargoKg: BUGGY_MAX_CARGO,
      faction: quest?.faction ?? this.options.faction ?? 'CEC',
      linkStatus: net !== null && net.state === 'open' ? 'ONLINE - 128 kbps' : 'OFFLINE',
    };
    this.requireBuggy().setQuestDashboardTelemetry(data);
  }

  /**
   * Pick the tutorial quest's mineral-vein anchor from the generated world:
   * a regolith-grade vein that is provably the nearest vein AT ITS OWN
   * centre (so a contractor standing on it always sees exactly this vein in
   * the scanner and the mining hook records a quest-matching resource).
   * Falls back to null when the snapshot carries no veins.
   */
  private veinAnchorFor(
    fromX: number,
    fromY: number,
  ): { x: number; y: number; z: number } | null {
    const veins = this.world.getSnapshot()?.veins ?? null;
    if (veins === null || veins.length === 0) return null;
    const surfaceDistance = (v: { center: { x: number; y: number; z: number }; radius: number }) =>
      Math.hypot(v.center.x - fromX, v.center.y - fromY) - v.radius;
    const candidates = [...veins]
      .filter((v) => (VEIN_KIND_TO_RESOURCE[v.kind] ?? v.kind) === 'regolith')
      .sort((a, b) => surfaceDistance(a) - surfaceDistance(b));
    for (const candidate of candidates) {
      // Nearest-at-own-centre test: every OTHER vein must sit shallower
      // (strictly) at this point than the candidate's own −radius.
      let anchorHolds = true;
      for (const other of veins) {
        if (other === candidate) continue;
        const d =
          Math.hypot(candidate.center.x - other.center.x, candidate.center.y - other.center.y) -
          other.radius;
        if (d < -candidate.radius) {
          anchorHolds = false;
          break;
        }
      }
      if (anchorHolds) {
        return { x: candidate.center.x, y: candidate.center.y, z: candidate.center.z };
      }
    }
    // No self-dominant regolith vein: take the closest vein of any kind.
    const best = [...veins].sort((a, b) => surfaceDistance(a) - surfaceDistance(b))[0];
    return best ? { x: best.center.x, y: best.center.y, z: best.center.z } : null;
  }

  // -- network wiring -----------------------------------------------------------------------

  private wireNetwork(): void {
    const net = this.network;
    if (net === null) return;

    net.on('connected', (ev: ConnectionEvent) => {
      this.hud?.setConnection('open');
      this.log(`connected to ${ev.url}`);
      if (this.ownsNetwork) {
        net.join(
          this.options.username ?? 'prospector',
          this.options.faction ?? 'unaffiliated',
          this.options.role ?? 'surveyor',
        );
      }
    });
    net.on('reconnecting', (ev: ConnectionEvent) => {
      this.hud?.setConnection('reconnecting');
      this.hudSay(`reconnecting (attempt ${ev.attempt ?? 1})`);
    });
    net.on('disconnected', (ev: ConnectionEvent) => {
      this.hud?.setConnection('disconnected');
      if (ev.intentional !== true) this.hudSay('link dropped');
    });

    net.on('welcome', (ev: WelcomeEvent) => this.onWelcome(ev));
    net.on('world_delta', (ev: WorldDeltaEvent) => this.onWorldDelta(ev));
    // Spec 46 Phase 4: live re-skin fan-out — the server echoes our own
    // SET_HERALDRY (and shard peer changes) through this lane.
    net.on('heraldry_updated', (ev: HeraldryUpdatedEvent) => this.onHeraldryUpdated(ev));

    // Spec 48 Phase 4: persistent-colony + delegation console lanes. Colony
    // mutations re-hydrate the WorldScene wholesale (the frame ships the
    // whole { base, modules } view); delegation transitions just refresh the
    // open modal (its view-model getters read NetworkClient's live state).
    net.on('base_updated', (_ev: BaseUpdatedEvent) => {
      this.syncPersistentColoniesFromNetwork();
      this.refreshDelegationConsole();
    });
    net.on('delegation_issued', (ev: DelegationUpdatedEvent) => this.onDelegationIssued(ev));
    net.on('delegation_updated', (ev: DelegationUpdatedEvent) => this.onDelegationUpdated(ev));
    net.on('delegation_cancelled', () => this.refreshDelegationConsole());
    net.on('delegation_paused', () => this.refreshDelegationConsole());

    net.on('player_left', (frame) => {
      const id = typeof frame['player_id'] === 'string' ? (frame['player_id'] as string) : '';
      if (this.remotes.delete(id)) this.world.removeRemotePeerRig(id);
    });

    net.on('market_sync', (ev: MarketSyncEvent) => {
      this.hud?.updateMarketPrices(ev.prices, {
        sellPrices: ev.sellPrices,
        basePrices: ev.basePrices,
        reserves: ev.reserves,
        holdings: this.network?.inventoryView,
        timestamp: ev.timestamp,
      });
    });

    net.on('trade_confirmed', (ev: TradeConfirmedEvent) => {
      if (this.pendingTrades > 0) this.pendingTrades--;
      this.hud?.showTradeConfirmation({
        commodity: ev.commodity,
        amount: ev.amount,
        isBuy: ev.isBuy,
        totalCredits: ev.totalCredits,
        newBalance: ev.newBalance,
      });
      this.hud?.updateInventory(ev.inventory);
      // Spec 18 §7: a confirmed exchange feeds `trade_commodity` objectives
      // (engine filters by commodity — the tutorial wants a regolith dump).
      // Runs AFTER the terminal confirmation so a quest-completion banner is
      // the final word in the feedback line.
      if (!ev.isBuy) {
        this.questEngine?.recordTrade(ev.commodity.toLowerCase(), ev.amount);
      }
    });

    net.on('claim_staked', (ev: ClaimStakedEvent) => {
      this.hudSay(`claim ${ev.claimId} staked`);
      this.addClaimMarker(ev);
    });

    net.on('claim_result', (frame) => {
      if (frame['ok'] === false) {
        this.hudFeedback(`claim rejected: ${String(frame['reason'] ?? 'server declined')}`, 'error');
      }
    });

    net.on('mine_result', (frame) => {
      const amount = finite(frame['amount']) ?? 0;
      const earned = finite(frame['earned']) ?? 0;
      const credits = finite(frame['credits']);
      if (credits !== null) {
        this.hud?.setCredits(credits);
        // Spec 37 Phase 4: keep the garage wallet mirror in step with the
        // server identity (purchases debit it locally until the next sync).
        this.garageCreditBalance = credits;
      }
      this.hudSay(`drew ${amount} u · +${earned} cr`);
      const inventory = frame['inventory'];
      if (typeof inventory === 'object' && inventory !== null) {
        this.syncLocalInventory(inventory as Record<string, number>);
        this.hud?.updateInventory(inventory as Record<string, number>);
      }
    });

    net.on('rail_placed', () => this.hudSay('rail segment laid'));

    net.on('error', (ev: ClientErrorEvent) => {
      if (this.pendingTrades > 0) {
        this.pendingTrades--;
        this.hud?.showFeedback(`station: ${ev.code} — ${ev.message}`, 'error');
      } else {
        this.hudSay(`station error: ${ev.code}`);
      }
    });
  }

  private onWelcome(ev: WelcomeEvent): void {
    this.hud?.setUsername(ev.player.username, ev.player.faction);
    this.hud?.setCredits(ev.player.credits);
    this.garageCreditBalance = ev.player.credits;
    // Spec 48 Phase 4: remember the local identity (scopes the delegation
    // console's orders + own-colony highlighting), hydrate the shard's
    // persistent colonies into the WorldScene, and surface the offline
    // briefing when the player was away long enough to earn one.
    this.localPlayerId = ev.player.id;
    this.syncPersistentColoniesFromNetwork();
    this.refreshDelegationConsole();
    // Spec 46 Phase 4: hydrate the local heraldry from the server (auto-
    // assigned on first JOIN, persisted thereafter) and re-skin suit + buggy.
    if (ev.heraldry !== null && ev.heraldry !== undefined) {
      this.localHeraldry = sanitizePlayerHeraldry(ev.heraldry);
      this.previewLocalHeraldry(this.localHeraldry);
    }
    this.syncLocalInventory(ev.inventory);
    this.hud?.updateInventory(ev.inventory);
    const market = ev.market as
      | { prices?: Record<string, number>; sellPrices?: Record<string, number>; basePrices?: Record<string, number>; reserves?: Record<string, number> }
      | null
      | undefined;
    if (market?.prices !== undefined) {
      this.hud?.updateMarketPrices(market.prices, {
        sellPrices: market.sellPrices,
        basePrices: market.basePrices,
        reserves: market.reserves,
        holdings: ev.inventory,
      });
    }
    // Server-authoritative spawn (state carries x/y/z once the session exists).
    // If the server sent (0, 0) (uninitialized origin), preserve the world's
    // resolved spawn point (512, 512) where the base and buggy are parked.
    const sx = finite(ev.state['x']);
    const sy = finite(ev.state['y']);
    if (sx !== null && sy !== null && (sx !== 0 || sy !== 0) && this.mode === 'suit') {
      this.suit?.teleport(sx, sy);
    }
    this.hudSay(`welcome to the frontier, ${ev.player.username}`);
    if (this.getAwayBriefing() !== null) {
      this.hudSay('while you were away: production briefing ready — [O] delegation console');
    }
  }

  private onWorldDelta(_ev: WorldDeltaEvent): void {
    // NetworkClient already folded the delta into its interpolation targets;
    // meshes are steered from `syncRemoteAvatars()` every render frame.
  }

  /**
   * Spec 46 Phase 4: live re-skin fan-out — when the server echoes our own
   * `SET_HERALDRY` (or a shard peer changes theirs), update the authoritative
   * heraldry mirror and re-skin the local suit + buggy without reconnecting.
   * Remote puppets are handled by the existing `syncRemoteAvatars()` lane.
   */
  private onHeraldryUpdated(ev: HeraldryUpdatedEvent): void {
    if (this.disposed) return;
    const net = this.network;
    const isLocal = net !== null && net.playerId !== null && ev.playerId === net.playerId;
    if (!isLocal) return;
    this.localHeraldry = sanitizePlayerHeraldry(ev.heraldry);
    this.previewLocalHeraldry(this.localHeraldry);
  }

  private addClaimMarker(ev: ClaimStakedEvent): void {
    if (this.disposed || ev.claimId.length === 0) return;
    const scene = this.world.getScene();
    const ground = this.world.getGroundHeightAt(ev.x, ev.y);
    const marker = MeshBuilder.CreateCylinder(
      `claim-${ev.claimId}`,
      { diameter: ev.radius * 2, height: 0.6, tessellation: 48 },
      scene,
    );
    const material = new StandardMaterial(`claim-mat-${ev.claimId}`, scene);
    material.diffuseColor = new Color3(0.35, 0.9, 1);
    material.emissiveColor = new Color3(0.05, 0.35, 0.42);
    material.alpha = 0.18;
    marker.material = material;
    const b = worldToBabylon({ x: ev.x, y: ev.y, z: ground + 0.3 });
    marker.position.copyFrom(b);
    this.world.addEntity(marker);
    this.claimMarkers.set(ev.claimId, marker);
  }

  // -- vault terminals (Spec 21 §2.4) --------------------------------------------------

  /**
   * Per-frame proximity scan: nearest vault security terminal inside
   * {@link VAULT_TERMINAL_RANGE_M} of the active body (works on foot and
   * from the seat — the bunker chambers are readable through the bulkhead).
   */
  private pumpVaultProximity(): void {
    const network = this.tunnelNetwork;
    if (network === null) {
      this.nearestVaultTerminal = null;
      return;
    }
    let best: VaultTerminalRecord | null = null;
    let bestRange = Number.POSITIVE_INFINITY;
    try {
      // Terminals only answer to the prospector on foot (the sanctum keypad
      // is waist height beside the bulkhead — the rover seat never reads it).
      const pos = this.mode === 'suit' && this.suit !== null ? this.suit.getPosition() : null;
      if (pos === null) {
        const changed0 = this.nearestVaultTerminal !== null;
        this.nearestVaultTerminal = null;
        if (changed0) this.refreshHudIfIdle();
        return;
      }
      for (const terminal of network.getVaultTerminals()) {
        const d = Math.hypot(
          pos.x - terminal.position.x,
          pos.y - terminal.position.y,
          pos.z - terminal.position.z,
        );
        if (d < bestRange) {
          bestRange = d;
          best = terminal;
        }
      }
    } catch {
      best = null;
    }
    // Spec 21 §2.4: only terminals INSIDE the interaction reach count.
    if (bestRange > VAULT_TERMINAL_RANGE_M) best = null;
    const changed =
      (best?.id ?? '') !== (this.nearestVaultTerminal?.id ?? '');
    this.nearestVaultTerminal = best;
    if (changed) {
      // Prompt strip repaints next refreshHud; nothing else needed here.
      this.refreshHudIfIdle();
    }
  }

  /** Refresh HUD prompts unless a modal owns the screen. */
  private refreshHudIfIdle(): void {
    if ((this.hud?.isTradeDialogOpen() ?? false) || (this.hud?.isMapVisible() ?? false)) return;
    try {
      this.refreshHud();
    } catch {
      /* pre-init refresh — nothing to paint yet */
    }
  }

  /**
   * `[E]` / `(X)` at a security terminal (Spec 21 §2.4). The bulkhead state
   * machine walks locked → unlocked → open: the first press cuts power to
   * the red beacon (unlock), the second cycles the door motors and slides
   * both leaves into the recess, granting the sanctum loot exactly once.
   */
  interfaceVaultTerminal(vaultId: string): boolean {
    const network = this.tunnelNetwork;
    const hud = this.hud;
    if (network === null) return false;
    const stateBefore = network.getVaultDoorState(vaultId);
    if (stateBefore === null) return false;
    const bunker = network.getBunkers().find((b) => b.nodeId === vaultId) ?? null;
    const name = bunker?.name ?? vaultId;

    if (stateBefore === 'locked') {
      const state = network.unlockVault(vaultId);
      this.hudFeedback(
        `Security bulkhead disarmed — ${name} beacon GREEN. Press again to cycle the door.`,
        'success',
      );
      void state;
      this.announceVault(vaultId);
      return true;
    }
    if (stateBefore === 'unlocked') {
      const state = network.openVault(vaultId);
      if (state === 'open') {
        const loot = network.claimVaultLoot(vaultId);
        const granted = this.grantVaultLoot(loot);
        this.hudFeedback(
          granted.length > 0
            ? `Vault breached — ${name}: ${granted.map((l) => l.name).join(', ')}`
            : `Vault breached — ${name} (sanctum already stripped)`,
          'success',
        );
      }
      this.announceVault(vaultId);
      return true;
    }
    // 'open': sanctum already stripped.
    this.hudSay(`${name} vault open — sanctum empty`);
    return true;
  }

  /**
   * Apply high-value loot (Spec 21 §2.4): fuel cell grows + recharges the
   * traction pack, prospector suit doubles the rebreather and expands the
   * backpack to 160 kg, cryo canister books 1 200 cr of trade value into
   * the local ledger (and credits when online).
   */
  private grantVaultLoot(loot: readonly VaultLootItem[] | null): VaultLootItem[] {
    if (loot === null || loot.length === 0) return [];
    const buggy = this.buggy;
    const suit = this.suit;
    for (const item of loot) {
      if (item.kind === 'fuel_cell') {
        if (buggy !== null) buggy.upgradeFuelCell(item.batteryKwhBonus ?? 15);
      } else if (item.kind === 'suit_upgrade') {
        if (suit !== null) suit.upgradeProspectorSuit(160);
      } else if (item.kind === 'cryo_canister') {
        // Book the canister as a high-value commodity holding (1 kg unit)
        // plus its credit value. Offline this is the ledger; online the
        // server reconciles on the next market sync.
        this.creditLocalInventory('CRYO_FUEL', 1);
        const identity = this.network?.credits;
        if (identity !== undefined) {
          this.hud?.setCredits(identity + item.creditValue);
        }
      }
      // drill_bit and future kinds: ledger entry only.
      this.hudFeedback(`LOOT: ${item.name} — ${item.description}`, 'success');
    }
    return [...loot];
  }

  /** Toast the door announcement once per vault, then refresh prompts. */
  private announceVault(vaultId: string): void {
    if (!this.announcedVaults.has(vaultId)) this.announcedVaults.add(vaultId);
    this.refreshHudIfIdle();
  }

  // -- holographic tactical map (Spec 21 §2.5) ----------------------------------------

  /** `[M]` — toggle the holographic topographic overlay. */
  toggleMap(): boolean {
    const hud = this.hud;
    if (hud === null) return false;
    if (hud.isTradeDialogOpen()) hud.hideTradeDialog();
    const nowVisible = hud.toggleMap();
    if (nowVisible) {
      // Paint immediately so the frame lands inside the 50 ms budget even
      // between map pumps.
      hud.updateMap(this.buildTopoMapState());
    }
    return nowVisible;
  }

  /** Per-frame map pump: refresh POIs on a cadence while the map is up. */
  private pumpTopoMap(dt: number): void {
    const hud = this.hud;
    if (hud === null || !hud.isMapVisible()) return;
    this.mapRefreshTimer -= dt;
    hud.updateMap(this.buildTopoMapState());
    if (this.mapRefreshTimer <= 0) {
      this.mapRefreshTimer = MAP_REFRESH_INTERVAL_S;
      this.mapStaticPois = null; // rebuild the static layer periodically
    }
  }

  /**
   * Assemble one tactical frame: static layer (bases, shaft portals, vein
   * pips, crater rings, rail polylines — cached) plus live pips (player
   * arrowhead with yaw, locomotive). The elevation sampler is the world
   * generator's own `elevationAt`, per Spec 21 §2.5.
   */
  buildTopoMapState(): TopoMapState {
    const pos = this.activePosition();
    const heading =
      this.mode === 'buggy' && this.buggy !== null
        ? this.buggy.getHeading()
        : this.suit !== null
          ? this.suit.getHeading()
          : 0;

    if (this.mapStaticPois === null) this.mapStaticPois = this.buildStaticTopoPois();
    const pois: TopoMapPOI[] = [...this.mapStaticPois];

    // live pips
    pois.push({ id: 'player', label: 'YOU', kind: 'player', x: pos.x, y: pos.y, heading });
    const loco = this.railSystem?.getCart('ore-loco-1') ?? this.railSystem?.getCarts()[0] ?? null;
    if (loco !== null && loco !== undefined) {
      const lp = loco.getPosition();
      pois.push({ id: loco.cartId, label: 'TRAIN', kind: 'train', x: lp.x, y: lp.y });
    }

    const snapshot = this.world.getSnapshot();
    return {
      visible: true,
      canvasWidth: 512,
      canvasHeight: 512,
      worldSizeM: Math.max(snapshot?.width ?? 1024, snapshot?.height ?? 1024),
      center: { x: pos.x, y: pos.y },
      zoom: 1,
      pois,
      railLines: (this.railSystem?.getRoutes() ?? []).map((route) => ({
        id: route.id,
        points: (this.railSystem?.getRouteStops(route.id) ?? []).map((p) => ({ x: p.x, y: p.y })),
      })),
      train: loco !== null && loco !== undefined ? (() => { const p = loco.getPosition(); return { x: p.x, y: p.y }; })() : null,
      elevationAt: (x: number, y: number) => this.world.getWorldGenerator().elevationAt(x, y),
      craters: (snapshot?.craters ?? []).map((c) => ({ id: c.id, x: c.center.x, y: c.center.y, radius: c.radius })),
    };
  }

  /** Bases / portals / veins / vaults — the cached, slow-changing layer. */
  private buildStaticTopoPois(): TopoMapPOI[] {
    const pois: TopoMapPOI[] = [];
    const snapshot = this.world.getSnapshot();
    for (const vein of snapshot?.veins ?? []) {
      pois.push({
        id: vein.id,
        label: vein.kind.replace(/_/g, ' '),
        kind: 'mining_vein',
        x: vein.center.x,
        y: vein.center.y,
        resourceKind: vein.kind,
      });
    }
    try {
      for (const base of this.factionBases?.getBases() ?? []) {
        pois.push({
          id: `base-${base.factionId}`,
          label: base.factionName,
          kind: 'base',
          x: base.position.x,
          y: base.position.y,
          color: '#ffd23f',
        });
      }
      for (const portal of this.tunnelNetwork?.getSurfacePortals() ?? []) {
        pois.push({
          id: portal.id,
          label: portal.label,
          kind: 'portal',
          x: portal.position.x,
          y: portal.position.y,
        });
      }
      for (const door of this.tunnelNetwork?.getVaultDoors() ?? []) {
        pois.push({
          id: `vault-${door.vaultId}`,
          label: door.bunkerName,
          kind: 'vault',
          x: door.position.x,
          y: door.position.y,
        });
      }
    } catch {
      /* facilities not built yet — static layer fills in next rebuild */
    }
    return pois;
  }

  // -- resilient gamepad latch (Spec 21 §2.6) ------------------------------------------

  /**
   * Device-quality gate: ≥6 buttons and ≥2 axes (blueprint §2.6) — kills the
   * dead virtual/sensor nodes handhelds enumerate at index 0.
   */
  static qualifiesAsGamepad(pad: GamepadLike | null | undefined): boolean {
    if (pad === null || pad === undefined) return false;
    if (!Array.isArray(pad.axes) || !Array.isArray(pad.buttons)) return false;
    return pad.buttons.length >= GAMEPAD_MIN_BUTTONS && pad.axes.length >= GAMEPAD_MIN_AXES;
  }

  /** Attach the hot-plug listeners (`gamepadconnected` / `disconnected`). */
  private attachGamepadHotplug(): void {
    if (this.gamepadHotplugAttached) return;
    const win = (globalThis as { window?: { addEventListener?: unknown } }).window;
    if (win === undefined || typeof win.addEventListener !== 'function') return;
    const target = win as unknown as {
      addEventListener: (type: string, fn: (ev: unknown) => void) => void;
    };
    this.domGamepadConnected = () => {
      // Re-arm the latch scan; the frame pump latches on actual activity.
      this.gamepadPromptCooldown = 0;
      this.pumpGamepadLatch(0);
    };
    this.domGamepadDisconnected = () => {
      const pads = this.readGamepadList();
      const still = pads.find(
        (p) =>
          ClientApp.qualifiesAsGamepad(p) &&
          this.gamepadLatchedId === ((p as { id?: string }).id ?? ''),
      );
      if (still === undefined) {
        this.gamepadLatched = false;
        this.gamepadLatchedId = '';
        this.gamepadPromptCooldown = 0;
      }
    };
    target.addEventListener('gamepadconnected', this.domGamepadConnected);
    target.addEventListener('gamepaddisconnected', this.domGamepadDisconnected);
    this.gamepadHotplugAttached = true;
  }

  private detachGamepadHotplug(): void {
    if (!this.gamepadHotplugAttached) return;
    const win = (globalThis as {
      window?: { removeEventListener?: (t: string, fn: unknown) => void } | undefined;
    }).window;
    try {
      win?.removeEventListener?.('gamepadconnected', this.domGamepadConnected);
      win?.removeEventListener?.('gamepaddisconnected', this.domGamepadDisconnected);
    } catch {
      /* headless teardown */
    }
    this.gamepadHotplugAttached = false;
  }

  private domGamepadConnected: (ev: unknown) => void = () => {};
  private domGamepadDisconnected: (ev: unknown) => void = () => {};

  /** Safe `navigator.getGamepads()` read ([] on Node / locked-down browsers). */
  private readGamepadList(): GamepadLike[] {
    const nav = (globalThis as {
      navigator?: { getGamepads?: () => (GamepadLike | null)[] | undefined };
    }).navigator;
    if (nav === undefined || typeof nav.getGamepads !== 'function') return [];
    try {
      const pads = nav.getGamepads();
      if (!Array.isArray(pads)) return [];
      // Browsers enumerate unplug holes as null slots — filter them out.
      return pads.filter((p): p is GamepadLike => p !== null && p !== undefined);
    } catch {
      return [];
    }
  }

  /**
   * Spec 21 §2.6 activation latch (runs every frame, before the action
   * edges): the first qualified device that shows above-deadband life latches
   * control and announces itself once (`GAMEPAD ACTIVE: <id>`). While every
   * pad reads neutral or only phantom devices exist, the dormant prompt
   * `PRESS ANY BUTTON ON CONTROLLER TO ACTIVATE` surfaces (re-armed every
   * few seconds, suppressed once latched). Decoupled drive-right/look-left
   * axes and brake-to-reverse ride on the latched pad via `sampleInput()`.
   */
  private pumpGamepadLatch(dt: number): void {
    const hud = this.hud;
    if (hud === null) return;
    this.gamepadPromptCooldown = Math.max(0, this.gamepadPromptCooldown - dt);

    if (this.gamepadLatched) return; // one latch per session unless pads swap

    const pads = this.readGamepadList();
    let qualified = false;
    for (const pad of pads) {
      if (!ClientApp.qualifiesAsGamepad(pad)) continue; // phantom/sensor filter
      qualified = true;
      if (this.gamepadHasActivity(pad)) {
        this.gamepadLatched = true;
        this.gamepadLatchedId = (pad as { id?: string }).id ?? 'controller';
        hud.showToast(`GAMEPAD ACTIVE: ${this.gamepadLatchedId}`, 'success');
        return;
      }
    }
    // Dormant: nobody qualified, or qualified pads sit idle. Prompt anyway —
    // the spec wants it on screen until a real button press lands.
    if (!qualified && pads.length === 0) return; // no devices at all: stay quiet
    if (this.gamepadPromptCooldown === 0) {
      hud.showToast('PRESS ANY BUTTON ON CONTROLLER TO ACTIVATE', 'info');
      this.gamepadPromptCooldown = 4;
    }
  }

  /** True once a qualified gamepad has demonstrated life (harness readback). */
  isGamepadLatched(): boolean {
    return this.gamepadLatched;
  }

  /** Id of the latched pad ('' before latch). */
  getLatchedGamepadId(): string {
    return this.gamepadLatchedId;
  }

  // -- DOM input ---------------------------------------------------------------------------

  private attachDomInput(): void {
    if (this.domAttached) return;
    const win = (globalThis as { window?: { addEventListener?: unknown } }).window;
    if (win === undefined || typeof win.addEventListener !== 'function') return;
    const target = win as unknown as {
      addEventListener: (type: string, fn: (ev: { code?: string }) => void) => void;
    };
    this.domKeyDown = (ev) => {
      if (ev.code !== undefined && this.handleKeyInput(ev.code, 'down')) ev.preventDefault?.();
    };
    this.domKeyUp = (ev) => {
      if (ev.code !== undefined) this.handleKeyInput(ev.code, 'up');
    };
    // Spec 36 Phase 2: the desktop fire button. Left button down throws the
    // carried heist canister (inert unless the director is carrying cargo —
    // the pointer otherwise stays with the camera rig).
    this.domMouseDown = (ev) => {
      if (ev.button === 0) this.handleFirePress();
    };
    target.addEventListener('keydown', this.domKeyDown);
    target.addEventListener('keyup', this.domKeyUp);
    (target as unknown as {
      addEventListener: (type: string, fn: (ev: { button?: number }) => void) => void;
    }).addEventListener('mousedown', this.domMouseDown);
    this.domAttached = true;
  }

  /**
   * Fire-button lane (`[Left Click]`): while the heist director carries a
   * canister, the click releases the ballistic throw. Modals park the lane
   * like every other world action.
   */
  private handleFirePress(): void {
    if (this.disposed) return;
    if (this.hud?.isTradeDialogOpen() ?? false) return;
    if (this.trainHeistDirector?.isCarryingCargo() === true) {
      this.inputSource = 'keyboard';
      this.requestHeistCargoThrow();
    }
  }

  private detachDomInput(): void {
    if (!this.domAttached) return;
    const win = (globalThis as {
      window?: { removeEventListener?: (t: string, fn: unknown) => void };
    }).window;
    try {
      win?.removeEventListener?.('keydown', this.domKeyDown);
      win?.removeEventListener?.('keyup', this.domKeyUp);
      win?.removeEventListener?.('mousedown', this.domMouseDown);
    } catch {
      /* headless teardown — nothing was attached anyway */
    }
    this.domAttached = false;
  }

  private domKeyDown: (ev: { code?: string; preventDefault?: () => void }) => void = () => {};
  private domKeyUp: (ev: { code?: string }) => void = () => {};
  private domMouseDown: (ev: { button?: number }) => void = () => {};

  // -- helpers --------------------------------------------------------------------------------

  private resolveSpawn(): { x: number; y: number } {
    if (this.options.spawn !== undefined) return this.options.spawn;
    const spawn = this.world.getSpawnPoint();
    return { x: spawn.x, y: spawn.y };
  }

  /** Spec 24 §3.1 — window query string, or `''` when headless / absent. */
  private readLocationSearch(): string {
    const loc = (globalThis as { location?: { search?: string } }).location;
    if (loc === undefined || typeof loc.search !== 'string') return '';
    return loc.search;
  }

  /** Spec 24 §3.1 — injected storage backend, else `localStorage` or null. */
  private introStorageBackend(): Storage | null {
    if (this.options.introStorage !== undefined) return this.options.introStorage;
    const g = globalThis as { localStorage?: Storage };
    if (
      typeof g.localStorage === 'object' &&
      g.localStorage !== null &&
      typeof g.localStorage.getItem === 'function'
    ) {
      return g.localStorage;
    }
    return null;
  }

  /**
   * Spec 24 §3.1 — when the intro is skipped (URL flag or already-completed),
   * spawn the player directly on the surface: retract the intro overlay and
   * bridge the deferred tutorial quest so the dispatch comms still fire.
   */
  private spawnPlayerDirectly(): void {
    this.hud?.updateIntroTelemetry(null);
    if (this.options.deferQuestUntilIntroComplete === true) {
      this.questEngine?.notifyIntroCompleted(this.buildTutorialQuestOptions());
    }
  }

  private activePosition(): { x: number; y: number; z: number } {
    return this.mode === 'buggy'
      ? this.requireBuggy().getPosition()
      : this.requireSuit().getPosition();
  }

  /**
   * Spec 18 §5 / Spec 24 Phase 4 §2.6: the canonical tutorial quest
   * payload ("Boots on the Ground", Stage 1). Shared by the boot-time
   * auto-start and the intro walkout handoff so both bridge to QuestEngine
   * with identical world anchors.
   */
  private buildTutorialQuestOptions(): Quest {
    const spawn = this.resolveSpawn();
    return createTutorialQuest({
      faction: this.options.faction ?? 'CEC',
      spawnPosition: { x: spawn.x, y: spawn.y, z: this.groundAt(spawn.x, spawn.y) },
      veinPosition: this.veinAnchorFor(spawn.x, spawn.y) ?? {
        x: spawn.x,
        y: spawn.y + 45,
        z: this.groundAt(spawn.x, spawn.y + 45),
      },
      buggyPosition: (() => {
        const b = this.buggy?.getPosition() ?? { x: spawn.x + 9, y: spawn.y + 4, z: 0 };
        return { x: b.x, y: b.y, z: b.z };
      })(),
      terminalPosition: this.nearestBaseTo({ x: spawn.x, y: spawn.y })?.position ?? {
        x: spawn.x - 60,
        y: spawn.y - 80,
        z: this.groundAt(spawn.x - 60, spawn.y - 80),
      },
      buggyEntityId: 'buggy-local',
    });
  }

  /**
   * Spec 24 Phase 4 §2.6: true while the attached director is mid-cinematic —
   * orbit, burn, touchdown, depressurize or ramp — meaning the player is still
   * strapped in and input must be locked (avatar tethered to the cabin).
   */
  private isIntroCinematic(): boolean {
    const d = this.introDirector;
    if (d === null || !d.isRunning()) return false;
    const phase = d.getPhase();
    return (
      phase === 'orbit' ||
      phase === 'burn' ||
      phase === 'touchdown' ||
      phase === 'depressurize' ||
      phase === 'ramp'
    );
  }

  /**
   * Spec 24 Phase 4 §2.6: pin the EVA suit to the lander's cabin interior
   * spawn point (Babylon-frame anchor converted into the physics frame) with zero
   * velocity, so the avatar rides down inside the hull during cinematic beats.
   */
  private tetherAvatarToCabin(): void {
    const d = this.introDirector;
    if (d === null || !d.isRunning()) return;
    try {
      const anchor = babylonToWorld(d.getLander().getCabinSpawnPoint());
      const suit = this.requireSuit();
      suit.setState({
        x: anchor.x,
        y: anchor.y,
        z: anchor.z,
        vx: 0,
        vy: 0,
        vz: 0,
        jumpImpulse: 0,
        isGrounded: true,
      });
    } catch {
      /* lander/hull absent — leave the avatar where it stands. */
    }
  }

  /**
   * Spec 24 Phase 4 §2.6 — boots-on-regolith handoff. Runs exactly once
   * when the attached IntroDirector reaches `completed`:
   *   1. Retract the intro overlay (full exploration HUD takes over).
   *   2. Kick a fine regolith boot-dust puff at the player's feet.
   *   3. Bridge to QuestEngine: initialize Spec 18 Stage 1 ("Boots on the
   *      Ground") with the corporate dispatch comms, unless it is already
   *      running (never double-initializes).
   */
  private handleIntroCompleted(): void {
    const hud = this.hud;
    if (hud !== null) hud.updateIntroTelemetry(null);
    // Boots on regolith — fine dust puff at the avatar's current heels.
    const p = this.activePosition();
    try {
      this.requireSuit().triggerBootDustPuff({ x: p.x, y: p.y, z: p.z });
    } catch {
      /* NullEngine scene — dust is cosmetic; never break the handoff. */
    }
    // Bridge to QuestEngine (Spec 18 Stage 1) with tutorial anchors.
    this.questEngine?.notifyIntroCompleted(this.buildTutorialQuestOptions());
    this.log('intro completed — boots on regolith, quest engine bridged');
  }

  private requireSuit(): EvaSuitAvatar {
    if (this.suit === null) throw new Error('ClientApp: not initialised — call init()');
    return this.suit;
  }

  private requireBuggy(): OpenBuggy {
    if (this.buggy === null) throw new Error('ClientApp: not initialised — call init()');
    return this.buggy;
  }

  private nowMs(): number {
    const perf = (globalThis as { performance?: { now?: () => number } }).performance;
    if (perf !== undefined && typeof perf.now === 'function') return perf.now();
    return Date.now();
  }

  private hudSay(message: string): void {
    this.hud?.setStatusMessage(message);
  }

  private hudFeedback(message: string, kind: 'info' | 'success' | 'error'): void {
    // Spec 19 §2.2.2 / ADR-3: operational feedback surfaces on the floating
    // top-centre toast (always visible). The terminal feedback line keeps a
    // copy so an open trade dialog still reads the same story.
    this.hud?.showToast(message, kind);
    this.hud?.showFeedback(message, kind);
  }

  private log(message: string): void {
    if (this.options.silent === true) return;
    if (typeof console !== 'undefined') console.log(`[ClientApp] ${message}`);
  }
}

export default ClientApp;
