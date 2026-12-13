/**
 * Lunar Frontier — Spec 46 Phase 4: Avatar Customizer modal (TASK-PLAY-093d).
 *
 * Glassmorphic overlay (`#avatar-customizer`) floating over the Babylon
 * canvas — the same ADR-013-1 DOM-overlay architecture as {@link GarageTerminalUI}
 * and {@link LunarHUD}: crisp text at any DPI, zero texture-draw overhead,
 * fully inspectable by a headless harness that injects a minimal
 * `Document`-shaped object.
 *
 * Features (Spec 46 §5 Phase 4):
 *   • 16-color Among-Us-style palette grid — every swatch is a ≥ 44 px touch
 *     target (mobile PWA landscape friendly), painted from `primaryHex` with
 *     the palette label beneath.
 *   • Category filter chips for the 36 original-IP heraldry crests
 *     (`all` / pioneer / industrial / celestial / syndicate / geometric),
 *     each crest rendered as an inline SVG `<path>` from the catalog's
 *     0..100 viewBox `svgPath` — pure vector, no canvas, no GLB, no network.
 *   • Callsign stencil input (2–4 uppercase alphanumeric chars) sanitized
 *     through `sanitizeCallsignTag`.
 *   • Live 3D preview contract: every selection change funnels through
 *     `onPreviewChange(heraldry)` so the host can re-skin the local EVA suit
 *     and open buggy in real time; `onApply(heraldry)` commits (the host
 *     pushes `SET_HERALDRY` through the NetworkClient); `onClose` lets the
 *     host roll uncommitted previews back.
 *   • Keyboard navigation: TAB cycles sections (palette → crest → callsign →
 *     actions), ↑/↓ jump a grid row, ←/→ step one cell, ENTER applies,
 *     ESC/[P] cancels and dismisses.
 *   • Gamepad navigation: LB/RB cycle sections, D-Pad moves the selection,
 *     (A) applies, (B) cancels. Driven by {@link pumpGamepad} from ClientApp's
 *     per-frame edge pump with self-contained rising edges.
 *
 * Headless / scene-less contract: every DOM handle is optional-called
 * (`addEventListener?.`), every external listener is tracked and removed by
 * {@link dispose}, and every interactive element carries `data-customizer-*`
 * test hooks so synthetic-DOM smoke suites can assert state without CSS.
 * The pure state layer (`setPalette` / `setLogo` / `setCallsign` /
 * `buildDraftHeraldry` / category filtering) never touches the DOM at all —
 * it is 100% NullEngine-safe and unit-testable without any document.
 */

import {
  HERALDRY_LOGOS,
  HERALDRY_PALETTES,
  HERALDRY_LOGO_CATEGORIES,
  getLogoById,
  getPaletteById,
  sanitizeCallsignTag,
  sanitizePlayerHeraldry,
  validatePlayerHeraldry,
} from '../cosmetics/HeraldryCatalog.ts';
import type {
  HeraldryLogo,
  HeraldryLogoCategory,
  PaletteId,
  PlayerHeraldry,
} from '../cosmetics/HeraldryCatalog.ts';

// ---------------------------------------------------------------------------
// DOM structural contracts (mirrors the GarageTerminalUI Elementish/Documentish
// pair; kept local so this module has no runtime dependency on the HUD bundle).
// ---------------------------------------------------------------------------

interface ClassListish {
  add(name: string): void;
  remove(name: string): void;
  contains(name: string): boolean;
}

interface Elementish {
  id: string;
  className: string;
  textContent: string;
  classList: ClassListish;
  children: Elementish[];
  appendChild<T>(child: T): T;
  remove(): void;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  /** Real-DOM inline style bag (optional so synthetic fakes may omit it). */
  style?: Record<string, string>;
  /** Real-DOM input value (optional; only callsign input carries one). */
  value?: string;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
}

interface Documentish {
  createElement(tag: string): Elementish;
  /** Namespace-aware creation for the inline SVG crests (optional). */
  createElementNS?(namespace: string, tag: string): Elementish;
  body?: Elementish;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
}

// ---------------------------------------------------------------------------
// Public constants & types
// ---------------------------------------------------------------------------

/** Root element id for the avatar customizer modal (styled by hud.css). */
export const AVATAR_CUSTOMIZER_ID = 'avatar-customizer';

/** SVG namespace used for inline crest rendering (matches browser DOM). */
export const CUSTOMIZER_SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

/** Focusable modal sections, cycled with TAB / LB / RB. */
export type CustomizerSection = 'palette' | 'logo' | 'callsign' | 'actions';

export const CUSTOMIZER_SECTIONS: readonly CustomizerSection[] = [
  'palette',
  'logo',
  'callsign',
  'actions',
] as const;

/** Logo filter values: every category plus the `all` aggregate view. */
export type CustomizerCategoryFilter = 'all' | HeraldryLogoCategory;

export const CUSTOMIZER_CATEGORY_FILTERS: readonly CustomizerCategoryFilter[] = [
  'all',
  ...HERALDRY_LOGO_CATEGORIES,
] as const;

/** Row widths used by ↑/↓ grid navigation (desktop grid densities). */
export const CUSTOMIZER_PALETTE_ROW_WIDTH = 8;
export const CUSTOMIZER_LOGO_ROW_WIDTH = 6;

/**
 * Host wiring for the customizer. Every callback is optional — a headless
 * harness may inject spies or nothing at all.
 */
export interface AvatarCustomizerOptions {
  /** Injected document handle (headless harnesses); falls back to `globalThis.document`. */
  document?: Documentish;
  /** Optional mount node; defaults to `document.body`. */
  mount?: Elementish;
  /**
   * Authoritative heraldry provider — the draft baseline on every `show()`
   * and the cancel/restore target. `null` (pre-welcome) falls back to the
   * catalog defaults.
   */
  getHeraldry?: () => PlayerHeraldry | null;
  /** Live 3D preview: fires on EVERY selection change while editing. */
  onPreviewChange?: (heraldry: PlayerHeraldry) => void;
  /** Commit: fires on APPLY — the host persists + broadcasts `SET_HERALDRY`. */
  onApply?: (heraldry: PlayerHeraldry) => void;
  onOpen?: () => void;
  /** Fires on dismiss (ESC / [P] / cancel button / hide). */
  onClose?: () => void;
}

/** Keyboard codes consumed by the modal while it owns the screen. */
const CUSTOMIZER_KEY_CODES: ReadonlySet<string> = new Set([
  'Tab',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Enter',
  'NumpadEnter',
  'Escape',
  'KeyP',
]);

/** Qualified gamepad button indices (same layout as the garage terminal). */
const CUSTOMIZER_PAD_BUTTONS: Readonly<{
  apply: number; // (A)
  dismiss: number; // (B)
  sectionPrev: number; // LB
  sectionNext: number; // RB
  selUp: number; // D-Pad Up
  selDown: number; // D-Pad Down
  selLeft: number; // D-Pad Left
  selRight: number; // D-Pad Right
}> = {
  apply: 0,
  dismiss: 1,
  sectionPrev: 4,
  sectionNext: 5,
  selUp: 12,
  selDown: 13,
  selLeft: 14,
  selRight: 15,
};

// ---------------------------------------------------------------------------
// The modal
// ---------------------------------------------------------------------------

export class AvatarCustomizerUI {
  private readonly doc: Documentish;
  private readonly getHeraldry: (() => PlayerHeraldry | null) | undefined;
  private readonly onPreviewChange: ((h: PlayerHeraldry) => void) | undefined;
  private readonly onApply: ((h: PlayerHeraldry) => void) | undefined;
  private readonly onOpenCb: (() => void) | undefined;
  private readonly onCloseCb: (() => void) | undefined;

  private readonly els = new Map<string, Elementish>();
  /** External (document-level) listeners registered for dispose-time removal. */
  private readonly bound: {
    target: Documentish;
    type: string;
    listener: (event: unknown) => void;
  }[] = [];

  private root: Elementish;
  /** Crest card grid (rebuilt whenever the category filter changes). */
  private logoGrid: Elementish | null = null;
  private open = false;
  private disposed = false;

  /** Uncommitted edit buffer — validated through the catalog on every emit. */
  private draft: PlayerHeraldry;
  private activeCategory: CustomizerCategoryFilter = 'all';
  private focusedSection: CustomizerSection = 'palette';
  /** Selection cursor indices into the palette / visible-logo lists. */
  private selectedPaletteIndex = 0;
  private selectedLogoIndex = 0;
  /** Previous gamepad button snapshot for self-contained rising edges. */
  private padPrev: readonly boolean[] = [];
  private feedbackText = '';
  private feedbackKind: 'success' | 'error' | 'info' = 'info';

  constructor(options: AvatarCustomizerOptions) {
    const doc = (options.document ??
      (globalThis as unknown as { document?: Documentish }).document) as
      | Documentish
      | undefined;
    if (doc === undefined || doc === null || typeof doc.createElement !== 'function') {
      throw new Error(
        'AvatarCustomizerUI: no DOM available — pass options.document (headless) or run in a browser',
      );
    }
    this.doc = doc;
    this.getHeraldry = options.getHeraldry;
    this.onPreviewChange = options.onPreviewChange;
    this.onApply = options.onApply;
    this.onOpenCb = options.onOpen;
    this.onCloseCb = options.onClose;

    // A fresh modal always wins (HMR / re-init): drop any stale instance.
    this.disposeExisting(AVATAR_CUSTOMIZER_ID);

    this.draft = sanitizePlayerHeraldry(this.getHeraldry?.() ?? null);
    this.syncCursorToDraft();

    this.root = this.make('div', AVATAR_CUSTOMIZER_ID, 'avatar-customizer is-hidden');
    this.root.setAttribute('role', 'dialog');
    this.root.setAttribute('aria-label', 'Avatar heraldry customizer');
    this.root.setAttribute('data-customizer-open', 'false');

    const mount = (options.mount ?? doc.body ?? null) as Elementish | null;
    if (mount !== null && typeof mount.appendChild === 'function') {
      mount.appendChild(this.root);
    }

    this.buildHeader();
    this.buildPaletteGrid();
    this.buildLogoSection();
    this.buildCallsignSection();
    this.buildFooter();

    // Escape / [P] fallback: dismiss even if the host's global key router is
    // absent (mirrors the garage-terminal convention — Escape stays strictly
    // modal dismissal, never a HUD/world toggle).
    if (typeof doc.addEventListener === 'function') {
      this.bindTo(doc, 'keydown', (event) => {
        if (this.disposed || !this.open) return;
        const code = (event as { code?: string } | null)?.code;
        if (code === 'Escape' || code === 'KeyP') this.cancel();
      });
    }

    this.refresh();
  }

  // -- lifecycle ---------------------------------------------------------------

  /** Idempotent teardown: removes the modal, all listeners, all handles. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const b of this.bound) {
      try {
        b.target.removeEventListener?.(b.type, b.listener);
      } catch {
        /* hostile DOM — nothing else to release */
      }
    }
    this.bound.length = 0;
    this.els.clear();
    try {
      this.root.remove();
    } catch {
      /* already detached */
    }
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  // -- visibility --------------------------------------------------------------

  isOpen(): boolean {
    return this.open;
  }

  setOpen(open: boolean): void {
    if (this.disposed || open === this.open) return;
    this.open = open;
    if (open) {
      // Every open starts from the authoritative heraldry — never a stale
      // draft from a previous session.
      this.draft = sanitizePlayerHeraldry(this.getHeraldry?.() ?? null);
      this.syncCursorToDraft();
      this.feedbackText = '';
      this.root.classList.remove('is-hidden');
      this.root.setAttribute('data-customizer-open', 'true');
      this.refresh();
      this.onOpenCb?.();
    } else {
      this.root.classList.add('is-hidden');
      this.root.setAttribute('data-customizer-open', 'false');
      this.padPrev = [];
      this.onCloseCb?.();
    }
  }

  show(): void {
    this.setOpen(true);
  }

  hide(): void {
    this.setOpen(false);
  }

  /** Cancel = roll the draft back to authoritative + dismiss (host restores preview). */
  cancel(): void {
    if (this.disposed) return;
    this.draft = sanitizePlayerHeraldry(this.getHeraldry?.() ?? null);
    this.syncCursorToDraft();
    this.setOpen(false);
  }

  // -- pure state layer (DOM-free, 100% headless) --------------------------------

  /** Copy of the uncommitted edit buffer (catalog-sanitized). */
  getDraft(): PlayerHeraldry {
    return sanitizePlayerHeraldry(this.draft);
  }

  getActiveCategory(): CustomizerCategoryFilter {
    return this.activeCategory;
  }

  /** Logos passing the active category filter (grid render order = catalog order). */
  getVisibleLogos(): readonly HeraldryLogo[] {
    if (this.activeCategory === 'all') return HERALDRY_LOGOS;
    return HERALDRY_LOGOS.filter((logo) => logo.category === this.activeCategory);
  }

  getFocusedSection(): CustomizerSection {
    return this.focusedSection;
  }

  getSelectedPaletteId(): PaletteId | null {
    const palette = HERALDRY_PALETTES[this.selectedPaletteIndex];
    return palette !== undefined ? palette.id : null;
  }

  getSelectedLogoId(): string | null {
    const visible = this.getVisibleLogos();
    const logo = visible[this.selectedLogoIndex];
    return logo !== undefined ? logo.id : null;
  }

  /**
   * Select a palette by id. Unknown ids are rejected (draft unchanged) and
   * `false` returned; the selection cursor follows accepted changes so
   * keyboard navigation stays coherent. Fires `onPreviewChange` on accept.
   */
  setPalette(id: string): boolean {
    if (this.disposed) return false;
    const palette = getPaletteById(id);
    if (palette === undefined) return false;
    if (this.draft.paletteId === palette.id) return true;
    this.draft = { ...this.draft, paletteId: palette.id };
    const idx = HERALDRY_PALETTES.findIndex((p) => p.id === palette.id);
    if (idx >= 0) this.selectedPaletteIndex = idx;
    this.focusedSection = 'palette';
    this.emitPreview();
    this.refreshSelectionStates();
    return true;
  }

  /**
   * Select a crest by id. Unknown ids are rejected; a crest hidden by the
   * active category filter auto-switches the filter to its own category so
   * the selection is always visible. Fires `onPreviewChange` on accept.
   */
  setLogo(id: string): boolean {
    if (this.disposed) return false;
    const logo = getLogoById(id);
    if (logo === undefined) return false;
    if (this.draft.logoId !== logo.id) {
      this.draft = { ...this.draft, logoId: logo.id };
      this.emitPreview();
    }
    if (this.activeCategory !== 'all' && this.activeCategory !== logo.category) {
      this.setCategory(logo.category);
    }
    const visible = this.getVisibleLogos();
    const idx = visible.findIndex((l) => l.id === logo.id);
    if (idx >= 0) this.selectedLogoIndex = idx;
    this.focusedSection = 'logo';
    this.refreshSelectionStates();
    return true;
  }

  /**
   * Update the callsign stencil (sanitized to 2–4 uppercase alphanumeric
   * chars). Shorter/garbage input degrades to the previous valid tag, never
   * to an invalid draft. Fires `onPreviewChange`.
   */
  setCallsign(tag: string): void {
    if (this.disposed) return;
    const cleaned = sanitizeCallsignTag(tag, this.draft.callsignTag);
    if (cleaned === this.draft.callsignTag) {
      this.syncCallsignInput();
      return;
    }
    this.draft = { ...this.draft, callsignTag: cleaned };
    this.emitPreview();
    this.syncCallsignInput();
  }

  /** Switch the crest category filter (`all` shows the full 36-crest catalog). */
  setCategory(category: CustomizerCategoryFilter): void {
    if (this.disposed) return;
    if (category === this.activeCategory) return;
    const known =
      category === 'all' ||
      (HERALDRY_LOGO_CATEGORIES as readonly string[]).includes(category);
    if (!known) return;
    this.activeCategory = category;
    // Keep the cursor inside the new visible list.
    const visible = this.getVisibleLogos();
    if (visible.length === 0) {
      this.selectedLogoIndex = 0;
    } else {
      const currentId = this.draft.logoId;
      const idx = visible.findIndex((l) => l.id === currentId);
      this.selectedLogoIndex = idx >= 0 ? idx : Math.min(this.selectedLogoIndex, visible.length - 1);
    }
    this.repaintLogoGrid();
    this.refreshSelectionStates();
  }

  /** Cycle the category filter (TAB-less navigation for gamepad D-Pad ←/→). */
  cycleCategory(direction: 1 | -1): void {
    const filters = CUSTOMIZER_CATEGORY_FILTERS;
    const current = filters.indexOf(this.activeCategory);
    const base = current >= 0 ? current : 0;
    const next = filters[(base + direction + filters.length) % filters.length];
    if (next !== undefined) this.setCategory(next);
  }

  /** Cycle the focused section (palette → logo → callsign → actions → …). */
  cycleSection(direction: 1 | -1): void {
    const sections = CUSTOMIZER_SECTIONS;
    const current = sections.indexOf(this.focusedSection);
    const base = current >= 0 ? current : 0;
    this.focusedSection = sections[(base + direction + sections.length) % sections.length];
    this.refreshSelectionStates();
  }

  setFocusedSection(section: CustomizerSection): void {
    if (this.disposed) return;
    this.focusedSection = section;
    this.refreshSelectionStates();
  }

  /**
   * Move the selection cursor by `delta` grid cells within the focused
   * section (wrapping). Palette/logos navigate their grids; callsign/actions
   * have no grid cursor and are no-ops. Returns true when something moved.
   */
  moveSelection(delta: -1 | 1 | number): void {
    if (this.disposed) return;
    if (this.focusedSection === 'palette') {
      const n = HERALDRY_PALETTES.length;
      this.selectedPaletteIndex = (((this.selectedPaletteIndex + delta) % n) + n) % n;
      const palette = HERALDRY_PALETTES[this.selectedPaletteIndex];
      if (palette !== undefined && palette.id !== this.draft.paletteId) {
        this.draft = { ...this.draft, paletteId: palette.id };
        this.emitPreview();
      }
      this.refreshSelectionStates();
    } else if (this.focusedSection === 'logo') {
      const visible = this.getVisibleLogos();
      if (visible.length === 0) return;
      const n = visible.length;
      this.selectedLogoIndex = (((this.selectedLogoIndex + delta) % n) + n) % n;
      const logo = visible[this.selectedLogoIndex];
      if (logo !== undefined && logo.id !== this.draft.logoId) {
        this.draft = { ...this.draft, logoId: logo.id };
        this.emitPreview();
      }
      this.refreshSelectionStates();
    }
  }

  /**
   * The draft as a wire-safe `PlayerHeraldry` (catalog-validated). Never
   * throws — malformed internal state degrades to catalog defaults.
   */
  buildDraftHeraldry(): PlayerHeraldry {
    return sanitizePlayerHeraldry(this.draft);
  }

  /**
   * APPLY — validate the draft and fire `onApply` (the host commits through
   * `network.setHeraldry`). Returns the committed heraldry, or `null` when
   * the draft failed validation (feedback line shows the first error).
   */
  applyDraft(): PlayerHeraldry | null {
    if (this.disposed) return null;
    const result = validatePlayerHeraldry(this.draft);
    if (!result.valid) {
      const first = result.errors[0] ?? 'heraldry rejected by catalog';
      this.setFeedback(first, 'error');
      return null;
    }
    this.draft = result.normalized;
    this.setFeedback('HERALDRY SYNCED TO SHARD', 'success');
    this.onApply?.(result.normalized);
    return result.normalized;
  }

  // -- input ---------------------------------------------------------------------

  /**
   * Route one key while the modal owns the screen. Returns true when the key
   * belongs to the modal (host parks world input); unknown keys pass through.
   */
  handleKey(code: string, phase: 'down' | 'up'): boolean {
    if (this.disposed || !this.open) return false;
    if (phase !== 'down') return CUSTOMIZER_KEY_CODES.has(code);
    if (!CUSTOMIZER_KEY_CODES.has(code)) return false;

    switch (code) {
      case 'Tab':
        this.cycleSection(1);
        break;
      case 'ArrowLeft':
        this.moveSelection(-1);
        break;
      case 'ArrowRight':
        this.moveSelection(1);
        break;
      case 'ArrowUp':
        this.moveSelection(
          this.focusedSection === 'logo' ? -CUSTOMIZER_LOGO_ROW_WIDTH : -CUSTOMIZER_PALETTE_ROW_WIDTH,
        );
        break;
      case 'ArrowDown':
        this.moveSelection(
          this.focusedSection === 'logo' ? CUSTOMIZER_LOGO_ROW_WIDTH : CUSTOMIZER_PALETTE_ROW_WIDTH,
        );
        break;
      case 'Enter':
      case 'NumpadEnter':
        this.applyDraft();
        break;
      case 'Escape':
      case 'KeyP':
        this.cancel();
        break;
      default:
        break;
    }
    return true;
  }

  /**
   * Gamepad edge pump (ClientApp per-frame lane): LB/RB cycle sections,
   * D-Pad ↑/↓ move a grid row, ←/→ step one cell, (A) applies, (B) cancels.
   * Returns true when a qualified rising edge was consumed this frame.
   */
  pumpGamepad(buttons: readonly boolean[], _timestampMs?: number): boolean {
    if (this.disposed || !this.open) return false;
    const prev = this.padPrev;
    const pressedAt = (index: number): boolean =>
      buttons[index] === true && prev[index] !== true;
    let consumed = false;

    if (pressedAt(CUSTOMIZER_PAD_BUTTONS.sectionNext)) {
      this.cycleSection(1);
      consumed = true;
    }
    if (pressedAt(CUSTOMIZER_PAD_BUTTONS.sectionPrev)) {
      this.cycleSection(-1);
      consumed = true;
    }
    if (pressedAt(CUSTOMIZER_PAD_BUTTONS.selDown)) {
      this.moveSelection(this.focusedSection === 'logo' ? CUSTOMIZER_LOGO_ROW_WIDTH : CUSTOMIZER_PALETTE_ROW_WIDTH);
      consumed = true;
    }
    if (pressedAt(CUSTOMIZER_PAD_BUTTONS.selUp)) {
      this.moveSelection(this.focusedSection === 'logo' ? -CUSTOMIZER_LOGO_ROW_WIDTH : -CUSTOMIZER_PALETTE_ROW_WIDTH);
      consumed = true;
    }
    if (pressedAt(CUSTOMIZER_PAD_BUTTONS.selRight)) {
      if (this.focusedSection === 'logo') this.cycleCategory(1);
      else this.moveSelection(1);
      consumed = true;
    }
    if (pressedAt(CUSTOMIZER_PAD_BUTTONS.selLeft)) {
      if (this.focusedSection === 'logo') this.cycleCategory(-1);
      else this.moveSelection(-1);
      consumed = true;
    }
    if (pressedAt(CUSTOMIZER_PAD_BUTTONS.apply)) {
      this.applyDraft();
      consumed = true;
    }
    if (pressedAt(CUSTOMIZER_PAD_BUTTONS.dismiss)) {
      this.cancel();
      consumed = true;
    }

    this.padPrev = buttons;
    return consumed;
  }

  // -- rendering -------------------------------------------------------------------

  /** Repaint every dynamic surface from the current state (idempotent). */
  refresh(): void {
    if (this.disposed) return;
    this.syncCallsignInput();
    this.repaintLogoGrid();
    this.refreshSelectionStates();
    this.renderFeedback();
  }

  private buildHeader(): void {
    const head = this.make('div', undefined, 'customizer-head');
    const title = this.make('h2', undefined, 'customizer-title');
    title.textContent = 'AVATAR CUSTOMIZER';
    const subtitle = this.make('span', undefined, 'customizer-subtitle');
    subtitle.textContent = 'SUIT · BUGGY · HERALDRY';
    const closeBtn = this.make('button', undefined, 'customizer-close-btn');
    closeBtn.textContent = '✕';
    closeBtn.setAttribute('data-customizer-action', 'close');
    closeBtn.setAttribute('aria-label', 'Close customizer');
    this.bindClick(closeBtn, () => this.cancel());
    head.appendChild(title);
    head.appendChild(subtitle);
    head.appendChild(closeBtn);
    this.root.appendChild(head);
  }

  private buildPaletteGrid(): void {
    const section = this.make('div', undefined, 'customizer-section');
    section.setAttribute('data-customizer-section', 'palette');
    const label = this.make('div', undefined, 'customizer-section-label');
    label.textContent = `ARMOR & LIVERY PALETTE · ${HERALDRY_PALETTES.length} COLORS`;
    const grid = this.make('div', undefined, 'customizer-palette-grid');
    grid.setAttribute('data-customizer-grid', 'palette');

    for (const palette of HERALDRY_PALETTES) {
      const swatch = this.make('button', undefined, 'customizer-swatch');
      swatch.setAttribute('data-customizer-palette', palette.id);
      swatch.setAttribute('data-customizer-state', 'idle');
      swatch.setAttribute('title', palette.label);
      swatch.setAttribute('aria-pressed', 'false');

      const chip = this.make('span', undefined, 'customizer-swatch-chip');
      chip.setAttribute('data-customizer-hex', palette.primaryHex);
      if (chip.style !== undefined) chip.style.backgroundColor = palette.primaryHex;
      const name = this.make('span', undefined, 'customizer-swatch-label');
      name.textContent = palette.label.toUpperCase();

      swatch.appendChild(chip);
      swatch.appendChild(name);
      this.bindClick(swatch, () => {
        this.setPalette(palette.id);
      });
      grid.appendChild(swatch);
    }

    section.appendChild(label);
    section.appendChild(grid);
    this.root.appendChild(section);
  }

  private buildLogoSection(): void {
    const section = this.make('div', undefined, 'customizer-section');
    section.setAttribute('data-customizer-section', 'logo');
    const label = this.make('div', undefined, 'customizer-section-label');
    label.textContent = `HERALDRY CREST · ${HERALDRY_LOGOS.length} EMBLEMS`;
    const chips = this.make('div', undefined, 'customizer-category-chips');
    chips.setAttribute('data-customizer-grid', 'category');

    for (const filter of CUSTOMIZER_CATEGORY_FILTERS) {
      const chip = this.make('button', undefined, 'customizer-chip');
      chip.setAttribute('data-customizer-category', filter);
      chip.setAttribute('data-customizer-state', 'idle');
      chip.textContent = filter === 'all' ? 'ALL' : filter.toUpperCase();
      this.bindClick(chip, () => {
        this.setCategory(filter);
      });
      chips.appendChild(chip);
    }

    const grid = this.make('div', undefined, 'customizer-logo-grid');
    grid.setAttribute('data-customizer-grid', 'logo');

    section.appendChild(label);
    section.appendChild(chips);
    section.appendChild(grid);
    this.root.appendChild(section);
    this.logoGrid = grid;
  }

  /** Rebuild the crest cards for the active category filter. */
  private repaintLogoGrid(): void {
    const grid = this.logoGrid;
    if (grid === null || this.disposed) return;
    this.clearChildren(grid);

    for (const logo of this.getVisibleLogos()) {
      const card = this.make('button', undefined, 'customizer-logo-card');
      card.setAttribute('data-customizer-logo', logo.id);
      card.setAttribute('data-customizer-category', logo.category);
      card.setAttribute('data-customizer-state', 'idle');
      card.setAttribute('title', logo.name);

      // Inline vector crest — pure SVG path from the catalog viewBox, zero
      // canvas / texture / asset dependencies (headless-safe by construction).
      const svg =
        typeof this.doc.createElementNS === 'function'
          ? this.doc.createElementNS(CUSTOMIZER_SVG_NAMESPACE, 'svg')
          : this.doc.createElement('svg');
      svg.setAttribute('viewBox', '0 0 100 100');
      svg.setAttribute('class', 'customizer-logo-svg');
      const path = this.doc.createElement('path');
      path.setAttribute('d', logo.svgPath);
      path.setAttribute('fill', 'currentColor');
      svg.appendChild(path);

      const name = this.make('span', undefined, 'customizer-logo-name');
      name.textContent = logo.name.toUpperCase();
      const cat = this.make('span', undefined, 'customizer-logo-cat');
      cat.textContent = logo.category.toUpperCase();

      card.appendChild(svg);
      card.appendChild(name);
      card.appendChild(cat);
      this.bindClick(card, () => {
        this.setLogo(logo.id);
      });
      grid.appendChild(card);
    }
  }

  private buildCallsignSection(): void {
    const section = this.make('div', undefined, 'customizer-section');
    section.setAttribute('data-customizer-section', 'callsign');
    const label = this.make('div', undefined, 'customizer-section-label');
    label.textContent = 'CALLSIGN STENCIL · 2–4 CHARS';
    const input = this.make('input', undefined, 'customizer-callsign-input');
    input.setAttribute('data-customizer-callsign', 'true');
    input.setAttribute('maxlength', '4');
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('spellcheck', 'false');
    input.value = this.draft.callsignTag;
    if (typeof input.addEventListener === 'function') {
      input.addEventListener('input', () => {
        this.setCallsign(input.value ?? '');
      });
    }
    this.els.set('callsign-input', input);
    section.appendChild(label);
    section.appendChild(input);
    this.root.appendChild(section);
  }

  private buildFooter(): void {
    const foot = this.make('div', undefined, 'customizer-foot');
    const feedback = this.make('span', undefined, 'customizer-feedback');
    feedback.setAttribute('data-customizer-feedback', 'true');
    const actions = this.make('div', undefined, 'customizer-actions');

    const applyBtn = this.make('button', undefined, 'customizer-apply-btn');
    applyBtn.textContent = 'APPLY & SYNC';
    applyBtn.setAttribute('data-customizer-action', 'apply');
    this.bindClick(applyBtn, () => {
      this.applyDraft();
    });

    const cancelBtn = this.make('button', undefined, 'customizer-cancel-btn');
    cancelBtn.textContent = 'CANCEL';
    cancelBtn.setAttribute('data-customizer-action', 'cancel');
    this.bindClick(cancelBtn, () => {
      this.cancel();
    });

    actions.appendChild(applyBtn);
    actions.appendChild(cancelBtn);
    foot.appendChild(feedback);
    foot.appendChild(actions);
    this.els.set('feedback', feedback);
    this.root.appendChild(foot);

    const legend = this.make('div', undefined, 'customizer-legend');
    legend.textContent = 'TAB section · ↑↓←→ select · ENTER apply · ESC cancel · [P] close';
    this.root.appendChild(legend);
  }

  // -- paint helpers ---------------------------------------------------------------

  /** Sync swatch / chip / card selection chrome + section focus attributes. */
  private refreshSelectionStates(): void {
    if (this.disposed) return;
    const draft = this.draft;

    for (const swatch of this.paletteSwatches()) {
      const id = swatch.getAttribute('data-customizer-palette');
      const selected = id !== null && id === draft.paletteId;
      swatch.setAttribute('data-customizer-state', selected ? 'selected' : 'idle');
      swatch.setAttribute('aria-pressed', selected ? 'true' : 'false');
      if (selected) swatch.classList.add('is-selected');
      else swatch.classList.remove('is-selected');
    }

    for (const chip of this.categoryChips()) {
      const cat = chip.getAttribute('data-customizer-category');
      const active = cat !== null && cat === this.activeCategory;
      chip.setAttribute('data-customizer-state', active ? 'active' : 'idle');
      if (active) chip.classList.add('is-active');
      else chip.classList.remove('is-active');
    }

    for (const card of this.logoCards()) {
      const id = card.getAttribute('data-customizer-logo');
      const selected = id !== null && id === draft.logoId;
      card.setAttribute('data-customizer-state', selected ? 'selected' : 'idle');
      card.setAttribute('aria-pressed', selected ? 'true' : 'false');
      if (selected) card.classList.add('is-selected');
      else card.classList.remove('is-selected');
    }

    const focusedPalette = this.focusedSection === 'palette';
    const focusedLogo = this.focusedSection === 'logo';
    this.root.setAttribute('data-customizer-focused', this.focusedSection);
    for (const section of this.sections()) {
      const name = section.getAttribute('data-customizer-section');
      const focused =
        (name === 'palette' && focusedPalette) ||
        (name === 'logo' && focusedLogo) ||
        (name === 'callsign' && this.focusedSection === 'callsign');
      if (focused) section.classList.add('is-focused');
      else section.classList.remove('is-focused');
    }
  }

  private syncCallsignInput(): void {
    const input = this.els.get('callsign-input');
    if (input === undefined) return;
    input.value = this.draft.callsignTag;
  }

  private renderFeedback(): void {
    const el = this.els.get('feedback');
    if (el === undefined) return;
    el.textContent = this.feedbackText;
    el.setAttribute('data-customizer-feedback-kind', this.feedbackKind);
    if (this.feedbackText.length > 0) el.classList.add('is-visible');
    else el.classList.remove('is-visible');
  }

  private setFeedback(text: string, kind: 'success' | 'error' | 'info'): void {
    this.feedbackText = text;
    this.feedbackKind = kind;
    this.renderFeedback();
  }

  private emitPreview(): void {
    this.onPreviewChange?.(this.buildDraftHeraldry());
  }

  private syncCursorToDraft(): void {
    const paletteIdx = HERALDRY_PALETTES.findIndex((p) => p.id === this.draft.paletteId);
    this.selectedPaletteIndex = paletteIdx >= 0 ? paletteIdx : 0;
    const visible = this.getVisibleLogos();
    const logoIdx = visible.findIndex((l) => l.id === this.draft.logoId);
    this.selectedLogoIndex = logoIdx >= 0 ? logoIdx : 0;
  }

  // -- DOM query helpers (fake-DOM friendly, no CSS selectors) ------------------------

  private paletteSwatches(): Elementish[] {
    return this.collectByAttribute('data-customizer-palette');
  }

  private categoryChips(): Elementish[] {
    return this.collectByAttribute('data-customizer-category');
  }

  private logoCards(): Elementish[] {
    return this.collectByAttribute('data-customizer-logo');
  }

  private sections(): Elementish[] {
    return this.collectByAttribute('data-customizer-section');
  }

  private collectByAttribute(attr: string): Elementish[] {
    const out: Elementish[] = [];
    const walk = (node: Elementish): void => {
      if (node.getAttribute(attr) !== null) out.push(node);
      for (const child of node.children) walk(child);
    };
    walk(this.root);
    return out;
  }

  // -- low-level builders (mirror GarageTerminalUI idioms) ------------------------------

  private bindClick(el: Elementish, handler: () => void): void {
    if (typeof el.addEventListener !== 'function') return;
    el.addEventListener('click', () => {
      if (!this.disposed) handler();
    });
  }

  private bindTo(target: Documentish, type: string, listener: (event: unknown) => void): void {
    if (typeof target.addEventListener !== 'function') return;
    target.addEventListener(type, listener);
    this.bound.push({ target, type, listener });
  }

  private clearChildren(node: Elementish): void {
    for (const child of [...node.children]) child.remove();
  }

  private make(tag: string, id?: string, className?: string): Elementish {
    const el = this.doc.createElement(tag);
    if (id !== undefined) el.setAttribute('id', id);
    if (className !== undefined) el.className = className;
    return el;
  }

  private disposeExisting(id: string): void {
    const body = this.doc.body;
    if (body === undefined || body === null) return;
    for (const child of [...body.children]) {
      if (child.getAttribute('id') === id || child.id === id) child.remove();
    }
  }
}