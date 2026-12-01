/**
 * HunterAudioSystem.ts — NullEngine-safe procedural Web Audio synthesizer
 * (Spec 42 §3 Phase 4 / TASK-PLAY-089d).
 *
 * Zero external MP3/WAV assets: every voice is synthesized from oscillators,
 * noise buffers, filters, and exponential envelopes scheduled on
 * `AudioContext.currentTime` (no wall-clock timers — deterministic graph eval).
 *
 * Five combat voices required by Spec 42:
 *  1. `playBlasterBolt()`     — iconic crisp Star-Wars-inspired blaster "pew"
 *                              (falling saw sweep + high-passed noise crack).
 *  2. `playTitaniumDeflect()`   — metallic Titanium deflection ping (inharmonic
 *                              high-partial sine bell with fast ring decay).
 *  3. `playMicroMissileSalvo()`  — ascending harmonic trill (3 sines sweeping up,
 *                              square-LFO amplitude tremolo).
 *  4. `playTrooperDefeat()`   — trooper defeat thud (bass drop + body-crump noise).
 *  5. `playForgeAnvil()`      — Forge anvil clang (strike noise burst +
 *                              inharmonic metallic partial bell).
 *
 * Strict invariants:
 * - 100% headless-safe: when `window.AudioContext` is absent (Node/NullEngine
 *   smoke suites under `npx tsx`), the constructor, `unlock()`, all five play
 *   methods, `update()`, and `dispose()` must run without throwing. Playback
 *   is mirrored into a pure counter ledger (`getPlayCount`, `lastSound`) so
 *   wiring can be asserted without any audio device.
 * - TypeScript strict compliance (verbatimModuleSyntax, import type).
 */

/** The five Spec 42 combat voices tracked by the canonical 5-key ledger. */
export type HunterCombatVoiceName =
  | 'blaster_bolt'
  | 'titanium_deflect'
  | 'micro_missiles'
  | 'trooper_defeat'
  | 'forge_anvil';

/**
 * Canonical voice names playable through this system. `discovery_chime`
 * (Spec 41 Phase 2 landmark discovery) is mirrored in the per-voice play
 * counter map but deliberately kept out of the fixed 5-key combat ledger.
 */
export type HunterVoiceName = HunterCombatVoiceName | 'discovery_chime';

/** Physics state subset the audio system may react to (jetpack hum hook). */
export interface HunterAudioPhysicsState {
  isGrounded: boolean;
  jetpackFuel: number;
}

/**
 * Spec 42 voice synthesis constants. Exported so smoke suites can assert the
 * documented voice composition without touching an AudioContext.
 */
export const HUNTER_AUDIO_VOICES = {
  blaster_bolt: {
    kind: 'saw-sweep',
    startFreq: 1150,
    endFreq: 90,
    durationS: 0.14,
    lowpassHz: 3000,
    noiseCrackS: 0.03,
  },
  titanium_deflect: {
    kind: 'metallic-ping',
    partialsHz: [2500, 3950, 5300],
    durationS: 0.5,
  },
  micro_missiles: {
    kind: 'ascending-trill',
    baseFreqs: [660, 780, 990],
    sweepMultiplier: 2.6,
    trillRateHz: 26,
    durationS: 0.55,
  },
  trooper_defeat: {
    kind: 'bass-thud',
    startFreq: 130,
    endFreq: 42,
    durationS: 0.32,
    noiseLowpassHz: 500,
  },
  forge_anvil: {
    kind: 'anvil-clang',
    baseHz: 320,
    inharmonicRatios: [1, 2.41, 3.76, 6.85],
    durationS: 0.9,
    strikeNoiseS: 0.02,
  },
  discovery_chime: {
    kind: 'discovery-arpeggio',
    partialsHz: [523.25, 659.26, 783.99],
    staggerS: 0.12,
    durationS: 0.65,
  },
} as const;

export class HunterAudioSystem {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private sfxGain: GainNode | null = null;
  private isInitialized = false;

  /** Headless playback ledger (always maintained, audio device or not). */
  private readonly _playCounts: Map<HunterVoiceName, number> = new Map();
  private _lastSound: HunterVoiceName | null = null;

  constructor() {
    const Ctor = resolveAudioContextCtor();
    if (Ctor) {
      try {
        this.ctx = new Ctor();
        this.masterGain = this.ctx.createGain();
        this.masterGain.gain.value = 0.5;
        this.masterGain.connect(this.ctx.destination);

        // Dedicated SFX bus so combat voices never fight a future music bed.
        this.sfxGain = this.ctx.createGain();
        this.sfxGain.gain.value = 1.0;
        this.sfxGain.connect(this.masterGain);
      } catch {
        // AudioContext construction can throw (no device / autoplay policy).
        this.ctx = null;
        this.masterGain = null;
        this.sfxGain = null;
      }
    }
  }

  /** True when running without any Web Audio device (NullEngine/headless). */
  public get isHeadless(): boolean {
    return this.ctx === null;
  }

  /** True once `unlock()` has resumed the context at least once. */
  public get unlocked(): boolean {
    return this.isInitialized;
  }

  /** Most recent voice played (headless-observable wiring signal). */
  public get lastSound(): HunterVoiceName | null {
    return this._lastSound;
  }

  /** Number of times a voice has been triggered (0 if never). */
  public getPlayCount(voice: HunterVoiceName): number {
    return this._playCounts.get(voice) ?? 0;
  }

  /**
   * Snapshot of the five combat voices ledger (Spec 42). Discovery and other
   * utility voices are counted via `getPlayCount(name)` but not in this map.
   */
  public getPlayLedger(): Record<HunterCombatVoiceName, number> {
    return {
      blaster_bolt: this.getPlayCount('blaster_bolt'),
      titanium_deflect: this.getPlayCount('titanium_deflect'),
      micro_missiles: this.getPlayCount('micro_missiles'),
      trooper_defeat: this.getPlayCount('trooper_defeat'),
      forge_anvil: this.getPlayCount('forge_anvil'),
    };
  }

  /** Resume the AudioContext on the first user gesture (autoplay unlock). */
  async unlock(): Promise<void> {
    if (!this.ctx) return;
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }
    this.isInitialized = true;
  }

  /** Master volume in [0, 1]. */
  public setMasterVolume(v: number): void {
    if (this.masterGain) {
      this.masterGain.gain.value = Math.max(0, Math.min(1, v));
    }
  }

  // ==========================================================================
  // SPEC 42 COMBAT VOICES
  // ==========================================================================

  /**
   * Iconic crisp blaster bolt: fast falling saw sweep (1150 Hz -> 90 Hz)
   * through a lowpass, plus a 30 ms high-passed noise "crack" at the muzzle.
   */
  playBlasterBolt(): void {
    this._record('blaster_bolt');
    const ctx = this._live();
    if (!ctx || !this.sfxGain) return;
    const t0 = ctx.currentTime;
    const spec = HUNTER_AUDIO_VOICES.blaster_bolt;

    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(spec.startFreq, t0);
    osc.frequency.exponentialRampToValueAtTime(spec.endFreq, t0 + spec.durationS);

    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(spec.lowpassHz, t0);
    lp.Q.value = 1.2;

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.9, t0);
    env.gain.exponentialRampToValueAtTime(1e-3, t0 + spec.durationS);

    osc.connect(lp).connect(env).connect(this.sfxGain);
    osc.start(t0);
    osc.stop(t0 + spec.durationS + 0.02);

    this._noiseBurst(ctx, this.sfxGain, {
      at: t0,
      duration: spec.noiseCrackS,
      filter: 'highpass',
      freq: 4000,
      peak: 0.35,
    });
  }

  /**
   * Metallic Titanium deflection ping: three inharmonic high sine partials
   * (2500/3950/5300 Hz) with a fast attack and long shimmering decay.
   */
  playTitaniumDeflect(): void {
    this._record('titanium_deflect');
    const ctx = this._live();
    if (!ctx || !this.sfxGain) return;
    const t0 = ctx.currentTime;
    const spec = HUNTER_AUDIO_VOICES.titanium_deflect;

    const env = ctx.createGain();
    env.gain.setValueAtTime(1e-4, t0);
    env.gain.linearRampToValueAtTime(0.55, t0 + 0.005);
    env.gain.exponentialRampToValueAtTime(1e-3, t0 + spec.durationS);
    env.connect(this.sfxGain);

    const gains = [0.6, 0.35, 0.18];
    for (let i = 0; i < spec.partialsHz.length; i++) {
      const hz = spec.partialsHz[i];
      const g = gains[i] ?? 0.1;
      if (hz === undefined) continue;
      const osc = ctx.createOscillator();
      osc.type = i === 2 ? 'triangle' : 'sine';
      osc.frequency.setValueAtTime(hz, t0);
      osc.frequency.exponentialRampToValueAtTime(hz * 0.92, t0 + spec.durationS);
      const pg = ctx.createGain();
      pg.gain.value = g;
      osc.connect(pg).connect(env);
      osc.start(t0);
      osc.stop(t0 + spec.durationS + 0.02);
    }
  }

  /**
   * Micro-Missile Salvo launch: three sines ascending ×2.6 over 0.55 s, amplitude
   * tremolo from a 26 Hz square LFO — the micro-missile flock "trill".
   */
  playMicroMissileSalvo(): void {
    this._record('micro_missiles');
    const ctx = this._live();
    if (!ctx || !this.sfxGain) return;
    const t0 = ctx.currentTime;
    const spec = HUNTER_AUDIO_VOICES.micro_missiles;

    const bus = ctx.createGain();
    bus.gain.setValueAtTime(1e-4, t0);
    bus.gain.linearRampToValueAtTime(0.32, t0 + 0.06);
    bus.gain.exponentialRampToValueAtTime(1e-3, t0 + spec.durationS);

    // Trill: square LFO modulates the bus gain around its center level.
    const lfo = ctx.createOscillator();
    lfo.type = 'square';
    lfo.frequency.value = spec.trillRateHz;
    const lfoDepth = ctx.createGain();
    lfoDepth.gain.value = 0.35;
    lfo.connect(lfoDepth).connect(bus.gain);

    bus.connect(this.sfxGain);
    lfo.start(t0);
    lfo.stop(t0 + spec.durationS + 0.02);

    for (let i = 0; i < spec.baseFreqs.length; i++) {
      const base = spec.baseFreqs[i];
      if (base === undefined) continue;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(base, t0);
      osc.frequency.exponentialRampToValueAtTime(
        base * spec.sweepMultiplier,
        t0 + spec.durationS,
      );
      const pg = ctx.createGain();
      pg.gain.value = 0.4 / (i + 1);
      osc.connect(pg).connect(bus);
      osc.start(t0);
      osc.stop(t0 + spec.durationS + 0.02);
    }
  }

  /**
   * Trooper defeat thud: 130 Hz -> 42 Hz bass drop with a low-passed noise
   * "body crump" layered underneath.
   */
  playTrooperDefeat(): void {
    this._record('trooper_defeat');
    const ctx = this._live();
    if (!ctx || !this.sfxGain) return;
    const t0 = ctx.currentTime;
    const spec = HUNTER_AUDIO_VOICES.trooper_defeat;

    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(spec.startFreq, t0);
    osc.frequency.exponentialRampToValueAtTime(spec.endFreq, t0 + spec.durationS * 0.85);

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.9, t0);
    env.gain.exponentialRampToValueAtTime(1e-3, t0 + spec.durationS);

    osc.connect(env).connect(this.sfxGain);
    osc.start(t0);
    osc.stop(t0 + spec.durationS + 0.02);

    this._noiseBurst(ctx, this.sfxGain, {
      at: t0,
      duration: 0.09,
      filter: 'lowpass',
      freq: spec.noiseLowpassHz,
      peak: 0.4,
    });
  }

  /**
   * Alloy Foundry anvil clang: 20 ms strike noise burst into four inharmonic
   * metallic partials (ratios 1 / 2.41 / 3.76 / 6.85 over 320 Hz) with a long
   * ringing decay.
   */
  playForgeAnvil(): void {
    this._record('forge_anvil');
    const ctx = this._live();
    if (!ctx || !this.sfxGain) return;
    const t0 = ctx.currentTime;
    const spec = HUNTER_AUDIO_VOICES.forge_anvil;

    this._noiseBurst(ctx, this.sfxGain, {
      at: t0,
      duration: spec.strikeNoiseS,
      filter: 'bandpass',
      freq: 2200,
      peak: 0.8,
    });

    const env = ctx.createGain();
    env.gain.setValueAtTime(1e-4, t0);
    env.gain.linearRampToValueAtTime(0.5, t0 + 0.004);
    env.gain.exponentialRampToValueAtTime(1e-3, t0 + spec.durationS);
    env.connect(this.sfxGain);

    const partialGains = [0.5, 0.34, 0.24, 0.12];
    for (let i = 0; i < spec.inharmonicRatios.length; i++) {
      const ratio = spec.inharmonicRatios[i];
      const g = partialGains[i] ?? 0.1;
      if (ratio === undefined) continue;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(spec.baseHz * ratio, t0);
      // Slight downward detune per partial keeps the bell from sounding sterile.
      osc.frequency.exponentialRampToValueAtTime(
        spec.baseHz * ratio * 0.985,
        t0 + spec.durationS,
      );
      const pg = ctx.createGain();
      pg.gain.value = g;
      osc.connect(pg).connect(env);
      osc.start(t0);
      osc.stop(t0 + spec.durationS + 0.02);
    }
  }

  /**
   * Landmark discovery chime (Spec 41 Phase 2): bright ascending three-bell
   * arpeggio (C5 → E5 → G5) — staggered sine bells with fast attack and
   * shimmering decay, no wall-clock timers.
   */
  playDiscoveryChime(): void {
    this._record('discovery_chime');
    const ctx = this._live();
    if (!ctx || !this.sfxGain) return;
    const t0 = ctx.currentTime;
    const spec = HUNTER_AUDIO_VOICES.discovery_chime;

    const bellGains = [0.5, 0.42, 0.36];
    for (let i = 0; i < spec.partialsHz.length; i++) {
      const hz = spec.partialsHz[i];
      if (hz === undefined) continue;
      const start = t0 + i * spec.staggerS;

      const env = ctx.createGain();
      env.gain.setValueAtTime(1e-4, start);
      env.gain.linearRampToValueAtTime(bellGains[i] ?? 0.3, start + 0.008);
      env.gain.exponentialRampToValueAtTime(1e-3, start + spec.durationS);
      env.connect(this.sfxGain);

      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(hz, start);
      osc.connect(env);
      osc.start(start);
      osc.stop(start + spec.durationS + 0.02);

      // Soft octave-below doubling gives the bell a warm foundry body.
      const sub = ctx.createOscillator();
      sub.type = 'triangle';
      sub.frequency.setValueAtTime(hz / 2, start);
      const subGain = ctx.createGain();
      subGain.gain.value = 0.25;
      sub.connect(subGain).connect(env);
      sub.start(start);
      sub.stop(start + spec.durationS + 0.02);
    }
  }

  /** Per-frame hook for physics-reactive audio (jetpack hum, future music). */
  update(_state: HunterAudioPhysicsState): void {
    if (!this.ctx || !this.masterGain) return;
    // Reserved: jetpack thruster hum modulation based on physics state.
  }

  public dispose(): void {
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
    this.masterGain = null;
    this.sfxGain = null;
    this.isInitialized = false;
  }

  // ==========================================================================
  // INTERNAL HELPERS
  // ==========================================================================

  private _record(voice: HunterVoiceName): void {
    this._playCounts.set(voice, this.getPlayCount(voice) + 1);
    this._lastSound = voice;
  }

  /** Returns the live AudioContext, or null when headless/suspended-closed. */
  private _live(): AudioContext | null {
    if (!this.ctx || this.ctx.state === 'closed') return null;
    return this.ctx;
  }

  private _noiseBurst(
    ctx: AudioContext,
    dest: AudioNode,
    opts: {
      at: number;
      duration: number;
      filter: BiquadFilterType;
      freq: number;
      peak: number;
    },
  ): void {
    const len = Math.max(1, Math.ceil(ctx.sampleRate * opts.duration));
    const buffer = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < len; i++) {
      // Decaying white noise.
      const decay = 1 - i / len;
      data[i] = (Math.random() * 2 - 1) * decay;
    }

    const src = ctx.createBufferSource();
    src.buffer = buffer;

    const filter = ctx.createBiquadFilter();
    filter.type = opts.filter;
    filter.frequency.value = opts.freq;

    const env = ctx.createGain();
    env.gain.setValueAtTime(opts.peak, opts.at);
    env.gain.exponentialRampToValueAtTime(1e-3, opts.at + opts.duration);

    src.connect(filter).connect(env).connect(dest);
    src.start(opts.at);
    src.stop(opts.at + opts.duration + 0.02);
  }
}

/** Resolve a constructable AudioContext class, or null in headless Node. */
function resolveAudioContextCtor(): (new () => AudioContext) | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    AudioContext?: new () => AudioContext;
    webkitAudioContext?: new () => AudioContext;
  };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}
