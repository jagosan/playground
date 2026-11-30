/**
 * Lunar Frontier — 100% procedural Web Audio engine (Spec 25 §2.5 / §3.3).
 *
 * Zero audio assets: every sound is synthesised live with `AudioContext`,
 * `OscillatorNode`, `GainNode`, `BiquadFilterNode` and looped white-noise
 * buffers. The signal graph floats on three user-mixable buses feeding one
 * master gain:
 *
 *   ambience ──┐                      ┌── motor whine (saw, 120→950 Hz)
 *   music ─────┼──► master ──► out    ├── regolith crunch (band-passed noise)
 *   sfx ───────┘                      ├── mining laser (440 Hz square,
 *        (world sub-bus)             │    30 Hz tremolo + noise crackle)
 *                                     └── one-shots: ore chime, footstep,
 *                                          comms chirp
 *
 * Buses:
 *   • ambience — sub-bass life-support drone: dual sines at 48 Hz & 52 Hz
 *     with a slow 0.15 Hz LFO pulse on the shared gain.
 *   • music    — generative pentatonic chords (sine/triangle voices through
 *     an 800 Hz low-pass, 2.5 s attack / 4.0 s decay) triggering every
 *     12–20 s.
 *   • sfx      — driving loop (motor + regolith crunch), mining loop, and
 *     one-shot cues (ore chime 1760→2640 Hz, 80 Hz suit thud, comms chirps).
 *
 * The sfx bus carries a mode shaper (`cabin` vs `vacuum`): on the airless
 * surface only suit-conducted and radio paths survive, so world-coupled
 * loops (motor / crunch / laser) duck hard while footsteps, chimes and
 * comms stay full-level (Spec 24 §2.4 acoustic cut).
 *
 * Headless-resilient (Spec 25 §2.5): when neither `AudioContext` nor
 * `window` exists (CI — e.g. `scripts/smoke-client-app.ts` under tsx), an
 * internal mock context/nodes keeps the full public surface callable with
 * no wall-clock audio and no thrown errors. Browser autoplay policy is
 * honoured: the context stays suspended until the first pointer/key gesture
 * resumes it (retries lazily on every play call).
 */

// ---------------------------------------------------------------------------
// Public contract (Spec 25 §2.5)
// ---------------------------------------------------------------------------

/** User-facing fader positions, each normalised 0.0 – 1.0. */
export interface AudioVolumes {
  master: number;
  ambience: number;
  music: number;
  sfx: number;
}

/** Comms chirp flavours (Spec 25 §2.5: alert / incoming / burst). */
export type CommsChirpType = 'alert' | 'incoming' | 'burst';

/** Acoustic environment: pressurised lander cabin vs vacuum EVA. */
export type AudioMode = 'cabin' | 'vacuum';

/** Boot defaults (mirrored structurally by `HUD_DEFAULT_AUDIO_VOLUMES`). */
export const DEFAULT_AUDIO_VOLUMES: Readonly<AudioVolumes> = {
  master: 1.0,
  ambience: 0.7,
  music: 0.55,
  sfx: 0.9,
};

/** Last Doppler flyby record (context time, trigger speed, pass-by pitch ratio). */
export interface MaglevFlybyRecord {
  /** `AudioContext` time the flyby was scheduled at (s). */
  atContextTimeS: number;
  /** Train speed the Doppler shift was computed from (m/s). */
  speedMps: number;
  /** approach/apprecate pitch ratio (1 + β)/(1 − β), β = v/c. */
  dopplerRatio: number;
}

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/** Exponential-ramp floor: WebAudio forbids exp-ramping to exactly 0. */
const SILENT = 0.0001;

/** Internal bus base levels (user fader multiplies on top of these). */
const BASE_LEVEL = {
  ambience: 0.18,
  music: 0.32,
  motor: 0.11,
  crunch: 0.075,
  mining: 0.16,
  oneShot: 0.9,
  capWhine: 0.12,
} as const;

/**
 * Mode shapers. `ambience` scales the life-support drone; `world` scales
 * the world-coupled sfx sub-bus (motor / crunch / laser). One-shots (chime,
 * footstep, comms) ride the sfx bus directly — suit-conducted paths survive.
 */
const MODE_SHAPERS: Readonly<Record<AudioMode, { ambience: number; world: number }>> = {
  cabin: { ambience: 1.0, world: 1.0 },
  vacuum: { ambience: 0.32, world: 0.16 },
};

/** Electric motor whine band (Spec: 120 Hz → 950 Hz over ground speed). */
const MOTOR_FLOOR_HZ = 120;
const MOTOR_CEILING_HZ = 950;
/** Speed that pegs the driving-audio fader (m/s, traction-battery redline). */
const SOUND_REF_SPEED_MPS = 22;

/** Life-support drone pair + LFO (Spec 25 §2.5: 48/52 Hz, 0.15 Hz pulse). */
const DRONE_FREQ_A_HZ = 48;
const DRONE_FREQ_B_HZ = 52;
const DRONE_LFO_HZ = 0.15;

/** Generative music window (Spec: every 12–20 s). */
const MUSIC_MIN_GAP_S = 12;
const MUSIC_MAX_GAP_S = 20;
/** Chord envelope (Spec: attack 2.5 s / decay 4.0 s) + filter (800 Hz). */
const MUSIC_ATTACK_S = 2.5;
const MUSIC_DECAY_S = 4.0;
const MUSIC_LOWPASS_HZ = 800;
/** A2 root + minor-pentatonic semitone steps (5 degrees). */
const MUSIC_PENTA_ROOT_HZ = 110;
const MUSIC_PENTA_STEPS: readonly number[] = [0, 3, 5, 7, 10];

/** Mining laser (Spec: 440 Hz square, 30 Hz tremolo, noise crackle). */
const MINING_SQUARE_HZ = 440;
const MINING_TREMOLO_HZ = 30;

/** Mineral chime sweep (Spec: 1760 Hz → 2640 Hz crystalline ping). */
const CHIME_START_HZ = 1760;
const CHIME_END_HZ = 2640;

/** Suit footstep thud (Spec: 80 Hz muffled) + anti-machine-gun gate. */
const FOOTSTEP_THUD_HZ = 80;
const FOOTSTEP_MIN_GAP_S = 0.14;

// -- Spec 26 §3.5.2: maglev / heist procedural voices -------------------------

/**
 * Linear induction guideway hum (Spec 26 §3.5.2): 120–280 Hz carrier rising
 * proportionally with Apex Express velocity, stator-slot amplitude wobble.
 */
export const MAGLEV_HUM_FLOOR_HZ = 120;
export const MAGLEV_HUM_CEILING_HZ = 280;
const MAGLEV_HUM_LFO_HZ = 9;
const MAGLEV_HUM_BASE_LEVEL = 0.12;

/** Doppler flyby: resonant whoosh + pitch-shifted consist body (25 m/s ≈ 90 km/h). */
const MAGLEV_FLYBY_NOISE_HZ = 160;
const MAGLEV_FLYBY_BODY_HZ = 90;
const MAGLEV_FLYBY_Q = 14;
const MAGLEV_FLYBY_DURATION_S = 1.15;
const DEFAULT_FLYBY_SPEED_MPS = 25;
/** Air sound speed used for the Doppler ratio (m/s, ~20 °C sea-level datum). */
const SPEED_OF_SOUND_MPS = 343;

/** Mag-Lock mechanical disengage: 40 Hz sub-bass magnetic thud + pneumatic hiss. */
export const MAGLOCK_THUD_HZ = 40;
const MAGLOCK_HISS_DELAY_S = 0.06;
const MAGLOCK_HISS_S = 0.55;

/**
 * Citadel intrusion klaxon (Spec 26 §3.5.2): two-tone 660 Hz ↔ 880 Hz siren
 * ringing through the helmet comms during the escape window. Synthesised as
 * a 770 Hz saw carrier swung ±110 Hz by a square LFO — pure Web Audio, no
 * wall-clock timers, deterministic in the mock context.
 */
export const KLAXON_LOW_HZ = 660;
export const KLAXON_HIGH_HZ = 880;
const KLAXON_BASE_HZ = (KLAXON_LOW_HZ + KLAXON_HIGH_HZ) / 2; // 770
const KLAXON_SWING_HZ = (KLAXON_HIGH_HZ - KLAXON_LOW_HZ) / 2; // 110
const KLAXON_ALTERNATION_HZ = 1.1;
const KLAXON_BASE_LEVEL = 0.16;

// -- Spec 27 §3.5.2: Gauss Needle procedural voices ----------------------------

/**
 * Capacitor charge hum (Spec 27 §3.5.2 item 1): dual-oscillator sweep
 * (triangle carrier + sub-octave sine) rising 80 Hz → 880 Hz with the coil
 * spool, subtle amplitude-modulation jitter (13 Hz LFO on the shared gain).
 */
export const CAPACITOR_WHINE_FLOOR_HZ = 80;
export const CAPACITOR_WHINE_CEILING_HZ = 880;
const CAPACITOR_WHINE_JITTER_LFO_HZ = 13;
/** Below this spool ratio the whine gate is fully closed (silent). */
const CAPACITOR_WHINE_SILENT_RATIO = 0.005;

/**
 * Lorentz discharge blast (Spec 27 §3.5.2 item 2): impulse sub-bass drop
 * landing on 45 Hz, an electrical snap (2 400 Hz high-passed noise burst)
 * and the structural barrel ringing at a damped 320 Hz resonance.
 */
export const LORENTZ_SUBBASS_HZ = 45;
export const LORENTZ_SNAP_HZ = 2400;
export const LORENTZ_RING_HZ = 320;

/** Canister vacuum whistle (item 3): receding Doppler hiss band edges (Hz). */
export const VACUUM_WHISTLE_HIGH_HZ = 4200;
export const VACUUM_WHISTLE_LOW_HZ = 1500;
const VACUUM_WHISTLE_DURATION_S = 1.15;
const VACUUM_WHISTLE_Q = 7;

/** Magnetic capture chime (item 4): ascending major two-tone, C5 → E5. */
export const CAPTURE_CHIME_LOW_HZ = 523;
export const CAPTURE_CHIME_HIGH_HZ = 659;

/**
 * USP klaxon alarm (Spec 27 §3.5.2 item 5): 440 Hz ↔ 587 Hz emergency
 * klaxon alternating every 0.4 s during the police countdown. Synthesised
 * as a 513.5 Hz saw carrier swung ±73.5 Hz by a 1.25 Hz square LFO
 * (half-period = the canonical 0.4 s alternation) — zero wall-clock timers,
 * deterministic in the mock context (the Spec 26 citadel klaxon law).
 */
export const USP_KLAXON_LOW_HZ = 440;
export const USP_KLAXON_HIGH_HZ = 587;
const USP_KLAXON_BASE_HZ = (USP_KLAXON_LOW_HZ + USP_KLAXON_HIGH_HZ) / 2; // 513.5
const USP_KLAXON_SWING_HZ = (USP_KLAXON_HIGH_HZ - USP_KLAXON_LOW_HZ) / 2; // 73.5
/** 1 / (2 × 0.4 s) — the LFO rate that alternates the tone every 0.4 s. */
const USP_KLAXON_ALTERNATION_HZ = 1.25;
const USP_KLAXON_BASE_LEVEL = 0.17;

// -- Spec 29 §4.2.3: radio-tower vertical traversal voices ---------------------

/**
 * Magnetic boot-clamp latch (Spec 29 §4.2.3): a heavy metallic
 * 180 Hz clang damped over ~300 ms, topped by a ceramic click (3.2 kHz
 * high-passed noise tick riding on the strike). Rides the sfx bus directly
 * — boot-conducted acoustics survive the vacuum cut like footsteps.
 */
export const LADDER_LATCH_CLANG_HZ = 180;
/** Periodic boot-on-rung contact click (Spec 29 §4.2.3: 240 Hz). */
export const LADDER_STEP_CLICK_HZ = 240;
/** Canonical rung-contact cadence while climbing (s, Spec 29 §4.2.3). */
export const LADDER_STEP_CADENCE_S = 0.35;
/** Summit chime sweep (Spec 29 §4.2.3): 880 Hz → 1320 Hz atmospheric ping. */
export const SUMMIT_CHIME_LOW_HZ = 880;
export const SUMMIT_CHIME_HIGH_HZ = 1320;

// -- Spec 31 §2.3.2: hydraulic assist boot / pneumatic launch voices -----------

/**
 * Hydraulic touchdown compression (Spec 31 §2.3.2): heavy mechanical fluid
 * valve hiss — band-passed noise swept 1200 Hz → 380 Hz (Q = 3.5) over
 * 90 ms with a 5 ms attack / 85 ms decay peaking at 0.18, layered over a
 * muffled 60 Hz → 30 Hz damper thump (40 ms, peak 0.15). Rides the sfx bus
 * directly: boot-conducted acoustics survive the vacuum cut like footsteps.
 */
export const HYDRAULIC_SWEEP_HIGH_HZ = 1200;
export const HYDRAULIC_SWEEP_LOW_HZ = 380;
export const HYDRAULIC_SWEEP_Q = 3.5;
const HYDRAULIC_SWEEP_S = 0.09;
const HYDRAULIC_ATTACK_S = 0.005;
const HYDRAULIC_DECAY_S = 0.085;
const HYDRAULIC_PEAK = 0.18;
export const HYDRAULIC_THUMP_HIGH_HZ = 60;
export const HYDRAULIC_THUMP_LOW_HZ = 30;
const HYDRAULIC_THUMP_S = 0.04;
const HYDRAULIC_THUMP_PEAK = 0.15;

/**
 * Pneumatic push-off launch (Spec 31 §2.3.2): crisp high-pressure release
 * crack — noise through a high-pass + band-pass swept 2400 Hz → 550 Hz over
 * 110 ms (3 ms attack / 105 ms decay peaking at 0.22), layered over an
 * explosive 110 Hz → 45 Hz kinetic pop sine (50 ms, peak 0.20). Rides the
 * sfx bus directly (suit-conducted, survives the vacuum cut).
 */
export const PNEUMATIC_SWEEP_HIGH_HZ = 2400;
export const PNEUMATIC_SWEEP_LOW_HZ = 550;
const PNEUMATIC_SWEEP_Q = 2.2;
const PNEUMATIC_HIGHPASS_HZ = 300;
const PNEUMATIC_SWEEP_S = 0.11;
const PNEUMATIC_ATTACK_S = 0.003;
const PNEUMATIC_DECAY_S = 0.105;
const PNEUMATIC_PEAK = 0.22;
export const PNEUMATIC_POP_HIGH_HZ = 110;
export const PNEUMATIC_POP_LOW_HZ = 45;
const PNEUMATIC_POP_S = 0.05;
const PNEUMATIC_POP_PEAK = 0.2;

/**
 * Airborne tuck compression (Spec 35 §2.3): pneumatic suit-valve adjustment
 * hiss — noise through a band-pass swept 440 Hz → 220 Hz (Q = 1.6) across
 * 150 ms (15 ms attack, full-length decay) peaking at −18 dB ≈ 0.126, layered
 * with a triangle valve tone riding the same downward glide (peak 0.06).
 * Rides the sfx bus directly (suit-conducted, survives the vacuum cut).
 */
export const TUCK_COMPRESS_SWEEP_HIGH_HZ = 440;
export const TUCK_COMPRESS_SWEEP_LOW_HZ = 220;
export const TUCK_COMPRESS_SWEEP_Q = 1.6;
const TUCK_COMPRESS_S = 0.15;
const TUCK_COMPRESS_ATTACK_S = 0.015;
const TUCK_COMPRESS_PEAK = 0.126; // ≈ −18 dB (Spec 35 §2.3 "low amplitude")
const TUCK_COMPRESS_TONE_PEAK = 0.06;
/**
 * Extension pre-touchdown latch (Spec 35 §2.3): hydraulic latch-engagement
 * click — a 1.2 kHz short transient, 15 ms, fired from
 * {@link SuitState.hurryPreLanding} as the boots lock into landing prep.
 */
export const TUCK_LATCH_CLICK_HZ = 1200;
const TUCK_LATCH_CLICK_S = 0.015;

/**
 * Cold-gas PLSS RCS jump-boost thrust (Spec 32 §2.3.3): sustained valve
 * hiss — band-passed noise swept 1 900 Hz → 650 Hz (Q = 3.0) over 220 ms
 * (8 ms attack / 205 ms decay peaking at 0.16), layered over a muffled
 * 90 Hz → 55 Hz reservoir rumble (150 ms, peak 0.09). Rides the sfx bus
 * directly (suit-conducted through the PLSS frame, survives the vacuum
 * cut). ClientApp re-triggers on ~0.22 s ticks while `rcsBoostActive`.
 */
export const RCS_THRUST_SWEEP_HIGH_HZ = 1900;
export const RCS_THRUST_SWEEP_LOW_HZ = 650;
export const RCS_THRUST_SWEEP_Q = 3.0;
const RCS_THRUST_SWEEP_S = 0.22;
const RCS_THRUST_ATTACK_S = 0.008;
const RCS_THRUST_DECAY_S = 0.205;
const RCS_THRUST_PEAK = 0.16;
const RCS_THRUST_RUMBLE_HIGH_HZ = 90;
const RCS_THRUST_RUMBLE_LOW_HZ = 55;
const RCS_THRUST_RUMBLE_S = 0.15;
const RCS_THRUST_RUMBLE_PEAK = 0.09;

/** Noise buffer length baked once per context (seconds). */
const NOISE_BUFFER_SECONDS = 2;

// -- Spec 39 Phase 5: Colony Base Infrastructure Audio Ambience ---------------

/**
 * Tier 1 Hydro-Pump Hum & Bubbling Water Filtration (Spec 39 §3 Phase 5):
 *  - Circulation pump fundamental at 72 Hz + soft 144 Hz harmonic through a
 *    220 Hz low-pass filter.
 *  - Bubbling water filtration: band-passed noise centered at 680 Hz (Q = 4.5)
 *    modulated by a 3.2 Hz LFO + discrete pitch-chirped percolation droplets
 *    (420 Hz → 960 Hz).
 */
export const HYDRO_PUMP_HUM_HZ = 72;
export const HYDRO_PUMP_HARMONIC_HZ = 144;
export const HYDRO_BUBBLE_FILTER_HZ = 680;
export const HYDRO_BUBBLE_FILTER_Q = 4.5;
export const HYDRO_BUBBLE_LFO_HZ = 3.2;
export const HYDRO_TIER1_ELEVATION_M = -15.0;
export const HYDRO_AUDIBLE_RADIUS_M = 20.0;
const HYDRO_PUMP_BASE_LEVEL = 0.14;
const HYDRO_BUBBLE_BASE_LEVEL = 0.09;

/**
 * Tier 2 High-Voltage Inverter Whine (Spec 39 §3 Phase 5):
 *  - 60 Hz AC fundamental paired with a 120 Hz magnetostriction inverter
 *    harmonic whine near the subterranean molten-salt battery vaults (Z = -45 m).
 */
export const INVERTER_FUNDAMENTAL_HZ = 60;
export const INVERTER_HARMONIC_HZ = 120;
export const INVERTER_VAULT_ELEVATION_M = -45.0;
export const INVERTER_AUDIBLE_RADIUS_M = 25.0;
const INVERTER_WHINE_BASE_LEVEL = 0.13;
const INVERTER_RIPPLE_LFO_HZ = 1.8;

/**
 * Surface Solar Servo Motor Rotation Clicks (Spec 39 §3 Phase 5):
 *  - Crisp stepper-motor ratchet click (1,450 Hz → 820 Hz square transient +
 *    2.8 kHz high-passed tick) layered with a 310 Hz → 360 Hz actuator gear
 *    micro-step when dual-axis tracking solar arrays adjust alignment.
 */
export const SOLAR_SERVO_CLICK_HZ = 1450;
export const SOLAR_SERVO_WHIRR_HZ = 310;
export const SOLAR_SERVO_MIN_STEP_RAD = 0.002;

/** Parameters handed to {@link LunarAudioSystem.updateBaseAmbience}. */
export interface BaseAmbienceUpdateParams {
  /** Player vertical elevation Z in world meters (0 = surface, -15 = Tier 1, -45 = Tier 2). */
  playerElevationM?: number;
  /** Optional planar distance from the base core shaft (m, default 0). */
  radialDistanceM?: number;
  /** Explicit Tier 1 hydro-pump intensity override (0..1). */
  hydroPumpIntensity?: number;
  /** Whether Tier 1 hydroponics / water filtration is powered and active (default true). */
  hydroActive?: boolean;
  /** Normalized bubble aeration rate factor (default 1.0). */
  bubbleRateFactor?: number;
  /** Explicit Tier 2 battery-vault inverter whine intensity override (0..1). */
  inverterIntensity?: number;
  /** Whether the Tier 2 battery vault inverter is online (not in blackout, default true). */
  inverterActive?: boolean;
  /** Electrical load / charge transfer ratio (0..1, default 0.5). */
  inverterLoadRatio?: number;
  /** Solar array angular adjustment this step (radians; fires servo click when ≥ SOLAR_SERVO_MIN_STEP_RAD). */
  solarSlewDeltaRad?: number;
}

// ---------------------------------------------------------------------------
// Structural Web Audio surface
// ---------------------------------------------------------------------------

/**
 * The exact subset of the Web Audio API this engine touches, declared
 * structurally so the module compiles with zero imports and the headless
 * mock can satisfy it. Real browsers satisfy it directly (the concrete
 * `AudioContext` is cast through `unknown` at the boundary).
 */
interface Paramish {
  value: number;
  setValueAtTime(value: number, startTime: number): unknown;
  linearRampToValueAtTime(value: number, endTime: number): unknown;
  exponentialRampToValueAtTime(value: number, endTime: number): unknown;
  setTargetAtTime(target: number, startTime: number, timeConstant: number): unknown;
  cancelScheduledValues(startTime: number): unknown;
}

interface Nodeish {
  connect(destination: Nodeish | Paramish): Nodeish | void;
  disconnect(): unknown;
}

interface Oscillatorish extends Nodeish {
  frequency: Paramish;
  detune: Paramish;
  type: string;
  start(when?: number): unknown;
  stop(when?: number): unknown;
}

interface Gainish extends Nodeish {
  gain: Paramish;
}

interface Filterish extends Nodeish {
  frequency: Paramish;
  Q: Paramish;
  type: string;
}

interface Bufferish {
  readonly length: number;
  readonly sampleRate: number;
  getChannelData(channel: number): Float32Array;
}

interface BufferSourceish extends Nodeish {
  buffer: Bufferish | null;
  loop: boolean;
  playbackRate: Paramish;
  start(when?: number): unknown;
  stop(when?: number): unknown;
}

interface Contextish {
  readonly currentTime: number;
  readonly sampleRate: number;
  readonly state: string;
  readonly destination: Nodeish;
  resume(): Promise<void>;
  createOscillator(): Oscillatorish;
  createGain(): Gainish;
  createBiquadFilter(): Filterish;
  createBufferSource(): BufferSourceish;
  createBuffer(numberOfChannels: number, length: number, sampleRate: number): Bufferish;
}

// ---------------------------------------------------------------------------
// Headless mock (Spec 25 §2.5: smoke suites run without a browser)
// ---------------------------------------------------------------------------

class MockParam implements Paramish {
  value = 0;
  setValueAtTime(value: number): this {
    this.value = value;
    return this;
  }
  linearRampToValueAtTime(value: number): this {
    this.value = value;
    return this;
  }
  exponentialRampToValueAtTime(value: number): this {
    this.value = Math.max(value, 0);
    return this;
  }
  setTargetAtTime(target: number): this {
    this.value = target;
    return this;
  }
  cancelScheduledValues(): this {
    return this;
  }
}

class MockNode implements Nodeish {
  connect(destination: Nodeish | Paramish): Nodeish | void {
    return destination instanceof MockNode ? destination : undefined;
  }
  disconnect(): void {
    /* no-op */
  }
}

class MockGain extends MockNode implements Gainish {
  readonly gain = new MockParam();
}

class MockOscillator extends MockNode implements Oscillatorish {
  readonly frequency = new MockParam();
  readonly detune = new MockParam();
  type = 'sine';
  start(): void {
    /* no-op */
  }
  stop(): void {
    /* no-op */
  }
}

class MockBiquadFilter extends MockNode implements Filterish {
  readonly frequency = new MockParam();
  readonly Q = new MockParam();
  type = 'lowpass';
}

class MockBufferSource extends MockNode implements BufferSourceish {
  buffer: Bufferish | null = null;
  loop = false;
  readonly playbackRate = new MockParam();
  start(): void {
    /* no-op */
  }
  stop(): void {
    /* no-op */
  }
}

/** Mock `AudioContext` — full structural surface, zero sound, zero timers. */
export class MockAudioContext implements Contextish {
  readonly currentTime = 0;
  readonly sampleRate = 48000;
  state = 'running';
  readonly destination: Nodeish = new MockNode();

  resume(): Promise<void> {
    this.state = 'running';
    return Promise.resolve();
  }
  createOscillator(): Oscillatorish {
    return new MockOscillator();
  }
  createGain(): Gainish {
    return new MockGain();
  }
  createBiquadFilter(): Filterish {
    return new MockBiquadFilter();
  }
  createBufferSource(): BufferSourceish {
    return new MockBufferSource();
  }
  createBuffer(_channels: number, length: number, sampleRate: number): Bufferish {
    const data = new Float32Array(length);
    return {
      length,
      sampleRate,
      getChannelData: () => data,
    };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

// ---------------------------------------------------------------------------
// LunarAudioSystem
// ---------------------------------------------------------------------------

export class LunarAudioSystem {
  /** Null until `init()` builds it (real context in browsers, mock in CI). */
  private ctx: Contextish | null = null;
  private initialized = false;
  private disposed = false;
  /** True when running on the internal mock (no AudioContext available). */
  private headless = false;

  private volumes: AudioVolumes = { ...DEFAULT_AUDIO_VOLUMES };
  private mode: AudioMode = 'vacuum';

  // -- graph (built once in init; all gain-gated, oscillators run forever) --
  private master: Gainish | null = null;
  private ambienceBus: Gainish | null = null;
  private musicBus: Gainish | null = null;
  private sfxBus: Gainish | null = null;
  /** Mode shaper for world-coupled sfx (motor / crunch / laser). */
  private worldMode: Gainish | null = null;

  private motorOsc: Oscillatorish | null = null;
  private motorFilter: Filterish | null = null;
  private motorGain: Gainish | null = null;

  private crunchSource: BufferSourceish | null = null;
  private crunchFilter: Filterish | null = null;
  private crunchGain: Gainish | null = null;

  private miningGain: Gainish | null = null;

  // -- Spec 26 §3.5.2: maglev hum + citadel klaxon (persistent voices) --------
  private maglevHumOsc: Oscillatorish | null = null;
  private maglevHumFilter: Filterish | null = null;
  private maglevHumGain: Gainish | null = null;
  /** Speed fraction (0..1) last written by `setMaglevInductionHum`. */
  private maglevHumFraction = 0;
  /** Hum drive envelope (0..1, 0 while the consist is parked). */
  private maglevHumDrive = 0;
  private klaxonOsc: Oscillatorish | null = null;
  private klaxonGain: Gainish | null = null;
  private klaxonActive = false;

  // -- Spec 27 §3.5.2: Gauss Needle voices (capacitor whine + USP klaxon) --------
  /** Capacitor spool whine: triangle carrier + sub-octave sine, gain-gated. */
  private capWhineOsc: Oscillatorish | null = null;
  private capWhineSubOsc: Oscillatorish | null = null;
  private capWhineGain: Gainish | null = null;
  /** Spool ratio (0..1) last written by `setCapacitorSpoolWhine`. */
  private capWhineRatio = 0;
  /** Whine drive envelope (0..1, 0 while the bank is cold). */
  private capWhineDrive = 0;
  private uspKlaxonOsc: Oscillatorish | null = null;
  private uspKlaxonGain: Gainish | null = null;
  private uspKlaxonActive = false;
  /** Context times of the last export one-shot cues (−∞ before the first). */
  private lastLorentzDischargeAt = Number.NEGATIVE_INFINITY;
  private lastVacuumWhistleAt = Number.NEGATIVE_INFINITY;
  private lastCaptureChimeAt = Number.NEGATIVE_INFINITY;
  /** Context time of the last mag-lock disengage impulse (−∞ before first). */
  private lastMagLockAt = Number.NEGATIVE_INFINITY;
  // -- Spec 29 Phase 5: climbing cue bookkeeping (context times + counts). -----
  private lastLadderLatchAt = Number.NEGATIVE_INFINITY;
  private lastLadderStepAt = Number.NEGATIVE_INFINITY;
  private lastSummitChimeAt = Number.NEGATIVE_INFINITY;
  private ladderLatchCount = 0;
  private ladderStepCount = 0;
  private summitChimeCount = 0;
  // -- Spec 31 Phase 4: Steelpush assist-boot cue bookkeeping (times + counts). -
  private lastHydraulicCompressionAt = Number.NEGATIVE_INFINITY;
  private lastPneumaticLaunchAt = Number.NEGATIVE_INFINITY;
  private hydraulicCompressionCount = 0;
  private pneumaticLaunchCount = 0;
  /** Spec 32 §2.3.3: PLSS RCS cold-gas boost bursts (count + last context time). */
  private rcsThrustCount = 0;
  private lastRcsThrustAt = Number.NEGATIVE_INFINITY;
  /** Spec 35 §2.3: tuck compression + extension pre-landing latch cues. */
  private lastTuckCompressAt = Number.NEGATIVE_INFINITY;
  private lastTuckExtensionLatchAt = Number.NEGATIVE_INFINITY;
  private tuckCompressCount = 0;
  private tuckExtensionLatchCount = 0;
  /** Last flyby record (null before the first pass). */
  private lastFlyby: MaglevFlybyRecord | null = null;

  // -- Spec 39 Phase 5: Base Overview & Subterranean Audio Ambience ------------
  /** Tier 1 gentle hydro-pump hum & bubbling water filtration nodes. */
  private hydroPumpOsc: Oscillatorish | null = null;
  private hydroPumpHarmonicOsc: Oscillatorish | null = null;
  private hydroPumpFilter: Filterish | null = null;
  private hydroPumpGain: Gainish | null = null;
  private hydroBubbleSource: BufferSourceish | null = null;
  private hydroBubbleFilter: Filterish | null = null;
  private hydroBubbleLfo: Oscillatorish | null = null;
  private hydroBubbleGain: Gainish | null = null;
  private hydroPumpLevel = 0;
  private hydroBubbleRateFactor = 1.0;
  private hydroBubbleCount = 0;
  private lastHydroBubbleAt = Number.NEGATIVE_INFINITY;

  /** Tier 2 high-voltage inverter whine (60 Hz / 120 Hz) near battery vaults. */
  private inverterOsc60: Oscillatorish | null = null;
  private inverterOsc120: Oscillatorish | null = null;
  private inverterFilter: Filterish | null = null;
  private inverterGain: Gainish | null = null;
  private inverterWhineLevel = 0;
  private inverterLoadRatio = 0.5;

  /** Surface solar servo motor rotation clicks when arrays adjust alignment. */
  private solarServoClickCount = 0;
  private lastSolarServoClickAt = Number.NEGATIVE_INFINITY;

  private musicFilter: Filterish | null = null;

  /** Drive factors (0..1) written by `updateDrivingAudio` every frame. */
  private motorDrive = 0;
  private crunchDrive = 0;
  /** Mining loop state (0 = silent). */
  private miningLevel = 0;

  private noiseBuffer: Bufferish | null = null;
  private musicTimer: ReturnType<typeof setTimeout> | null = null;
  private lastFootstepAt = Number.NEGATIVE_INFINITY;

  /** Persistent voices stopped on dispose (one-shots self-stop). */
  private readonly ownedVoices: { stop(): unknown }[] = [];
  /** Autoplay-policy gesture listeners (browsers only). */
  private gestureHandlers: {
    target: { removeEventListener: (t: string, fn: unknown) => void };
    type: string;
    fn: unknown;
  }[] = [];

  // -- lifecycle -------------------------------------------------------------

  /**
   * Build the synthesis graph. Idempotent and autoplay-safe: in a browser
   * the context may start `suspended` and is resumed on the first user
   * gesture (pointerdown/keydown) — or immediately if already running.
   * Headless (no `AudioContext`, no `window`) falls back to the internal
   * mock so smoke suites exercise the same call surface without a browser.
   */
  async init(): Promise<void> {
    if (this.initialized || this.disposed) return;
    this.initialized = true;

    this.ctx = this.createContext();
    const ctx = this.ctx;
    this.buildGraph(ctx);
    this.applyVolumes();
    this.applyModeTargets();
    // Spec 26 §3.5.2: a klaxon armed before the graph existed opens now.
    const klaxonArmed = this.klaxonActive;
    this.klaxonActive = false;
    this.setCitadelAlarmActive(klaxonArmed);
    // Spec 27 §3.5.2: same re-apply for the USP klaxon armed pre-init.
    const uspArmed = this.uspKlaxonActive;
    this.uspKlaxonActive = false;
    this.setUspKlaxonAlert(uspArmed);
    this.attachAutoplayHandlers();

    // Generative music loop: self-rescheduling 12–20 s chain (unref'd so a
    // Node CI process is never held open by the score).
    this.scheduleNextChord();
  }

  /** Tear the graph down; idempotent, safe before `init()`. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    if (this.musicTimer !== null) {
      clearTimeout(this.musicTimer);
      this.musicTimer = null;
    }
    for (const entry of this.gestureHandlers) {
      try {
        entry.target.removeEventListener(entry.type, entry.fn);
      } catch {
        /* headless teardown — nothing was attached anyway */
      }
    }
    this.gestureHandlers = [];

    for (const voice of this.ownedVoices) {
      try {
        voice.stop();
      } catch {
        /* already stopped / context closed */
      }
    }
    this.ownedVoices.length = 0;

    const ctx = this.ctx as (Contextish & { close?: () => Promise<void> }) | null;
    if (ctx !== null && typeof ctx.close === 'function') {
      try {
        void ctx.close();
      } catch {
        /* already closed */
      }
    }
    this.ctx = null;
    this.master = null;
    this.ambienceBus = null;
    this.musicBus = null;
    this.sfxBus = null;
    this.worldMode = null;
    this.motorOsc = null;
    this.motorFilter = null;
    this.motorGain = null;
    this.crunchSource = null;
    this.crunchFilter = null;
    this.crunchGain = null;
    this.miningGain = null;
    this.maglevHumOsc = null;
    this.maglevHumFilter = null;
    this.maglevHumGain = null;
    this.klaxonOsc = null;
    this.klaxonGain = null;
    this.maglevHumDrive = 0;
    this.klaxonActive = false;
    this.capWhineOsc = null;
    this.capWhineSubOsc = null;
    this.capWhineGain = null;
    this.capWhineRatio = 0;
    this.capWhineDrive = 0;
    this.uspKlaxonOsc = null;
    this.uspKlaxonGain = null;
    this.uspKlaxonActive = false;
    this.lastLorentzDischargeAt = Number.NEGATIVE_INFINITY;
    this.lastVacuumWhistleAt = Number.NEGATIVE_INFINITY;
    this.lastCaptureChimeAt = Number.NEGATIVE_INFINITY;
    this.lastFlyby = null;
    this.lastMagLockAt = Number.NEGATIVE_INFINITY;
    this.lastLadderLatchAt = Number.NEGATIVE_INFINITY;
    this.lastLadderStepAt = Number.NEGATIVE_INFINITY;
    this.lastSummitChimeAt = Number.NEGATIVE_INFINITY;
    this.ladderLatchCount = 0;
    this.ladderStepCount = 0;
    this.summitChimeCount = 0;
    this.lastHydraulicCompressionAt = Number.NEGATIVE_INFINITY;
    this.lastPneumaticLaunchAt = Number.NEGATIVE_INFINITY;
    this.hydraulicCompressionCount = 0;
    this.pneumaticLaunchCount = 0;
    this.rcsThrustCount = 0;
    this.lastRcsThrustAt = Number.NEGATIVE_INFINITY;
    this.lastTuckCompressAt = Number.NEGATIVE_INFINITY;
    this.lastTuckExtensionLatchAt = Number.NEGATIVE_INFINITY;
    this.tuckCompressCount = 0;
    this.tuckExtensionLatchCount = 0;
    this.hydroPumpOsc = null;
    this.hydroPumpHarmonicOsc = null;
    this.hydroPumpFilter = null;
    this.hydroPumpGain = null;
    this.hydroBubbleSource = null;
    this.hydroBubbleFilter = null;
    this.hydroBubbleLfo = null;
    this.hydroBubbleGain = null;
    this.hydroPumpLevel = 0;
    this.hydroBubbleRateFactor = 1.0;
    this.hydroBubbleCount = 0;
    this.lastHydroBubbleAt = Number.NEGATIVE_INFINITY;
    this.inverterOsc60 = null;
    this.inverterOsc120 = null;
    this.inverterFilter = null;
    this.inverterGain = null;
    this.inverterWhineLevel = 0;
    this.inverterLoadRatio = 0.5;
    this.solarServoClickCount = 0;
    this.lastSolarServoClickAt = Number.NEGATIVE_INFINITY;
    this.musicFilter = null;
    this.noiseBuffer = null;
  }

  // -- state / readback --------------------------------------------------------

  /** Current user volumes (pre-mode, pre-base-level). */
  getVolumes(): AudioVolumes {
    return { ...this.volumes };
  }

  /** Current acoustic environment. */
  getMode(): AudioMode {
    return this.mode;
  }

  isInitialized(): boolean {
    return this.initialized && !this.disposed;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  /** True when running against the internal mock context (CI). */
  isHeadless(): boolean {
    return this.headless;
  }

  // -- user mixing -------------------------------------------------------------

  /** Apply a partial volume snapshot (0..1 clamped). Safe before `init()`. */
  setVolumes(volumes: Partial<AudioVolumes>): void {
    if (this.disposed) return;
    const next = { ...this.volumes };
    if (volumes.master !== undefined) next.master = clamp01(volumes.master);
    if (volumes.ambience !== undefined) next.ambience = clamp01(volumes.ambience);
    if (volumes.music !== undefined) next.music = clamp01(volumes.music);
    if (volumes.sfx !== undefined) next.sfx = clamp01(volumes.sfx);
    this.volumes = next;
    this.applyVolumes();
  }

  /**
   * Switch acoustic environment (Spec 24 §2.4 / Spec 25 §2.5). `vacuum`
   * ducks the life-support drone and hard-attenuates world-coupled loops;
   * suit-conducted one-shots (footsteps, chimes) and comms stay full.
   */
  setAudioMode(mode: AudioMode): void {
    if (this.disposed || this.mode === mode) return;
    this.mode = mode;
    this.applyModeTargets();
    this.applyVolumes();
  }

  // -- continuous sources --------------------------------------------------------

  /**
   * Frame pump for the driving loop: electric motor whine (sawtooth steered
   * 120→950 Hz by ground speed, level riding throttle demand) and the
   * regolith tyre crunch (band-passed noise modulated by speed and ground
   * contact / suspension). Pass zeros when unmounted.
   */
  updateDrivingAudio(speedMps: number, throttleDemand: number, onGround: boolean): void {
    if (!this.ready()) return;
    const speed = clamp01(Math.abs(speedMps) / SOUND_REF_SPEED_MPS);
    const throttle = clamp01(Math.abs(throttleDemand));
    const grounded = onGround === true;
    const t = this.ctx!.currentTime;

    // Motor whine tracks ground speed across the full 120–950 Hz band.
    if (this.motorOsc !== null) {
      const freq = MOTOR_FLOOR_HZ + speed * (MOTOR_CEILING_HZ - MOTOR_FLOOR_HZ);
      this.motorOsc.frequency.setTargetAtTime(freq, t, 0.08);
      this.motorOsc.detune.setTargetAtTime(speed * 14, t, 0.2);
    }
    this.motorDrive =
      speed <= 0.02 && throttle <= 0.02
        ? 0
        : (0.22 + 0.78 * throttle) * (0.35 + 0.65 * speed) * (grounded ? 1 : 0.3);

    // Regolith crunch: noise floor rises with speed, gated by suspension
    // contact — airborne wheels never grind regolith.
    if (this.crunchFilter !== null) {
      this.crunchFilter.frequency.setTargetAtTime(850 + speed * 1400, t, 0.12);
    }
    this.crunchDrive = grounded ? speed * speed * (0.55 + 0.45 * throttle) : 0;

    this.applyDriveGains();
  }

  /**
   * Mining-laser loop (440 Hz square chopped by a 30 Hz tremolo plus a
   * white-noise crackle). Pulse `true` for the beam burst, then `false`
   * when the laser retracts; `intensity` (default 1) scales the burn.
   */
  setMiningAudioActive(active: boolean, intensity = 1): void {
    if (!this.ready()) return;
    this.miningLevel = active ? clamp01(intensity) : 0;
    if (this.miningGain !== null) {
      const t = this.ctx!.currentTime;
      const level =
        BASE_LEVEL.mining * this.volumes.sfx * this.miningLevel;
      this.miningGain.gain.setTargetAtTime(Math.max(level, 0), t, 0.05);
    }
    void this.resumeIfSuspended();
  }

  // -- Spec 26 §3.5.2: maglev guideway hum & citadel intrusion klaxon -----------

  /**
   * Linear induction guideway hum: modulated carrier oscillator steered
   * 120→280 Hz by the Apex Express speed fraction (0 = parked/line unbuilt,
   * 1 = full cruise). Level rides the sfx fader through the world sub-bus,
   * so the vacuum acoustic cut attenuates it like every other world loop.
   * Safe before `init()` (the fraction is remembered and applied when the
   * graph is built) and after `dispose()` (no-op).
   */
  setMaglevInductionHum(speedFraction: number): void {
    if (this.disposed) return;
    const f = clamp01(speedFraction);
    this.maglevHumFraction = f;
    // Parked consist is silent; rolling hum blooms in with the first motion.
    this.maglevHumDrive = f <= 0.02 ? 0 : 0.3 + 0.7 * f;
    if (!this.ready() || this.maglevHumOsc === null) return;
    const t = this.ctx!.currentTime;
    const freq = MAGLEV_HUM_FLOOR_HZ + f * (MAGLEV_HUM_CEILING_HZ - MAGLEV_HUM_FLOOR_HZ);
    this.maglevHumOsc.frequency.setTargetAtTime(freq, t, 0.12);
    this.maglevHumOsc.detune.setTargetAtTime(f * 12, t, 0.2);
    this.applyDriveGains();
    void this.resumeIfSuspended();
  }

  /** Current induction-hum carrier frequency (Hz) — harness readback. */
  getMaglevHumFrequencyHz(): number {
    if (this.maglevHumOsc !== null && !this.disposed) {
      return this.maglevHumOsc.frequency.value;
    }
    return (
      MAGLEV_HUM_FLOOR_HZ +
      this.maglevHumFraction * (MAGLEV_HUM_CEILING_HZ - MAGLEV_HUM_FLOOR_HZ)
    );
  }

  /** Hum drive envelope 0..1 (0 = parked) — harness readback. */
  getMaglevHumLevel(): number {
    return this.maglevHumDrive;
  }

  /**
   * Citadel intrusion klaxon: two-tone 660 Hz ↔ 880 Hz emergency siren
   * ringing through the helmet comms during the depot escape window.
   * Idempotent per state; `false` (escape complete / heist reset / fail)
   * retracts it immediately. Safe before `init()` — the armed state is
   * remembered and the gain opens when the graph exists.
   */
  setCitadelAlarmActive(active: boolean): void {
    if (this.disposed) return;
    const on = active === true;
    if (this.klaxonActive === on) return;
    this.klaxonActive = on;
    if (!this.ready() || this.klaxonGain === null) return;
    const t = this.ctx!.currentTime;
    this.klaxonGain.gain.cancelScheduledValues(t);
    this.klaxonGain.gain.setTargetAtTime(
      on ? KLAXON_BASE_LEVEL * this.volumes.sfx : 0,
      t,
      on ? 0.05 : 0.12,
    );
    if (on) void this.resumeIfSuspended();
  }

  /** True while the intrusion klaxon is armed (post-dispose: false). */
  isCitadelAlarmActive(): boolean {
    return this.klaxonActive && !this.disposed;
  }

  /** The siren's canonical tone pair + modulation law — harness readback. */
  getCitadelAlarmTones(): {
    lowHz: number;
    highHz: number;
    baseHz: number;
    swingHz: number;
    alternationHz: number;
  } {
    return {
      lowHz: KLAXON_LOW_HZ,
      highHz: KLAXON_HIGH_HZ,
      baseHz: KLAXON_BASE_HZ,
      swingHz: KLAXON_SWING_HZ,
      alternationHz: KLAXON_ALTERNATION_HZ,
    };
  }

  // -- Spec 27 §3.5.2: Gauss Needle procedural voices -----------------------------

  /**
   * Capacitor charge hum: dual-oscillator sweep (triangle carrier + sub-octave
   * sine) from 80 Hz at rest to 880 Hz at full charge, with 13 Hz amplitude
   * jitter on the shared gain. Pass the live capacitor charge ratio
   * (`chargeKj / CAPACITOR_BANK_KJ`, 0..1); the voice gates hard to silence
   * below {@link CAPACITOR_WHINE_SILENT_RATIO}. Idempotent per ratio; safe
   * before `init()` — the ratio is remembered and the voice opens with it.
   */
  setCapacitorSpoolWhine(ratio: number): void {
    if (this.disposed) return;
    const r = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
    if (r === this.capWhineRatio && this.capWhineDrive === (r > CAPACITOR_WHINE_SILENT_RATIO ? 1 : 0)) {
      return;
    }
    this.capWhineRatio = r;
    this.capWhineDrive = r > CAPACITOR_WHINE_SILENT_RATIO ? 1 : 0;
    if (this.ready() && this.capWhineOsc !== null && this.capWhineSubOsc !== null) {
      const freq =
        CAPACITOR_WHINE_FLOOR_HZ +
        r * (CAPACITOR_WHINE_CEILING_HZ - CAPACITOR_WHINE_FLOOR_HZ);
      const t = this.ctx!.currentTime;
      // Short linear glide: the bank spools audibly, it does not jump.
      this.capWhineOsc.frequency.linearRampToValueAtTime(freq, t + 0.08);
      this.capWhineSubOsc.frequency.linearRampToValueAtTime(freq / 2, t + 0.08);
      if (this.capWhineDrive > 0) void this.resumeIfSuspended();
    }
    this.applyDriveGains();
  }

  /** Whine carrier frequency (Hz) for the current spool ratio — readback. */
  getCapacitorWhineFrequencyHz(): number {
    if (this.capWhineOsc !== null && !this.disposed) {
      return this.capWhineOsc.frequency.value;
    }
    return (
      CAPACITOR_WHINE_FLOOR_HZ +
      this.capWhineRatio * (CAPACITOR_WHINE_CEILING_HZ - CAPACITOR_WHINE_FLOOR_HZ)
    );
  }

  /** Whine drive envelope 0..1 (0 = cold bank) — harness readback. */
  getCapacitorWhineLevel(): number {
    return this.capWhineDrive;
  }

  /** True while the charge whine voice is audible (post-dispose: false). */
  isCapacitorWhineActive(): boolean {
    return this.capWhineDrive > 0 && !this.disposed;
  }

  /**
   * USP intercept klaxon: 440 Hz ↔ 587 Hz emergency siren alternating every
   * 0.4 s while the radar siphon countdown runs (USP alert). Synthesised as
   * a 513.5 Hz saw carrier swung ±73.5 Hz by a 1.25 Hz square LFO — the
   * canonical alternation with zero wall-clock timers. Idempotent per state;
   * safe before `init()` — the armed state is remembered and the gain opens
   * when the graph exists (the Spec 26 citadel klaxon law).
   */
  setUspKlaxonAlert(active: boolean): void {
    const on = active === true;
    if (this.uspKlaxonActive === on) return;
    this.uspKlaxonActive = on;
    if (this.disposed || !this.ready() || this.uspKlaxonGain === null) return;
    const t = this.ctx!.currentTime;
    this.uspKlaxonGain.gain.cancelScheduledValues(t);
    this.uspKlaxonGain.gain.setTargetAtTime(
      on ? USP_KLAXON_BASE_LEVEL * this.volumes.sfx : 0,
      t,
      on ? 0.05 : 0.12,
    );
    if (on) void this.resumeIfSuspended();
  }

  /** True while the USP klaxon is armed (post-dispose: false). */
  isUspKlaxonAlertActive(): boolean {
    return this.uspKlaxonActive && !this.disposed;
  }

  /** The USP siren's canonical tone pair + LFO law — harness readback. */
  getUspKlaxonTones(): {
    lowHz: number;
    highHz: number;
    baseHz: number;
    swingHz: number;
    alternationHz: number;
  } {
    return {
      lowHz: USP_KLAXON_LOW_HZ,
      highHz: USP_KLAXON_HIGH_HZ,
      baseHz: USP_KLAXON_BASE_HZ,
      swingHz: USP_KLAXON_SWING_HZ,
      alternationHz: USP_KLAXON_ALTERNATION_HZ,
    };
  }

  /**
   * Lorentz discharge blast (FIRE, Spec 27 §3.5.2 item 2): impulse sub-bass
   * drop landing on 45 Hz, an electrical snap (2 400 Hz high-passed noise
   * burst) and the barrel ringing at a damped 320 Hz resonance.
   */
  playLorentzDischargeBlast(): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.005;
    this.lastLorentzDischargeAt = t0;

    // Sub-bass drop: 120 Hz → 45 Hz over 100 ms, 550 ms decay.
    const sub = ctx.createOscillator();
    sub.type = 'sine';
    sub.frequency.setValueAtTime(120, t0);
    sub.frequency.exponentialRampToValueAtTime(LORENTZ_SUBBASS_HZ, t0 + 0.1);
    const subGain = ctx.createGain();
    subGain.gain.setValueAtTime(BASE_LEVEL.oneShot, t0);
    subGain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.55);
    sub.connect(subGain);
    subGain.connect(this.sfxBus!);
    sub.start(t0);
    sub.stop(t0 + 0.6);

    // Electrical snap: 70 ms of noise above 2 400 Hz.
    const snap = this.createNoiseSource();
    if (snap === null) return;
    snap.loop = true;
    const snapFilter = ctx.createBiquadFilter();
    snapFilter.type = 'highpass';
    snapFilter.frequency.value = LORENTZ_SNAP_HZ;
    const snapGain = ctx.createGain();
    snapGain.gain.setValueAtTime(0.7, t0);
    snapGain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.09);
    snap.connect(snapFilter);
    snapFilter.connect(snapGain);
    snapGain.connect(this.sfxBus!);
    snap.start(t0);
    snap.stop(t0 + 0.12);

    // Barrel ring: 320 Hz structural resonance, damped over 1.2 s.
    const ring = ctx.createOscillator();
    ring.type = 'triangle';
    ring.frequency.setValueAtTime(LORENTZ_RING_HZ, t0);
    const ringFilter = ctx.createBiquadFilter();
    ringFilter.type = 'bandpass';
    ringFilter.frequency.value = LORENTZ_RING_HZ;
    ringFilter.Q.value = 14;
    const ringGain = ctx.createGain();
    ringGain.gain.setValueAtTime(0.42, t0);
    ringGain.gain.exponentialRampToValueAtTime(0.0001, t0 + 1.2);
    ring.connect(ringFilter);
    ringFilter.connect(ringGain);
    ringGain.connect(this.sfxBus!);
    ring.start(t0);
    ring.stop(t0 + 1.25);
  }

  /**
   * Canister vacuum whistle (launch, Spec 27 §3.5.2 item 3): high-frequency
   * Doppler hiss — band-passed noise sliding 4 200 Hz → 1 500 Hz over 1.15 s
   * as the canister punches through the terminator into vacuum. Routed
   * through the helmet-comms sfx bus: the vacuum kills direct conduction,
   * the suit relay keeps the receding tone.
   */
  playCanisterVacuumWhistle(): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.01;
    this.lastVacuumWhistleAt = t0;

    const src = this.createNoiseSource();
    if (src === null) return;
    src.loop = true;
    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.Q.value = VACUUM_WHISTLE_Q;
    band.frequency.setValueAtTime(VACUUM_WHISTLE_HIGH_HZ, t0);
    band.frequency.exponentialRampToValueAtTime(
      VACUUM_WHISTLE_LOW_HZ,
      t0 + VACUUM_WHISTLE_DURATION_S,
    );
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.linearRampToValueAtTime(0.18, t0 + 0.15);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + VACUUM_WHISTLE_DURATION_S);
    src.connect(band);
    band.connect(gain);
    gain.connect(this.sfxBus!);
    src.start(t0);
    src.stop(t0 + VACUUM_WHISTLE_DURATION_S + 0.1);
  }

  /**
   * Magnetic capture chime (Spec 27 §3.5.2 item 4): ascending major two-tone
   * 523 Hz → 659 Hz (C5 → E5) with a shimmer octave, rung through the helmet
   * comms when the cargo-handlers claw locks the canister.
   */
  playMagneticCaptureChime(): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.01;
    this.lastCaptureChimeAt = t0;

    const tone = (freq: number, start: number, decay: number, level: number): void => {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, start);
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(level, start);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + decay);
      osc.connect(gain);
      gain.connect(this.sfxBus!);
      osc.start(start);
      osc.stop(start + decay + 0.05);
    };
    tone(CAPTURE_CHIME_LOW_HZ, t0, 0.5, 0.45);
    tone(CAPTURE_CHIME_HIGH_HZ, t0 + 0.13, 0.8, 0.5);
    tone(CAPTURE_CHIME_HIGH_HZ * 1.5, t0 + 0.13, 1.1, 0.12);
  }

  /** Context times of the last export one-shot cues — harness readback. */
  getLastExportCueTimes(): {
    dischargeAt: number;
    whistleAt: number;
    chimeAt: number;
  } {
    return {
      dischargeAt: this.lastLorentzDischargeAt,
      whistleAt: this.lastVacuumWhistleAt,
      chimeAt: this.lastCaptureChimeAt,
    };
  }

  // -- one-shots ------------------------------------------------------------------

  /** High crystalline mineral ping: 1760 Hz → 2640 Hz sweep + shimmer. */
  playOreCollectChime(): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.01;

    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(CHIME_START_HZ, t0);
    osc.frequency.exponentialRampToValueAtTime(CHIME_END_HZ, t0 + 0.16);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, t0);
    gain.gain.linearRampToValueAtTime(BASE_LEVEL.oneShot * 0.6, t0 + 0.008);
    gain.gain.exponentialRampToValueAtTime(SILENT, t0 + 0.75);
    osc.connect(gain);
    gain.connect(this.sfxBus!);
    osc.start(t0);
    osc.stop(t0 + 0.8);

    // Octave shimmer tail.
    const shimmer = ctx.createOscillator();
    shimmer.type = 'sine';
    shimmer.frequency.setValueAtTime(CHIME_END_HZ * 1.5, t0 + 0.02);
    const shimmerGain = ctx.createGain();
    shimmerGain.gain.setValueAtTime(0, t0 + 0.02);
    shimmerGain.gain.linearRampToValueAtTime(BASE_LEVEL.oneShot * 0.22, t0 + 0.03);
    shimmerGain.gain.exponentialRampToValueAtTime(SILENT, t0 + 0.55);
    shimmer.connect(shimmerGain);
    shimmerGain.connect(this.sfxBus!);
    shimmer.start(t0 + 0.02);
    shimmer.stop(t0 + 0.6);

    void this.resumeIfSuspended();
  }

  /** 80 Hz muffled thud + short regolith scuff (suit footfall). */
  playFootstep(): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const now = ctx.currentTime;
    if (now - this.lastFootstepAt < FOOTSTEP_MIN_GAP_S) return;
    this.lastFootstepAt = now;
    const t0 = now + 0.005;

    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(FOOTSTEP_THUD_HZ * 1.4, t0);
    osc.frequency.exponentialRampToValueAtTime(FOOTSTEP_THUD_HZ * 0.75, t0 + 0.1);
    const muffle = ctx.createBiquadFilter();
    muffle.type = 'lowpass';
    muffle.frequency.value = 180;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, t0);
    gain.gain.linearRampToValueAtTime(BASE_LEVEL.oneShot * 0.5, t0 + 0.005);
    gain.gain.exponentialRampToValueAtTime(SILENT, t0 + 0.14);
    osc.connect(muffle);
    muffle.connect(gain);
    gain.connect(this.sfxBus!);
    osc.start(t0);
    osc.stop(t0 + 0.16);

    // Scuff layer (band-passed noise, ~90 ms).
    const scuff = this.createNoiseSource();
    if (scuff !== null) {
      const bandpass = ctx.createBiquadFilter();
      bandpass.type = 'bandpass';
      bandpass.frequency.value = 620;
      const scuffGain = ctx.createGain();
      scuffGain.gain.setValueAtTime(BASE_LEVEL.oneShot * 0.12, t0);
      scuffGain.gain.exponentialRampToValueAtTime(SILENT, t0 + 0.09);
      scuff.connect(bandpass);
      bandpass.connect(scuffGain);
      scuffGain.connect(this.sfxBus!);
      scuff.start(t0);
      scuff.stop(t0 + 0.1);
    }

    void this.resumeIfSuspended();
  }

  /** Short synthesised sine sequence announcing a comms transmission. */
  playCommsChirp(type: 'alert' | 'incoming' | 'burst'): void {
    if (!this.ready()) return;
    //           [startOffset, dur, freqStart, freqEnd]
    let sequence: readonly (readonly [number, number, number, number])[];
    switch (type) {
      case 'alert':
        sequence = [
          [0, 0.09, 740, 740],
          [0.13, 0.11, 988, 988],
        ];
        break;
      case 'burst':
        sequence = [
          [0, 0.14, 420, 1180],
          [0.16, 0.1, 1180, 520],
        ];
        break;
      case 'incoming':
      default:
        sequence = [
          [0, 0.07, 523, 523],
          [0.09, 0.07, 659, 659],
          [0.18, 0.09, 784, 784],
        ];
        break;
    }
    for (const [offset, dur, freqStart, freqEnd] of sequence) {
      this.chirpTone(offset, dur, freqStart, freqEnd);
    }
    void this.resumeIfSuspended();
  }

  /**
   * High-velocity Doppler flyby (Spec 26 §3.5.2): the Apex Express screaming
   * past the rover at ~90 km/h. Two layers — a deep resonant noise whoosh
   * through a Q≈14 band-pass and a pitch-shifted consist body — both swept
   * high→low by the physical Doppler ratio β = v/343 (approach vs recede).
   * Records the pass for harness readback via {@link getLastMaglevFlyby}.
   */
  playMaglevFlyby(speedMps: number = DEFAULT_FLYBY_SPEED_MPS): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.01;
    const speed = Math.abs(Number.isFinite(speedMps) ? speedMps : DEFAULT_FLYBY_SPEED_MPS);
    const beta = Math.min(0.5, speed / SPEED_OF_SOUND_MPS);
    const ratioHi = 1 + beta;
    const ratioLo = Math.max(0.25, 1 - beta);
    this.lastFlyby = {
      atContextTimeS: t0,
      speedMps: speed,
      dopplerRatio: ratioHi / ratioLo,
    };

    // Resonant whoosh: band-passed noise centre sweeping across the pass.
    const whoosh = this.createNoiseSource();
    if (whoosh !== null) {
      const band = ctx.createBiquadFilter();
      band.type = 'bandpass';
      band.frequency.setValueAtTime(MAGLEV_FLYBY_NOISE_HZ * ratioHi, t0);
      band.frequency.exponentialRampToValueAtTime(
        MAGLEV_FLYBY_NOISE_HZ * ratioLo,
        t0 + MAGLEV_FLYBY_DURATION_S,
      );
      band.Q.value = MAGLEV_FLYBY_Q;
      const whooshGain = ctx.createGain();
      whooshGain.gain.setValueAtTime(0, t0);
      whooshGain.gain.linearRampToValueAtTime(
        BASE_LEVEL.oneShot * 0.5,
        t0 + MAGLEV_FLYBY_DURATION_S * 0.45,
      );
      whooshGain.gain.exponentialRampToValueAtTime(SILENT, t0 + MAGLEV_FLYBY_DURATION_S);
      whoosh.connect(band);
      band.connect(whooshGain);
      whooshGain.connect(this.worldMode!);
      whoosh.start(t0);
      whoosh.stop(t0 + MAGLEV_FLYBY_DURATION_S + 0.05);
    }

    // Pitch-shifted body: the consist itself, sawtooth through a low-pass,
    // falling from the approach pitch to the recede pitch across 1.15 s.
    const body = ctx.createOscillator();
    body.type = 'sawtooth';
    body.frequency.setValueAtTime(MAGLEV_FLYBY_BODY_HZ * ratioHi, t0);
    body.frequency.exponentialRampToValueAtTime(
      MAGLEV_FLYBY_BODY_HZ * ratioLo,
      t0 + MAGLEV_FLYBY_DURATION_S,
    );
    const bodyMuffle = ctx.createBiquadFilter();
    bodyMuffle.type = 'lowpass';
    bodyMuffle.frequency.value = 1200;
    const bodyGain = ctx.createGain();
    bodyGain.gain.setValueAtTime(0, t0);
    bodyGain.gain.linearRampToValueAtTime(BASE_LEVEL.oneShot * 0.35, t0 + 0.12);
    bodyGain.gain.exponentialRampToValueAtTime(SILENT, t0 + MAGLEV_FLYBY_DURATION_S);
    body.connect(bodyMuffle);
    bodyMuffle.connect(bodyGain);
    bodyGain.connect(this.worldMode!);
    body.start(t0);
    body.stop(t0 + MAGLEV_FLYBY_DURATION_S + 0.05);

    void this.resumeIfSuspended();
  }

  /** Last Doppler flyby record (null before the first pass). */
  getLastMaglevFlyby(): MaglevFlybyRecord | null {
    return this.lastFlyby;
  }

  /**
   * Mag-Lock mechanical disengage (Spec 26 §3.5.2): the vault clamshell
   * popping open. A heavy sub-bass 40 Hz magnetic impulse (fast attack,
   * rolling decay) followed 60 ms later by pneumatic venting hiss through a
   * high-pass — the seal breaking. One-shot; both voices self-stop.
   */
  playMagLockDisengage(): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.005;
    this.lastMagLockAt = t0;

    // Sub-bass magnetic thud: enters above pitch and slams down onto 40 Hz.
    const thud = ctx.createOscillator();
    thud.type = 'sine';
    thud.frequency.setValueAtTime(MAGLOCK_THUD_HZ * 1.6, t0);
    thud.frequency.exponentialRampToValueAtTime(MAGLOCK_THUD_HZ, t0 + 0.08);
    const thudGain = ctx.createGain();
    thudGain.gain.setValueAtTime(0, t0);
    thudGain.gain.linearRampToValueAtTime(BASE_LEVEL.oneShot, t0 + 0.006);
    thudGain.gain.exponentialRampToValueAtTime(SILENT, t0 + 0.35);
    thud.connect(thudGain);
    thudGain.connect(this.sfxBus!);
    thud.start(t0);
    thud.stop(t0 + 0.4);

    // Pneumatic vent: high-passed noise burst once the seal breaks.
    const hiss = this.createNoiseSource();
    if (hiss !== null) {
      const vent = ctx.createBiquadFilter();
      vent.type = 'highpass';
      vent.frequency.value = 1800;
      const hissGain = ctx.createGain();
      const tHiss = t0 + MAGLOCK_HISS_DELAY_S;
      hissGain.gain.setValueAtTime(0, tHiss);
      hissGain.gain.linearRampToValueAtTime(BASE_LEVEL.oneShot * 0.25, tHiss + 0.04);
      hissGain.gain.exponentialRampToValueAtTime(SILENT, tHiss + MAGLOCK_HISS_S);
      hiss.connect(vent);
      vent.connect(hissGain);
      hissGain.connect(this.sfxBus!);
      hiss.start(tHiss);
      hiss.stop(tHiss + MAGLOCK_HISS_S + 0.05);
    }

    void this.resumeIfSuspended();
  }

  /** Context time of the last mag-lock disengage impulse (−∞ before first). */
  getLastMagLockDisengageAt(): number {
    return this.lastMagLockAt;
  }

  // -- Spec 29 §4.2.3: radio-tower vertical traversal one-shots ------------------

  /**
   * Magnetic boot-clamp latch (Spec 29 §4.2.3): the heavy metallic clang of
   * the rungs grabbing the suit — a 180 Hz triangular strike biting in from
   * above pitch, damped over 300 ms through a resonant band — topped by a
   * ceramic click (35 ms of 3.2 kHz high-passed noise on the strike edge).
   * Rides the sfx bus directly (boot-conducted, survives the vacuum cut).
   * Safe to call headlessly (mock context) and before `init()` / after
   * `dispose()` (silent no-op).
   */
  playLadderLatch(): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.005;
    this.lastLadderLatchAt = t0;
    this.ladderLatchCount++;

    // Metallic clang: strikes above pitch, slams onto 180 Hz, damped fast.
    const clang = ctx.createOscillator();
    clang.type = 'triangle';
    clang.frequency.setValueAtTime(LADDER_LATCH_CLANG_HZ * 1.6, t0);
    clang.frequency.exponentialRampToValueAtTime(LADDER_LATCH_CLANG_HZ, t0 + 0.06);
    const clangBand = ctx.createBiquadFilter();
    clangBand.type = 'bandpass';
    clangBand.frequency.value = LADDER_LATCH_CLANG_HZ;
    clangBand.Q.value = 6;
    const clangGain = ctx.createGain();
    clangGain.gain.setValueAtTime(0, t0);
    clangGain.gain.linearRampToValueAtTime(BASE_LEVEL.oneShot * 0.85, t0 + 0.004);
    clangGain.gain.exponentialRampToValueAtTime(SILENT, t0 + 0.3);
    clang.connect(clangBand);
    clangBand.connect(clangGain);
    clangGain.connect(this.sfxBus!);
    clang.start(t0);
    clang.stop(t0 + 0.35);

    // Ceramic click: the latch pawl's high tick over the clang's attack.
    const click = this.createNoiseSource();
    if (click !== null) {
      const tick = ctx.createBiquadFilter();
      tick.type = 'highpass';
      tick.frequency.value = 3200;
      const tickGain = ctx.createGain();
      tickGain.gain.setValueAtTime(BASE_LEVEL.oneShot * 0.35, t0);
      tickGain.gain.exponentialRampToValueAtTime(SILENT, t0 + 0.035);
      click.connect(tick);
      tick.connect(tickGain);
      tickGain.connect(this.sfxBus!);
      click.start(t0);
      click.stop(t0 + 0.05);
    }

    void this.resumeIfSuspended();
  }

  /**
   * Periodic boot-on-rung contact click (Spec 29 §4.2.3): a soft 240 Hz
   * triangle knock with a fast decay, fired by `ClientApp` on the canonical
   * 0.35 s climb cadence while |vz| > 0.1 m/s. The cadence clock lives in
   * the caller — this voice has no internal rate gate, so harnesses can
   * fire it freely. Safe headlessly / pre-init / post-dispose (no-op).
   */
  playLadderStep(): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.005;
    this.lastLadderStepAt = t0;
    this.ladderStepCount++;

    const knock = ctx.createOscillator();
    knock.type = 'triangle';
    knock.frequency.setValueAtTime(LADDER_STEP_CLICK_HZ * 1.3, t0);
    knock.frequency.exponentialRampToValueAtTime(LADDER_STEP_CLICK_HZ, t0 + 0.04);
    const knockGain = ctx.createGain();
    knockGain.gain.setValueAtTime(0, t0);
    knockGain.gain.linearRampToValueAtTime(BASE_LEVEL.oneShot * 0.3, t0 + 0.004);
    knockGain.gain.exponentialRampToValueAtTime(SILENT, t0 + 0.12);
    knock.connect(knockGain);
    knockGain.connect(this.sfxBus!);
    knock.start(t0);
    knock.stop(t0 + 0.15);

    void this.resumeIfSuspended();
  }

  /**
   * Summit chime (Spec 29 §4.2.3): the subtle high-frequency atmospheric
   * ping when the climber steps onto the +48 m observation deck — an
   * 880 Hz → 1320 Hz sine sweep (an ascending fifth) with a shimmer octave
   * tail, rung through the helmet comms at a restrained level.
   * Safe headlessly / pre-init / post-dispose (silent no-op).
   */
  playSummitChime(): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.01;
    this.lastSummitChimeAt = t0;
    this.summitChimeCount++;

    const tone = (freqStart: number, start: number, sweepEnd: number | null, decay: number, level: number): void => {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freqStart, start);
      if (sweepEnd !== null) {
        osc.frequency.exponentialRampToValueAtTime(sweepEnd, start + 0.22);
      }
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(level, start + 0.01);
      gain.gain.exponentialRampToValueAtTime(SILENT, start + decay);
      osc.connect(gain);
      gain.connect(this.sfxBus!);
      osc.start(start);
      osc.stop(start + decay + 0.05);
    };
    // Fundamental sweep 880 → 1320 Hz, then the octave shimmer on its tail.
    tone(SUMMIT_CHIME_LOW_HZ, t0, SUMMIT_CHIME_HIGH_HZ, 0.9, BASE_LEVEL.oneShot * 0.42);
    tone(SUMMIT_CHIME_HIGH_HZ * 1.5, t0 + 0.16, null, 1.1, BASE_LEVEL.oneShot * 0.14);

    void this.resumeIfSuspended();
  }

  /**
   * Context times of the last Spec 29 climbing cues (−∞ before the first of
   * each) — harness readback. Counts are lifetime totals since `init()`
   * (zeroed again by `dispose()`).
   */
  getClimbingCueTimes(): {
    latchAt: number;
    stepAt: number;
    chimeAt: number;
    latchCount: number;
    stepCount: number;
    chimeCount: number;
  } {
    return {
      latchAt: this.lastLadderLatchAt,
      stepAt: this.lastLadderStepAt,
      chimeAt: this.lastSummitChimeAt,
      latchCount: this.ladderLatchCount,
      stepCount: this.ladderStepCount,
      chimeCount: this.summitChimeCount,
    };
  }

  // -- Spec 31 §2.3.2: hydraulic assist boot procedural voices --------------------

  /**
   * Hydraulic touchdown compression (Spec 31 §2.3.2): fired when a bounding
   * footfall enters `ground_brace` — the assist-boot cylinders absorbing the
   * landing shock. Acoustic signature: band-passed noise swept 1200 Hz →
   * 380 Hz (Q = 3.5) across 90 ms (5 ms attack, 85 ms decay, peak 0.18),
   * layered over a muffled 60 Hz → 30 Hz damper thump (40 ms, peak 0.15).
   * Rides the sfx bus directly — boot-conducted acoustics survive the
   * vacuum cut like footsteps. Deterministic in the headless mock context
   * (every node is created and scheduled exactly as in the browser, zero
   * wall-clock audio); safe before `init()` / after `dispose()` (no-op).
   */
  playHydraulicCompression(): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.005;
    this.lastHydraulicCompressionAt = t0;
    this.hydraulicCompressionCount++;

    // Fluid-valve hiss: Q=3.5 band-pass sliding 1200 → 380 Hz over 90 ms.
    const hiss = this.createNoiseSource();
    if (hiss !== null) {
      const band = ctx.createBiquadFilter();
      band.type = 'bandpass';
      band.Q.value = HYDRAULIC_SWEEP_Q;
      band.frequency.setValueAtTime(HYDRAULIC_SWEEP_HIGH_HZ, t0);
      band.frequency.exponentialRampToValueAtTime(HYDRAULIC_SWEEP_LOW_HZ, t0 + HYDRAULIC_SWEEP_S);
      const hissGain = ctx.createGain();
      hissGain.gain.setValueAtTime(0, t0);
      hissGain.gain.linearRampToValueAtTime(HYDRAULIC_PEAK, t0 + HYDRAULIC_ATTACK_S);
      hissGain.gain.exponentialRampToValueAtTime(SILENT, t0 + HYDRAULIC_ATTACK_S + HYDRAULIC_DECAY_S);
      hiss.connect(band);
      band.connect(hissGain);
      hissGain.connect(this.sfxBus!);
      hiss.start(t0);
      hiss.stop(t0 + HYDRAULIC_SWEEP_S + 0.05);
    }

    // Damper thump: sine slamming 60 → 30 Hz across the 40 ms compression.
    const thump = ctx.createOscillator();
    thump.type = 'sine';
    thump.frequency.setValueAtTime(HYDRAULIC_THUMP_HIGH_HZ, t0);
    thump.frequency.exponentialRampToValueAtTime(HYDRAULIC_THUMP_LOW_HZ, t0 + HYDRAULIC_THUMP_S);
    const thumpGain = ctx.createGain();
    thumpGain.gain.setValueAtTime(0, t0);
    thumpGain.gain.linearRampToValueAtTime(HYDRAULIC_THUMP_PEAK, t0 + HYDRAULIC_ATTACK_S);
    thumpGain.gain.exponentialRampToValueAtTime(SILENT, t0 + HYDRAULIC_THUMP_S);
    thump.connect(thumpGain);
    thumpGain.connect(this.sfxBus!);
    thump.start(t0);
    thump.stop(t0 + HYDRAULIC_THUMP_S + 0.02);

    void this.resumeIfSuspended();
  }

  /** Lifetime count of hydraulic compression cues fired since `init()`. */
  getHydraulicCompressionCount(): number {
    return this.hydraulicCompressionCount;
  }

  /** Context time of the last hydraulic compression (−∞ before the first). */
  getLastHydraulicCompressionAt(): number {
    return this.lastHydraulicCompressionAt;
  }

  /**
   * Pneumatic push-off launch (Spec 31 §2.3.2): fired on the Steelpush
   * launch edge entering `flight_arc` — the gas-piston boots firing. Acoustic
   * signature: high-pressure vent crack of noise through a high-pass +
   * band-pass swept 2400 Hz → 550 Hz across 110 ms (3 ms attack, 105 ms
   * decay, peak 0.22), layered over an explosive 110 Hz → 45 Hz kinetic pop
   * sine (50 ms, peak 0.20) that decays cleanly with no DC offset. Rides
   * the sfx bus directly (suit-conducted, survives the vacuum cut). Fully
   * deterministic headlessly via the mock nodes; safe before `init()` /
   * after `dispose()` (silent no-op).
   */
  playPneumaticLaunch(): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.005;
    this.lastPneumaticLaunchAt = t0;
    this.pneumaticLaunchCount++;

    // High-pressure release crack: high-pass + band-pass sliding 2400 →
    // 550 Hz across 110 ms (the vent shrieks down as the cylinder empties).
    const vent = this.createNoiseSource();
    if (vent !== null) {
      const shelf = ctx.createBiquadFilter();
      shelf.type = 'highpass';
      shelf.frequency.value = PNEUMATIC_HIGHPASS_HZ;
      const band = ctx.createBiquadFilter();
      band.type = 'bandpass';
      band.Q.value = PNEUMATIC_SWEEP_Q;
      band.frequency.setValueAtTime(PNEUMATIC_SWEEP_HIGH_HZ, t0);
      band.frequency.exponentialRampToValueAtTime(PNEUMATIC_SWEEP_LOW_HZ, t0 + PNEUMATIC_SWEEP_S);
      const crackGain = ctx.createGain();
      crackGain.gain.setValueAtTime(0, t0);
      crackGain.gain.linearRampToValueAtTime(PNEUMATIC_PEAK, t0 + PNEUMATIC_ATTACK_S);
      crackGain.gain.exponentialRampToValueAtTime(SILENT, t0 + PNEUMATIC_ATTACK_S + PNEUMATIC_DECAY_S);
      vent.connect(shelf);
      shelf.connect(band);
      band.connect(crackGain);
      crackGain.connect(this.sfxBus!);
      vent.start(t0);
      vent.stop(t0 + PNEUMATIC_SWEEP_S + 0.05);
    }

    // Kinetic impulse pop: sine dropping 110 → 45 Hz across 50 ms — the
    // piston bottoming out. Exponential decay keeps the tail DC-free.
    const pop = ctx.createOscillator();
    pop.type = 'sine';
    pop.frequency.setValueAtTime(PNEUMATIC_POP_HIGH_HZ, t0);
    pop.frequency.exponentialRampToValueAtTime(PNEUMATIC_POP_LOW_HZ, t0 + PNEUMATIC_POP_S);
    const popGain = ctx.createGain();
    popGain.gain.setValueAtTime(0, t0);
    popGain.gain.linearRampToValueAtTime(PNEUMATIC_POP_PEAK, t0 + PNEUMATIC_ATTACK_S);
    popGain.gain.exponentialRampToValueAtTime(SILENT, t0 + PNEUMATIC_POP_S);
    pop.connect(popGain);
    popGain.connect(this.sfxBus!);
    pop.start(t0);
    pop.stop(t0 + PNEUMATIC_POP_S + 0.02);

    void this.resumeIfSuspended();
  }

  /** Lifetime count of pneumatic launch cues fired since `init()`. */
  getPneumaticLaunchCount(): number {
    return this.pneumaticLaunchCount;
  }

  /** Context time of the last pneumatic launch (−∞ before the first). */
  getLastPneumaticLaunchAt(): number {
    return this.lastPneumaticLaunchAt;
  }

  // -- Spec 35 §2.3: fluid airborne leg-tuck procedural voices ------------------

  /**
   * Airborne tuck compression (Spec 35 §2.3): fired on the rising edge of the
   * mid-air crouch/roll latch ([C] / [Ctrl] / pad B / LB / `#btn-touch-tuck`)
   * — the suit valves adjusting as both legs fold into the pelvis. Acoustic
   * signature: band-passed noise swept 440 Hz → 220 Hz (Q = 1.6) across
   * 150 ms (15 ms attack, full-length decay) peaking at −18 dB ≈ 0.126,
   * doubled with a triangle valve tone gliding the same decade down
   * (peak 0.06). Rides the sfx bus directly (suit-conducted). Deterministic
   * headlessly via the mock context; safe before `init()` / after `dispose()`
   * (silent no-op).
   */
  playAirborneTuckCompress(): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.005;
    this.lastTuckCompressAt = t0;
    this.tuckCompressCount++;

    // Pneumatic valve hiss: Q=1.6 band-pass sliding 440 → 220 Hz over 150 ms.
    const hiss = this.createNoiseSource();
    if (hiss !== null) {
      const band = ctx.createBiquadFilter();
      band.type = 'bandpass';
      band.Q.value = TUCK_COMPRESS_SWEEP_Q;
      band.frequency.setValueAtTime(TUCK_COMPRESS_SWEEP_HIGH_HZ, t0);
      band.frequency.exponentialRampToValueAtTime(TUCK_COMPRESS_SWEEP_LOW_HZ, t0 + TUCK_COMPRESS_S);
      const hissGain = ctx.createGain();
      hissGain.gain.setValueAtTime(0, t0);
      hissGain.gain.linearRampToValueAtTime(TUCK_COMPRESS_PEAK, t0 + TUCK_COMPRESS_ATTACK_S);
      hissGain.gain.exponentialRampToValueAtTime(SILENT, t0 + TUCK_COMPRESS_S);
      hiss.connect(band);
      band.connect(hissGain);
      hissGain.connect(this.sfxBus!);
      hiss.start(t0);
      hiss.stop(t0 + TUCK_COMPRESS_S + 0.05);
    }

    // Valve tone: quiet triangle doubling the same downward glide.
    const tone = ctx.createOscillator();
    tone.type = 'triangle';
    tone.frequency.setValueAtTime(TUCK_COMPRESS_SWEEP_HIGH_HZ, t0);
    tone.frequency.exponentialRampToValueAtTime(TUCK_COMPRESS_SWEEP_LOW_HZ, t0 + TUCK_COMPRESS_S);
    const toneGain = ctx.createGain();
    toneGain.gain.setValueAtTime(0, t0);
    toneGain.gain.linearRampToValueAtTime(TUCK_COMPRESS_TONE_PEAK, t0 + TUCK_COMPRESS_ATTACK_S);
    toneGain.gain.exponentialRampToValueAtTime(SILENT, t0 + TUCK_COMPRESS_S);
    tone.connect(toneGain);
    toneGain.connect(this.sfxBus!);
    tone.start(t0);
    tone.stop(t0 + TUCK_COMPRESS_S + 0.02);

    void this.resumeIfSuspended();
  }

  /**
   * Extension pre-touchdown latch (Spec 35 §2.3): fired on the rising edge of
   * {@link SuitState.hurryPreLanding} (u ≥ 0.90) — the hydraulic latch click
   * as the legs uncurl and the boots lock into the landing claw just before
   * touchdown. Acoustic signature: 1.2 kHz short transient, 15 ms
   * (1 ms attack, decay to silence by 25 ms). Rides the sfx bus directly.
   * Deterministic headlessly; safe before `init()` / after `dispose()`.
   */
  playTuckExtensionLatch(): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.002;
    this.lastTuckExtensionLatchAt = t0;
    this.tuckExtensionLatchCount++;

    // Latch click: square transient pinned at 1.2 kHz for 15 ms.
    const click = ctx.createOscillator();
    click.type = 'square';
    click.frequency.setValueAtTime(TUCK_LATCH_CLICK_HZ, t0);
    const clickGain = ctx.createGain();
    clickGain.gain.setValueAtTime(0, t0);
    clickGain.gain.linearRampToValueAtTime(BASE_LEVEL.oneShot * 0.45, t0 + 0.001);
    clickGain.gain.exponentialRampToValueAtTime(SILENT, t0 + TUCK_LATCH_CLICK_S + 0.01);
    click.connect(clickGain);
    clickGain.connect(this.sfxBus!);
    click.start(t0);
    click.stop(t0 + TUCK_LATCH_CLICK_S + 0.02);

    void this.resumeIfSuspended();
  }

  /** Lifetime count of tuck compression cues fired since `init()`. */
  getAirborneTuckCompressCount(): number {
    return this.tuckCompressCount;
  }

  /** Context time of the last tuck compression (−∞ before the first). */
  getLastAirborneTuckCompressAt(): number {
    return this.lastTuckCompressAt;
  }

  /** Lifetime count of extension pre-landing latch clicks since `init()`. */
  getTuckExtensionLatchCount(): number {
    return this.tuckExtensionLatchCount;
  }

  /** Context time of the last extension latch click (−∞ before the first). */
  getLastTuckExtensionLatchAt(): number {
    return this.lastTuckExtensionLatchAt;
  }

  /**
   * Context times + lifetime counts of the two Spec 31 assist-boot cues —
   * harness readback for the smoke gates (mirrors {@link getClimbingCueTimes}).
   */
  getSteelpushCueTimes(): {
    compressionAt: number;
    launchAt: number;
    compressionCount: number;
    launchCount: number;
  } {
    return {
      compressionAt: this.lastHydraulicCompressionAt,
      launchAt: this.lastPneumaticLaunchAt,
      compressionCount: this.hydraulicCompressionCount,
      launchCount: this.pneumaticLaunchCount,
    };
  }

  /**
   * Cold-gas PLSS RCS jump-boost thrust (Spec 32 §2.3.3): fired by
   * ClientApp while `SuitState.rcsBoostActive` is true (rising edge plus
   * ~0.22 s re-arm ticks while the valve holds). Acoustic signature:
   * high-pressure valve hiss — band-passed noise swept 1 900 Hz → 650 Hz
   * (Q = 3.0) over 220 ms with an 8 ms attack and 205 ms exponential decay
   * peaking at 0.16 — layered over a muffled 90 Hz → 55 Hz reservoir
   * rumble (150 ms, peak 0.09). Rides the sfx bus directly (conducted
   * through the PLSS frame, survives the vacuum cut). Deterministic under
   * the headless mock nodes; safe before `init()` / after `dispose()`
   * (silent no-op).
   */
  playRcsThrust(): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.005;
    this.lastRcsThrustAt = t0;
    this.rcsThrustCount++;

    // Valve hiss: band-pass sliding 1900 → 650 Hz as the reservoir blows
    // down — the plume shrieks then softens across the burst window.
    const hiss = this.createNoiseSource();
    if (hiss !== null) {
      const band = ctx.createBiquadFilter();
      band.type = 'bandpass';
      band.Q.value = RCS_THRUST_SWEEP_Q;
      band.frequency.setValueAtTime(RCS_THRUST_SWEEP_HIGH_HZ, t0);
      band.frequency.exponentialRampToValueAtTime(
        RCS_THRUST_SWEEP_LOW_HZ,
        t0 + RCS_THRUST_SWEEP_S,
      );
      const hissGain = ctx.createGain();
      hissGain.gain.setValueAtTime(0, t0);
      hissGain.gain.linearRampToValueAtTime(RCS_THRUST_PEAK, t0 + RCS_THRUST_ATTACK_S);
      hissGain.gain.exponentialRampToValueAtTime(
        SILENT,
        t0 + RCS_THRUST_ATTACK_S + RCS_THRUST_DECAY_S,
      );
      hiss.connect(band);
      band.connect(hissGain);
      hissGain.connect(this.sfxBus!);
      hiss.start(t0);
      hiss.stop(t0 + RCS_THRUST_SWEEP_S + 0.05);
    }

    // Reservoir rumble: sine dropping 90 → 55 Hz across 150 ms — the
    // tank body resonating as the high-pressure gas leaves. DC-free tail.
    const rumble = ctx.createOscillator();
    rumble.type = 'sine';
    rumble.frequency.setValueAtTime(RCS_THRUST_RUMBLE_HIGH_HZ, t0);
    rumble.frequency.exponentialRampToValueAtTime(RCS_THRUST_RUMBLE_LOW_HZ, t0 + RCS_THRUST_RUMBLE_S);
    const rumbleGain = ctx.createGain();
    rumbleGain.gain.setValueAtTime(0, t0);
    rumbleGain.gain.linearRampToValueAtTime(RCS_THRUST_RUMBLE_PEAK, t0 + RCS_THRUST_ATTACK_S);
    rumbleGain.gain.exponentialRampToValueAtTime(SILENT, t0 + RCS_THRUST_RUMBLE_S);
    rumble.connect(rumbleGain);
    rumbleGain.connect(this.sfxBus!);
    rumble.start(t0);
    rumble.stop(t0 + RCS_THRUST_RUMBLE_S + 0.02);

    void this.resumeIfSuspended();
  }

  /** Lifetime count of cold-gas RCS thrust bursts fired since `init()`. */
  getRcsThrustCount(): number {
    return this.rcsThrustCount;
  }

  /** Context time of the last cold-gas RCS thrust burst (−∞ before the first). */
  getLastRcsThrustAt(): number {
    return this.lastRcsThrustAt;
  }

  // -- Spec 37 Phase 4: garage terminal transaction cues --------------------------

  /**
   * Cash-register chime for a completed upgrade purchase: a bright square
   * 1568 Hz "ka-chick" transient followed by a 2093/3136 Hz bell tail —
   * the workshop saying "deal struck". Headless-safe (mock-backed ctx).
   */
  playCashRegisterChime(): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.01;

    // Strike transient: short square blip.
    const strike = ctx.createOscillator();
    strike.type = 'square';
    strike.frequency.setValueAtTime(1568, t0);
    const strikeGain = ctx.createGain();
    strikeGain.gain.setValueAtTime(0, t0);
    strikeGain.gain.linearRampToValueAtTime(BASE_LEVEL.oneShot * 0.35, t0 + 0.004);
    strikeGain.gain.exponentialRampToValueAtTime(SILENT, t0 + 0.09);
    strike.connect(strikeGain);
    strikeGain.connect(this.sfxBus!);
    strike.start(t0);
    strike.stop(t0 + 0.11);

    // Bell tail: fundamental + fifth, staggered like a hanging register bell.
    const bell = (freq: number, offset: number, decay: number, level: number): void => {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t0 + offset);
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0, t0 + offset);
      gain.gain.linearRampToValueAtTime(level, t0 + offset + 0.006);
      gain.gain.exponentialRampToValueAtTime(SILENT, t0 + offset + decay);
      osc.connect(gain);
      gain.connect(this.sfxBus!);
      osc.start(t0 + offset);
      osc.stop(t0 + offset + decay + 0.05);
    };
    bell(2093, 0.06, 0.55, BASE_LEVEL.oneShot * 0.45);
    bell(3136, 0.06, 0.85, BASE_LEVEL.oneShot * 0.16);

    void this.resumeIfSuspended();
  }

  /**
   * Pneumatic clank for the hydraulic lift / garage modal cycling: a
   * band-passed air bleed (1.2 kHz, ~140 ms) closed by a metallic 130 → 72 Hz
   * frame thud — the sound of the platform locking under the rover.
   */
  playPneumaticClank(): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.005;

    const bleed = this.createNoiseSource();
    if (bleed !== null) {
      const band = ctx.createBiquadFilter();
      band.type = 'bandpass';
      band.frequency.setValueAtTime(1200, t0);
      band.frequency.exponentialRampToValueAtTime(420, t0 + 0.14);
      const bleedGain = ctx.createGain();
      bleedGain.gain.setValueAtTime(BASE_LEVEL.oneShot * 0.22, t0);
      bleedGain.gain.exponentialRampToValueAtTime(SILENT, t0 + 0.14);
      bleed.connect(band);
      band.connect(bleedGain);
      bleedGain.connect(this.sfxBus!);
      bleed.start(t0);
      bleed.stop(t0 + 0.16);
    }

    const thud = ctx.createOscillator();
    thud.type = 'sine';
    thud.frequency.setValueAtTime(130, t0 + 0.06);
    thud.frequency.exponentialRampToValueAtTime(72, t0 + 0.18);
    const thudGain = ctx.createGain();
    thudGain.gain.setValueAtTime(0, t0 + 0.06);
    thudGain.gain.linearRampToValueAtTime(BASE_LEVEL.oneShot * 0.5, t0 + 0.068);
    thudGain.gain.exponentialRampToValueAtTime(SILENT, t0 + 0.24);
    thud.connect(thudGain);
    thudGain.connect(this.sfxBus!);
    thud.start(t0 + 0.06);
    thud.stop(t0 + 0.28);

    void this.resumeIfSuspended();
  }

  /**
   * Welding buzz for component mounting: a detuned sawtooth pair beating
   * around 190 Hz through a gritty bandpass, amplitude wobbling over ~0.4 s
   * like an arc catching on chassis steel.
   */
  playWeldingBuzz(): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.01;
    const DUR = 0.4;

    const buzz = (freq: number, level: number): void => {
      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(freq, t0);
      osc.frequency.linearRampToValueAtTime(freq * 1.06, t0 + DUR);
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0, t0);
      gain.gain.linearRampToValueAtTime(level, t0 + 0.03);
      // Arc flicker: two wobble humps before the cutoff.
      gain.gain.linearRampToValueAtTime(level * 0.55, t0 + DUR * 0.45);
      gain.gain.linearRampToValueAtTime(level * 0.9, t0 + DUR * 0.75);
      gain.gain.exponentialRampToValueAtTime(SILENT, t0 + DUR);
      osc.connect(gain);
      // Gritty bandpass shapes the arc buzz before it hits the sfx bus.
      const grit = ctx.createBiquadFilter();
      grit.type = 'bandpass';
      grit.Q.value = 1.4;
      grit.frequency.value = 780;
      gain.connect(grit);
      grit.connect(this.sfxBus!);
      osc.start(t0);
      osc.stop(t0 + DUR + 0.05);
    };
    buzz(190, BASE_LEVEL.oneShot * 0.2);
    buzz(196.5, BASE_LEVEL.oneShot * 0.14); // beat beat against the first

    void this.resumeIfSuspended();
  }

  /**
   * Spec 38 Phase 3: Low-frequency seismic rumble (35--65 Hz) for the rotary
   * core drill rig. An oscillating deep sine wave modulated across the bedrock
   * band with low-pass dampening, simulating deep crustal vibrations.
   */
  playDrillSeismicRumble(durationS = 1.8): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.01;
    const dur = Math.max(0.2, durationS);

    const osc = ctx.createOscillator();
    osc.type = 'sine';
    // Frequency sweeps/oscillates within the 35--65 Hz band
    osc.frequency.setValueAtTime(35, t0);
    osc.frequency.linearRampToValueAtTime(65, t0 + dur * 0.4);
    osc.frequency.linearRampToValueAtTime(42, t0 + dur);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, t0);
    gain.gain.linearRampToValueAtTime(BASE_LEVEL.oneShot * 0.45, t0 + 0.08);
    gain.gain.exponentialRampToValueAtTime(SILENT, t0 + dur);

    const lowpass = ctx.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.frequency.setValueAtTime(120, t0);

    osc.connect(gain);
    gain.connect(lowpass);
    lowpass.connect(this.sfxBus!);

    osc.start(t0);
    osc.stop(t0 + dur + 0.05);

    void this.resumeIfSuspended();
  }

  /**
   * Spec 38 Phase 3: Metallic stone shearing sound: high-torque carbide cutter
   * teeth grinding into hard basalt rock. Gritty bandpass filtered sawtooth pair.
   */
  playDrillStoneShearing(durationS = 1.5): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.01;
    const dur = Math.max(0.2, durationS);

    const saw = ctx.createOscillator();
    saw.type = 'sawtooth';
    saw.frequency.setValueAtTime(220, t0);
    saw.frequency.linearRampToValueAtTime(290, t0 + dur);

    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.Q.value = 2.8;
    band.frequency.setValueAtTime(950, t0);
    band.frequency.linearRampToValueAtTime(1400, t0 + dur);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, t0);
    gain.gain.linearRampToValueAtTime(BASE_LEVEL.oneShot * 0.32, t0 + 0.05);
    gain.gain.exponentialRampToValueAtTime(SILENT, t0 + dur);

    saw.connect(band);
    band.connect(gain);
    gain.connect(this.sfxBus!);

    saw.start(t0);
    saw.stop(t0 + dur + 0.05);

    void this.resumeIfSuspended();
  }

  /**
   * Spec 38 Phase 3: Pneumatic spoils discharge: high-pressure air puff
   * venting pulverized rock dust and basalt spoils through the discharge chute.
   */
  playDrillSpoilsDischarge(): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.005;

    const noise = this.createNoiseSource();
    if (noise !== null) {
      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(2400, t0);
      filter.frequency.exponentialRampToValueAtTime(380, t0 + 0.35);

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(BASE_LEVEL.oneShot * 0.28, t0);
      gain.gain.exponentialRampToValueAtTime(SILENT, t0 + 0.35);

      noise.connect(filter);
      filter.connect(gain);
      gain.connect(this.sfxBus!);

      noise.start(t0);
      noise.stop(t0 + 0.4);
    }

    void this.resumeIfSuspended();
  }

  /**
   * Spec 38 Phase 3: Complete drilling pulse audio sequence combining low-frequency
   * seismic rumble, metallic stone shearing, and pneumatic spoils discharge.
   */
  playDrillPulse(durationS = 1.8): void {
    this.playDrillSeismicRumble(durationS);
    this.playDrillStoneShearing(durationS * 0.85);
    this.playDrillSpoilsDischarge();
  }

  /**
   * Spec 38 Phase 4: Autoclave & Sintering Unit on Tier 2.
   * Heavy hydraulic compaction press (85 Hz -> 38 Hz exponential thud)
   * coupled with a high-temperature thermal steam / pressure vent hiss.
   */
  playAutoclaveSinter(durationS = 1.2): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.01;

    // 1. Compaction hydraulic press: heavy low-frequency punch
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(85, t0);
    osc.frequency.exponentialRampToValueAtTime(38, t0 + durationS * 0.7);

    const pressGain = ctx.createGain();
    pressGain.gain.setValueAtTime(0, t0);
    pressGain.gain.linearRampToValueAtTime(BASE_LEVEL.oneShot * 0.45, t0 + 0.03);
    pressGain.gain.exponentialRampToValueAtTime(SILENT, t0 + durationS);

    osc.connect(pressGain);
    pressGain.connect(this.sfxBus!);
    osc.start(t0);
    osc.stop(t0 + durationS + 0.05);

    // 2. High-temperature sintering hiss / pressure vent
    const noise = this.createNoiseSource();
    if (noise !== null) {
      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(1400, t0);
      filter.frequency.exponentialRampToValueAtTime(450, t0 + durationS * 0.8);
      filter.Q.value = 2.5;

      const hissGain = ctx.createGain();
      hissGain.gain.setValueAtTime(0, t0);
      hissGain.gain.linearRampToValueAtTime(BASE_LEVEL.oneShot * 0.25, t0 + 0.05);
      hissGain.gain.exponentialRampToValueAtTime(SILENT, t0 + durationS * 0.8);

      noise.connect(filter);
      filter.connect(hissGain);
      hissGain.connect(this.sfxBus!);
      noise.start(t0);
      noise.stop(t0 + durationS * 0.8 + 0.05);
    }

    void this.resumeIfSuspended();
  }

  // ---------------------------------------------------------------------------
  // Spec 38 Phase 5: Vertical Elevator Kinematics & Transport Audio
  // ---------------------------------------------------------------------------

  /**
   * Continuous hydraulic motor hum & cable spool whirr during elevator travel:
   * Low-frequency hydraulic drive (55 -> 120 Hz) with harmonic cable friction.
   */
  playElevatorMove(speedRatio = 1.0): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.005;
    const dur = 0.35;
    const ratio = Math.max(0.1, Math.min(1.0, speedRatio));

    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(55 * ratio, t0);
    osc.frequency.linearRampToValueAtTime(75 * ratio, t0 + dur);

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(180, t0);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, t0);
    gain.gain.linearRampToValueAtTime(BASE_LEVEL.oneShot * 0.18, t0 + 0.05);
    gain.gain.exponentialRampToValueAtTime(SILENT, t0 + dur);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(this.sfxBus!);

    osc.start(t0);
    osc.stop(t0 + dur + 0.02);
    void this.resumeIfSuspended();
  }

  /**
   * Elevator arrival lock: pneumatic brake engage (heavy clamp) + 2-tone chime
   * (440 Hz -> 880 Hz) indicating platform arrival at target floor.
   */
  playElevatorArrive(): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.005;

    // 1. Pneumatic brake clamping thud
    this.playPneumaticClank();

    // 2. Clear harmonic arrival chime (440 -> 880 Hz bell tone)
    const bell = ctx.createOscillator();
    bell.type = 'sine';
    bell.frequency.setValueAtTime(440, t0 + 0.1);
    bell.frequency.setValueAtTime(880, t0 + 0.22);

    const bellGain = ctx.createGain();
    bellGain.gain.setValueAtTime(0, t0);
    bellGain.gain.setValueAtTime(BASE_LEVEL.oneShot * 0.25, t0 + 0.1);
    bellGain.gain.exponentialRampToValueAtTime(SILENT, t0 + 0.6);

    bell.connect(bellGain);
    bellGain.connect(this.sfxBus!);

    bell.start(t0 + 0.1);
    bell.stop(t0 + 0.65);
    void this.resumeIfSuspended();
  }

  /**
   * Elevator call button press: crisp 1,200 Hz acknowledgment beep.
   */
  playElevatorCall(): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.005;

    const beep = ctx.createOscillator();
    beep.type = 'sine';
    beep.frequency.setValueAtTime(1200, t0);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, t0);
    gain.gain.linearRampToValueAtTime(BASE_LEVEL.oneShot * 0.2, t0 + 0.01);
    gain.gain.exponentialRampToValueAtTime(SILENT, t0 + 0.12);

    beep.connect(gain);
    gain.connect(this.sfxBus!);

    beep.start(t0);
    beep.stop(t0 + 0.14);
    void this.resumeIfSuspended();
  }

  // ---------------------------------------------------------------------------
  // Spec 39 Phase 5: Colony Base Infrastructure Audio Ambience
  // ---------------------------------------------------------------------------

  /**
   * Gentle hydro-pump hum (72 Hz fundamental + 144 Hz soft harmonic) and
   * bubbling water filtration (680 Hz Q=4.5 band-passed percolation modulated
   * by a 3.2 Hz LFO) in Tier 1 (Z = -15 m, Spec 39 §3 Phase 5).
   *
   * Accepts a normalized intensity `0..1` or boolean (`true` = 1, `false` = 0),
   * plus an optional `bubbleRateFactor` scaling the filtration percolation rate.
   * Safe before `init()` (remembered and applied when the graph builds) and
   * after `dispose()` (silent no-op).
   */
  setHydroPumpAmbience(intensity: number | boolean, bubbleRateFactor = 1.0): void {
    if (this.disposed) return;
    const level =
      typeof intensity === 'boolean'
        ? intensity
          ? 1
          : 0
        : clamp01(intensity);
    const rate = Number.isFinite(bubbleRateFactor)
      ? Math.max(0.25, Math.min(3.0, bubbleRateFactor))
      : 1.0;
    this.hydroPumpLevel = level;
    this.hydroBubbleRateFactor = rate;
    if (!this.ready()) return;
    const t = this.ctx!.currentTime;
    if (this.hydroBubbleFilter !== null) {
      this.hydroBubbleFilter.frequency.setTargetAtTime(
        HYDRO_BUBBLE_FILTER_HZ * (0.85 + 0.15 * rate),
        t,
        0.1,
      );
    }
    if (this.hydroBubbleLfo !== null) {
      this.hydroBubbleLfo.frequency.setTargetAtTime(
        HYDRO_BUBBLE_LFO_HZ * rate,
        t,
        0.1,
      );
    }
    this.applyDriveGains();
    if (level > 0) void this.resumeIfSuspended();
  }

  /**
   * Discrete bubbling water filtration droplet/burble cue in Tier 1: a soft
   * upward pitch-chirped water bubble (420 Hz → 960 Hz over 65 ms) layered
   * with a resonant 680 Hz (Q = 4.5) liquid filtration burst.
   */
  playHydroFiltrationBubble(intensity = 1.0): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.004;
    const scale = clamp01(Number.isFinite(intensity) ? intensity : 1.0);
    if (scale <= 0) return;
    this.lastHydroBubbleAt = t0;
    this.hydroBubbleCount++;

    // Upward pitch-chirped bubble pop (420 -> 960 Hz sine droplet).
    const drop = ctx.createOscillator();
    drop.type = 'sine';
    drop.frequency.setValueAtTime(420, t0);
    drop.frequency.exponentialRampToValueAtTime(960, t0 + 0.065);
    const dropGain = ctx.createGain();
    dropGain.gain.setValueAtTime(0, t0);
    dropGain.gain.linearRampToValueAtTime(BASE_LEVEL.oneShot * 0.18 * scale, t0 + 0.008);
    dropGain.gain.exponentialRampToValueAtTime(SILENT, t0 + 0.075);
    drop.connect(dropGain);
    dropGain.connect(this.sfxBus!);
    drop.start(t0);
    drop.stop(t0 + 0.09);

    // Resonant liquid filtration burble (680 Hz bandpass, Q = 4.5).
    const burble = this.createNoiseSource();
    if (burble !== null) {
      const band = ctx.createBiquadFilter();
      band.type = 'bandpass';
      band.frequency.setValueAtTime(HYDRO_BUBBLE_FILTER_HZ, t0);
      band.Q.value = HYDRO_BUBBLE_FILTER_Q;
      const burbleGain = ctx.createGain();
      burbleGain.gain.setValueAtTime(BASE_LEVEL.oneShot * 0.12 * scale, t0);
      burbleGain.gain.exponentialRampToValueAtTime(SILENT, t0 + 0.09);
      burble.connect(band);
      band.connect(burbleGain);
      burbleGain.connect(this.sfxBus!);
      burble.start(t0);
      burble.stop(t0 + 0.11);
    }

    void this.resumeIfSuspended();
  }

  /** Current Tier 1 hydro-pump ambience drive level (0..1) — harness readback. */
  getHydroPumpLevel(): number {
    return this.disposed ? 0 : this.hydroPumpLevel;
  }

  /** True while the Tier 1 hydro-pump hum & filtration loop is active. */
  isHydroPumpActive(): boolean {
    return !this.disposed && this.hydroPumpLevel > 0;
  }

  /** Fundamental frequency of the Tier 1 hydro-pump hum (Hz). */
  getHydroPumpFrequencyHz(): number {
    if (this.hydroPumpOsc !== null && !this.disposed) {
      return this.hydroPumpOsc.frequency.value;
    }
    return HYDRO_PUMP_HUM_HZ;
  }

  /** Center frequency of the Tier 1 bubbling water filtration bandpass (Hz). */
  getHydroBubbleFilterFrequencyHz(): number {
    if (this.hydroBubbleFilter !== null && !this.disposed) {
      return this.hydroBubbleFilter.frequency.value;
    }
    return HYDRO_BUBBLE_FILTER_HZ * (0.85 + 0.15 * this.hydroBubbleRateFactor);
  }

  /** Lifetime count of discrete filtration bubble pulses fired since `init()`. */
  getHydroBubbleCount(): number {
    return this.hydroBubbleCount;
  }

  /** Context time of the last filtration bubble pulse (−∞ before first). */
  getLastHydroBubbleAt(): number {
    return this.lastHydroBubbleAt;
  }

  /**
   * High-voltage inverter whine (60 Hz AC fundamental + 120 Hz magnetostriction
   * transformer harmonic) near the Tier 2 subterranean molten-salt battery
   * vaults (Z = -45 m, Spec 39 §3 Phase 5).
   *
   * Accepts a normalized proximity/intensity `0..1` or boolean (`true` = 1,
   * `false` = 0), plus an optional `loadRatio` (`0..1`) that brightens the
   * 120 Hz harmonic filter as electrical transfer increases.
   */
  setInverterWhine(intensity: number | boolean, loadRatio = 0.5): void {
    if (this.disposed) return;
    const level =
      typeof intensity === 'boolean'
        ? intensity
          ? 1
          : 0
        : clamp01(intensity);
    const load = clamp01(Number.isFinite(loadRatio) ? loadRatio : 0.5);
    this.inverterWhineLevel = level;
    this.inverterLoadRatio = load;
    if (!this.ready()) return;
    const t = this.ctx!.currentTime;
    if (this.inverterOsc60 !== null) {
      this.inverterOsc60.frequency.setValueAtTime(INVERTER_FUNDAMENTAL_HZ, t);
    }
    if (this.inverterOsc120 !== null) {
      this.inverterOsc120.frequency.setValueAtTime(INVERTER_HARMONIC_HZ, t);
      this.inverterOsc120.detune.setTargetAtTime(load * 6, t, 0.12);
    }
    if (this.inverterFilter !== null) {
      this.inverterFilter.frequency.setTargetAtTime(360 + load * 360, t, 0.12);
    }
    this.applyDriveGains();
    if (level > 0) void this.resumeIfSuspended();
  }

  /** Current Tier 2 battery-vault inverter whine level (0..1) — readback. */
  getInverterWhineLevel(): number {
    return this.disposed ? 0 : this.inverterWhineLevel;
  }

  /** True while the 60 Hz / 120 Hz battery-vault inverter whine is audible. */
  isInverterWhineActive(): boolean {
    return !this.disposed && this.inverterWhineLevel > 0;
  }

  /** Canonical 60 Hz / 120 Hz inverter oscillator frequencies — readback. */
  getInverterFrequenciesHz(): { fundamentalHz: number; harmonicHz: number } {
    return {
      fundamentalHz:
        this.inverterOsc60 !== null && !this.disposed
          ? this.inverterOsc60.frequency.value
          : INVERTER_FUNDAMENTAL_HZ,
      harmonicHz:
        this.inverterOsc120 !== null && !this.disposed
          ? this.inverterOsc120.frequency.value
          : INVERTER_HARMONIC_HZ,
    };
  }

  /**
   * Solar servo motor rotation click when dual-axis tracking solar arrays
   * adjust alignment toward the sun vector (Spec 39 §3 Phase 5).
   *
   * Acoustic signature:
   *  1. Stepper-ratchet pawl click: 1,450 Hz → 820 Hz square transient over
   *     22 ms topped by a 2.8 kHz high-passed mechanical tick (18 ms).
   *  2. Gimbal actuator micro-whirr: 310 Hz → 360 Hz triangle pulse through
   *     a 600 Hz bandpass filter (Q = 3.0, 48 ms).
   */
  playSolarServoClick(angleDeltaRad = 0.02): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.003;
    const mag = Number.isFinite(angleDeltaRad)
      ? Math.max(0.25, Math.min(1.0, Math.abs(angleDeltaRad) / 0.05))
      : 0.6;
    this.lastSolarServoClickAt = t0;
    this.solarServoClickCount++;

    // 1. Stepper ratchet click (1450 -> 820 Hz square transient).
    const pawl = ctx.createOscillator();
    pawl.type = 'square';
    pawl.frequency.setValueAtTime(SOLAR_SERVO_CLICK_HZ, t0);
    pawl.frequency.exponentialRampToValueAtTime(820, t0 + 0.022);
    const pawlGain = ctx.createGain();
    pawlGain.gain.setValueAtTime(0, t0);
    pawlGain.gain.linearRampToValueAtTime(BASE_LEVEL.oneShot * 0.28 * mag, t0 + 0.002);
    pawlGain.gain.exponentialRampToValueAtTime(SILENT, t0 + 0.028);
    pawl.connect(pawlGain);
    pawlGain.connect(this.sfxBus!);
    pawl.start(t0);
    pawl.stop(t0 + 0.035);

    // High-passed mechanical tick on the pawl edge.
    const tickSrc = this.createNoiseSource();
    if (tickSrc !== null) {
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 2800;
      const tickGain = ctx.createGain();
      tickGain.gain.setValueAtTime(BASE_LEVEL.oneShot * 0.2 * mag, t0);
      tickGain.gain.exponentialRampToValueAtTime(SILENT, t0 + 0.018);
      tickSrc.connect(hp);
      hp.connect(tickGain);
      tickGain.connect(this.sfxBus!);
      tickSrc.start(t0);
      tickSrc.stop(t0 + 0.025);
    }

    // 2. Gimbal actuator gear micro-whirr (310 -> 360 Hz triangle).
    const servo = ctx.createOscillator();
    servo.type = 'triangle';
    servo.frequency.setValueAtTime(SOLAR_SERVO_WHIRR_HZ, t0);
    servo.frequency.linearRampToValueAtTime(360, t0 + 0.045);
    const servoBand = ctx.createBiquadFilter();
    servoBand.type = 'bandpass';
    servoBand.frequency.value = 600;
    servoBand.Q.value = 3.0;
    const servoGain = ctx.createGain();
    servoGain.gain.setValueAtTime(0, t0);
    servoGain.gain.linearRampToValueAtTime(BASE_LEVEL.oneShot * 0.16 * mag, t0 + 0.005);
    servoGain.gain.exponentialRampToValueAtTime(SILENT, t0 + 0.048);
    servo.connect(servoBand);
    servoBand.connect(servoGain);
    servoGain.connect(this.sfxBus!);
    servo.start(t0);
    servo.stop(t0 + 0.055);

    void this.resumeIfSuspended();
  }

  /**
   * Evaluate a solar array tracking slew step (radians): fires
   * {@link playSolarServoClick} when `|angleDeltaRad| >= SOLAR_SERVO_MIN_STEP_RAD`
   * and stays silent once aligned. Returns `true` when a servo click fired.
   */
  updateSolarServoAlignment(angleDeltaRad: number): boolean {
    if (this.disposed || !this.ready()) return false;
    if (!Number.isFinite(angleDeltaRad) || Math.abs(angleDeltaRad) < SOLAR_SERVO_MIN_STEP_RAD) {
      return false;
    }
    this.playSolarServoClick(Math.abs(angleDeltaRad));
    return true;
  }

  /** Lifetime count of solar servo rotation clicks fired since `init()`. */
  getSolarServoClickCount(): number {
    return this.solarServoClickCount;
  }

  /** Context time of the last solar servo rotation click (−∞ before first). */
  getLastSolarServoClickAt(): number {
    return this.lastSolarServoClickAt;
  }

  /**
   * Spatial base-ambience coordinator (Spec 39 §3 Phase 5): updates Tier 1
   * hydro-pump hum & bubbling water filtration (centered at Z = -15 m),
   * Tier 2 60 Hz / 120 Hz battery-vault inverter whine (centered at Z = -45 m),
   * and surface solar servo alignment clicks from a single frame payload.
   */
  updateBaseAmbience(params: BaseAmbienceUpdateParams): void {
    if (this.disposed) return;
    const radial =
      params.radialDistanceM !== undefined && Number.isFinite(params.radialDistanceM)
        ? Math.max(0, params.radialDistanceM)
        : 0;

    // 1. Tier 1 hydro-pump hum & bubbling filtration (Z = -15 m).
    let hydroLevel = this.hydroPumpLevel;
    if (params.hydroPumpIntensity !== undefined && Number.isFinite(params.hydroPumpIntensity)) {
      hydroLevel = clamp01(params.hydroPumpIntensity);
    } else if (
      params.playerElevationM !== undefined &&
      Number.isFinite(params.playerElevationM)
    ) {
      const dz = Math.abs(params.playerElevationM - HYDRO_TIER1_ELEVATION_M);
      const dist = Math.hypot(dz, radial * 0.5);
      hydroLevel = clamp01(1 - dist / HYDRO_AUDIBLE_RADIUS_M);
    }
    if (params.hydroActive === false) hydroLevel = 0;
    this.setHydroPumpAmbience(hydroLevel, params.bubbleRateFactor ?? this.hydroBubbleRateFactor);

    // 2. Tier 2 high-voltage inverter whine (60 Hz / 120 Hz near Z = -45 m).
    let inverterLevel = this.inverterWhineLevel;
    if (params.inverterIntensity !== undefined && Number.isFinite(params.inverterIntensity)) {
      inverterLevel = clamp01(params.inverterIntensity);
    } else if (
      params.playerElevationM !== undefined &&
      Number.isFinite(params.playerElevationM)
    ) {
      const dz = Math.abs(params.playerElevationM - INVERTER_VAULT_ELEVATION_M);
      const dist = Math.hypot(dz, radial * 0.5);
      inverterLevel = clamp01(1 - dist / INVERTER_AUDIBLE_RADIUS_M);
    }
    if (params.inverterActive === false) inverterLevel = 0;
    this.setInverterWhine(inverterLevel, params.inverterLoadRatio ?? this.inverterLoadRatio);

    // 3. Solar servo rotation clicks on array tracking adjustment.
    if (
      params.solarSlewDeltaRad !== undefined &&
      Number.isFinite(params.solarSlewDeltaRad)
    ) {
      this.updateSolarServoAlignment(params.solarSlewDeltaRad);
    }
  }

  /** Snapshot of all Spec 39 Phase 5 base audio states — harness readback. */
  getBaseAmbienceState(): {
    hydroPumpLevel: number;
    hydroPumpFreqHz: number;
    hydroBubbleFilterFreqHz: number;
    hydroBubbleCount: number;
    lastHydroBubbleAt: number;
    inverterWhineLevel: number;
    inverterFundamentalHz: number;
    inverterHarmonicHz: number;
    solarServoClickCount: number;
    lastSolarServoClickAt: number;
  } {
    const inv = this.getInverterFrequenciesHz();
    return {
      hydroPumpLevel: this.getHydroPumpLevel(),
      hydroPumpFreqHz: this.getHydroPumpFrequencyHz(),
      hydroBubbleFilterFreqHz: this.getHydroBubbleFilterFrequencyHz(),
      hydroBubbleCount: this.hydroBubbleCount,
      lastHydroBubbleAt: this.lastHydroBubbleAt,
      inverterWhineLevel: this.getInverterWhineLevel(),
      inverterFundamentalHz: inv.fundamentalHz,
      inverterHarmonicHz: inv.harmonicHz,
      solarServoClickCount: this.solarServoClickCount,
      lastSolarServoClickAt: this.lastSolarServoClickAt,
    };
  }

  // -- internals ---------------------------------------------------------------------

  private chirpTone(offset: number, dur: number, freqStart: number, freqEnd: number): void {
    const ctx = this.ctx!;
    const t0 = ctx.currentTime + 0.01 + offset;
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freqStart, t0);
    if (freqEnd !== freqStart) {
      osc.frequency.exponentialRampToValueAtTime(freqEnd, t0 + dur);
    }
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, t0);
    gain.gain.linearRampToValueAtTime(BASE_LEVEL.oneShot * 0.35, t0 + 0.008);
    gain.gain.exponentialRampToValueAtTime(SILENT, t0 + dur + 0.03);
    osc.connect(gain);
    gain.connect(this.sfxBus!);
    osc.start(t0);
    osc.stop(t0 + dur + 0.05);
  }

  /** Real AudioContext when available; internal mock in CI. */
  private createContext(): Contextish {
    const g = globalThis as { AudioContext?: unknown; window?: unknown };
    const hasAudioContext = typeof g.AudioContext === 'function';
    const hasWindow = typeof g.window !== 'undefined';
    if (hasAudioContext) {
      try {
        const Ctor = g.AudioContext as new () => unknown;
        return new Ctor() as unknown as Contextish;
      } catch {
        /* locked-down context — fall through to the mock */
      }
    } else if (!hasWindow) {
      // Spec 25 §2.5: headless CI (no AudioContext, no window) — mock.
      this.headless = true;
    }
    return new MockAudioContext();
  }

  /** Assemble the full synthesis graph on the given context. */
  private buildGraph(ctx: Contextish): void {
    // -- master chain ---------------------------------------------------------
    this.master = ctx.createGain();
    this.master.connect(ctx.destination);

    this.ambienceBus = ctx.createGain();
    this.ambienceBus.connect(this.master);
    this.musicBus = ctx.createGain();
    this.musicBus.connect(this.master);
    this.sfxBus = ctx.createGain();
    this.sfxBus.connect(this.master);
    this.worldMode = ctx.createGain();
    this.worldMode.connect(this.sfxBus);

    // -- ambience: 48 Hz + 52 Hz sines, 0.15 Hz LFO pulse ----------------------
    const droneMod = ctx.createGain();
    droneMod.connect(this.ambienceBus);
    const droneA = ctx.createOscillator();
    droneA.type = 'sine';
    droneA.frequency.value = DRONE_FREQ_A_HZ;
    const droneAGain = ctx.createGain();
    droneAGain.gain.value = 0.55;
    droneA.connect(droneAGain);
    droneAGain.connect(droneMod);
    const droneB = ctx.createOscillator();
    droneB.type = 'sine';
    droneB.frequency.value = DRONE_FREQ_B_HZ;
    droneB.detune.value = 6;
    const droneBGain = ctx.createGain();
    droneBGain.gain.value = 0.45;
    droneB.connect(droneBGain);
    droneBGain.connect(droneMod);
    // LFO swings the shared drone gain (0.25 ± 0.2 → the slow pulse).
    droneMod.gain.value = 0.55;
    const lfo = ctx.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = DRONE_LFO_HZ;
    const lfoDepth = ctx.createGain();
    lfoDepth.gain.value = 0.2;
    lfo.connect(lfoDepth);
    lfoDepth.connect(droneMod.gain);
    this.ownedVoices.push(droneA, droneB, lfo);
    droneA.start();
    droneB.start();
    lfo.start();

    // -- driving loop: motor whine (saw, speed-steered) -------------------------
    this.motorOsc = ctx.createOscillator();
    this.motorOsc.type = 'sawtooth';
    this.motorOsc.frequency.value = MOTOR_FLOOR_HZ;
    this.motorFilter = ctx.createBiquadFilter();
    this.motorFilter.type = 'lowpass';
    this.motorFilter.frequency.value = 2400;
    this.motorGain = ctx.createGain();
    this.motorGain.gain.value = 0;
    this.motorOsc.connect(this.motorFilter);
    this.motorFilter.connect(this.motorGain);
    this.motorGain.connect(this.worldMode);
    this.ownedVoices.push(this.motorOsc);
    this.motorOsc.start();

    // -- driving loop: regolith crunch (band-passed looped noise) ---------------
    const noise = this.ensureNoiseBuffer(ctx);
    this.crunchSource = ctx.createBufferSource();
    if (noise !== null) this.crunchSource.buffer = noise;
    this.crunchSource.loop = true;
    this.crunchFilter = ctx.createBiquadFilter();
    this.crunchFilter.type = 'bandpass';
    this.crunchFilter.frequency.value = 1100;
    this.crunchFilter.Q.value = 0.9;
    this.crunchGain = ctx.createGain();
    this.crunchGain.gain.value = 0;
    this.crunchSource.connect(this.crunchFilter);
    this.crunchFilter.connect(this.crunchGain);
    this.crunchGain.connect(this.worldMode);
    this.ownedVoices.push(this.crunchSource);
    this.crunchSource.start();

    // -- maglev: linear induction guideway hum (Spec 26 §3.5.2) -----------------
    // Sawtooth carrier (rich induction harmonic stack) steered 120→280 Hz by
    // train speed through a resonant low-pass, with a 9 Hz stator-slot
    // amplitude wobble riding the shared hum gain. Gain-gated: silent while
    // the Apex Express is parked or the line is unbuilt.
    this.maglevHumOsc = ctx.createOscillator();
    this.maglevHumOsc.type = 'sawtooth';
    this.maglevHumOsc.frequency.value =
      MAGLEV_HUM_FLOOR_HZ + this.maglevHumFraction * (MAGLEV_HUM_CEILING_HZ - MAGLEV_HUM_FLOOR_HZ);
    this.maglevHumFilter = ctx.createBiquadFilter();
    this.maglevHumFilter.type = 'lowpass';
    this.maglevHumFilter.frequency.value = 900;
    this.maglevHumFilter.Q.value = 1.8;
    this.maglevHumGain = ctx.createGain();
    this.maglevHumGain.gain.value = 0;
    this.maglevHumOsc.connect(this.maglevHumFilter);
    this.maglevHumFilter.connect(this.maglevHumGain);
    this.maglevHumGain.connect(this.worldMode);
    const humLfo = ctx.createOscillator();
    humLfo.type = 'sine';
    humLfo.frequency.value = MAGLEV_HUM_LFO_HZ;
    const humLfoDepth = ctx.createGain();
    humLfoDepth.gain.value = 0.25;
    humLfo.connect(humLfoDepth);
    humLfoDepth.connect(this.maglevHumGain.gain);
    this.ownedVoices.push(this.maglevHumOsc, humLfo);
    this.maglevHumOsc.start();
    humLfo.start();

    // -- citadel: intrusion klaxon (Spec 26 §3.5.2) ------------------------------
    // 770 Hz saw carrier swung ±110 Hz by a 1.1 Hz square LFO — the physical
    // 660 ↔ 880 two-tone alternation without any wall-clock timer. Gain 0
    // until `setCitadelAlarmActive(true)`; rides the sfx bus (helmet comms).
    this.klaxonOsc = ctx.createOscillator();
    this.klaxonOsc.type = 'sawtooth';
    this.klaxonOsc.frequency.value = KLAXON_BASE_HZ;
    const klaxonMod = ctx.createOscillator();
    klaxonMod.type = 'square';
    klaxonMod.frequency.value = KLAXON_ALTERNATION_HZ;
    const klaxonModDepth = ctx.createGain();
    klaxonModDepth.gain.value = KLAXON_SWING_HZ;
    klaxonMod.connect(klaxonModDepth);
    klaxonModDepth.connect(this.klaxonOsc.frequency);
    this.klaxonGain = ctx.createGain();
    this.klaxonGain.gain.value = 0;
    this.klaxonOsc.connect(this.klaxonGain);
    this.klaxonGain.connect(this.sfxBus);
    this.ownedVoices.push(this.klaxonOsc, klaxonMod);
    this.klaxonOsc.start();
    klaxonMod.start();

    // -- Gauss Needle: capacitor spool whine (Spec 27 §3.5.2 item 1) ----------
    // Dual-oscillator sweep: a triangle carrier and a sub-octave sine both
    // steered across 80→880 Hz by the coil spool ratio, with a 13 Hz jitter
    // LFO riding the shared gain (the charge wobbles like a real bank).
    // Gain-gated: silent while the capacitors are cold (ratio 0).
    const capWhineFreq =
      CAPACITOR_WHINE_FLOOR_HZ +
      this.capWhineRatio * (CAPACITOR_WHINE_CEILING_HZ - CAPACITOR_WHINE_FLOOR_HZ);
    this.capWhineOsc = ctx.createOscillator();
    this.capWhineOsc.type = 'triangle';
    this.capWhineOsc.frequency.value = capWhineFreq;
    this.capWhineSubOsc = ctx.createOscillator();
    this.capWhineSubOsc.type = 'sine';
    this.capWhineSubOsc.frequency.value = capWhineFreq / 2;
    this.capWhineGain = ctx.createGain();
    this.capWhineGain.gain.value = 0;
    this.capWhineOsc.connect(this.capWhineGain);
    const capSubMix = ctx.createGain();
    capSubMix.gain.value = 0.6;
    this.capWhineSubOsc.connect(capSubMix);
    capSubMix.connect(this.capWhineGain);
    const capJitter = ctx.createOscillator();
    capJitter.type = 'sine';
    capJitter.frequency.value = CAPACITOR_WHINE_JITTER_LFO_HZ;
    const capJitterDepth = ctx.createGain();
    capJitterDepth.gain.value = 0.18;
    capJitter.connect(capJitterDepth);
    capJitterDepth.connect(this.capWhineGain.gain);
    this.capWhineGain.connect(this.sfxBus);
    this.ownedVoices.push(this.capWhineOsc, this.capWhineSubOsc, capJitter);
    this.capWhineOsc.start();
    this.capWhineSubOsc.start();
    capJitter.start();

    // -- Gauss Needle: USP intercept klaxon (Spec 27 §3.5.2 item 5) -----------
    // 513.5 Hz saw carrier swung ±73.5 Hz by a 1.25 Hz square LFO — the
    // physical 440 ↔ 587 alternation every 0.4 s without any wall-clock
    // timer. Gain 0 until `setUspKlaxonAlert(true)`; rides the sfx bus
    // (helmet comms) exactly like the Spec 26 citadel klaxon.
    this.uspKlaxonOsc = ctx.createOscillator();
    this.uspKlaxonOsc.type = 'sawtooth';
    this.uspKlaxonOsc.frequency.value = USP_KLAXON_BASE_HZ;
    const uspKlaxonMod = ctx.createOscillator();
    uspKlaxonMod.type = 'square';
    uspKlaxonMod.frequency.value = USP_KLAXON_ALTERNATION_HZ;
    const uspKlaxonModDepth = ctx.createGain();
    uspKlaxonModDepth.gain.value = USP_KLAXON_SWING_HZ;
    uspKlaxonMod.connect(uspKlaxonModDepth);
    uspKlaxonModDepth.connect(this.uspKlaxonOsc.frequency);
    this.uspKlaxonGain = ctx.createGain();
    this.uspKlaxonGain.gain.value = 0;
    this.uspKlaxonOsc.connect(this.uspKlaxonGain);
    this.uspKlaxonGain.connect(this.sfxBus);
    this.ownedVoices.push(this.uspKlaxonOsc, uspKlaxonMod);
    this.uspKlaxonOsc.start();
    uspKlaxonMod.start();

    // -- mining loop: 440 Hz square, 30 Hz tremolo, noise crackle ---------------
    const miningOsc = ctx.createOscillator();
    miningOsc.type = 'square';
    miningOsc.frequency.value = MINING_SQUARE_HZ;
    const tremoloBase = ctx.createGain();
    tremoloBase.gain.value = 0.5;
    miningOsc.connect(tremoloBase);
    const tremolo = ctx.createOscillator();
    tremolo.type = 'sine';
    tremolo.frequency.value = MINING_TREMOLO_HZ;
    const tremoloDepth = ctx.createGain();
    tremoloDepth.gain.value = 0.5;
    tremolo.connect(tremoloDepth);
    tremoloDepth.connect(tremoloBase.gain);
    this.miningGain = ctx.createGain();
    this.miningGain.gain.value = 0;
    tremoloBase.connect(this.miningGain);
    const crackle = ctx.createBufferSource();
    if (noise !== null) crackle.buffer = noise;
    crackle.loop = true;
    crackle.playbackRate.value = 1.7;
    const crackleFilter = ctx.createBiquadFilter();
    crackleFilter.type = 'highpass';
    crackleFilter.frequency.value = 2800;
    const crackleGain = ctx.createGain();
    crackleGain.gain.value = 0.35;
    crackle.connect(crackleFilter);
    crackleFilter.connect(crackleGain);
    crackleGain.connect(this.miningGain);
    this.miningGain.connect(this.worldMode);
    this.ownedVoices.push(miningOsc, tremolo, crackle);
    miningOsc.start();
    tremolo.start();
    crackle.start();

    // -- Spec 39 Phase 5: Tier 1 hydro-pump hum & bubbling water filtration ----
    this.hydroPumpOsc = ctx.createOscillator();
    this.hydroPumpOsc.type = 'sine';
    this.hydroPumpOsc.frequency.value = HYDRO_PUMP_HUM_HZ;
    this.hydroPumpHarmonicOsc = ctx.createOscillator();
    this.hydroPumpHarmonicOsc.type = 'triangle';
    this.hydroPumpHarmonicOsc.frequency.value = HYDRO_PUMP_HARMONIC_HZ;
    const hydroHarmMix = ctx.createGain();
    hydroHarmMix.gain.value = 0.35;
    this.hydroPumpFilter = ctx.createBiquadFilter();
    this.hydroPumpFilter.type = 'lowpass';
    this.hydroPumpFilter.frequency.value = 220;
    this.hydroPumpGain = ctx.createGain();
    this.hydroPumpGain.gain.value = 0;
    this.hydroPumpOsc.connect(this.hydroPumpFilter);
    this.hydroPumpHarmonicOsc.connect(hydroHarmMix);
    hydroHarmMix.connect(this.hydroPumpFilter);
    this.hydroPumpFilter.connect(this.hydroPumpGain);
    this.hydroPumpGain.connect(this.worldMode);
    this.ownedVoices.push(this.hydroPumpOsc, this.hydroPumpHarmonicOsc);
    this.hydroPumpOsc.start();
    this.hydroPumpHarmonicOsc.start();

    this.hydroBubbleSource = ctx.createBufferSource();
    if (noise !== null) this.hydroBubbleSource.buffer = noise;
    this.hydroBubbleSource.loop = true;
    this.hydroBubbleFilter = ctx.createBiquadFilter();
    this.hydroBubbleFilter.type = 'bandpass';
    this.hydroBubbleFilter.frequency.value =
      HYDRO_BUBBLE_FILTER_HZ * (0.85 + 0.15 * this.hydroBubbleRateFactor);
    this.hydroBubbleFilter.Q.value = HYDRO_BUBBLE_FILTER_Q;
    this.hydroBubbleLfo = ctx.createOscillator();
    this.hydroBubbleLfo.type = 'sine';
    this.hydroBubbleLfo.frequency.value = HYDRO_BUBBLE_LFO_HZ * this.hydroBubbleRateFactor;
    const bubbleLfoDepth = ctx.createGain();
    bubbleLfoDepth.gain.value = 220;
    this.hydroBubbleLfo.connect(bubbleLfoDepth);
    bubbleLfoDepth.connect(this.hydroBubbleFilter.frequency);
    this.hydroBubbleGain = ctx.createGain();
    this.hydroBubbleGain.gain.value = 0;
    this.hydroBubbleSource.connect(this.hydroBubbleFilter);
    this.hydroBubbleFilter.connect(this.hydroBubbleGain);
    this.hydroBubbleGain.connect(this.worldMode);
    this.ownedVoices.push(this.hydroBubbleSource, this.hydroBubbleLfo);
    this.hydroBubbleSource.start();
    this.hydroBubbleLfo.start();

    // -- Spec 39 Phase 5: Tier 2 high-voltage inverter whine (60 Hz / 120 Hz) --
    this.inverterOsc60 = ctx.createOscillator();
    this.inverterOsc60.type = 'sine';
    this.inverterOsc60.frequency.value = INVERTER_FUNDAMENTAL_HZ;
    this.inverterOsc120 = ctx.createOscillator();
    this.inverterOsc120.type = 'sawtooth';
    this.inverterOsc120.frequency.value = INVERTER_HARMONIC_HZ;
    const inv60Mix = ctx.createGain();
    inv60Mix.gain.value = 0.65;
    const inv120Mix = ctx.createGain();
    inv120Mix.gain.value = 0.55;
    this.inverterFilter = ctx.createBiquadFilter();
    this.inverterFilter.type = 'lowpass';
    this.inverterFilter.frequency.value = 360 + this.inverterLoadRatio * 360;
    this.inverterFilter.Q.value = 2.4;
    this.inverterGain = ctx.createGain();
    this.inverterGain.gain.value = 0;
    this.inverterOsc60.connect(inv60Mix);
    inv60Mix.connect(this.inverterFilter);
    this.inverterOsc120.connect(inv120Mix);
    inv120Mix.connect(this.inverterFilter);
    this.inverterFilter.connect(this.inverterGain);
    const invRipple = ctx.createOscillator();
    invRipple.type = 'sine';
    invRipple.frequency.value = INVERTER_RIPPLE_LFO_HZ;
    const invRippleDepth = ctx.createGain();
    invRippleDepth.gain.value = 0.08;
    invRipple.connect(invRippleDepth);
    invRippleDepth.connect(this.inverterGain.gain);
    this.inverterGain.connect(this.worldMode);
    this.ownedVoices.push(this.inverterOsc60, this.inverterOsc120, invRipple);
    this.inverterOsc60.start();
    this.inverterOsc120.start();
    invRipple.start();

    // -- music bus: 800 Hz low-pass into the music fader ------------------------
    this.musicFilter = ctx.createBiquadFilter();
    this.musicFilter.type = 'lowpass';
    this.musicFilter.frequency.value = MUSIC_LOWPASS_HZ;
    this.musicFilter.Q.value = 0.7;
    this.musicFilter.connect(this.musicBus);
  }

  private ensureNoiseBuffer(ctx: Contextish): Bufferish | null {
    if (this.noiseBuffer !== null) return this.noiseBuffer;
    try {
      const length = Math.floor(ctx.sampleRate * NOISE_BUFFER_SECONDS);
      const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < length; i++) {
        // Light low-pass shaping (averaged pair) reads less harsh than raw
        // white; the crunch band-pass re-weights it downstream anyway.
        const a = Math.random() * 2 - 1;
        const b = Math.random() * 2 - 1;
        data[i] = (a + b) * 0.5;
      }
      this.noiseBuffer = buffer;
      return buffer;
    } catch {
      return null;
    }
  }

  /** One-shot noise source primed with the baked noise buffer (null in CI
   *  only if the context refused createBuffer). */
  private createNoiseSource(): BufferSourceish | null {
    const ctx = this.ctx;
    if (ctx === null) return null;
    try {
      const source = ctx.createBufferSource();
      const noise = this.ensureNoiseBuffer(ctx);
      if (noise !== null) source.buffer = noise;
      return source;
    } catch {
      return null;
    }
  }

  private applyVolumes(): void {
    if (this.master === null) return;
    const t = this.ctx === null ? 0 : this.ctx.currentTime;
    const shaper = MODE_SHAPERS[this.mode];
    this.master.gain.setTargetAtTime(this.volumes.master, t, 0.04);
    this.ambienceBus!.gain.setTargetAtTime(
      BASE_LEVEL.ambience * this.volumes.ambience * shaper.ambience,
      t,
      0.06,
    );
    this.musicBus!.gain.setTargetAtTime(BASE_LEVEL.music * this.volumes.music, t, 0.06);
    this.sfxBus!.gain.setTargetAtTime(this.volumes.sfx, t, 0.04);
    this.applyDriveGains();
  }

  private applyModeTargets(): void {
    if (this.worldMode === null || this.ctx === null) return;
    const t = this.ctx.currentTime;
    this.worldMode.gain.setTargetAtTime(MODE_SHAPERS[this.mode].world, t, 0.08);
  }

  private applyDriveGains(): void {
    if (this.ctx === null) return;
    const t = this.ctx.currentTime;
    if (this.motorGain !== null) {
      this.motorGain.gain.setTargetAtTime(
        BASE_LEVEL.motor * this.volumes.sfx * this.motorDrive,
        t,
        0.09,
      );
    }
    if (this.crunchGain !== null) {
      this.crunchGain.gain.setTargetAtTime(
        BASE_LEVEL.crunch * this.volumes.sfx * this.crunchDrive,
        t,
        0.12,
      );
    }
    // Maglev induction hum follows the same sfx-fader law (Spec 26 §3.5.2).
    if (this.maglevHumGain !== null) {
      this.maglevHumGain.gain.setTargetAtTime(
        MAGLEV_HUM_BASE_LEVEL * this.volumes.sfx * this.maglevHumDrive,
        t,
        0.15,
      );
    }
    // Gauss Needle capacitor whine: same law, driven by the spool envelope
    // (Spec 27 §3.5.2 item 1). The 13 Hz jitter LFO rides on top of this
    // intrinsic value — additive summation in real Web Audio.
    if (this.capWhineGain !== null) {
      this.capWhineGain.gain.setTargetAtTime(
        BASE_LEVEL.capWhine * this.volumes.sfx * this.capWhineDrive,
        t,
        0.08,
      );
    }
    // Spec 39 Phase 5: Tier 1 hydro-pump hum & bubbling water filtration.
    if (this.hydroPumpGain !== null) {
      this.hydroPumpGain.gain.setTargetAtTime(
        HYDRO_PUMP_BASE_LEVEL * this.volumes.sfx * this.hydroPumpLevel,
        t,
        0.1,
      );
    }
    if (this.hydroBubbleGain !== null) {
      this.hydroBubbleGain.gain.setTargetAtTime(
        HYDRO_BUBBLE_BASE_LEVEL * this.volumes.sfx * this.hydroPumpLevel,
        t,
        0.1,
      );
    }
    // Spec 39 Phase 5: Tier 2 60 Hz / 120 Hz battery-vault inverter whine.
    if (this.inverterGain !== null) {
      this.inverterGain.gain.setTargetAtTime(
        INVERTER_WHINE_BASE_LEVEL * this.volumes.sfx * this.inverterWhineLevel,
        t,
        0.1,
      );
    }
  }

  /** Self-rescheduling generative-chord timer (12–20 s, unref'd in Node). */
  private scheduleNextChord(): void {
    if (this.disposed || this.ctx === null) return;
    const gapMs =
      (MUSIC_MIN_GAP_S + Math.random() * (MUSIC_MAX_GAP_S - MUSIC_MIN_GAP_S)) * 1000;
    this.musicTimer = setTimeout(() => {
      this.musicTimer = null;
      if (this.disposed) return;
      this.playGenerativeChord();
      this.scheduleNextChord();
    }, gapMs);
    const handle = this.musicTimer as unknown as { unref?: () => void };
    if (typeof handle.unref === 'function') handle.unref();
  }

  /**
   * One pentatonic chord (3 voices: sine, sine, triangle) through the
   * 800 Hz low-pass with the 2.5 s / 4.0 s envelope. A2-rooted minor
   * pentatonic — the intervals never clash, so consecutive chords always
   * sit together no matter how the walk wanders.
   */
  playGenerativeChord(): void {
    if (!this.ready()) return;
    const ctx = this.ctx!;
    if (this.musicFilter === null) return;
    const t0 = ctx.currentTime + 0.05;

    const degree = Math.floor(Math.random() * MUSIC_PENTA_STEPS.length);
    const voiceDegrees = [degree, (degree + 2) % 5, (degree + 3) % 5];
    const voiceTypes = ['sine', 'sine', 'triangle'] as const;
    for (let i = 0; i < voiceDegrees.length; i++) {
      const d = voiceDegrees[i]!;
      // Wrap the pentatonic walk upward an octave past 5 degrees.
      const semitones = MUSIC_PENTA_STEPS[d]! + (i > 0 && d < degree ? 12 : 0);
      const freq = MUSIC_PENTA_ROOT_HZ * Math.pow(2, semitones / 12) * (i === 2 ? 2 : 1);
      const osc = ctx.createOscillator();
      osc.type = voiceTypes[i]!;
      osc.frequency.value = freq;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0, t0);
      gain.gain.linearRampToValueAtTime(0.22, t0 + MUSIC_ATTACK_S);
      gain.gain.linearRampToValueAtTime(0, t0 + MUSIC_ATTACK_S + MUSIC_DECAY_S);
      osc.connect(gain);
      gain.connect(this.musicFilter);
      osc.start(t0);
      osc.stop(t0 + MUSIC_ATTACK_S + MUSIC_DECAY_S + 0.1);
    }
    void this.resumeIfSuspended();
  }

  /** Autoplay policy: resume on the first pointer/key gesture (once). */
  private attachAutoplayHandlers(): void {
    const g = globalThis as {
      window?: {
        addEventListener?: (type: string, fn: unknown, opts?: unknown) => void;
        removeEventListener?: (type: string, fn: unknown) => void;
      };
    };
    const win = g.window;
    if (win === undefined || win === null || typeof win.addEventListener !== 'function') {
      return;
    }
    for (const type of ['pointerdown', 'keydown', 'click'] as const) {
      const fn = () => {
        void this.resumeIfSuspended();
      };
      try {
        win.addEventListener(type, fn, { once: true });
        this.gestureHandlers.push({
          target: win as { removeEventListener: (t: string, fn: unknown) => void },
          type,
          fn: fn as unknown,
        });
      } catch {
        /* hostile window — lazy lazy-resume on play calls still applies */
      }
    }
  }

  /**
   * Spec 33 §2.6 — explicit unlock hook for the first user gesture (the boot
   * screen's "TAP TO ENGAGE" banner calls this on mobile Safari/Chrome, where
   * the context stays suspended until a real touch happens). Safe to call any
   * time, from anywhere: pre-init, running, or headless (mock context) — it
   * never rejects, so a gesture handler can fire-and-forget without an
   * unhandled promise rejection.
   */
  resume(): Promise<void> {
    return this.resumeIfSuspended();
  }

  /** True once the context reports `running` (audio actually audible). */
  isAudioRunning(): boolean {
    return this.ctx !== null && this.ctx.state === 'running';
  }

  /** Resume a suspended context; silently ignores rejections (pre-gesture). */
  private async resumeIfSuspended(): Promise<void> {
    const ctx = this.ctx;
    if (ctx === null || this.disposed) return;
    if (ctx.state === 'running') return;
    try {
      await ctx.resume();
    } catch {
      /* autoplay still blocked — the gesture handler retries */
    }
  }

  /** Graph ready flag for the public surface (false pre-init / post-dispose). */
  private ready(): boolean {
    return !this.disposed && this.initialized && this.ctx !== null;
  }
}

export default LunarAudioSystem;
