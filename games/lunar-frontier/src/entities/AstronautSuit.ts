/**
 * Lunar Frontier — on-foot EVA suit avatar entity (TASK-PLAY-049a).
 *
 * Visual/state wrapper over the EXISTING traversal physics module: owns one
 * `LunarEvaSuit` (from ../physics/TraversalPhysics.ts) and dresses it in a
 * procedural Babylon.js astronaut. No physics in this file — no gravity, no
 * integration, no duplicated SUIT_* constants. `update(dt, input)` steps the
 * owned suit once and copies the resulting `SuitState` onto the meshes.
 *
 * Meshes (procedural only, no GLB — Spec 30 §2.1 Stormtrooper stylized
 * composite armor carapace): muscular gasket undersuit core under a flared
 * pectoral chestplate with chiseled facets and trapezoidal sternum relief, a
 * 4-tier segmented abdominal rib cuirass, tactical utility belt with buckle,
 * codpiece and twin flank O2 canisters, an integrated PLSS backpack contouring
 * into the back yoke with twin cryo-cylinders, radiator cowl and downward
 * vector nozzles, a spherical helmet with raked brow rim, twin chin aerator
 * pods and vocoder grille over the panoramic gold visor, flared pauldron
 * shoulder bells on a 0.52 m shoulder stance, bicep cuffs, vambraces, heavy
 * magnetic gauntlet cuffs and articulated gloves, thigh cuirasses with
 * angular knee cops and strike plates, sculpted shin greaves and chunky
 * treaded magnetic boots with widened soles and aft heel spurs — 56
 * meshes in `getMeshes()`, bound to the four-material Spec 30 two-tone PBR
 * palette.
 *
 * Frame convention matches TraversalPhysics / CameraRig: world metres
 * (x, y lateral, z up) map to Babylon (x, z↑, -y) via the shared
 * `worldToBabylon`, and heading (radians, 0 = +x) maps to Babylon
 * `rotation.y = PI/2 + heading` — the same mapping the camera rig uses, so
 * mesh, camera and physics cannot disagree about up or ahead.
 *
 * Headless-safe: `init()` accepts a Scene, a raw engine (a scene is created
 * around it), or nothing (self-owned NullEngine fallback). `dispose()` is
 * idempotent; after disposal `update()` keeps stepping physics and returns
 * state instead of throwing.
 */
import { Color3, Color4 } from '@babylonjs/core/Maths/math.color.js';
import { Vector3 } from '@babylonjs/core/Maths/math.vector.js';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';
import { ParticleSystem } from '@babylonjs/core/Particles/particleSystem.js';
import type { AbstractEngine } from '@babylonjs/core/Engines/abstractEngine.js';
import { SpotLight } from '@babylonjs/core/Lights/spotLight.js';
import { PBRMaterial } from '@babylonjs/core/Materials/PBR/pbrMaterial.js';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder.js';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode.js';
import { Scene } from '@babylonjs/core/scene.js';
import type { Mesh } from '@babylonjs/core/Meshes/mesh.js';

import {
  IDLE_SUIT_INPUT,
  LunarEvaSuit,
  SUIT_HURRY_MIN_SPEED,
  SUIT_HURRY_TARGET_SPEED,
  type GroundElevationFn,
  type HurryStrideLeg,
  type SuitInput,
  type SuitState,
} from '../physics/TraversalPhysics.ts';
import { worldToBabylon } from '../engine/CameraRig.ts';
import {
  resolveHeraldryColors,
  sanitizePlayerHeraldry,
  type PlayerHeraldry,
} from '../cosmetics/HeraldryCatalog.ts';
import {
  createHeraldryColor3,
  getHeraldryTextureAtlas,
} from '../cosmetics/HeraldryTextureAtlas.ts';

/** Helmet eye height above boot soles, metres. */
export const DEFAULT_HEAD_HEIGHT = 1.62;
/**
 * Helmet lamp intensity while lit. Spec 23 §2.4.3 / acceptance gate 4
 * upgraded the EVA searchlight from the Spec 21 2.0 / 70° / 30 m flashlight
 * to a stadium-glass helmet projector: 6.0 intensity, 85° cone, 50 m throw,
 * so on-foot exploration of shadowed crater bottoms keeps crisp contrast.
 */
export const HEADLIGHT_INTENSITY = 6.0;
/** Helmet lamp cone full angle, degrees (Spec 23 §2.4.3). */
export const HEADLIGHT_ANGLE_DEG = 85;
/** Helmet lamp beam range, metres (Spec 23 §2.4.3). */
export const HEADLIGHT_RANGE_M = 50;
/** Fraction of look-pitch the stiff torso copies. */
export const PITCH_LEAN_SCALE = 0.4;

// -- Walking articulation (TASK-PLAY-060, spec §3.6) --------------------------
/** Minimum ground speed that drives the walk cycle (m/s). */
export const WALK_MIN_SPEED = 0.08;
/** Speed above which the cycle quickens to the lope/sprint cadence (m/s). */
export const SPRINT_MIN_SPEED = 2.5;
/** Walk-cycle clock advance per 1/60 s reference frame (rad), walk / sprint. */
export const WALK_CYCLE_RATE = 7.5;
export const SPRINT_CYCLE_RATE = 12;
/** Reference frame time the cycle rates are tuned for (s). */
export const WALK_CYCLE_FRAME_S = 0.016;
/** Peak leg swing amplitude (rad); arms counter-swing at ARM_SWING_SCALE. */
export const LEG_SWING_RAD = 0.42;
/** Torso counter-bob amplitude (m). */
export const TORSO_BOB_M = 0.025;
/** Spec 28 §2.2: fraction of the leg swing the arms carry in natural opposition. */
export const ARM_SWING_SCALE = 0.75;
/** Knee flexion (rad per rad of back-swing) applied during the swing phase. */
export const KNEE_FLEX_WALK = 0.5;
/**
 * Resting elbow flex of a relaxed hanging arm (rad). Spec 32 §2.1: negative
 * — in Babylon's left-handed frame a hanging arm along −Y needs θ < 0 for
 * the forearm to swing FORWARD toward +Z (chest/visor), never aft.
 */
export const ELBOW_REST_RAD = -0.18;

// -- Lunar bounding articulation (Spec 28 §2.3) -------------------------------
/** Landing crouch compression before launch extension (m). */
export const BOUND_CROUCH_M = 0.06;
/** Crouch compress→release animation duration (s). */
export const BOUND_CROUCH_DURATION_S = 0.28;
/** Hips trailing aft during the ballistic flight arc (rad, + = aft). */
export const BOUND_TRAIL_HIP_RAD = 0.45;
/** Knee flexion carried while airborne (rad). */
export const BOUND_TRAIL_KNEE_RAD = 0.9;
/** Arms spread outward from the hull for balance in flight (rad). */
export const BOUND_ARM_SPREAD_RAD = 0.5;
/** Slight shoulder set-forward in flight (rad; applied as -x rotation). */
export const BOUND_SHOULDER_SET_RAD = 0.2;
/** Knee flex held on the single grounded trough frame between bounds (rad).
 *  @deprecated Superseded by Spec 30 §2.2.3 {@link HURRY_BRACE_STANCE_KNEE_RAD}
 *  — the brace window is now leg-specific; kept only for legacy readers. */
export const BOUND_TROUGH_KNEE_RAD = 0.6;

// -- Unilateral Steelpush stride articulation (Spec 30 §2.2.3 / Phase 4) ------
/*
 * All mesh-frame constants below follow the avatar pivot convention
 * (positive `rotation.x` swings a hanging limb AFT / leans the torso
 * FORWARD; positive `rotation.z` tilts the torso top toward the mesh-left
 * hip). The spec quotes hips in the anatomical convention (θ negative =
 * aft extension); the conversion is hip_mesh_x = −θ_anatomical, while knee
 * flexion keeps the spec sign directly. Elbow flexion follows the Spec 32
 * §2.1 anatomical sign law DIRECTLY: negative `rotation.x` swings the
 * forearm forward toward the chest/visor (θ < 0 ⇒ z′ > 0), positive values
 * would hyperextend the arm aft behind the avatar and are never authored.
 */
/** Pushing (stance) leg hip aft extension at launch, rad (spec θ_hip −0.55). */
export const HURRY_PUSH_HIP_AFT_RAD = 0.55;
/** Pushing leg knee near full straightening, rad (spec θ_knee +0.05). */
export const HURRY_PUSH_KNEE_RAD = 0.05;
/** Leading (recovery) leg hip forward lift, rad (spec θ_hip +0.48). */
export const HURRY_LEAD_HIP_FWD_RAD = 0.48;
/** Leading leg deep knee flex, rad (spec θ_knee +0.85). */
export const HURRY_LEAD_KNEE_RAD = 0.85;
/** Torso pitch forward into the thrust vector, rad (7°, spec 0.12). */
export const HURRY_TORSO_PITCH_FWD_RAD = 0.12;
/** Torso lateral roll sway toward the stance hip, rad (1.5°, spec 0.026). */
export const HURRY_TORSO_ROLL_RAD = 0.026;
/** Arm on the stance side drives forward, rad (spec θ_shoulder −0.45). */
export const HURRY_ARM_STANCE_FWD_RAD = 0.45;
/** Arm on the recovery side swings aft, rad (spec θ_shoulder +0.35). */
export const HURRY_ARM_RECOVERY_AFT_RAD = 0.35;
/** Elbow flex carried by the forward-driving sprint arm (rad, Spec 32 §2.1:
 *  negative = anterior drive flexion toward the visor). */
export const HURRY_ARM_ELBOW_FWD_FLEX_RAD = -0.50;
/** Elbow flex carried by the aft-swinging sprint arm (rad, relief flex, θ < 0). */
export const HURRY_ARM_ELBOW_AFT_FLEX_RAD = -0.25;
/** Brace phase: stance-hip load angle, slightly aft as the spring compresses (rad). */
export const HURRY_BRACE_STANCE_HIP_RAD = 0.18;
/** Brace phase: stance knee spring flexion (rad). */
export const HURRY_BRACE_STANCE_KNEE_RAD = 0.5;
/** Brace phase: recovery hip reaching forward for the next datum (rad). */
export const HURRY_BRACE_LEAD_HIP_FWD_RAD = 0.32;
/** Brace phase: recovery knee flex ahead of the next flight arc (rad). */
export const HURRY_BRACE_LEAD_KNEE_RAD = 0.55;
/** Footfall dust burst lateral offset from the suit centre along the
 *  perpendicular to heading — one hip width (d_hip ≈ 0.13 m, Spec 30 §2.2.3). */
export const BOOT_DUST_HIP_OFFSET_M = 0.13;

// -- Dynamic triple-jump airborne cycle (Spec 31 §2 / Phase 3) ----------------
/*
 * The leg curves below ride Blueprint 31 §2 directly on the normalized
 * flight phase u = clamp(t_air / τ_flight, 0, 1) reported by physics as
 * `hurryAirPhase`; see {@link hurryStridePose} for the phase table. These
 * constants name the upper-body hustle amplitudes (Blueprint 31 §2.5).
 */
/** Dynamic sprint rake at the cruise cap, rad (14°; base rake stays Spec 30's 7°). */
export const HURRY_SPRINT_RAKE_MAX_RAD = 0.24;
/** Spinal breathing-pulse pitch amplitude riding sin(2πu), rad. */
export const HURRY_SPINE_PULSE_RAD = 0.026;
/** Peak thoracic counter-yaw against the pelvis, rad (≈4°). */
export const HURRY_THORACIC_YAW_RAD = 0.07;
/** Arm pump amplitude of the stance-side arm riding −cos(πu), rad. */
export const HURRY_PUMP_STANCE_AMP_RAD = 0.55;
/** Arm pump amplitude of the recovery-side arm riding +cos(πu), rad. */
export const HURRY_PUMP_RECOVERY_AMP_RAD = 0.45;
/** Extra elbow flex the pumping stance arm carries at full rear drive, rad
 *  (Spec 32 §2.1 sign: negative adds forward flexion onto ELBOW_REST_RAD). */
export const HURRY_PUMP_ELBOW_STANCE_RAD = -0.50;
/** Extra elbow flex the pumping recovery arm carries at full forward sweep,
 *  rad (negative = forward flex, Spec 32 §2.1). */
export const HURRY_PUMP_ELBOW_RECOVERY_RAD = -0.40;
/** Visor horizon-lock gain: head pitch = −0.65 × torso pitch (Blueprint 31 §2.5). */
export const HEAD_HORIZON_STABILITY_RATIO = -0.65;

/**
 * One frame of the Spec 30 §2.2.3 unilateral Steelpush stride pose in the
 * mesh pivot convention (same `rotation.x` sign law as the walk cycle:
 * positive swings a hanging limb aft).
 */
export interface HurryStridePose {
  hipLx: number;
  hipRx: number;
  kneeLx: number;
  kneeRx: number;
  shoulderLx: number;
  shoulderRx: number;
  elbowLx: number;
  elbowRx: number;
  /** Spec 35 §2.2 tuck ankle pitch target (rad, toes down/aft). Present only
   *  on acrobatic-tuck frames; the current suit rig has no ankle pivot, so
   *  this is pose data for future rigs / telemetry, never a mesh binding. */
  ankleLx?: number;
  ankleRx?: number;
  /** Torso pitch forward into the thrust vector (rad, upperBody.rotation.x). */
  torsoPitchRad: number;
  /** Torso roll toward the stance hip (rad, upperBody.rotation.z; + = toward left hip). */
  torsoRollRad: number;
  /** Thoracic counter-yaw against the pelvis (rad, upperBody.rotation.y; Spec 31 §2.5). */
  torsoYawRad: number;
  /** Head/visor horizon-stabilization pitch (rad, `eva-head` node rotation.x; Spec 31 §2.5). */
  headPitchRad: number;
  /**
   * Extra avatar-root-mesh forward pitch (rad, Spec 32 §2.2 / Spec 35 §2.2).
   * STRICTLY 0 under all conditions: Spec 35 rectifies the Spec 32 360°
   * root-mesh somersault — the avatar stays upright through the flight arc
   * while the fluid low-G leg tuck flows through the limb channels instead.
   */
  flipPitchRad: number;
  /** True on the ballistic `flight_arc` half, false on `ground_brace`. */
  airborne: boolean;
  /** The power side of this frame: pushing leg in flight, bracing leg braced. */
  powerIsLeft: boolean;
  /** Physics `hurryStrideLeg` this pose was built for (next leg to land). */
  strideLegIsLeft: boolean;
}

/** Linear interpolation on [t0, t1]. */
const lerp = (from: number, to: number, t: number): number => from + (to - from) * t;

/**
 * Pure stride articulation law — Spec 30 §2.2.3 baseline plus the Spec 31 §2
 * dynamic Olympic triple-jump cycle. `strideLeg` is the physics
 * `hurryStrideLeg`: the leg that RECEIVES the next touchdown. So on the
 * flight arc it is the leading leg while the opposite pushing leg trails aft
 * in toe-off follow-through; on the grounded brace frame it is the braced
 * stance leg (spring flex 0.5) while the recovery leg reaches forward for
 * the next datum.
 *
 * Airborne frames called WITHOUT `airPhase` return the canonical Spec 30
 * takeoff snapshot exactly (push hip 0.55 aft / knee 0.05, lead hip −0.48 /
 * knee 0.85, static 7° rake, ±1.5° roll) so legacy regression baselines stay
 * bit-identical. Airborne frames WITH a phase evaluate the Blueprint 31
 * three-phase hitch-kick on u = clamp(airPhase, 0, 1):
 *
 * - Phase A `u ∈ [0, 0.28)` — takeoff drive: pushing leg hyperextends aft to
 *   0.62 and straightens to toe-off while the leading knee punches forward.
 * - Phase B `u ∈ [0.28, 0.72)` — triple-jump stutter: the trailing (former
 *   pushing) leg whips forward into a tight pelvic tuck while the leading
 *   leg cycles downward toward the claw.
 * - Phase C `u ∈ [0.72, 1]` — pre-landing claw: the leading leg reaches
 *   down/aft to plant, pre-tensioning the knee, while the opposite leg is
 *   held high for the counter-stride. (The phase endpoints are continuous
 *   across the u = 0.72 role swap to floating-point precision.)
 *
 * The upper body hustles with forward `speed`: the sprint rake grows 7° → 14°
 * across the SUIT_HURRY_MIN_SPEED…SUIT_HURRY_TARGET_SPEED band, the spine
 * pulses at sin(2πu), the thorax counter-yaws ±4° against the pelvis, the
 * arms actively pump in anti-phase on −cos(πu), and the visor locks the
 * horizon at −0.65 × torso pitch (Blueprint 31 §2.5).
 */
export function hurryStridePose(
  strideLeg: HurryStrideLeg | undefined,
  airborne: boolean,
  airPhase?: number,
  speed: number = SUIT_HURRY_TARGET_SPEED,
  acrobatic: boolean = false,
): HurryStridePose {
  const strideLegIsLeft = strideLeg !== 'right';
  // In flight the stride leg is the LEADING leg, so the pushing side is the
  // opposite hip; on the brace frame the stride leg is the planted STANCE
  // leg that will deliver the next Steelpush, i.e. the power side itself.
  const powerIsLeft = airborne ? !strideLegIsLeft : strideLegIsLeft;

  if (!airborne) {
    // Grounded brace frame: stride leg loads as the planted stance spring,
    // recovery reaches forward for the next datum; the phase clock is pinned
    // on the ground, so the counter-yaw parks at 0 while the visor holds the
    // horizon over the 7° base rake (Spec 31 §2.5).
    return {
      hipLx: powerIsLeft ? HURRY_BRACE_STANCE_HIP_RAD : -HURRY_BRACE_LEAD_HIP_FWD_RAD,
      hipRx: powerIsLeft ? -HURRY_BRACE_LEAD_HIP_FWD_RAD : HURRY_BRACE_STANCE_HIP_RAD,
      kneeLx: powerIsLeft ? HURRY_BRACE_STANCE_KNEE_RAD : HURRY_BRACE_LEAD_KNEE_RAD,
      kneeRx: powerIsLeft ? HURRY_BRACE_LEAD_KNEE_RAD : HURRY_BRACE_STANCE_KNEE_RAD,
      shoulderLx: powerIsLeft ? -HURRY_ARM_STANCE_FWD_RAD : HURRY_ARM_RECOVERY_AFT_RAD,
      shoulderRx: powerIsLeft ? HURRY_ARM_RECOVERY_AFT_RAD : -HURRY_ARM_STANCE_FWD_RAD,
      elbowLx: ELBOW_REST_RAD + (powerIsLeft
        ? HURRY_ARM_ELBOW_FWD_FLEX_RAD
        : HURRY_ARM_ELBOW_AFT_FLEX_RAD),
      elbowRx: ELBOW_REST_RAD + (powerIsLeft
        ? HURRY_ARM_ELBOW_AFT_FLEX_RAD
        : HURRY_ARM_ELBOW_FWD_FLEX_RAD),
      torsoPitchRad: HURRY_TORSO_PITCH_FWD_RAD,
      torsoYawRad: 0,
      // +rotation.z tips the torso top toward the mesh-left hip.
      torsoRollRad: powerIsLeft ? HURRY_TORSO_ROLL_RAD : -HURRY_TORSO_ROLL_RAD,
      headPitchRad: HEAD_HORIZON_STABILITY_RATIO * HURRY_TORSO_PITCH_FWD_RAD,
      flipPitchRad: 0,
      airborne,
      powerIsLeft,
      strideLegIsLeft,
    };
  }

  if (airPhase === undefined) {
    // Canonical Spec 30 §2.2.3 takeoff snapshot for phaseless calls: pushing
    // leg aft in toe-off follow-through, leading leg punched forward with a
    // deeply flexed knee, static 7° rake, no counter-yaw.
    return {
      hipLx: powerIsLeft ? HURRY_PUSH_HIP_AFT_RAD : -HURRY_LEAD_HIP_FWD_RAD,
      hipRx: powerIsLeft ? -HURRY_LEAD_HIP_FWD_RAD : HURRY_PUSH_HIP_AFT_RAD,
      kneeLx: powerIsLeft ? HURRY_PUSH_KNEE_RAD : HURRY_LEAD_KNEE_RAD,
      kneeRx: powerIsLeft ? HURRY_LEAD_KNEE_RAD : HURRY_PUSH_KNEE_RAD,
      shoulderLx: powerIsLeft ? -HURRY_ARM_STANCE_FWD_RAD : HURRY_ARM_RECOVERY_AFT_RAD,
      shoulderRx: powerIsLeft ? HURRY_ARM_RECOVERY_AFT_RAD : -HURRY_ARM_STANCE_FWD_RAD,
      elbowLx: ELBOW_REST_RAD + (powerIsLeft
        ? HURRY_ARM_ELBOW_FWD_FLEX_RAD
        : HURRY_ARM_ELBOW_AFT_FLEX_RAD),
      elbowRx: ELBOW_REST_RAD + (powerIsLeft
        ? HURRY_ARM_ELBOW_AFT_FLEX_RAD
        : HURRY_ARM_ELBOW_FWD_FLEX_RAD),
      torsoPitchRad: HURRY_TORSO_PITCH_FWD_RAD,
      torsoYawRad: 0,
      // +rotation.z tips the torso top toward the mesh-left hip.
      torsoRollRad: powerIsLeft ? HURRY_TORSO_ROLL_RAD : -HURRY_TORSO_ROLL_RAD,
      headPitchRad: HEAD_HORIZON_STABILITY_RATIO * HURRY_TORSO_PITCH_FWD_RAD,
      flipPitchRad: 0,
      airborne,
      powerIsLeft,
      strideLegIsLeft,
    };
  }

  // -- Spec 31 §2 dynamic triple-jump cycle on the normalized phase ---------
  const u = Math.min(1, Math.max(0, airPhase));
  // Angles are tracked per physical leg: `Push` = the leg that pushed off at
  // takeoff (opposite the stride leg), `Lead` = the stride leg reaching for
  // the next touchdown. Phase C swaps their ROLES — the leading leg becomes
  // the landing claw, the former pushing leg the high counter-stride — while
  // the variables keep following the same limbs.
  let hipPush: number;
  let kneePush: number;
  let hipLead: number;
  let kneeLead: number;
  if (u < 0.28) {
    // Phase A — takeoff drive & hyperextension (Blueprint 31 §2.2).
    const tA = u / 0.28;
    hipPush = lerp(HURRY_BRACE_STANCE_HIP_RAD, 0.62, tA); // aft extension
    kneePush = lerp(HURRY_BRACE_STANCE_KNEE_RAD, 0.04, tA); // straighten to toe-off
    hipLead = lerp(-HURRY_BRACE_LEAD_HIP_FWD_RAD, -0.58, tA); // forward knee punch
    kneeLead = lerp(HURRY_BRACE_LEAD_KNEE_RAD, 1.05, tA); // deep flexion
  } else if (u < 0.72) {
    // Phase B — Olympic triple-jump stutter step / hitch-kick (§2.3): the
    // trailing leg cycles forward in a rapid pelvic tuck, the leading leg
    // cycles downward into the claw, both riding a sin(π tB) velocity pulse.
    const tB = (u - 0.28) / 0.44;
    const s = Math.sin(Math.PI * tB);
    hipPush = lerp(0.62, -0.35, tB) + 0.08 * s;
    kneePush = lerp(0.04, 1.15, Math.sin((Math.PI * tB) / 2));
    hipLead = lerp(-0.58, -0.15, tB) - 0.06 * s;
    kneeLead = lerp(1.05, 0.5, tB);
  } else {
    // Phase C — pre-landing claw & hydraulic priming (§2.4): the landing leg
    // reaches down/back under the hips with the knee pre-tensioned to absorb
    // impact, the opposite recovery leg stays cocked high for the counter.
    const tC = (u - 0.72) / 0.28;
    hipLead = lerp(-0.15, -0.42, tC);
    kneeLead = lerp(0.5, 0.35, tC);
    hipPush = lerp(-0.35, -0.5, tC);
    kneePush = lerp(1.15, 0.9, tC);
  }

  // Upper-body hustle (Blueprint 31 §2.5): speed-driven rake 7°→14° with a
  // spinal breathing pulse, thoracic counter-yaw and roll sway against the
  // pelvis, an active anti-phase arm pump with dynamic elbow flex, and the
  // visor horizon lock.
  const fwdRatio = Math.min(1, Math.max(0,
    (speed - SUIT_HURRY_MIN_SPEED) / (SUIT_HURRY_TARGET_SPEED - SUIT_HURRY_MIN_SPEED)));
  const cosU = Math.cos(Math.PI * u);
  const torsoPitchRad =
    lerp(HURRY_TORSO_PITCH_FWD_RAD, HURRY_SPRINT_RAKE_MAX_RAD, fwdRatio)
    + HURRY_SPINE_PULSE_RAD * Math.sin(2 * Math.PI * u);
  const torsoYawRad = (powerIsLeft ? -1 : 1) * HURRY_THORACIC_YAW_RAD * cosU;
  const torsoRollRad = (powerIsLeft ? 1 : -1) * HURRY_TORSO_ROLL_RAD * cosU;
  const armStance = -HURRY_PUMP_STANCE_AMP_RAD * cosU;
  const armRecovery = HURRY_PUMP_RECOVERY_AMP_RAD * cosU;
  const elbowStance = ELBOW_REST_RAD + HURRY_PUMP_ELBOW_STANCE_RAD * Math.max(0, -cosU);
  const elbowRecovery = ELBOW_REST_RAD + HURRY_PUMP_ELBOW_RECOVERY_RAD * Math.max(0, cosU);
  // Spec 35 §2 fluid low-G airborne leg tuck overlay: while a tuck/roll
  // input is held aloft, every limb channel lerps onto the fluid tuck
  // envelope on the quintic weight W_tuck(u) — hips −1.20 / knees +1.80 /
  // elbows −1.35 / torso 0.22 rad — folding bilaterally up into the torso
  // just after toe-off, gliding aerodynamic through mid-hangtime, and
  // uncurling smoothly over u ∈ [0.70, 0.90] back into the live Phase C
  // landing-claw channels before touchdown. flipPitchRad stays strictly 0:
  // the root NEVER somersaults (Spec 35 §2.2 rectification). With
  // acrobatic = false W_tuck = 0 and every lerp below is the identity,
  // keeping the Spec 31 cycle bit-identical.
  const wAcro = acrobatic ? acrobaticTuckEnvelope(u) : 0;
  const hipLeadA = lerp(hipLead, TUCK_HIP_FLEXION_RAD, wAcro);
  const hipPushA = lerp(hipPush, TUCK_HIP_FLEXION_RAD, wAcro);
  const kneeLeadA = lerp(kneeLead, TUCK_KNEE_FLEXION_RAD, wAcro);
  const kneePushA = lerp(kneePush, TUCK_KNEE_FLEXION_RAD, wAcro);
  const armStanceA = lerp(armStance, TUCK_SHOULDER_PITCH_RAD, wAcro);
  const armRecoveryA = lerp(armRecovery, TUCK_SHOULDER_PITCH_RAD, wAcro);
  const elbowStanceA = lerp(elbowStance, TUCK_ELBOW_FLEXION_RAD, wAcro);
  const elbowRecoveryA = lerp(elbowRecovery, TUCK_ELBOW_FLEXION_RAD, wAcro);
  const torsoPitchA = lerp(torsoPitchRad, TUCK_TORSO_PITCH_RAD, wAcro);
  return {
    hipLx: strideLegIsLeft ? hipLeadA : hipPushA,
    hipRx: strideLegIsLeft ? hipPushA : hipLeadA,
    kneeLx: strideLegIsLeft ? kneeLeadA : kneePushA,
    kneeRx: strideLegIsLeft ? kneePushA : kneeLeadA,
    shoulderLx: powerIsLeft ? armStanceA : armRecoveryA,
    shoulderRx: powerIsLeft ? armRecoveryA : armStanceA,
    elbowLx: powerIsLeft ? elbowStanceA : elbowRecoveryA,
    elbowRx: powerIsLeft ? elbowRecoveryA : elbowStanceA,
    // Spec 35 §2.2 streamlined ankle target, riding the same W_tuck envelope
    // (pose data only — the rig has no ankle pivot to bind it to).
    ankleLx: TUCK_ANKLE_PITCH_RAD * wAcro,
    ankleRx: TUCK_ANKLE_PITCH_RAD * wAcro,
    torsoPitchRad: torsoPitchA,
    torsoYawRad,
    // +rotation.z tips the torso top toward the mesh-left hip.
    torsoRollRad,
    headPitchRad: HEAD_HORIZON_STABILITY_RATIO * torsoPitchA,
    // Spec 35 §2.2: strict zero — the 360° root somersault is rectified away.
    flipPitchRad: TUCK_ROOT_FLIP_RAD,
    airborne,
    powerIsLeft,
    strideLegIsLeft,
  };
}

// -- Fluid low-G airborne leg tuck (Spec 35 §2 / Phase 1) ---------------------
/*
 * Spec 35 rectifies the Spec 32 §2.2 maneuver: the 360° avatar-root-mesh
 * somersault is completely removed (flipPitchRad ≡ 0 under all conditions)
 * and replaced with a fluid bilateral leg tuck. While a tuck/roll input is
 * held over a bounding flight arc, both hips and knees fold up into the
 * pelvis/torso in ONE synchronized kinematic envelope, the arms bracket the
 * knees, the torso holds a stable forward athletic rake, and the whole pose
 * uncurls smoothly into the Phase C pre-landing claw before touchdown. All
 * limb angles follow the Spec 32 §2.1 sign law: NEGATIVE flexes a hanging
 * limb forward, knees keep the positive flexion convention of the stride law.
 */
/** Stable athletic forward torso pitch of the tuck, rad (≈12.6°; no somersault). */
export const TUCK_TORSO_PITCH_RAD = 0.22;
/** Bilateral hip flexion of the tuck — thighs up against the lower chest, rad. */
export const TUCK_HIP_FLEXION_RAD = -1.20;
/** Bilateral knee flexion of the tuck — shins folded against the hamstrings, rad. */
export const TUCK_KNEE_FLEXION_RAD = 1.80;
/** Ankle pitch of the tuck — boot toes pointed down/aft, streamlined profile,
 *  rad. Pose data only: the current suit rig carries no ankle pivot. */
export const TUCK_ANKLE_PITCH_RAD = -0.35;
/** Bilateral elbow flex of the tuck — forearms wrapped around the knees, rad
 *  (θ < 0 forward per the Spec 32 §2.1 sign law). */
export const TUCK_ELBOW_FLEXION_RAD = -1.35;
/** Bilateral shoulder pitch of the tuck — upper arms angled forward to
 *  bracket the tucked knees, rad. */
export const TUCK_SHOULDER_PITCH_RAD = -0.65;
/** Avatar-root pitch contributed by the tuck: STRICT ZERO. The Spec 32 360°
 *  root somersault is eliminated (Spec 35 §2.2) — the root stays upright. */
export const TUCK_ROOT_FLIP_RAD = 0;
/** Normalized flight phase where W_tuck starts its quintic fold-in ramp
 *  (just after toe-off, clear of the explosive push-off stride). */
export const TUCK_RAMP_IN_START_U = 0.15;
/** Normalized flight phase where the full aerodynamic glide tuck is held. */
export const TUCK_HOLD_START_U = 0.30;
/** Normalized flight phase where the tuck starts uncurling toward the
 *  pre-landing claw reach. */
export const TUCK_UNFOLD_START_U = 0.70;
/** Normalized flight phase where the tuck envelope has fully cleared for the
 *  landing handoff (W_tuck = 0 from here through touchdown). */
export const TUCK_RAMP_OUT_END_U = 0.90;

/** Quintic smoothstep S(x) = 6x⁵ − 15x⁴ + 10x³ on [0, 1]: C²-continuous,
 *  zero first AND second derivatives at both endpoints (clamped outside). */
const quinticSmoothstep01 = (x: number): number => {
  const c = x < 0 ? 0 : x > 1 ? 1 : x;
  return c * c * c * (c * (c * 6 - 15) + 10);
};

/**
 * Spec 35 §2.1 tuck blending weight W_tuck(u) on the normalized flight
 * phase u = clamp(t_air / τ_flight, 0, 1):
 *
 * ```
 *   0                                u < 0.15
 *   S((u − 0.15) / 0.15)             0.15 ≤ u < 0.30   quintic fold-in
 *   1                                0.30 ≤ u ≤ 0.70   aerodynamic glide
 *   1 − S((u − 0.70) / 0.20)         0.70 < u ≤ 0.90   smooth unfold
 *   0                                u > 0.90          landing handoff
 * ```
 *
 * with S the quintic smoothstep, so both ramp edges are C¹ (in fact C²) and
 * the legs fold in / reach out with zero velocity jolt at the seams.
 */
export function acrobaticTuckEnvelope(u: number): number {
  if (!Number.isFinite(u)) return 0;
  if (u < TUCK_RAMP_IN_START_U) return 0;
  if (u < TUCK_HOLD_START_U) {
    return quinticSmoothstep01(
      (u - TUCK_RAMP_IN_START_U) / (TUCK_HOLD_START_U - TUCK_RAMP_IN_START_U));
  }
  if (u <= TUCK_UNFOLD_START_U) return 1;
  if (u < TUCK_RAMP_OUT_END_U) {
    return 1 - quinticSmoothstep01(
      (u - TUCK_UNFOLD_START_U) / (TUCK_RAMP_OUT_END_U - TUCK_UNFOLD_START_U));
  }
  return 0;
}

/**
 * One frame of the Spec 35 §2 fluid low-G airborne tuck, expressed against
 * NEUTRAL channel-zero values (see {@link acrobaticTuckPose}); the stride
 * overlay inside {@link hurryStridePose} blends the same envelope on top of
 * the live triple-jump channels instead.
 */
export interface AcrobaticTuckPose {
  hipLx: number;
  hipRx: number;
  kneeLx: number;
  kneeRx: number;
  shoulderLx: number;
  shoulderRx: number;
  elbowLx: number;
  elbowRx: number;
  /** Streamlined tuck ankle pitch target (rad, pose data — no mesh pivot). */
  ankleLx: number;
  ankleRx: number;
  /** Forward torso pitch (upperBody.rotation.x), rad. */
  torsoPitchRad: number;
  /** Visor counter-pitch riding the horizon-lock ratio, rad. */
  headPitchRad: number;
  /** Extra avatar-root pitch (rad): STRICT ZERO — Spec 35 removes the flip. */
  flipPitchRad: number;
  /** Tuck-envelope blend W_tuck(u) at this phase (0 = neutral, 1 = full tuck). */
  tuckBlend: number;
}

/**
 * Standalone fluid low-G tuck-pose generator (Spec 35 §2): bilateral hip
 * −1.20 / knee +1.80 fold into the torso, forearms wrapped around the knees
 * (elbows −1.35 rad), shoulders bracketing at −0.65 rad, streamlined ankle
 * −0.35 rad, stable 0.22 rad athletic rake and a strictly-zero root flip —
 * all ramped by the quintic {@link acrobaticTuckEnvelope} so the pose folds
 * in just after toe-off, glides through mid-hangtime, and uncurls into the
 * pre-landing claw posture before touchdown. ClientApp / TraversalPhysics
 * drive it with the live `hurryAirPhase` whenever the tuck/roll input is
 * held over a bounding flight arc.
 */
export function acrobaticTuckPose(u: number): AcrobaticTuckPose {
  const w = acrobaticTuckEnvelope(u);
  const torsoPitchRad = TUCK_TORSO_PITCH_RAD * w;
  return {
    hipLx: TUCK_HIP_FLEXION_RAD * w,
    hipRx: TUCK_HIP_FLEXION_RAD * w,
    kneeLx: TUCK_KNEE_FLEXION_RAD * w,
    kneeRx: TUCK_KNEE_FLEXION_RAD * w,
    shoulderLx: TUCK_SHOULDER_PITCH_RAD * w,
    shoulderRx: TUCK_SHOULDER_PITCH_RAD * w,
    elbowLx: lerp(ELBOW_REST_RAD, TUCK_ELBOW_FLEXION_RAD, w),
    elbowRx: lerp(ELBOW_REST_RAD, TUCK_ELBOW_FLEXION_RAD, w),
    ankleLx: TUCK_ANKLE_PITCH_RAD * w,
    ankleRx: TUCK_ANKLE_PITCH_RAD * w,
    torsoPitchRad,
    headPitchRad: HEAD_HORIZON_STABILITY_RATIO * torsoPitchRad,
    flipPitchRad: TUCK_ROOT_FLIP_RAD,
    tuckBlend: w,
  };
}

// -- Climbing articulation (Spec 29 Phase 4) ----------------------------------
/**
 * Base shoulder flexion while the magnetic boots are clamped to the rung
 * rail (rad; negative `rotation.x` swings the arm forward/up the ladder
 * face, the same sign convention the walk cycle uses in reverse).
 */
export const CLIMB_SHOULDER_FLEX_RAD = -1.1;
/** Base elbow flexion of a hand gripping a rung (rad, Spec 32 §2.1: negative
 *  = forearm flexed forward toward the ladder face / chest, never aft). */
export const CLIMB_ELBOW_FLEX_RAD = -0.85;
/** Shoulder reach amplitude of the alternating cycle (rad). */
export const CLIMB_REACH_AMPLITUDE_RAD = 0.22;
/** Elbow straightening the reaching arm carries at full reach (rad; negative
 *  so `flex − relief·reach` moves a negative flexion TOWARD zero — i.e.
 *  relief means less forward flex, never aft hyperextension, Spec 32 §2.1). */
export const CLIMB_REACH_ELBOW_RELIEF_RAD = -0.20;
/** Hip lift on the stepping half-cycle (rad; − = forward/up toward rung). */
export const CLIMB_STEP_HIP_RAD = 0.38;
/** Knee flex held with both boots pressed on rungs (mechanical hold). */
export const CLIMB_KNEE_HOLD_RAD = 0.25;
/** Extra knee flex as a boot lifts to the next rung (rad). */
export const CLIMB_STEP_KNEE_RAD = 0.75;
/**
 * Alternating limb-cycle wavelength (m) — two rungs at the Spec 29 §2.3
 * 0.35 m rung pitch: one full sin cycle = one left-arm-high + one
 * right-arm-high stroke.
 */
export const CLIMB_CYCLE_WAVELENGTH_M = 0.7;

/**
 * One frame of the Spec 29 Phase 4 climb grip pose, expressed as the
 * `rotation.x` targets for the six limb pivots (same radian convention as
 * the walk cycle: positive swings a limb aft, negative forward).
 */
export interface ClimbLimbPose {
  shoulderLx: number;
  shoulderRx: number;
  elbowLx: number;
  elbowRx: number;
  hipLx: number;
  hipRx: number;
  kneeLx: number;
  kneeRx: number;
  /** False on the mechanical hold (vz = 0) — frozen, jitter-free grip. */
  moving: boolean;
}

/**
 * Pure climbing articulation law (Spec 29 Phase 4 §3). While the climber
 * moves, the stroke clock rides `climbProgressM` directly (wavelength
 * {@link CLIMB_CYCLE_WAVELENGTH_M} = 2 rungs), so the pose is a deterministic
 * function of height — ascending runs it one way, descending reverses it,
 * and a mid-span mount lands in the matching phase. Left arm reaches high
 * while the right leg steps up, and vice versa; legs never swing aft of the
 * ladder face (the lift is gated at 0). With vz = 0 the pose collapses to
 * the canonical symmetric grip hold — no time term, zero jitter.
 */
export function climbGripPose(climbProgressM: number, climbRateMps: number): ClimbLimbPose {
  if (climbRateMps === 0 || !Number.isFinite(climbRateMps)) {
    return {
      shoulderLx: CLIMB_SHOULDER_FLEX_RAD,
      shoulderRx: CLIMB_SHOULDER_FLEX_RAD,
      elbowLx: CLIMB_ELBOW_FLEX_RAD,
      elbowRx: CLIMB_ELBOW_FLEX_RAD,
      hipLx: 0,
      hipRx: 0,
      kneeLx: CLIMB_KNEE_HOLD_RAD,
      kneeRx: CLIMB_KNEE_HOLD_RAD,
      moving: false,
    };
  }
  const progress = Number.isFinite(climbProgressM) ? climbProgressM : 0;
  const theta = (progress / CLIMB_CYCLE_WAVELENGTH_M) * Math.PI * 2;
  const reach = Math.sin(theta);
  // Left arm high ↔ right leg up (and the mirror): the arm pair runs on
  // ±reach, the leg pair on max(0, ∓reach) so a boot only ever lifts
  // forward toward the next rung, never back into the truss.
  const liftL = Math.max(0, -reach);
  const liftR = Math.max(0, reach);
  return {
    shoulderLx: CLIMB_SHOULDER_FLEX_RAD - CLIMB_REACH_AMPLITUDE_RAD * reach,
    shoulderRx: CLIMB_SHOULDER_FLEX_RAD + CLIMB_REACH_AMPLITUDE_RAD * reach,
    elbowLx: CLIMB_ELBOW_FLEX_RAD - CLIMB_REACH_ELBOW_RELIEF_RAD * reach,
    elbowRx: CLIMB_ELBOW_FLEX_RAD + CLIMB_REACH_ELBOW_RELIEF_RAD * reach,
    hipLx: -CLIMB_STEP_HIP_RAD * liftL,
    hipRx: -CLIMB_STEP_HIP_RAD * liftR,
    kneeLx: CLIMB_KNEE_HOLD_RAD + (CLIMB_STEP_KNEE_RAD - CLIMB_KNEE_HOLD_RAD) * liftL,
    kneeRx: CLIMB_KNEE_HOLD_RAD + (CLIMB_STEP_KNEE_RAD - CLIMB_KNEE_HOLD_RAD) * liftR,
    moving: true,
  };
}

/**
 * Avatar heading (radians, physics frame, 0 = +x) that faces the climber
 * inward toward the ladder rungs — i.e. opposite the ladder's outward
 * {@link LadderBounds.facingNormal}. Applied on mount so the first latched
 * frame already reads "hands on the rungs, face to the truss" for both the
 * avatar mesh and the first-person camera (Spec 29 §3.2.6).
 */
export function climbInwardHeadingRad(facingNormal: { x: number; y: number }): number {
  const nx = facingNormal?.x;
  const ny = facingNormal?.y;
  if (typeof nx !== 'number' || typeof ny !== 'number' || !Number.isFinite(nx) || !Number.isFinite(ny)) {
    return 0;
  }
  if (nx === 0 && ny === 0) return 0;
  return Math.atan2(-ny, -nx);
}

/**
 * Spec 19 §2.3 / ADR-4: the suit backpack hauls at most this many kilograms
 * of ore. The 50 kg ceiling is the logistical argument for deploying the
 * 500 kg-capacity rover — mining on foot caps (or rejects) above it.
 */
export const SUIT_MAX_CARGO_KG = 50;

/**
 * Spec 24 Phase 4 §2.6: fine regolith boot-dust puff budget. A tiny
 * ballistic emitter at the heels kicks up a handful of low-velocity dust motes
 * on each step — pure vacuum physics (no drag, g = −1.62 m/s²), matching
 * the retro-ejecta spec (§4.4) at foot scale.
 */
export const BOOT_DUST_PARTICLE_COUNT = 24;
/** Boot-dust puff gravity, metres per second squared (lunar datum). */
const BOOT_DUST_GRAVITY_Y = -1.62;

// -- Dual pneumatic exhaust vapor vents (Spec 31 §2.3.1 / Phase 4) -------------
/**
 * Spec 31 §2.3.1: on every Steelpush push-off launch, twin high-velocity
 * vapor plumes vent from the aft heel exhaust ports of the pushing boot —
 * white/cyan pressurised nitrogen directed 45° aft/downward against the
 * heading, accompanying the regolith footfall dust puff. One ParticleSystem
 * per nozzle (the twin plumes), NullEngine-safe via a fallback node.
 */
export const PNEUMATIC_VENT_NOZZLE_COUNT = 2;
/** Particle budget per nozzle emitter. */
export const PNEUMATIC_VENT_PARTICLE_COUNT = 36;
/** Plume lifespan, seconds (spec 0.22 s). */
export const PNEUMATIC_VENT_LIFETIME_S = 0.22;
/** Muzzle velocity, m/s (spec ≈ 4.0 m/s along the 45° aft/down vector). */
export const PNEUMATIC_VENT_SPEED_MPS = 4.0;
/** Nozzle offset from the boot sole: ± lateral hip half-width (m). */
export const PNEUMATIC_VENT_LATERAL_OFFSET_M = 0.06;
/** Nozzle heel rise above the sole (m). */
export const PNEUMATIC_VENT_HEEL_RISE_M = 0.05;
/** Nozzle aft offset behind the sole along −heading (m). */
export const PNEUMATIC_VENT_AFT_OFFSET_M = 0.12;
/** Pressurised-gas plume tint — white/cyan Color4(0.85, 0.95, 1.0, 0.7). */
export const PNEUMATIC_VENT_COLOR: readonly [number, number, number, number] = [
  0.85, 0.95, 1.0, 0.7,
];

// -- PLSS backpack upper RCS exhaust ports (Spec 32 §2.3.3) -------------------
/**
 * Spec 32 §2.3.3: while the tactical cold-gas RCS jump boost fires
 * (`SuitState.rcsBoostActive`), twin high-pressure vapor plumes vent from
 * the PLSS backpack upper exhaust ports (on the twin cryo-tank axis, near
 * the pack top), directed aft and tilted ≈30° upward against the heading.
 * One ParticleSystem per nozzle, NullEngine-safe via a fallback node —
 * same architecture as the Spec 31 heel vents.
 */
export const RCS_BACKPACK_NOZZLE_COUNT = 2;
/** Particle budget per nozzle emitter. */
export const RCS_BACKPACK_PARTICLE_COUNT = 30;
/** Plume lifespan, seconds (matches the 0.22 s ClientApp re-arm cadence). */
export const RCS_BACKPACK_LIFETIME_S = 0.22;
/** Muzzle velocity, m/s. */
export const RCS_BACKPACK_SPEED_MPS = 3.5;
/** Port lateral offset along the tank axis, ± (m) — GEO `plss.tank.dx`. */
export const RCS_BACKPACK_LATERAL_OFFSET_M = 0.12;
/** Port aft offset behind the suit centre along −heading (m). */
export const RCS_BACKPACK_AFT_OFFSET_M = 0.42;
/** Port height above the suit-centre datum (m; pack top ≈ 1.30 m). */
export const RCS_BACKPACK_PORT_RISE_M = 1.3;
/** Plume tilt above horizontal aft, radians (≈ 30°). */
export const RCS_BACKPACK_TILT_RAD = 0.5236;

export interface EvaSuitAvatarOptions {
  /** Seed for the owned `LunarEvaSuit` (spawn position, reserves…). */
  initial?: Partial<SuitState>;
  /** Surface elevation underfoot, world-frame metres. Default datum 0. */
  groundElevation?: GroundElevationFn;
  /** Lamp lit at spawn (default true). */
  headlight?: boolean;
  /** Node/mesh/material name prefix (default `eva`). */
  namePrefix?: string;
  /** Spec 19 §2.3: backpack load at spawn, kg (clamped to 0..50). */
  initialCargo?: number;
}

/** Consolidated HUD readout, one allocation per call. */
export interface EvaSuitTelemetry {
  oxygen: number;
  battery: number;
  rcsFuel: number;
  /** Horizontal speed over the regolith (m/s). */
  speed: number;
  /** Vertical velocity (m/s, + climbing). */
  climbRate: number;
  /** Heading, radians in the x-y plane (0 = +x). */
  heading: number;
  /** Look pitch, radians (+ up). */
  pitch: number;
  /** Suit-centre elevation, world-frame metres. */
  altitude: number;
  isGrounded: boolean;
  headlightOn: boolean;
  /** False once oxygen or battery bottoms out (suit is dead weight). */
  operational: boolean;
  /** Spec 19 §2.3: ore mass in the backpack, kg (0..SUIT_MAX_CARGO_KG). */
  cargoMass: number;
  /** Spec 19 §2.3: backpack ceiling, kg (SUIT_MAX_CARGO_KG). */
  cargoCapacity: number;
}

/**
 * Body geometry, metres (Spec 30 §2.1 Stormtrooper stylized armor contract —
 * blueprint §2.2). Local frame: +y up, +z is the helmet facing. Exported so
 * smoke harnesses assert the aesthetic gates against the live build:
 * pectoral carapace 0.38 × 0.32 × 0.16, abdominal cuirass tapering
 * 0.32 → 0.28, belt h 0.08 / d 0.32, pauldron bells r 0.09 flared 15° on a
 * shoulderDx 0.26 (0.52 m) stance, thigh cuirass r 0.115 / h 0.34, knee cop
 * 0.14 × 0.12 × 0.12, greave r 0.10 / h 0.26, boot 0.14 × 0.11 × 0.26,
 * twin cryo-cylinders r 0.085 / h 0.50, visor aperture w 0.34 / h 0.22.
 */
export const GEO = {
  torso: { y: 0.98, radius: 0.18, height: 0.58 },
  pectoralPlate: { y: 1.12, z: 0.09, width: 0.38, height: 0.32, depth: 0.16 },
  pectoralFacet: { y: 1.17, z: 0.168, dx: 0.105, width: 0.14, height: 0.1, depth: 0.05 },
  sternumPlate: { y: 1.12, z: 0.148, diameterTop: 0.075, diameterBottom: 0.13, height: 0.2, depthScale: 0.62 },
  abdominalRibs: { y: 0.92, z: 0.055, width: 0.32, waistWidth: 0.28, height: 0.22, depth: 0.15, tiers: 4 },
  utilityBelt: { y: 0.74, width: 0.34, height: 0.08, depth: 0.32 },
  beltBuckle: { y: 0.74, z: 0.176, width: 0.09, height: 0.06, depth: 0.035 },
  codpiece: { y: 0.68, z: 0.11, width: 0.16, height: 0.16, depth: 0.1 },
  beltCanister: { y: 0.74, dx: 0.18, radius: 0.045, height: 0.14 },
  helmet: { y: 1.48, diameter: 0.38, browRakeDeg: 5 },
  browRim: { y: 1.565, z: 0.035, diameter: 0.33, tube: 0.03 },
  visor: { y: 1.46, z: 0.075, diameter: 0.36, width: 0.34, height: 0.22, sx: 0.944, sy: 0.611, sz: 0.96 },
  chinAerator: { y: 1.35, z: 0.128, dx: 0.085, radius: 0.035, length: 0.06 },
  vocoder: { y: 1.315, z: 0.105, width: 0.06, height: 0.05, depth: 0.04 },
  plss: {
    pack: { y: 1.06, z: -0.24, width: 0.38, height: 0.6, depth: 0.14 },
    tank: { y: 1.08, z: -0.395, dx: 0.12, radius: 0.085, height: 0.5 },
    cowl: { y: 1.08, z: -0.46, width: 0.16, height: 0.46, depth: 0.15 },
    nozzle: { y: 0.78, z: -0.4, dx: 0.1, diameter: 0.09, length: 0.12, tilt: 0.7 },
  },
  arm: {
    shoulderY: 1.22, shoulderDx: 0.26,
    pauldron: { radius: 0.09, height: 0.14, flareDeg: 15 },
    upperRadius: 0.062, upperHeight: 0.3,
    bicepRadius: 0.08, bicepHeight: 0.18,
    forearmRadius: 0.06, forearmHeight: 0.28,
    vambraceRadius: 0.075, vambraceHeight: 0.18,
    cuffDiameter: 0.14, cuffHeight: 0.06,
    glove: { width: 0.11, height: 0.16, depth: 0.09 },
  },
  leg: {
    hipY: 0.66, hipDx: 0.12,
    thighRadius: 0.115, thighTopRadius: 0.105, thighHeight: 0.34,
    kneeCop: { y: 0.01, z: 0.055, width: 0.14, height: 0.12, depth: 0.12 },
    strikePlate: { y: 0.01, z: 0.13, width: 0.1, height: 0.09, depth: 0.035 },
    greaveRadius: 0.1, greaveTopRadius: 0.0925, greaveHeight: 0.26,
    calfRadius: 0.08, calfHeight: 0.26,
    boot: { y: -0.235, z: 0.02, width: 0.14, height: 0.11, depth: 0.26 },
    sole: { y: -0.305, z: 0.02, width: 0.16, height: 0.03, depth: 0.28 },
    spur: { y: -0.27, z: -0.135, width: 0.09, height: 0.05, depth: 0.07 },
  },
} as const;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export class EvaSuitAvatar {
  /** The single source of truth for suit motion. Never duplicated. */
  readonly suit: LunarEvaSuit;

  private readonly prefix: string;
  private readonly headHeight: number;
  private readonly ground: GroundElevationFn;
  private readonly groundIsDatum: boolean;

  private scene: Scene | null = null;
  /** Engine created by `init()` (NullEngine fallback) — ours to dispose. */
  private ownedEngine: AbstractEngine | null = null;

  private root: TransformNode | null = null;
  /** Upper-body pivot (helmet, visor, chest carapace, PLSS, arms) — takes the walk bob. */
  private upperBody: TransformNode | null = null;
  /**
   * Neck pivot (Spec 31 §2.5) carrying the helmet group — helmet dome, brow,
   * chin aerators, vocoder and visor. Identity at rest, so reparenting from
   * the upper body changed no world transform; `hurryStridePose` pitches it
   * for visor horizon stabilization.
   */
  private head: TransformNode | null = null;
  private parts: Mesh[] = [];
  private visor: Mesh | null = null;
  private torso: Mesh | null = null;
  /** Hip pivots swing the leg assemblies in counter-phase (Spec 28 §2.2/§2.3). */
  private hipL: TransformNode | null = null;
  private hipR: TransformNode | null = null;
  /** Knee pivots flex the greave+boot stack during the swing phase. */
  private kneeL: TransformNode | null = null;
  private kneeR: TransformNode | null = null;
  /** Shoulder pivots swing the arms in natural opposition to the legs. */
  private shoulderL: TransformNode | null = null;
  private shoulderR: TransformNode | null = null;
  private elbowL: TransformNode | null = null;
  private elbowR: TransformNode | null = null;
  /** Locomotion walk-cycle clock (radians of phase), advanced in syncTransform. */
  private walkCycleTime = 0;
  /** True while the ballistic bound flight pose is in force (Spec 28 §2.3). */
  private boundingFlight = false;
  /**
   * Landing-crouch animation clock (s). Armed at half its duration on each
   * bounding touchdown — the torso reads FULL compression on the impact
   * frame and eases back out along the half-sine before the next launch.
   */
  private boundCrouchClock = 0;
  /**
   * Spec 32 §2.2: acrobatic roll latch set by ClientApp (hold the
   * crouch/roll key aloft) — see {@link EvaSuitAvatar.setAcrobaticRoll}.
   * Physics may instead mirror the request onto `SuitState.acrobaticRoll`;
   * either path arms the tuck/flip, which only drives airborne frames.
   */
  private acrobaticRoll = false;
  /** True while the tuck/flip envelope is driving the current pose frame. */
  private acrobaticActive = false;
  private lamp: SpotLight | null = null;
  private materials: PBRMaterial[] = [];
  /** Spec 46 Phase 2: direct material handles for live heraldry re-skinning. */
  private armorMat: PBRMaterial | null = null;
  private trimMat: PBRMaterial | null = null;
  private visorMat: PBRMaterial | null = null;
  private currentHeraldry: PlayerHeraldry | null = null;
  /** Spec 46 Phase 2: chestplate & PLSS emblem decal planes (kept out of getMeshes() 56-mesh contract). */
  private chestDecalMesh: Mesh | null = null;
  private plssDecalMesh: Mesh | null = null;

  private lampOn: boolean;
  /**
   * Spec 19 §2.3 / ADR-4: ore mass riding in the backpack, kg, always kept
   * inside `[0, SUIT_MAX_CARGO_KG]`. Inventory bookkeeping only — the suit
   * physics module never consumes it (the buggy's flatbed load does).
   */
  private cargoMass: number;
  /**
   * Spec 21 §2.4 vault loot ("Advanced Prospector EVA Suit"): instance
   * backpack ceiling, at or above {@link SUIT_MAX_CARGO_KG} once upgraded.
   */
  private cargoCapKg = SUIT_MAX_CARGO_KG;
  private built = false;
  private disposed = false;

  /** Spec 24 Phase 4 §2.6 boot-dust emitter (NullEngine-safe fallback node). */
  private bootDust?: ParticleSystem;
  private bootDustFallback?: TransformNode;
  /** Number of boot-dust puffs emitted since init (smoke readback). */
  private bootDustPuffCount = 0;
  /**
   * Spec 30 §2.2.3: physics-frame world coordinates of the most recent
   * boot-dust burst (the exact planting boot sole, offset d_hip along the
   * perpendicular to heading). Null until the first puff. Smoke harnesses
   * assert consecutive bounding footfalls alternate left/right through this.
   */
  private lastBootDustPuffPos: { x: number; y: number; z: number } | null = null;
  /**
   * Spec 31 §2.3.1 twin aft-heel pneumatic vapor emitters (one ParticleSystem
   * per nozzle). Built lazily on the first vent over a real GL engine; on
   * NullEngine the fallback transform node stands in so headless harnesses
   * still observe the plume origin.
   */
  private pneumaticVentNozzles: ParticleSystem[] = [];
  private pneumaticVentFallback?: TransformNode;
  /** Cumulative vent triggers (twin plumes each) since init (smoke readback). */
  private pneumaticVentCount = 0;
  /** Physics-frame coordinates of the most recent vent (null before first). */
  private lastPneumaticVentPos: { x: number; y: number; z: number } | null = null;
  /**
   * Spec 32 §2.3.3 twin PLSS backpack upper-port RCS vapor emitters — same
   * lazy/NullEngine-fallback architecture as the heel vents; armed while
   * `SuitState.rcsBoostActive` fires.
   */
  private rcsBackpackNozzles: ParticleSystem[] = [];
  private rcsBackpackFallback?: TransformNode;
  /** Cumulative backpack vent triggers (twin plumes each) since init. */
  private rcsBackpackVentCount = 0;
  /** Physics-frame coordinates of the most recent backpack vent. */
  private lastRcsBackpackVentPos: { x: number; y: number; z: number } | null = null;
  /** Most recently stepped state — keeps getters honest across scene life. */
  private last: SuitState;

  constructor(options: EvaSuitAvatarOptions = {}) {
    this.prefix = options.namePrefix ?? 'eva';
    this.headHeight = DEFAULT_HEAD_HEIGHT;
    this.ground = options.groundElevation ?? (() => 0);
    this.groundIsDatum = options.groundElevation === undefined;
    this.suit = new LunarEvaSuit(options.initial ?? {});
    this.last = this.suit.getState();
    this.lampOn = options.headlight ?? true;
    this.cargoMass = clamp(
      Number.isFinite(options.initialCargo) ? (options.initialCargo as number) : 0,
      0,
      SUIT_MAX_CARGO_KG,
    );
  }

  // -- lifecycle ---------------------------------------------------------------

  /**
   * Build the avatar. Accepts an existing `Scene`, a raw engine (a scene is
   * created around it), or nothing — falling back to a self-owned
   * `NullEngine`, exactly what CI wants. Idempotent.
   */
  init(sceneOrEngine?: Scene | AbstractEngine | null): this {
    if (this.disposed) throw new Error('EvaSuitAvatar: init() after dispose()');
    if (this.built) return this;

    if (sceneOrEngine instanceof Scene) {
      this.scene = sceneOrEngine;
    } else if (sceneOrEngine instanceof NullEngine) {
      // Caller already handed us a bare engine (maybe a shared NullEngine).
      this.scene = new Scene(sceneOrEngine);
    } else if (sceneOrEngine !== null && sceneOrEngine !== undefined) {
      // Foreign engine: wrap, but never dispose what is not ours.
      this.scene = new Scene(sceneOrEngine);
    } else if (typeof window === 'undefined') {
      // Babylon 9.26 NullEngineOptions requires the full deterministic set —
      // a partial literal fails strict TS (TS2345).
      const engine = new NullEngine({
        renderWidth: 1600,
        renderHeight: 900,
        textureSize: 512,
        deterministicLockstep: false,
        lockstepMaxSteps: 4,
      });
      this.ownedEngine = engine;
      this.scene = new Scene(engine);
    } else {
      throw new Error('EvaSuitAvatar.init: browser needs a Scene or Engine');
    }

    this.buildAvatar(this.scene);
    this.built = true;
    if (this.currentHeraldry !== null) {
      this.applyHeraldry(this.currentHeraldry);
    }
    this.syncTransform(this.last);
    return this;
  }

  /** True once `init()` has built meshes (false again after dispose). */
  isBuilt(): boolean {
    return this.built && !this.disposed;
  }

  /**
   * Advance one frame: step the owned physics suit, then sync mesh
   * transform, heading and headlamp from the result. Performs no
   * integration of its own. Safe after `dispose()` (physics-only).
   *
   * @param dt    seconds since last frame (physics clamps to ≤ 0.25 s)
   * @param input this frame's suit input (idle if omitted)
   * @returns a copy of the post-step `SuitState`
   */
  update(dt: number, input: SuitInput = IDLE_SUIT_INPUT): SuitState {
    const state = this.suit.step(dt, input, this.ground);
    this.last = state;
    if (this.built && !this.disposed) this.syncTransform(state);
    return { ...state };
  }

  /**
   * Switch the helmet lamp: `setHeadlight(true|false)` forces, a bare call
   * toggles. Returns the state now in force. Safe before `init()`, after
   * `dispose()`, and idempotent.
   */
  setHeadlight(on?: boolean): boolean {
    this.lampOn = on === undefined ? !this.lampOn : on;
    if (this.lamp !== null && !this.disposed) this.applyLamp(this.last);
    return this.lampOn;
  }

  /** Lamp state, independent of scene lifetime. */
  isHeadlightOn(): boolean {
    return this.lampOn;
  }

  /** Tear down avatar nodes, materials and any self-owned engine. Never throws. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.built = false;

    EvaSuitAvatar.disposeQuietly(this.lamp);
    this.lamp = null;
    EvaSuitAvatar.disposeQuietly(this.chestDecalMesh);
    this.chestDecalMesh = null;
    EvaSuitAvatar.disposeQuietly(this.plssDecalMesh);
    this.plssDecalMesh = null;
    for (const mesh of this.parts) EvaSuitAvatar.disposeQuietly(mesh);
    this.parts = [];
    this.armorMat = null;
    this.trimMat = null;
    this.visorMat = null;
    this.visor = null;
    this.torso = null;
    this.upperBody = null;
    this.head = null;
    this.hipL = null;
    this.hipR = null;
    this.kneeL = null;
    this.kneeR = null;
    this.shoulderL = null;
    this.shoulderR = null;
    this.elbowL = null;
    this.elbowR = null;
    for (const material of this.materials) EvaSuitAvatar.disposeQuietly(material);
    this.materials = [];
    if (this.bootDust !== undefined) {
      EvaSuitAvatar.disposeQuietly(this.bootDust);
      this.bootDust = undefined;
    }
    if (this.bootDustFallback !== undefined) {
      EvaSuitAvatar.disposeQuietly(this.bootDustFallback);
      this.bootDustFallback = undefined;
    }
    for (const nozzle of this.pneumaticVentNozzles) {
      EvaSuitAvatar.disposeQuietly(nozzle);
    }
    this.pneumaticVentNozzles = [];
    if (this.pneumaticVentFallback !== undefined) {
      EvaSuitAvatar.disposeQuietly(this.pneumaticVentFallback);
      this.pneumaticVentFallback = undefined;
    }
    EvaSuitAvatar.disposeQuietly(this.root);
    this.root = null;

    const engine = this.ownedEngine;
    this.ownedEngine = null;
    if (engine !== null) EvaSuitAvatar.disposeQuietly(engine);
    // A caller-supplied Scene/engine is theirs to dispose; we just drop refs.
    this.scene = null;
  }

  // -- accessors -----------------------------------------------------------------

  /**
   * Spec 46 Phase 2: apply player heraldry colors and procedural crest decals
   * to the EVA suit (armor plating, hardware trim, visor tint/glow, plus
   * chestplate and PLSS backpack emblem planes). Safe to call before `init()`
   * (deferred until meshes exist) or after `dispose()` (bookkeeping only).
   */
  applyHeraldry(heraldry: PlayerHeraldry): void {
    const sanitized = sanitizePlayerHeraldry(heraldry);
    this.currentHeraldry = sanitized;

    if (!this.built || this.disposed || this.scene === null || this.upperBody === null) {
      return;
    }

    const colors = resolveHeraldryColors(sanitized);
    if (this.armorMat !== null) {
      this.armorMat.albedoColor = createHeraldryColor3(colors.primaryHex);
    }
    if (this.trimMat !== null) {
      this.trimMat.albedoColor = createHeraldryColor3(colors.secondaryHex);
    }
    if (this.visorMat !== null) {
      this.visorMat.albedoColor = createHeraldryColor3(colors.visorHex);
      this.visorMat.emissiveColor = createHeraldryColor3(colors.emissiveHex).scale(0.18);
    }

    const emblemMat = getHeraldryTextureAtlas(this.scene).getEmblemMaterial(sanitized);
    const p = this.prefix;

    if (this.chestDecalMesh === null) {
      const chestDecal = MeshBuilder.CreatePlane(
        `${p}-heraldry-chest`,
        { width: 0.15, height: 0.15 },
        this.scene,
      );
      chestDecal.parent = this.upperBody;
      chestDecal.position.set(
        0,
        GEO.pectoralPlate.y,
        GEO.pectoralPlate.z + GEO.pectoralPlate.depth * 0.5 + 0.015,
      );
      chestDecal.rotation.y = Math.PI;
      chestDecal.isPickable = false;
      chestDecal.receiveShadows = false;
      this.chestDecalMesh = chestDecal;
    }
    this.chestDecalMesh.material = emblemMat;

    if (this.plssDecalMesh === null) {
      const plssDecal = MeshBuilder.CreatePlane(
        `${p}-heraldry-plss`,
        { width: 0.18, height: 0.18 },
        this.scene,
      );
      plssDecal.parent = this.upperBody;
      plssDecal.position.set(
        0,
        GEO.plss.pack.y,
        GEO.plss.pack.z - GEO.plss.pack.depth * 0.5 - 0.008,
      );
      plssDecal.isPickable = false;
      plssDecal.receiveShadows = false;
      this.plssDecalMesh = plssDecal;
    }
    this.plssDecalMesh.material = emblemMat;
  }

  /** Last applied player heraldry, or null if default Spec 30 stock skin is active. */
  getHeraldry(): PlayerHeraldry | null {
    return this.currentHeraldry !== null ? { ...this.currentHeraldry } : null;
  }

  /** Mounted chestplate + PLSS emblem decal planes (empty before first `applyHeraldry`). */
  getHeraldryDecalMeshes(): Mesh[] {
    const out: Mesh[] = [];
    if (this.chestDecalMesh !== null) out.push(this.chestDecalMesh);
    if (this.plssDecalMesh !== null) out.push(this.plssDecalMesh);
    return out;
  }

  /** Direct material handles mutated by `applyHeraldry` (inspection / test readback). */
  getHeraldryMaterials(): {
    readonly armor: PBRMaterial | null;
    readonly trim: PBRMaterial | null;
    readonly visor: PBRMaterial | null;
  } {
    return {
      armor: this.armorMat,
      trim: this.trimMat,
      visor: this.visorMat,
    };
  }

  /** The owned physics suit — advance it through `update()`, not directly. */
  getPhysics(): LunarEvaSuit {
    return this.suit;
  }

  /** Root transform node of the avatar (null before init, after dispose). */
  getRootNode(): TransformNode | null {
    return this.root;
  }

  /** Every avatar mesh (for shadow casters / picking registration). */
  getMeshes(): Mesh[] {
    return [...this.parts];
  }

  /** The helmet SpotLight, or null before init / after dispose. */
  getHeadlight(): SpotLight | null {
    return this.lamp;
  }

  /** Suit centre in the **physics** frame (x, y lateral; z = elevation). */
  getPosition(): { x: number; y: number; z: number } {
    const s = this.last;
    return { x: s.x, y: s.y, z: s.z };
  }

  /** Suit centre in Babylon's y-up frame, via the shared converter. */
  getBabylonPosition(): Vector3 {
    return worldToBabylon(this.last);
  }

  /** Heading, radians in the x-y plane (0 = +x). */
  getHeading(): number {
    return this.last.heading;
  }

  /** Look attitude, radians (+ up). */
  getPitch(): number {
    return this.last.pitch;
  }

  /** Life-support readouts (0–100). */
  getOxygen(): number {
    return this.last.oxygen;
  }

  getBattery(): number {
    return this.last.battery;
  }

  getRcsFuel(): number {
    return this.last.rcsFuel;
  }

  // -- cargo (spec 19 §2.3 / ADR-4) ------------------------------------------------

  /** Backpack ore load (kg, 0..SUIT_MAX_CARGO_KG). */
  getCargoMass(): number {
    return this.cargoMass;
  }

  /** Backpack ceiling, kg (spec 19: 50; 160 with the vault suit upgrade). */
  getCargoCapacity(): number {
    return this.cargoCapKg;
  }

  /**
   * Hard-set the backpack load; clamps into `[0, SUIT_MAX_CARGO_KG]`.
   * Returns the mass now aboard so callers can watch the clamp land.
   */
  setCargoMass(kg: number): number {
    if (!Number.isFinite(kg)) return this.cargoMass;
    this.cargoMass = clamp(kg, 0, this.cargoCapKg);
    return this.cargoMass;
  }

  /** True when `amountKg` more would still fit in the backpack. */
  canAcceptCargo(amountKg: number): boolean {
    if (!Number.isFinite(amountKg) || amountKg <= 0) return false;
    return this.cargoMass + amountKg <= this.cargoCapKg + 1e-9;
  }

  /**
   * Add ore to the backpack, capping at the 50 kg ceiling. Returns the
   * kilograms actually taken up (0 when already full or on bad input) —
   * callers diff `requested − added` to know how much overflowed.
   */
  addCargo(amountKg: number): number {
    if (this.disposed || !Number.isFinite(amountKg) || amountKg <= 0) return 0;
    const before = this.cargoMass;
    this.cargoMass = clamp(before + amountKg, 0, this.cargoCapKg);
    return this.cargoMass - before;
  }

  /**
   * Spec 21 §2.4 vault upgrade: expand the backpack to `capacityKg` and
   * double the rebreather ceiling via the suit physics. Returns the new cap.
   */
  upgradeProspectorSuit(capacityKg = 160): number {
    this.cargoCapKg = Math.max(this.cargoCapKg, capacityKg);
    this.suit.upgradeOxygen(2);
    return this.cargoCapKg;
  }

  /** Rebreather ceiling (suit units; 200 with the vault upgrade). */
  getOxygenCapacity(): number {
    return this.suit.getOxygenCapacity();
  }

  /** Horizontal speed over the regolith, m/s. */
  getSpeed(): number {
    const s = this.last;
    return Math.hypot(s.vx, s.vy);
  }

  /** Full physics state copy. */
  getState(): SuitState {
    return { ...this.last };
  }

  /** Consolidated telemetry for the HUD. */
  getTelemetry(): EvaSuitTelemetry {
    const s = this.last;
    return {
      oxygen: s.oxygen,
      battery: s.battery,
      rcsFuel: s.rcsFuel,
      speed: Math.hypot(s.vx, s.vy),
      climbRate: s.vz,
      heading: s.heading,
      pitch: s.pitch,
      altitude: s.z,
      isGrounded: s.isGrounded,
      headlightOn: this.lampOn,
      operational: s.oxygen > 0 && s.battery > 0,
      cargoMass: this.cargoMass,
      cargoCapacity: this.cargoCapKg,
    };
  }

  /**
   * Hard-set the physics state (respawn / teleport / network correction),
   * then re-place the mesh. Pass-through to `LunarEvaSuit.setState`.
   */
  setState(patch: Partial<SuitState>): void {
    if (this.disposed) return;
    this.suit.setState(patch);
    this.last = this.suit.getState();
    if (this.built) this.syncTransform(this.last);
  }

  /** Direct position update (Spec 38 Phase 5 elevator passenger transform). */
  setPosition(pos: { x?: number; y?: number; z?: number }): void {
    this.setState(pos);
  }

  /** Respawn onto sampled ground at world (x, y) with zero velocity. */
  teleport(x: number, y: number): void {
    this.setState({
      x,
      y,
      z: this.ground(x, y),
      vx: 0,
      vy: 0,
      vz: 0,
      jumpImpulse: 0,
      isGrounded: true,
    });
  }

  /** The scene the avatar lives in (null before init / after dispose). */
  getScene(): Scene | null {
    return this.scene;
  }

  /**
   * Spec 24 Phase 4 §2.6: kick up a fine regolith boot-dust puff at the
   * suit's current heels (or an explicit world-frame point). NullEngine-safe —
   * with no GPU context we only bump the emitted-puff counter and track a
   * fallback node, so smoke harnesses exercise the trigger without WebGL.
   * Returns the cumulative number of puffs emitted since init (≥ 1 after a
   * successful call). Every puff records its physics-frame origin on
   * {@link getLastBootDustPuffPos} (Spec 30 §2.2.3 alternating footfalls).
   */
  triggerBootDustPuff(at?: { x: number; y: number; z: number }): number {
    if (this.disposed) return this.bootDustPuffCount;
    const scene = this.scene;
    if (scene === null || scene.isDisposed) return this.bootDustPuffCount;
    const p = at ?? { x: this.last.x, y: this.last.y, z: this.last.z };
    this.lastBootDustPuffPos = { x: p.x, y: p.y, z: p.z };
    const isNull = scene.getEngine().name === 'NullEngine';
    if (isNull) {
      if (this.bootDustFallback === undefined) {
        this.bootDustFallback = new TransformNode('eva-boot-dust-fallback', scene);
      }
      // Park the fallback node at the puff origin so headless consumers can
      // read the alternating left/right boot coordinates off the scene too.
      const fb = worldToBabylon(p);
      this.bootDustFallback.position.set(fb.x, fb.y + 0.15, fb.z);
      this.bootDustPuffCount += 1;
      return this.bootDustPuffCount;
    }
    if (this.bootDust === undefined) {
      const ps = new ParticleSystem('eva-boot-dust', BOOT_DUST_PARTICLE_COUNT, scene);
      ps.minEmitPower = 0.4;
      ps.maxEmitPower = 1.3;
      ps.minLifeTime = 0.5;
      ps.maxLifeTime = 1.6;
      ps.minSize = 0.06;
      ps.maxSize = 0.28;
      ps.gravity = new Vector3(0, BOOT_DUST_GRAVITY_Y, 0);
      ps.color1 = new Color4(0.62, 0.58, 0.52, 0.9);
      ps.color2 = new Color4(0.85, 0.8, 0.74, 0.15);
      ps.direction1 = new Vector3(-0.7, 0.5, -0.6);
      ps.direction2 = new Vector3(0.9, 0.95, 0.75);
      this.bootDust = ps;
    }
    const b = worldToBabylon(p);
    (this.bootDust.emitter as Vector3).set(b.x, b.y + 0.15, b.z);
    try {
      this.bootDust.start();
    } catch {
      /* NullEngine / disposed scene — never propagate a GPU failure. */
    }
    this.bootDustPuffCount += 1;
    return this.bootDustPuffCount;
  }

  /** Cumulative boot-dust puffs emitted since init (smoke readback). */
  getBootDustPuffCount(): number {
    return this.bootDustPuffCount;
  }

  /**
   * Spec 30 §2.2.3: physics-frame coordinates of the most recent boot-dust
   * burst (the planting boot sole), or null before the first puff.
   */
  getLastBootDustPuffPos(): { x: number; y: number; z: number } | null {
    return this.lastBootDustPuffPos === null
      ? null
      : { ...this.lastBootDustPuffPos };
  }

  /**
   * Spec 31 §2.3.1: fire the twin aft-heel pneumatic exhaust vents — two
   * high-velocity white/cyan vapor plumes (`Color4(0.85, 0.95, 1.0, 0.7)`
   * fading to transparent) from the aft heel exhaust ports at the given
   * physics-frame point (default: the suit centre), aimed 45° aft/downward
   * along −heading at ≈ 4 m/s with a 0.22 s lifespan. Callers pass the
   * PUSHING boot sole on a Steelpush launch edge (see {@link applyWalkCycle}).
   *
   * On real WebGL engines each nozzle is a lazily-built `ParticleSystem`
   * whose emitter and direction vectors are re-aimed per trigger. Under
   * NullEngine no GPU system is created — the trigger instead parks the
   * fallback node at the plume origin and records count + position
   * deterministically, so headless smoke harnesses exercise the full path.
   * Returns the cumulative number of vent triggers (twin plumes each)
   * since init.
   */
  triggerPneumaticVent(at?: { x: number; y: number; z: number }): number {
    if (this.disposed) return this.pneumaticVentCount;
    const scene = this.scene;
    if (scene === null || scene.isDisposed) return this.pneumaticVentCount;
    const p = at ?? { x: this.last.x, y: this.last.y, z: this.last.z };
    this.lastPneumaticVentPos = { x: p.x, y: p.y, z: p.z };
    const h = this.last.heading ?? 0;
    const isNull = scene.getEngine().name === 'NullEngine';
    if (isNull) {
      if (this.pneumaticVentFallback === undefined) {
        this.pneumaticVentFallback = new TransformNode('eva-pneumatic-vent-fallback', scene);
      }
      // Park the fallback node at the vent origin so headless consumers can
      // read the plume coordinates off the scene too.
      const fb = worldToBabylon(p);
      this.pneumaticVentFallback.position.set(fb.x, fb.y + PNEUMATIC_VENT_HEEL_RISE_M, fb.z);
      this.pneumaticVentCount += 1;
      return this.pneumaticVentCount;
    }
    // 45° aft/down unit vector scaled to muzzle velocity. Physics aft is
    // (−cos h, −sin h, 0) and down is −z; the (x, z↑, −y) map turns this
    // into the Babylon vector (−cos h·k, −k, sin h·k) with k = v/√2.
    const k = PNEUMATIC_VENT_SPEED_MPS * Math.SQRT1_2;
    const dirX = -Math.cos(h) * k;
    const dirY = -k;
    const dirZ = Math.sin(h) * k;
    // Fixed 15 % spread (deterministic — no Math.random in the vent path).
    const jx = Math.abs(dirX) * 0.15 + 0.05;
    const jy = Math.abs(dirY) * 0.15 + 0.05;
    const jz = Math.abs(dirZ) * 0.15 + 0.05;
    if (this.pneumaticVentNozzles.length === 0) {
      for (let i = 0; i < PNEUMATIC_VENT_NOZZLE_COUNT; i++) {
        const ps = new ParticleSystem(
          `${this.prefix}-pneumatic-vent-${i}`,
          PNEUMATIC_VENT_PARTICLE_COUNT,
          scene,
        );
        ps.minLifeTime = PNEUMATIC_VENT_LIFETIME_S * 0.72;
        ps.maxLifeTime = PNEUMATIC_VENT_LIFETIME_S * 1.18;
        ps.minSize = 0.04;
        ps.maxSize = 0.14;
        ps.emitRate = 180;
        ps.minEmitPower = 1;
        ps.maxEmitPower = 1;
        // Pressurised gas over 0.22 s: gravity is negligible — keep the
        // plume on its ballistic 45° vector.
        ps.gravity = new Vector3(0, 0, 0);
        ps.color1 = new Color4(
          PNEUMATIC_VENT_COLOR[0],
          PNEUMATIC_VENT_COLOR[1],
          PNEUMATIC_VENT_COLOR[2],
          PNEUMATIC_VENT_COLOR[3],
        );
        ps.color2 = new Color4(PNEUMATIC_VENT_COLOR[0], PNEUMATIC_VENT_COLOR[1], PNEUMATIC_VENT_COLOR[2], 0.25);
        ps.colorDead = new Color4(0, 0, 0, 0);
        ps.blendMode = ParticleSystem.BLENDMODE_ADD;
        this.pneumaticVentNozzles.push(ps);
      }
    }
    // Lateral unit vector perpendicular to heading (same law as the boot
    // soles): (−sin h, cos h); aft is (−cos h, −sin h) in the physics frame.
    for (let i = 0; i < this.pneumaticVentNozzles.length; i++) {
      const ps = this.pneumaticVentNozzles[i]!;
      const side = i === 0 ? -1 : 1;
      const nozzle = worldToBabylon({
        x: p.x + side * PNEUMATIC_VENT_LATERAL_OFFSET_M * -Math.sin(h) - PNEUMATIC_VENT_AFT_OFFSET_M * Math.cos(h),
        y: p.y + side * PNEUMATIC_VENT_LATERAL_OFFSET_M * Math.cos(h) - PNEUMATIC_VENT_AFT_OFFSET_M * Math.sin(h),
        z: p.z + PNEUMATIC_VENT_HEEL_RISE_M,
      });
      (ps.emitter as Vector3).set(nozzle.x, nozzle.y, nozzle.z);
      ps.direction1 = new Vector3(dirX - jx, dirY - jy, dirZ - jz);
      ps.direction2 = new Vector3(dirX + jx, dirY + jy, dirZ + jz);
      try {
        ps.start();
      } catch {
        /* NullEngine / disposed scene — never propagate a GPU failure. */
      }
    }
    this.pneumaticVentCount += 1;
    return this.pneumaticVentCount;
  }

  /** Cumulative pneumatic vent triggers (twin plumes each) since init. */
  getPneumaticVentCount(): number {
    return this.pneumaticVentCount;
  }

  /**
   * Spec 31 §2.3.1: physics-frame coordinates of the most recent pneumatic
   * vent (the pushing boot heel), or null before the first trigger.
   */
  getLastPneumaticVentPos(): { x: number; y: number; z: number } | null {
    return this.lastPneumaticVentPos === null
      ? null
      : { ...this.lastPneumaticVentPos };
  }

  /**
   * Spec 32 §2.3.3: fire the twin high-pressure PLSS vapor plumes from the
   * backpack upper exhaust ports (twin cryo-tank axis, pack top), aimed aft
   * and tilted ≈30° upward against the heading at ≈ 3.5 m/s — the visual
   * signature of the cold-gas RCS jump boost. ClientApp calls this on the
   * `SuitState.rcsBoostActive` rising edge and on ~0.22 s re-arm ticks while
   * the valve holds.
   *
   * On real WebGL engines each nozzle is a lazily-built `ParticleSystem`
   * re-aimed per trigger; under NullEngine a fallback node parks at the
   * port coordinates and count/position are recorded deterministically so
   * headless smoke harnesses exercise the full path. Returns the cumulative
   * number of backpack vent triggers (twin plumes each) since init.
   */
  triggerBackpackRcsVent(): number {
    if (this.disposed) return this.rcsBackpackVentCount;
    const scene = this.scene;
    if (scene === null || scene.isDisposed) return this.rcsBackpackVentCount;
    const p = { x: this.last.x, y: this.last.y, z: this.last.z };
    const h = this.last.heading ?? 0;
    const port = {
      x: p.x - RCS_BACKPACK_AFT_OFFSET_M * Math.cos(h),
      y: p.y - RCS_BACKPACK_AFT_OFFSET_M * Math.sin(h),
      z: p.z + RCS_BACKPACK_PORT_RISE_M,
    };
    this.lastRcsBackpackVentPos = { ...p, ...port };
    if (scene.getEngine().name === 'NullEngine') {
      if (this.rcsBackpackFallback === undefined) {
        this.rcsBackpackFallback = new TransformNode('eva-rcs-backpack-fallback', scene);
      }
      const fb = worldToBabylon(port);
      this.rcsBackpackFallback.position.set(fb.x, fb.y, fb.z);
      this.rcsBackpackVentCount += 1;
      return this.rcsBackpackVentCount;
    }
    // Aft/up unit vector: physics aft is (−cos h, −sin h, 0), up is +z,
    // tilted RCS_BACKPACK_TILT_RAD above horizontal; the (x, z↑, −y) map
    // turns it into the Babylon vector (−cos h·k, +sin θ·v, sin h·k).
    const v = RCS_BACKPACK_SPEED_MPS;
    const k = Math.cos(RCS_BACKPACK_TILT_RAD) * v;
    const dirX = -Math.cos(h) * k;
    const dirY = Math.sin(RCS_BACKPACK_TILT_RAD) * v;
    const dirZ = Math.sin(h) * k;
    // Fixed 15 % spread (deterministic — no Math.random in the vent path).
    const jx = Math.abs(dirX) * 0.15 + 0.05;
    const jy = Math.abs(dirY) * 0.15 + 0.05;
    const jz = Math.abs(dirZ) * 0.15 + 0.05;
    if (this.rcsBackpackNozzles.length === 0) {
      for (let i = 0; i < RCS_BACKPACK_NOZZLE_COUNT; i++) {
        const ps = new ParticleSystem(
          `${this.prefix}-rcs-backpack-${i}`,
          RCS_BACKPACK_PARTICLE_COUNT,
          scene,
        );
        ps.minLifeTime = RCS_BACKPACK_LIFETIME_S * 0.72;
        ps.maxLifeTime = RCS_BACKPACK_LIFETIME_S * 1.18;
        ps.minSize = 0.04;
        ps.maxSize = 0.13;
        ps.emitRate = 160;
        ps.minEmitPower = 1;
        ps.maxEmitPower = 1;
        // Pressurised gas: gravity is negligible over the burst window.
        ps.gravity = new Vector3(0, 0, 0);
        ps.color1 = new Color4(
          PNEUMATIC_VENT_COLOR[0],
          PNEUMATIC_VENT_COLOR[1],
          PNEUMATIC_VENT_COLOR[2],
          PNEUMATIC_VENT_COLOR[3],
        );
        ps.color2 = new Color4(PNEUMATIC_VENT_COLOR[0], PNEUMATIC_VENT_COLOR[1], PNEUMATIC_VENT_COLOR[2], 0.25);
        ps.colorDead = new Color4(0, 0, 0, 0);
        ps.blendMode = ParticleSystem.BLENDMODE_ADD;
        this.rcsBackpackNozzles.push(ps);
      }
    }
    // Twin ports on the tank axis: lateral unit (−sin h, cos h), ± offsets.
    for (let i = 0; i < this.rcsBackpackNozzles.length; i++) {
      const ps = this.rcsBackpackNozzles[i]!;
      const side = i === 0 ? -1 : 1;
      const nozzle = worldToBabylon({
        x: p.x + side * RCS_BACKPACK_LATERAL_OFFSET_M * -Math.sin(h) - RCS_BACKPACK_AFT_OFFSET_M * Math.cos(h),
        y: p.y + side * RCS_BACKPACK_LATERAL_OFFSET_M * Math.cos(h) - RCS_BACKPACK_AFT_OFFSET_M * Math.sin(h),
        z: p.z + RCS_BACKPACK_PORT_RISE_M,
      });
      (ps.emitter as Vector3).set(nozzle.x, nozzle.y, nozzle.z);
      ps.direction1 = new Vector3(dirX - jx, dirY - jy, dirZ - jz);
      ps.direction2 = new Vector3(dirX + jx, dirY + jy, dirZ + jz);
      try {
        ps.start();
      } catch {
        /* NullEngine / disposed scene — never propagate a GPU failure. */
      }
    }
    this.rcsBackpackVentCount += 1;
    return this.rcsBackpackVentCount;
  }

  /** Cumulative PLSS backpack RCS vent triggers (twin plumes each) since init. */
  getBackpackRcsVentCount(): number {
    return this.rcsBackpackVentCount;
  }

  /**
   * Spec 32 §2.3.3: physics-frame coordinates of the most recent backpack
   * RCS vent port (null before the first trigger).
   */
  getLastBackpackRcsVentPos(): { x: number; y: number; z: number } | null {
    return this.lastRcsBackpackVentPos === null
      ? null
      : { ...this.lastRcsBackpackVentPos };
  }

  // -- internals --------------------------------------------------------------

  /**
   * Procedural Stormtrooper composite armor (Spec 30 §2.1): muscular gasket
   * core under a flared pectoral carapace with sternum relief and chiseled
   * facets, 4-tier abdominal rib cuirass, tactical belt + buckle + codpiece +
   * twin flank canisters, contour PLSS pack with twin cryo-cylinders, cowl
   * and downward vector nozzles, raked-brow helmet with chin aerators and
   * vocoder grille over the panoramic gold visor, flared pauldrons on a
   * 0.52 m shoulder stance, bicep cuffs / vambraces / magnetic gauntlets /
   * gloves, thigh cuirasses with knee cops and strike plates, greaves and
   * heavy treaded magnetic boots with widened soles and aft heel spurs —
   * bound to the two-tone armor-white / undersuit-gasket / trim-hardware /
   * visor-gold PBR palette.
   */
  private buildAvatar(scene: Scene): void {
    const p = this.prefix;
    const g = GEO;

    // -- Spec 30 §2.1.4 two-tone high-contrast PBR material system -----------
    const armor = new PBRMaterial(`${p}-armor-white`, scene);
    // High-gloss composite ceramic armor plating.
    armor.albedoColor = new Color3(0.95, 0.95, 0.96);
    armor.metallic = 0.08;
    armor.roughness = 0.22;
    armor.environmentIntensity = 0.05; // vacuum: almost nothing to reflect

    const gasket = new PBRMaterial(`${p}-undersuit-gasket`, scene);
    // Matte charcoal ribbed flexible joint seal.
    gasket.albedoColor = new Color3(0.12, 0.12, 0.14);
    gasket.metallic = 0.02;
    gasket.roughness = 0.85;
    gasket.environmentIntensity = 0.05;

    const hardware = new PBRMaterial(`${p}-trim-hardware`, scene);
    // Dark titanium latches, aerators and belt hardware.
    hardware.albedoColor = new Color3(0.22, 0.23, 0.25);
    hardware.metallic = 0.8;
    hardware.roughness = 0.35;
    hardware.environmentIntensity = 0.05;

    const gold = new PBRMaterial(`${p}-visor-gold`, scene);
    // Apollo EVA gold-sputtered sun visor: high-reflectivity mirror metal
    // with a subtle amber interior glow (TASK-PLAY-060 / Spec 30 §2.1.4).
    gold.albedoColor = new Color3(0.96, 0.8, 0.28);
    gold.metallic = 0.98;
    gold.roughness = 0.06;
    gold.emissiveColor = new Color3(0.12, 0.08, 0.02);
    gold.environmentIntensity = 0.05;

    this.materials = [armor, gasket, hardware, gold];
    this.armorMat = armor;
    this.trimMat = hardware;
    this.visorMat = gold;
    this.root = new TransformNode(`${p}-avatar`, scene);
    const upperBody = new TransformNode(`${p}-upper-body`, scene);
    upperBody.parent = this.root;
    this.upperBody = upperBody;
    // Spec 31 §2.5 neck pivot: identity at rest, so parenting the helmet
    // group here instead of straight onto the upper body changes no world
    // transform until the stride law pitches the visor to the horizon.
    const head = new TransformNode(`${p}-head`, scene);
    head.parent = upperBody;
    this.head = head;

    const meshes: Mesh[] = [];
    const add = (
      mesh: Mesh,
      mat: PBRMaterial,
      parent: TransformNode,
      x: number,
      y: number,
      z: number,
    ): Mesh => {
      mesh.material = mat;
      mesh.position.set(x, y, z);
      mesh.parent = parent;
      mesh.isPickable = true;
      mesh.receiveShadows = false;
      meshes.push(mesh);
      return mesh;
    };

    // -- torso core: muscular gasket body under the composite carapace ------
    const torso = add(
      MeshBuilder.CreateCapsule(
        `${p}-torso`,
        { radius: g.torso.radius, height: g.torso.height },
        scene,
      ),
      gasket,
      this.root,
      0,
      g.torso.y,
      0,
    );

    // Flared pectoral chestplate carapace (0.38 × 0.32 × 0.16, Spec 30 §2.1.1).
    add(
      MeshBuilder.CreateBox(
        `${p}-chest-carapace`,
        { width: g.pectoralPlate.width, height: g.pectoralPlate.height, depth: g.pectoralPlate.depth },
        scene,
      ),
      armor,
      upperBody,
      0,
      g.pectoralPlate.y,
      g.pectoralPlate.z,
    );
    // Chiseled pectoral facets — angled slivers over each breast plate.
    for (const side of ['l', 'r'] as const) {
      const sign = side === 'l' ? -1 : 1;
      const facet = add(
        MeshBuilder.CreateBox(
          `${p}-chest-facet-${side}`,
          { width: g.pectoralFacet.width, height: g.pectoralFacet.height, depth: g.pectoralFacet.depth },
          scene,
        ),
        armor,
        upperBody,
        sign * g.pectoralFacet.dx,
        g.pectoralFacet.y,
        g.pectoralFacet.z,
      );
      facet.rotation.x = -0.16; // chiseled outward bevel
      facet.rotation.z = sign * -0.14;
    }
    // Central trapezoidal sternum relief — square-frustum ridge tapering
    // upward, diamond-cut along the facing axis (Spec 30 §2.1.1).
    const sternum = add(
      MeshBuilder.CreateCylinder(
        `${p}-sternum-plate`,
        {
          diameterTop: g.sternumPlate.diameterTop,
          diameterBottom: g.sternumPlate.diameterBottom,
          height: g.sternumPlate.height,
          tessellation: 4,
        },
        scene,
      ),
      armor,
      upperBody,
      0,
      g.sternumPlate.y,
      g.sternumPlate.z,
    );
    sternum.scaling.z = g.sternumPlate.depthScale;

    // 4-tier segmented abdominal rib gasket cuirass, tapering 0.32 → 0.28
    // toward the waist for the athletic V-taper (Spec 30 §2.1.1).
    const ribs = g.abdominalRibs;
    const tierH = ribs.height / ribs.tiers - 0.01; // 0.01 m segmented gap
    for (let i = 0; i < ribs.tiers; i++) {
      const w = ribs.width - (ribs.width - ribs.waistWidth) * (i / (ribs.tiers - 1));
      add(
        MeshBuilder.CreateBox(
          `${p}-abdomen-rib-${i + 1}`,
          { width: w, height: tierH, depth: ribs.depth },
          scene,
        ),
        gasket,
        upperBody,
        0,
        ribs.y + ribs.height / 2 - ribs.height * ((i + 0.5) / ribs.tiers),
        ribs.z,
      );
    }

    // -- tactical utility belt, buckle, codpiece, flank canisters ----------
    add(
      MeshBuilder.CreateBox(
        `${p}-utility-belt`,
        { width: g.utilityBelt.width, height: g.utilityBelt.height, depth: g.utilityBelt.depth },
        scene,
      ),
      armor,
      this.root,
      0,
      g.utilityBelt.y,
      0,
    );
    add(
      MeshBuilder.CreateBox(
        `${p}-belt-buckle`,
        { width: g.beltBuckle.width, height: g.beltBuckle.height, depth: g.beltBuckle.depth },
        scene,
      ),
      hardware,
      this.root,
      0,
      g.beltBuckle.y,
      g.beltBuckle.z,
    );
    add(
      MeshBuilder.CreateBox(
        `${p}-codpiece`,
        { width: g.codpiece.width, height: g.codpiece.height, depth: g.codpiece.depth },
        scene,
      ),
      armor,
      this.root,
      0,
      g.codpiece.y,
      g.codpiece.z,
    );
    // Twin flank utility canisters — emergency O2 reserves (r 0.045, h 0.14).
    for (const side of ['l', 'r'] as const) {
      const sign = side === 'l' ? -1 : 1;
      add(
        MeshBuilder.CreateCylinder(
          `${p}-belt-canister-${side}`,
          { diameter: g.beltCanister.radius * 2, height: g.beltCanister.height, tessellation: 12 },
          scene,
        ),
        hardware,
        this.root,
        sign * g.beltCanister.dx,
        g.beltCanister.y,
        0,
      );
    }

    // -- helmet: raked brow dome, chin aerators, vocoder, gold visor --------
    // (all six helmet-group parts ride the Spec 31 `eva-head` neck pivot)
    add(
      MeshBuilder.CreateSphere(
        `${p}-helmet`,
        { diameter: g.helmet.diameter, segments: 20 },
        scene,
      ),
      armor,
      head,
      0,
      g.helmet.y,
      0,
    );
    // Extended downward-slanted brow rim, 5° forward rake (Spec 30 §2.1.3).
    const brow = add(
      MeshBuilder.CreateTorus(
        `${p}-helmet-brow`,
        { diameter: g.browRim.diameter, thickness: g.browRim.tube, tessellation: 24 },
        scene,
      ),
      armor,
      head,
      0,
      g.browRim.y,
      g.browRim.z,
    );
    brow.rotation.x = (g.helmet.browRakeDeg * Math.PI) / 180;
    // Twin cylindrical respirator aerator pods at the lower chin flanks.
    for (const side of ['l', 'r'] as const) {
      const sign = side === 'l' ? -1 : 1;
      const aerator = add(
        MeshBuilder.CreateCylinder(
          `${p}-helmet-aerator-${side}`,
          { diameter: g.chinAerator.radius * 2, height: g.chinAerator.length, tessellation: 14 },
          scene,
        ),
        hardware,
        head,
        sign * g.chinAerator.dx,
        g.chinAerator.y,
        g.chinAerator.z,
      );
      aerator.rotation.x = Math.PI / 2; // nozzle axis along the facing axis
    }
    // Central dark vocoder speaker grille between the aerators.
    add(
      MeshBuilder.CreateBox(
        `${p}-helmet-vocoder`,
        { width: g.vocoder.width, height: g.vocoder.height, depth: g.vocoder.depth },
        scene,
      ),
      hardware,
      head,
      0,
      g.vocoder.y,
      g.vocoder.z,
    );
    // Panoramic gold-sputtered visor aperture w 0.34 / h 0.22, recessed
    // beneath the armored brow.
    const visor = add(
      MeshBuilder.CreateSphere(
        `${p}-visor`,
        { diameter: g.visor.diameter, segments: 20 },
        scene,
      ),
      gold,
      head,
      0,
      g.visor.y,
      g.visor.z,
    );
    visor.scaling.set(g.visor.sx, g.visor.sy, g.visor.sz);
    this.visor = visor;

    // -- PLSS: contour pack into the back yoke, twin cryo-cylinders ---------
    add(
      MeshBuilder.CreateBox(
        `${p}-plss-pack`,
        { width: g.plss.pack.width, height: g.plss.pack.height, depth: g.plss.pack.depth },
        scene,
      ),
      armor,
      upperBody,
      0,
      g.plss.pack.y,
      g.plss.pack.z,
    );
    const tank = g.plss.tank;
    add(
      MeshBuilder.CreateCylinder(
        `${p}-plss-tank-l`,
        { diameter: tank.radius * 2, height: tank.height, tessellation: 16 },
        scene,
      ),
      hardware,
      upperBody,
      -tank.dx,
      tank.y,
      tank.z,
    );
    add(
      MeshBuilder.CreateCylinder(
        `${p}-plss-tank-r`,
        { diameter: tank.radius * 2, height: tank.height, tessellation: 16 },
        scene,
      ),
      hardware,
      upperBody,
      tank.dx,
      tank.y,
      tank.z,
    );
    add(
      MeshBuilder.CreateBox(
        `${p}-plss-radiator-cowl`,
        { width: g.plss.cowl.width, height: g.plss.cowl.height, depth: g.plss.cowl.depth },
        scene,
      ),
      hardware,
      upperBody,
      0,
      g.plss.cowl.y,
      g.plss.cowl.z,
    );
    const noz = g.plss.nozzle;
    const nozzleL = add(
      MeshBuilder.CreateCylinder(
        `${p}-plss-nozzle-l`,
        { diameter: noz.diameter, height: noz.length, tessellation: 12 },
        scene,
      ),
      hardware,
      upperBody,
      -noz.dx,
      noz.y,
      noz.z,
    );
    nozzleL.rotation.x = noz.tilt; // canted down-and-aft
    const nozzleR = add(
      MeshBuilder.CreateCylinder(
        `${p}-plss-nozzle-r`,
        { diameter: noz.diameter, height: noz.length, tessellation: 12 },
        scene,
      ),
      hardware,
      upperBody,
      noz.dx,
      noz.y,
      noz.z,
    );
    nozzleR.rotation.x = noz.tilt;

    // -- arms: pauldron → bicep → elbow → vambrace + gauntlet cuff + glove --
    const buildArm = (side: 'l' | 'r'): {
      shoulder: TransformNode;
      elbow: TransformNode;
    } => {
      const sign = side === 'l' ? -1 : 1;
      const shoulder = new TransformNode(`${p}-shoulder-${side}`, scene);
      shoulder.parent = upperBody;
      shoulder.position.set(sign * g.arm.shoulderDx, g.arm.shoulderY, 0);
      // Curved shoulder bell (pauldron), flared 15° outward off the pivot.
      const pauldronFlare = (g.arm.pauldron.flareDeg * Math.PI) / 180;
      const pauldron = add(
        MeshBuilder.CreateCylinder(
          `${p}-pauldron-${side}`,
          {
            diameterTop: (g.arm.pauldron.radius - Math.tan(pauldronFlare) * g.arm.pauldron.height) * 2,
            diameterBottom: g.arm.pauldron.radius * 2,
            height: g.arm.pauldron.height,
            tessellation: 20,
          },
          scene,
        ),
        armor,
        shoulder,
        0,
        -0.015,
        0,
      );
      pauldron.rotation.z = -sign * pauldronFlare; // bell opens down-and-out
      add(
        MeshBuilder.CreateCapsule(
          `${p}-arm-upper-${side}`,
          { radius: g.arm.upperRadius, height: g.arm.upperHeight },
          scene,
        ),
        gasket,
        shoulder,
        0,
        -g.arm.upperHeight / 2,
        0,
      );
      // Armored bicep cuff cuff (r 0.08).
      add(
        MeshBuilder.CreateCylinder(
          `${p}-arm-bicep-${side}`,
          { diameter: g.arm.bicepRadius * 2, height: g.arm.bicepHeight, tessellation: 16 },
          scene,
        ),
        armor,
        shoulder,
        0,
        -0.10,
        0,
      );
      const elbow = new TransformNode(`${p}-elbow-${side}`, scene);
      elbow.parent = shoulder;
      elbow.position.set(0, -g.arm.upperHeight, 0);
      elbow.rotation.x = ELBOW_REST_RAD; // relaxed hang, never locked straight
      add(
        MeshBuilder.CreateCapsule(
          `${p}-arm-forearm-${side}`,
          { radius: g.arm.forearmRadius, height: g.arm.forearmHeight },
          scene,
        ),
        gasket,
        elbow,
        0,
        -g.arm.forearmHeight / 2,
        0,
      );
      // Contoured forearm vambrace (r 0.075).
      add(
        MeshBuilder.CreateCylinder(
          `${p}-arm-vambrace-${side}`,
          { diameter: g.arm.vambraceRadius * 2, height: g.arm.vambraceHeight, tessellation: 16 },
          scene,
        ),
        armor,
        elbow,
        0,
        -0.18,
        0.004,
      );
      // Heavy magnetic gauntlet cuff (d 0.14).
      add(
        MeshBuilder.CreateCylinder(
          `${p}-arm-cuff-${side}`,
          { diameter: g.arm.cuffDiameter, height: g.arm.cuffHeight, tessellation: 16 },
          scene,
        ),
        hardware,
        elbow,
        0,
        -(g.arm.forearmHeight - 0.02),
        0,
      );
      // Articulated glove mesh below the gauntlet cuff.
      add(
        MeshBuilder.CreateBox(
          `${p}-arm-glove-${side}`,
          { width: g.arm.glove.width, height: g.arm.glove.height, depth: g.arm.glove.depth },
          scene,
        ),
        armor,
        elbow,
        0,
        -(g.arm.forearmHeight + g.arm.glove.height / 2 - 0.06),
        0.01,
      );
      return { shoulder, elbow };
    };
    const armL = buildArm('l');
    const armR = buildArm('r');
    this.shoulderL = armL.shoulder;
    this.elbowL = armL.elbow;
    this.shoulderR = armR.shoulder;
    this.elbowR = armR.elbow;

    // -- legs: hip → thigh cuirass + knee cop/strike → knee → greave + boot -
    const buildLeg = (side: 'l' | 'r'): {
      hip: TransformNode;
      knee: TransformNode;
    } => {
      const sign = side === 'l' ? -1 : 1;
      const hip = new TransformNode(`${p}-hip-${side}`, scene);
      hip.parent = this.root;
      hip.position.set(sign * g.leg.hipDx, g.leg.hipY, 0);
      // Flared thigh cuirass sleeve (r 0.115, h 0.34) over the upper leg.
      add(
        MeshBuilder.CreateCylinder(
          `${p}-leg-thigh-${side}`,
          {
            diameterTop: g.leg.thighTopRadius * 2,
            diameterBottom: g.leg.thighRadius * 2,
            height: g.leg.thighHeight,
            tessellation: 18,
          },
          scene,
        ),
        armor,
        hip,
        0,
        -g.leg.thighHeight / 2,
        0,
      );
      // Prominent angular knee cop with forward strike plate (Spec 30 §2.1.2).
      add(
        MeshBuilder.CreateBox(
          `${p}-leg-kneecop-${side}`,
          { width: g.leg.kneeCop.width, height: g.leg.kneeCop.height, depth: g.leg.kneeCop.depth },
          scene,
        ),
        armor,
        hip,
        0,
        -g.leg.thighHeight + g.leg.kneeCop.y,
        g.leg.kneeCop.z,
      );
      add(
        MeshBuilder.CreateBox(
          `${p}-leg-strikeplate-${side}`,
          { width: g.leg.strikePlate.width, height: g.leg.strikePlate.height, depth: g.leg.strikePlate.depth },
          scene,
        ),
        hardware,
        hip,
        0,
        -g.leg.thighHeight + g.leg.strikePlate.y,
        g.leg.strikePlate.z,
      );
      const knee = new TransformNode(`${p}-kneejoint-${side}`, scene);
      knee.parent = hip;
      knee.position.set(0, -g.leg.thighHeight, 0);
      add(
        MeshBuilder.CreateCapsule(
          `${p}-leg-calf-${side}`,
          { radius: g.leg.calfRadius, height: g.leg.calfHeight },
          scene,
        ),
        gasket,
        knee,
        0,
        -g.leg.calfHeight / 2,
        0,
      );
      // Sculpted shin greave (r 0.10, h 0.26).
      add(
        MeshBuilder.CreateCylinder(
          `${p}-leg-greave-${side}`,
          {
            diameterTop: g.leg.greaveTopRadius * 2,
            diameterBottom: g.leg.greaveRadius * 2,
            height: g.leg.greaveHeight,
            tessellation: 18,
          },
          scene,
        ),
        armor,
        knee,
        0,
        -g.leg.greaveHeight / 2 + 0.005,
        0.008,
      );
      // Chunky treaded magnetic boot (0.14 × 0.11 × 0.26), toe forward.
      add(
        MeshBuilder.CreateBox(
          `${p}-leg-boot-${side}`,
          { width: g.leg.boot.width, height: g.leg.boot.height, depth: g.leg.boot.depth },
          scene,
        ),
        armor,
        knee,
        0,
        g.leg.boot.y,
        g.leg.boot.z,
      );
      // Widened ground-contact sole.
      add(
        MeshBuilder.CreateBox(
          `${p}-leg-sole-${side}`,
          { width: g.leg.sole.width, height: g.leg.sole.height, depth: g.leg.sole.depth },
          scene,
        ),
        hardware,
        knee,
        0,
        g.leg.sole.y,
        g.leg.sole.z,
      );
      // Aft heel spur.
      add(
        MeshBuilder.CreateBox(
          `${p}-leg-spur-${side}`,
          { width: g.leg.spur.width, height: g.leg.spur.height, depth: g.leg.spur.depth },
          scene,
        ),
        hardware,
        knee,
        0,
        g.leg.spur.y,
        g.leg.spur.z,
      );
      return { hip, knee };
    };
    const legL = buildLeg('l');
    const legR = buildLeg('r');
    this.hipL = legL.hip;
    this.kneeL = legL.knee;
    this.hipR = legR.hip;
    this.kneeR = legR.knee;

    this.torso = torso;
    this.parts = meshes;

    // Headlamp: parented for bookkeeping, but its world position and
    // direction are also written every frame in applyLamp(), so the beam is
    // truthful even under NullEngine (no render loop propagating parents).
    const lamp = new SpotLight(
      `${p}-headlamp`,
      new Vector3(0, DEFAULT_HEAD_HEIGHT, 0),
      new Vector3(0, 0, 1),
      (HEADLIGHT_ANGLE_DEG * Math.PI) / 180,
      2,
      scene,
    );
    lamp.range = HEADLIGHT_RANGE_M;
    lamp.diffuse = new Color3(1, 0.97, 0.9);
    lamp.parent = this.root;
    this.lamp = lamp;
  }

  /**
   * Spec 30 §2.2.3: physics-frame world coordinates of a boot sole at rest
   * on the regolith datum under the current suit — the suit centre offset by
   * ±d_hip along the perpendicular to heading (left leg on the −side, right
   * on the +side of travel; heading 0 = +x so the lateral unit vector is
   * (−sin h, cos h)). Footfall dust bursts fired from these exact points
   * trace the alternating left/right regolith trail down the surface.
   */
  private bootSoleWorldPos(
    state: SuitState,
    leg: HurryStrideLeg,
  ): { x: number; y: number; z: number } {
    const sign = leg === 'left' ? -1 : 1;
    const h = state.heading ?? 0;
    return {
      x: state.x - sign * BOOT_DUST_HIP_OFFSET_M * Math.sin(h),
      y: state.y + sign * BOOT_DUST_HIP_OFFSET_M * Math.cos(h),
      z: state.z,
    };
  }

  /** Copy physics state onto the avatar transform + headlamp. */
  private syncTransform(state: SuitState): void {
    const root = this.root;
    if (root === null || this.scene === null || this.scene.isDisposed) return;

    // Physics frame (x, y lateral, z up) → Babylon (x, z up, -y) via the
    // shared converter; the mesh root sits at boot soles, physics centre at
    // hip height, so drop the root by nothing extra — centre rides at GEO.
    const b = worldToBabylon(state);
    root.position.set(b.x, b.y, b.z);

    // Heading is an x-y-plane yaw (0 = +x). A suit facing physics-forward
    // has Babylon azimuth PI/2 + heading (same mapping CameraRig uses). The
    // look pitch leans the torso a fraction inside that yawed frame.
    root.rotation.set(PITCH_LEAN_SCALE * state.pitch, Math.PI / 2 + state.heading, 0);

    this.applyWalkCycle(state);
    this.applyLamp(state);

    // Force a matrix rebuild so headless consumers read a truthful
    // globalPosition without an intervening render().
    root.computeWorldMatrix(true);
  }

  /**
   * Spec 32 §2.2 interface hook for ClientApp / TraversalPhysics: hold the
   * crouch/roll input while airborne to tuck and somersault through a full
   * 360° forward flip over the bounding arc's normalized phase
   * u ∈ [0.10, 0.90]. The envelope only drives frames that are actually
   * airborne in the bounding gait — on the ground the pose falls back to the
   * brace/stride cycle, and physics may mirror the request straight onto
   * `SuitState.acrobaticRoll` instead of calling this method.
   */
  setAcrobaticRoll(active: boolean): void {
    this.acrobaticRoll = active;
  }

  /**
   * True while the acrobatic tuck/flip envelope is driving the current
   * frame (airborne with the roll requested, either latch path).
   */
  isAcrobaticRollActive(): boolean {
    return this.acrobaticActive;
  }

  /**
   * Procedural walking articulation (TASK-PLAY-060; Spec 28 §2.2/§2.3):
   * counter-phase hip swing with knee flex on the recovery half-cycle, arms
   * swinging in natural opposition to the legs (elbows tracking the forward
   * sweep), and a torso/upper-body counter-bob at twice the leg frequency.
   * While the physics gait is `bounding`, the pose instead rides the Spec 30
   * §2.2.3 unilateral Steelpush stride law on the Spec 31 §2 normalized
   * flight phase ({@link hurryStridePose}): a three-phase Olympic
   * triple-jump hitch-kick (takeoff drive → mid-air stutter cycling →
   * pre-landing claw) with a speed-scaled 7°→14° sprint rake, thoracic
   * counter-yaw, roll sway, an active anti-phase arm pump and a horizon-
   * locked visor on the `eva-head` neck pivot. Each touchdown kicks a
   * regolith boot-dust puff from the exact planting-sole coordinates and
   * arms the −0.06 m landing crouch.
   * Visual only — physics stays in `LunarEvaSuit`. Stopped the pose snaps
   * back to neutral standing.
   */
  private applyWalkCycle(state: SuitState): void {
    const torso = this.torso;
    const upper = this.upperBody;
    const hipL = this.hipL;
    const hipR = this.hipR;
    if (torso === null || upper === null || hipL === null || hipR === null) return;
    const kneeL = this.kneeL;
    const kneeR = this.kneeR;
    const shoulderL = this.shoulderL;
    const shoulderR = this.shoulderR;
    const elbowL = this.elbowL;
    const elbowR = this.elbowR;

    // Landing-crouch envelope (compress→release), advanced once per frame.
    const crouch = this.advanceBoundCrouch();
    const gait = state.gaitMode ?? 'walk';
    // Stride torso lean/roll/yaw are bounding-only — every other branch below
    // owns a level torso, so park them (and the Spec 31 visor pitch) before
    // dispatching on the gait band.
    upper.rotation.x = 0;
    upper.rotation.y = 0;
    upper.rotation.z = 0;
    if (this.head !== null) this.head.rotation.x = 0;
    // The acrobatic envelope is bounding-airborne-only; clear it before the
    // gait dispatch and let the bounding branch re-arm it (Spec 32 §2.2).
    this.acrobaticActive = false;

    // Spec 29 Phase 4: the rung rail owns the frame while the boots are
    // clamped — alternating arm/leg stroke clocked by climbProgressM, or a
    // frozen mechanical-hold grip when vz = 0. The stride clock parks.
    if (state.locomotionMode === 'CLIMBING') {
      this.walkCycleTime = 0;
      this.boundingFlight = false;
      const pose = climbGripPose(state.climbProgressM ?? 0, state.vz);
      hipL.rotation.x = pose.hipLx;
      hipR.rotation.x = pose.hipRx;
      if (kneeL !== null) kneeL.rotation.x = pose.kneeLx;
      if (kneeR !== null) kneeR.rotation.x = pose.kneeRx;
      if (shoulderL !== null) {
        shoulderL.rotation.x = pose.shoulderLx;
        shoulderL.rotation.z = 0;
      }
      if (shoulderR !== null) {
        shoulderR.rotation.x = pose.shoulderRx;
        shoulderR.rotation.z = 0;
      }
      if (elbowL !== null) elbowL.rotation.x = pose.elbowLx;
      if (elbowR !== null) elbowR.rotation.x = pose.elbowRx;
      // Torso rides level on the rail — no stride bob while hanging.
      torso.position.y = GEO.torso.y;
      upper.position.y = 0;
      return;
    }

    if (gait === 'bounding') {
      // Spec 30 §2.2.3 unilateral Steelpush articulation — the stride clock
      // parks while the alternating arc owns the frame. `hurryStrideLeg` is
      // the leg that RECEIVES the next touchdown: on the flight arc it is
      // the leading leg (hip lifted, knee deeply flexed) while the opposite
      // pushing leg trails aft in toe-off follow-through; on the grounded
      // brace frame it is the planted stance leg loading the spring.
      this.walkCycleTime = 0;
      const strideLeg = state.hurryStrideLeg ?? 'left';
      const airborne = !state.isGrounded;
      if (airborne) {
        if (!this.boundingFlight) {
          // Spec 31 §2.3.1 rising edge of flight — Steelpush push-off launch:
          // fire the twin aft-heel vapor plumes from the PUSHING boot, i.e.
          // the leg OPPOSITE the next touchdown (stride) leg, at its sole.
          const pushLeg: HurryStrideLeg = strideLeg === 'left' ? 'right' : 'left';
          this.triggerPneumaticVent(this.bootSoleWorldPos(state, pushLeg));
        }
        this.boundingFlight = true;
      } else if (this.boundingFlight) {
        // Touchdown edge: kick regolith dust at the EXACT world coordinates
        // of the planting boot sole, and arm the compression crouch.
        this.boundingFlight = false;
        this.boundCrouchClock = BOUND_CROUCH_DURATION_S / 2;
        this.triggerBootDustPuff(this.bootSoleWorldPos(state, strideLeg));
      }
      // Spec 31 §2: airborne frames ride the live normalized flight phase and
      // horizontal speed so the triple-jump cycling and hustle scale with the
      // arc; grounded frames ignore both and return the brace pose. Spec 32
      // §2.2 / Spec 35: a tuck/roll held aloft (ClientApp latch or physics-
      // mirrored `acrobaticRoll`) overlays the fluid leg-tuck envelope on
      // top of the same phase clock — no root somersault (flipPitchRad ≡ 0).
      const acrobatic = airborne && (this.acrobaticRoll
        || (state as SuitState & { acrobaticRoll?: boolean }).acrobaticRoll === true);
      this.acrobaticActive = acrobatic;
      const pose = hurryStridePose(
        strideLeg,
        airborne,
        state.hurryAirPhase ?? 0,
        Math.hypot(state.vx, state.vy),
        acrobatic,
      );
      hipL.rotation.x = pose.hipLx;
      hipR.rotation.x = pose.hipRx;
      if (kneeL !== null) kneeL.rotation.x = pose.kneeLx;
      if (kneeR !== null) kneeR.rotation.x = pose.kneeRx;
      // Arms in athletic sprint opposition, held in the sagittal plane
      // (rotation.z parked — the Spec 28 balance spread is retired).
      if (shoulderL !== null) {
        shoulderL.rotation.x = pose.shoulderLx;
        shoulderL.rotation.z = 0;
      }
      if (shoulderR !== null) {
        shoulderR.rotation.x = pose.shoulderRx;
        shoulderR.rotation.z = 0;
      }
      if (elbowL !== null) elbowL.rotation.x = pose.elbowLx;
      if (elbowR !== null) elbowR.rotation.x = pose.elbowRx;
      // Torso dynamics (Spec 30 §2.2.3 + Spec 31 §2.5): 7°→14° sprint rake
      // with a spinal breathing pulse, ±4° thoracic counter-yaw against the
      // pelvis, 1.5° roll sway toward the stance hip; the visor holds the
      // horizon at −0.65 × pitch on the `eva-head` neck pivot. The upper body
      // dips through the brace ramp (physics-reported compression) and the
      // landing crouch envelope.
      upper.rotation.x = pose.torsoPitchRad;
      upper.rotation.y = pose.torsoYawRad;
      upper.rotation.z = pose.torsoRollRad;
      if (this.head !== null) this.head.rotation.x = pose.headPitchRad;
      // Spec 35 §2.2: the root-mesh flip is rectified away — pose.flipPitchRad
      // is strictly 0, so the root keeps only the look-pitch lean
      // syncTransform just wrote (it rewrites root.rotation every frame, so
      // the pose self-clears). The tuck lives entirely in the limb channels.
      const root = this.root;
      if (root !== null) {
        root.rotation.x = PITCH_LEAN_SCALE * (state.pitch ?? 0) + pose.flipPitchRad;
      }
      const dip = crouch - (airborne ? 0 : (state.hurryBraceCompression ?? 0));
      torso.position.y = GEO.torso.y + dip;
      upper.position.y = dip;
      return;
    }

    this.boundingFlight = false;
    const speed = Math.hypot(state.vx, state.vy);
    if (speed > WALK_MIN_SPEED && state.isGrounded) {
      // Sprint cadence above SPRINT_MIN_SPEED, brisk lunar walk below.
      const rate = speed > SPRINT_MIN_SPEED ? SPRINT_CYCLE_RATE : WALK_CYCLE_RATE;
      this.walkCycleTime += rate * WALK_CYCLE_FRAME_S;
      const swing = Math.sin(this.walkCycleTime) * LEG_SWING_RAD;
      // Positive rotation.x drives a limb aft: hips counter-swing in phase.
      hipL.rotation.x = swing;
      hipR.rotation.x = -swing;
      // Knees flex on the recovery (forward-thigh) half-cycle only — a leg
      // thrusting aft stays straight for toe-off.
      if (kneeL !== null) kneeL.rotation.x = Math.max(0, -swing) * KNEE_FLEX_WALK;
      if (kneeR !== null) kneeR.rotation.x = Math.max(0, swing) * KNEE_FLEX_WALK;
      // Arms swing in natural opposition to the legs on the same clock.
      const armSwing = swing * ARM_SWING_SCALE;
      if (shoulderL !== null) {
        shoulderL.rotation.x = -armSwing;
        shoulderL.rotation.z = 0;
      }
      if (shoulderR !== null) {
        shoulderR.rotation.x = armSwing;
        shoulderR.rotation.z = 0;
      }
      // Elbows add a touch of forward flex as their arm comes forward
      // (Spec 32 §2.1: negative increments deepen the forward bend).
      if (elbowL !== null) elbowL.rotation.x = ELBOW_REST_RAD - Math.max(0, armSwing) * 0.3;
      if (elbowR !== null) elbowR.rotation.x = ELBOW_REST_RAD - Math.max(0, -armSwing) * 0.3;
      // Torso + upper-body counter-bob at twice the leg frequency (heel-strike).
      const bob = Math.abs(Math.sin(this.walkCycleTime * 2)) * TORSO_BOB_M;
      torso.position.y = GEO.torso.y + bob + crouch;
      upper.position.y = bob + crouch;
    } else {
      // Stopped or airborne: neutral standing pose, clock parked for next start.
      this.walkCycleTime = 0;
      hipL.rotation.x = 0;
      hipR.rotation.x = 0;
      if (kneeL !== null) kneeL.rotation.x = 0;
      if (kneeR !== null) kneeR.rotation.x = 0;
      if (shoulderL !== null) {
        shoulderL.rotation.x = 0;
        shoulderL.rotation.z = 0;
      }
      if (shoulderR !== null) {
        shoulderR.rotation.x = 0;
        shoulderR.rotation.z = 0;
      }
      if (elbowL !== null) elbowL.rotation.x = ELBOW_REST_RAD;
      if (elbowR !== null) elbowR.rotation.x = ELBOW_REST_RAD;
      torso.position.y = GEO.torso.y + crouch;
      upper.position.y = crouch;
    }
  }

  /**
   * Advance the landing-crouch envelope one frame and return this frame's
   * vertical torso offset (m). Armed by a bounding touchdown at half its
   * duration — the half-sine reads full -{@link BOUND_CROUCH_M} compression
   * immediately and releases smoothly to zero before the next launch
   * extension (Spec 28 §2.3).
   */
  private advanceBoundCrouch(): number {
    if (this.boundCrouchClock <= 0) return 0;
    this.boundCrouchClock += WALK_CYCLE_FRAME_S;
    if (this.boundCrouchClock >= BOUND_CROUCH_DURATION_S) {
      this.boundCrouchClock = 0;
      return 0;
    }
    const phase = this.boundCrouchClock / BOUND_CROUCH_DURATION_S;
    return -BOUND_CROUCH_M * Math.sin(Math.PI * phase);
  }

  /** Push lamp on/off and battery fade into the SpotLight. */
  private applyLamp(state: SuitState): void {
    const lamp = this.lamp;
    if (lamp === null || lamp.getScene().isDisposed) return;
    const eye = worldToBabylon({
      x: state.x,
      y: state.y,
      z: state.z + this.headHeight,
    });
    lamp.position.copyFrom(eye);
    // Physics-forward (cos h, sin h, 0) + look pitch → Babylon (cos p cos h, sin p, -cos p sin h).
    const pitch = state.pitch ?? 0;
    lamp.direction.set(
      Math.cos(pitch) * Math.cos(state.heading),
      Math.sin(pitch),
      -Math.cos(pitch) * Math.sin(state.heading),
    );
    const alive = state.oxygen > 0 && state.battery > 0 ? 1 : 0.15;
    lamp.intensity = this.lampOn ? HEADLIGHT_INTENSITY * alive : 0;
  }

  private static disposeQuietly(target: { dispose: () => unknown } | null): void {
    if (target === null) return;
    try {
      target.dispose();
    } catch {
      // Node already gone or engine torn down first — never propagate.
    }
  }
}

export default EvaSuitAvatar;
