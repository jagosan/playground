/**
 * HunterHUD.ts — Titanium combat HUD (Spec 41 Phase 1 base, Spec 42 Phase 4
 * TASK-PLAY-089d combat extension).
 *
 * Layout (Spec 42 §3 Phase 4):
 *  - Center reticle: turns amber on enemy hover, flashes white on hitmarker.
 *  - Bottom-left: Titanium Shield & Health bars + `[Q] Micro-Missile Salvo` charge.
 *  - Top-right: Active Bounty Wave / Objective Tracker + enemy counter +
 *    Credits / Titanium ingots.
 *  - Touch cluster: `[🔥 FIRE]`, `[✨ BIRDS]`, `[🤝 INTERACT]` buttons.
 *
 * Strict invariants:
 * - 100% headless-safe: constructed with a `null` container (Node/NullEngine
 *   smoke suites), every method is a safe no-op and the last-updated combat
 *   snapshot stays readable via `getLastCombat()`.
 * - TypeScript strict compliance (verbatimModuleSyntax, import type).
 */

/** Reticle visual state machine driven by the app's hover/hitmarker logic. */
export type HunterReticleState = 'idle' | 'hover' | 'hit';

/** Combat panel snapshot pushed every frame by `HunterApp`. */
export interface HunterCombatHudData {
  health: number;
  maxHealth: number;
  titaniumShield: number;
  maxTitaniumShield: number;
  /** Remaining Micro-Missile Salvo cooldown in seconds (0 == ready). */
  birdsCooldownS: number;
  /** Full Micro-Missile Salvo cooldown in seconds (charge bar scale). */
  birdsCooldownTotalS: number;
  /** Objective tracker headline (from `getShootoutObjective().title`). */
  objectiveTitle: string;
  /** Quest stage token (`CONTRACT_AVAILABLE`, `WAVE_1_PLAZA`, ...). */
  waveStage: string;
  enemiesRemaining: number;
  enemiesTotal: number;
  credits: number;
  titaniumIngots: number;
  reticle: HunterReticleState;
  showInteractPrompt: boolean;
  interactText?: string;
  isRespawning?: boolean;
  respawnSeconds?: number;
}

/** M1 traversal HUD data (jetpack panel + landmark checklist). */
export interface HunterHUDData {
  jetpackFuel: number;
  altitudeM: number;
  isJetpacking: boolean;
  visitedLandmarks: Readonly<Set<string>>;
  landmarks: readonly { id: string; name: string }[];
  /**
   * Spec 41 Phase 2: transient discovery banner text
   * (e.g. `DISCOVERED: THE SALOON (1/5)`), or null/omitted to hide it.
   */
  discoveryText?: string | null;
}

type HunterHUDCallbacks = {
  onJetpackStart?: () => void;
  onJetpackEnd?: () => void;
  onViewToggle?: () => void;
  /** Touch `[🔥 FIRE]` press. */
  onFire?: () => void;
  /** Touch `[✨ BIRDS]` press. */
  onBirds?: () => void;
  /** Touch `[🤝 INTERACT]` press. */
  onInteract?: () => void;
};

// ============================================================================
// PURE PRESENTATION HELPERS (headless-testable, no DOM)
// ============================================================================

/**
 * Micro-Missile Salvo charge fraction in [0, 1] (1 = ready to fire).
 * A non-positive total cooldown means always-ready.
 */
export function birdsChargeFraction(
  cooldownS: number,
  totalS: number,
): number {
  if (!(totalS > 0)) return 1;
  const c = Math.max(0, cooldownS);
  if (c <= 0) return 1;
  return Math.max(0, Math.min(1, 1 - c / totalS));
}

/** CSS state class for the center reticle (`''` when idle). */
export function reticleCssClass(state: HunterReticleState): string {
  return state === 'hover' ? 'is-hover' : state === 'hit' ? 'is-hit' : '';
}

/** Thousands-grouped integer format (deterministic; no locale dependency). */
export function formatCreditAmount(n: number): string {
  const v = Math.max(0, Math.round(n));
  return String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** Health-bar fill fraction in [0, 1] with NaN/zero-max guards. */
export function barFraction(value: number, max: number): number {
  if (!(max > 0)) return 0;
  return Math.max(0, Math.min(1, value / max));
}

// ============================================================================
// HUD WIDGET
// ============================================================================

export class HunterHUD {
  private container: HTMLElement | null;
  private root: HTMLElement | null = null;
  private fuelBar: HTMLElement | null = null;
  private altitudeReadout: HTMLElement | null = null;
  private landmarkList: HTMLElement | null = null;
  private landmarkTitleEl: HTMLElement | null = null;
  private discoveryBannerEl: HTMLElement | null = null;
  private jetpackBtn: HTMLElement | null = null;
  private viewBtn: HTMLElement | null = null;
  /** Spec 45 §2.2.5: legacy touch clusters (suppressed when overlay active). */
  private touchCluster: HTMLElement | null = null;
  private combatTouchCluster: HTMLElement | null = null;
  private callbacks?: HunterHUDCallbacks;

  // --- Spec 42 Phase 4 combat elements -------------------------------------
  private reticle: HTMLElement | null = null;
  private healthBar: HTMLElement | null = null;
  private titaniumBar: HTMLElement | null = null;
  private birdsFill: HTMLElement | null = null;
  private birdsLabel: HTMLElement | null = null;
  private objectiveTitleEl: HTMLElement | null = null;
  private enemyCounterEl: HTMLElement | null = null;
  private creditsEl: HTMLElement | null = null;
  private ingotsEl: HTMLElement | null = null;
  private interactPromptEl: HTMLElement | null = null;
  private respawnBannerEl: HTMLElement | null = null;

  /** Headless mirrors so wiring can be asserted without any DOM. */
  private _lastCombat: HunterCombatHudData | null = null;
  private _lastData: HunterHUDData | null = null;
  private _hidden = false;

  constructor(
    container: HTMLElement | null,
    callbacks?: HunterHUDCallbacks
  ) {
    this.container = container;
    this.callbacks = callbacks;

    if (typeof document === 'undefined' || !this.container) {
      return;
    }

    this.createRoot();
    this.createJetpackPanel();
    this.createLandmarks();
    this.createControlsHint();
    this.createCombatHud();
    this.createTouchCluster();
  }

  /** True when no DOM container is attached (all renders are no-ops). */
  public isHeadless(): boolean {
    return this.root === null;
  }

  /** Last combat snapshot pushed through `update()` (headless-observable). */
  public getLastCombat(): HunterCombatHudData | null {
    return this._lastCombat;
  }

  /** Last traversal snapshot pushed through `update()`. */
  public getLastData(): HunterHUDData | null {
    return this._lastData;
  }

  private createRoot(): void {
    const root = document.createElement('div');
    root.id = 'hunter-hud';
    root.className = '';
    this.container?.appendChild(root);
    this.root = root;
  }

  private createJetpackPanel(): void {
    if (!this.root) return;

    const panel = document.createElement('div');
    panel.className = 'hunter-jetpack-panel';

    const fuelContainer = document.createElement('div');
    fuelContainer.className = 'hunter-fuel-bar-container';

    this.fuelBar = document.createElement('div');
    this.fuelBar.className = 'hunter-fuel-bar';
    this.fuelBar.style.width = '100%';
    fuelContainer.appendChild(this.fuelBar);

    this.altitudeReadout = document.createElement('div');
    this.altitudeReadout.className = 'hunter-altitude-readout';
    this.altitudeReadout.textContent = 'ALT: 0.0m';

    panel.appendChild(fuelContainer);
    panel.appendChild(this.altitudeReadout);
    this.root.appendChild(panel);
  }

  private createLandmarks(): void {
    if (!this.root) return;

    const container = document.createElement('div');
    container.className = 'hunter-landmarks';

    const title = document.createElement('h3');
    title.textContent = 'Landmarks';
    this.landmarkTitleEl = title;

    this.landmarkList = document.createElement('ul');

    container.appendChild(title);
    container.appendChild(this.landmarkList);
    this.root.appendChild(container);

    // Spec 41 Phase 2 — transient landmark discovery banner (center-top).
    this.discoveryBannerEl = document.createElement('div');
    this.discoveryBannerEl.className = 'hunter-discovery-banner is-hidden';
    this.root.appendChild(this.discoveryBannerEl);
  }

  private createControlsHint(): void {
    if (!this.root) return;

    const hint = document.createElement('div');
    hint.className = 'hunter-controls-hint';

    hint.innerHTML = `
      <div><strong>WASD</strong>: Move &nbsp; <strong>SPACE</strong>: Jetpack &nbsp; <strong>V</strong>: Toggle HUD</div>
      <div><strong>LMB/F</strong>: Fire &nbsp; <strong>Q</strong>: Micro-Missile Salvo &nbsp; <strong>E</strong>: Interact</div>
    `;

    this.root.appendChild(hint);
  }

  /** Build the Spec 42 combat HUD: reticle, bottom-left bars, top-right bounty. */
  private createCombatHud(): void {
    if (!this.root) return;

    // --- Center reticle -----------------------------------------------------
    const reticle = document.createElement('div');
    reticle.id = 'hunter-reticle';
    reticle.className = 'hunter-reticle';
    this.root.appendChild(reticle);
    this.reticle = reticle;

    // --- Bottom-left: health + titanium + birds charge -------------------------
    const combatPanel = document.createElement('div');
    combatPanel.className = 'hunter-combat-panel';

    combatPanel.appendChild(this.createBarRow('hunter-health-row', 'hunter-health-bar', 'HP'));
    combatPanel.appendChild(this.createBarRow('hunter-titanium-row', 'hunter-titanium-bar', 'TITANIUM'));
    this.healthBar = combatPanel.querySelector<HTMLElement>('.hunter-health-bar');
    this.titaniumBar = combatPanel.querySelector<HTMLElement>('.hunter-titanium-bar');

    const birdsRow = document.createElement('div');
    birdsRow.className = 'hunter-birds-row';
    this.birdsLabel = document.createElement('span');
    this.birdsLabel.className = 'hunter-birds-label';
    this.birdsLabel.textContent = '[Q] MICRO-MISSILE SALVO';
    const birdsContainer = document.createElement('div');
    birdsContainer.className = 'hunter-birds-charge';
    this.birdsFill = document.createElement('div');
    this.birdsFill.className = 'hunter-birds-fill';
    birdsContainer.appendChild(this.birdsFill);
    birdsRow.appendChild(this.birdsLabel);
    birdsRow.appendChild(birdsContainer);
    combatPanel.appendChild(birdsRow);

    this.root.appendChild(combatPanel);

    // --- Top-right: bounty wave / objective tracker --------------------------
    const bountyPanel = document.createElement('div');
    bountyPanel.className = 'hunter-bounty-panel';

    this.objectiveTitleEl = document.createElement('div');
    this.objectiveTitleEl.className = 'hunter-objective-title';
    this.objectiveTitleEl.textContent = 'Bounty Hunters\' Syndicate';

    this.enemyCounterEl = document.createElement('div');
    this.enemyCounterEl.className = 'hunter-enemy-counter';
    this.enemyCounterEl.textContent = '⚔ 0/0';

    const ledgerRow = document.createElement('div');
    ledgerRow.className = 'hunter-ledger-row';

    this.creditsEl = document.createElement('span');
    this.creditsEl.className = 'hunter-credits';
    this.creditsEl.textContent = '💳 0 cr';

    this.ingotsEl = document.createElement('span');
    this.ingotsEl.className = 'hunter-ingots';
    this.ingotsEl.textContent = '◆ 0';

    ledgerRow.appendChild(this.creditsEl);
    ledgerRow.appendChild(this.ingotsEl);

    bountyPanel.appendChild(this.objectiveTitleEl);
    bountyPanel.appendChild(this.enemyCounterEl);
    bountyPanel.appendChild(ledgerRow);
    this.root.appendChild(bountyPanel);

    // --- Interact prompt (bottom center, above touch cluster) ----------------
    this.interactPromptEl = document.createElement('div');
    this.interactPromptEl.className = 'hunter-interact-prompt is-hidden';
    this.interactPromptEl.textContent = '[E] Interact';
    this.root.appendChild(this.interactPromptEl);

    // --- Respawn banner (center) ----------------------------------------------
    this.respawnBannerEl = document.createElement('div');
    this.respawnBannerEl.className = 'hunter-respawn-banner is-hidden';
    this.root.appendChild(this.respawnBannerEl);
  }

  private createBarRow(
    rowClass: string,
    fillClass: string,
    label: string,
  ): HTMLElement {
    const row = document.createElement('div');
    row.className = `hunter-bar-row ${rowClass}`;
    const lbl = document.createElement('span');
    lbl.className = 'hunter-bar-label';
    lbl.textContent = label;
    const track = document.createElement('div');
    track.className = 'hunter-bar-track';
    const fill = document.createElement('div');
    fill.className = `hunter-bar-fill ${fillClass}`;
    fill.style.width = '100%';
    track.appendChild(fill);
    row.appendChild(lbl);
    row.appendChild(track);
    return row;
  }

  private createTouchCluster(): void {
    if (!this.root) return;

    const cluster = document.createElement('div');
    cluster.className = 'hunter-touch-cluster right';

    this.jetpackBtn = this.createTouchButton('[🚀 JET]', () => {
      this.callbacks?.onJetpackStart?.();
    });
    // Spec 41 Phase 3: [🚀 JET] is a HOLD button — release extinguishes.
    const jetRelease = (e: Event): void => {
      e.preventDefault();
      this.callbacks?.onJetpackEnd?.();
    };
    this.jetpackBtn.addEventListener('pointerup', jetRelease);
    this.jetpackBtn.addEventListener('pointercancel', jetRelease);
    this.jetpackBtn.addEventListener('mouseup', jetRelease);
    this.viewBtn = this.createTouchButton('[🎥 VIEW]', () => {
      this.callbacks?.onViewToggle?.();
    });

    cluster.appendChild(this.jetpackBtn);
    cluster.appendChild(this.viewBtn);
    this.root.appendChild(cluster);
    this.touchCluster = cluster;

    // Spec 42 Phase 4 combat touch cluster: FIRE / BIRDS / INTERACT.
    const combatCluster = document.createElement('div');
    combatCluster.className = 'hunter-touch-cluster hunter-combat-cluster right';

    const fireBtn = this.createTouchButton('[🔥 FIRE]', () => {
      this.callbacks?.onFire?.();
    });
    fireBtn.classList.add('hunter-fire-btn');

    const birdsBtn = this.createTouchButton('[✨ BIRDS]', () => {
      this.callbacks?.onBirds?.();
    });
    birdsBtn.classList.add('hunter-birds-btn');

    const interactBtn = this.createTouchButton('[🤝 INTERACT]', () => {
      this.callbacks?.onInteract?.();
    });
    interactBtn.classList.add('hunter-interact-btn');

    combatCluster.appendChild(fireBtn);
    combatCluster.appendChild(birdsBtn);
    combatCluster.appendChild(interactBtn);
    this.root.appendChild(combatCluster);
    this.combatTouchCluster = combatCluster;
  }

  /**
   * Spec 45 §2.2.5: hide (or restore) the legacy `.hunter-touch-cluster`
   * panels when the modern `#frontier-touch-controls` overlay is active, so
   * duplicate touch buttons never overlap the glassmorphic action discs.
   * Headless-safe: no-op when no DOM clusters were mounted.
   */
  public setTouchClusterHidden(hidden: boolean): void {
    for (const cluster of [this.touchCluster, this.combatTouchCluster]) {
      if (!cluster) continue;
      cluster.style.display = hidden ? 'none' : '';
      if (hidden) cluster.classList.add('is-hidden');
      else cluster.classList.remove('is-hidden');
    }
  }

  private createTouchButton(label: string, onClick: () => void): HTMLElement {
    const btn = document.createElement('button');
    btn.className = 'hunter-touch-btn';
    btn.textContent = label;
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      onClick();
    });
    btn.addEventListener('touchstart', (e) => {
      e.preventDefault();
      onClick();
    });
    return btn;
  }

  public update(data: HunterHUDData, combat?: HunterCombatHudData): void {
    // Headless mirrors first — always updated regardless of DOM presence.
    this._lastData = data;
    if (combat !== undefined) {
      this._lastCombat = combat;
    }

    if (!this.root || typeof document === 'undefined') return;

    // Update fuel bar
    if (this.fuelBar) {
      const fuelPercent = Math.max(0, Math.min(100, data.jetpackFuel));
      this.fuelBar.style.width = `${fuelPercent}%`;

      // Low fuel warning (<20%)
      if (fuelPercent < 20) {
        this.fuelBar.classList.add('low-fuel');
      } else {
        this.fuelBar.classList.remove('low-fuel');
      }
    }

    // Update altitude readout
    if (this.altitudeReadout) {
      const altStr = `ALT: ${data.altitudeM.toFixed(1)}m`;
      this.altitudeReadout.textContent = altStr;

      // Warning class for very low altitude
      if (data.altitudeM < 5) {
        this.altitudeReadout.classList.add('warning');
      } else {
        this.altitudeReadout.classList.remove('warning');
      }
    }

    // Update landmark checklist (+ X/N counter, Spec 41 Phase 2).
    if (this.landmarkList && data.landmarks.length > 0) {
      if (this.landmarkTitleEl) {
        this.landmarkTitleEl.textContent =
          `Landmarks — ${data.visitedLandmarks.size}/${data.landmarks.length}`;
      }

      this.landmarkList.innerHTML = '';

      for (const landmark of data.landmarks) {
        const li = document.createElement('li');
        li.textContent = landmark.name;

        if (data.visitedLandmarks.has(landmark.id)) {
          li.classList.add('hunter-landmark-checked');
        }

        this.landmarkList.appendChild(li);
      }
    }

    // Spec 41 Phase 2 — transient discovery banner banner (`DISCOVERED: …`).
    if (this.discoveryBannerEl) {
      const bannerText = data.discoveryText ?? null;
      this.discoveryBannerEl.classList.toggle('is-hidden', bannerText === null);
      if (bannerText !== null) {
        this.discoveryBannerEl.textContent = bannerText;
      }
    }

    if (combat !== undefined) {
      this.updateCombat(combat);
    }
  }

  private updateCombat(c: HunterCombatHudData): void {
    // Center reticle: idle / amber hover / white hitmarker flash.
    if (this.reticle) {
      this.reticle.className = `hunter-reticle ${reticleCssClass(c.reticle)}`;
    }

    // Bottom-left bars.
    if (this.healthBar) {
      this.healthBar.style.width = `${barFraction(c.health, c.maxHealth) * 100}%`;
      this.healthBar.classList.toggle('critical', barFraction(c.health, c.maxHealth) < 0.25);
    }
    if (this.titaniumBar) {
      this.titaniumBar.style.width = `${barFraction(c.titaniumShield, c.maxTitaniumShield) * 100}%`;
    }

    // Micro-Missile Salvo charge indicator.
    if (this.birdsFill) {
      const charge = birdsChargeFraction(c.birdsCooldownS, c.birdsCooldownTotalS);
      this.birdsFill.style.width = `${charge * 100}%`;
      this.birdsFill.classList.toggle('ready', charge >= 1);
    }
    if (this.birdsLabel) {
      const ready = birdsChargeFraction(c.birdsCooldownS, c.birdsCooldownTotalS) >= 1;
      this.birdsLabel.textContent = ready
        ? '[Q] MICRO-MISSILE SALVO ✓'
        : `[Q] MICRO-MISSILE SALVO ${c.birdsCooldownS.toFixed(1)}s`;
    }

    // Top-right bounty wave / objective tracker.
    if (this.objectiveTitleEl) {
      this.objectiveTitleEl.textContent = c.objectiveTitle;
      this.objectiveTitleEl.setAttribute('data-stage', c.waveStage);
    }
    if (this.enemyCounterEl) {
      this.enemyCounterEl.textContent =
        c.enemiesTotal > 0
          ? `⚔ ${Math.max(0, c.enemiesRemaining)}/${c.enemiesTotal}`
          : '⚔ —';
    }
    if (this.creditsEl) {
      this.creditsEl.textContent = `💳 ${formatCreditAmount(c.credits)} cr`;
    }
    if (this.ingotsEl) {
      this.ingotsEl.textContent = `◆ ${Math.max(0, c.titaniumIngots)}`;
    }

    // Interact prompt.
    if (this.interactPromptEl) {
      this.interactPromptEl.textContent = c.interactText ?? '[E] Interact';
      this.interactPromptEl.classList.toggle('is-hidden', !c.showInteractPrompt);
    }

    // Respawn banner.
    if (this.respawnBannerEl) {
      const respawning = c.isRespawning === true;
      this.respawnBannerEl.classList.toggle('is-hidden', !respawning);
      if (respawning) {
        const t = Math.max(0, c.respawnSeconds ?? 0);
        this.respawnBannerEl.textContent = `RESPAWNING AT SYNDICATE HALL — T-${t.toFixed(1)}s`;
      }
    }
  }

  public toggleVisibility(): boolean {
    if (!this.root) {
      this._hidden = !this._hidden;
      return !this._hidden;
    }

    const isHidden = this.root.classList.toggle('is-hidden');
    this._hidden = isHidden;
    return !isHidden;
  }

  public dispose(): void {
    if (this.root && this.root.parentNode) {
      this.root.parentNode.removeChild(this.root);
    }
    this.root = null;
    this.touchCluster = null;
    this.combatTouchCluster = null;
    this.fuelBar = null;
    this.altitudeReadout = null;
    this.landmarkList = null;
    this.landmarkTitleEl = null;
    this.discoveryBannerEl = null;
    this.jetpackBtn = null;
    this.viewBtn = null;
    this.reticle = null;
    this.healthBar = null;
    this.titaniumBar = null;
    this.birdsFill = null;
    this.birdsLabel = null;
    this.objectiveTitleEl = null;
    this.enemyCounterEl = null;
    this.creditsEl = null;
    this.ingotsEl = null;
    this.interactPromptEl = null;
    this.respawnBannerEl = null;
  }
}
