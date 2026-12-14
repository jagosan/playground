/**
 * Lunar Frontier — Spec 48 Phase 4: Delegation Console UI.
 *
 * Glassmorphic modal overlay (`#delegation-console`) floating over the
 * Babylon canvas — the same ADR-013-1 DOM-overlay architecture as
 * {@link LunarHUD} and {@link GarageTerminalUI}: crisp text at any DPI,
 * zero texture-draw overhead, and fully inspectable by a headless harness
 * that injects a minimal `Document`-shaped object. Nothing in this file
 * touches WebGL, Babylon, or timers: pure DOM bookkeeping, NullEngine-safe.
 *
 * Panels (Spec 48 §3 / §4 Phase 4):
 *   • COLONY         — the local player's persistent bases (orders may only
 *                      be issued at one's own colony); selection is sticky.
 *   • ISSUE ORDER    — the delegation action deck: the composite
 *                      "⛏️ MINE REGOLITH & BUILD OUT BASE" queue action plus
 *                      the four declarative primitives, an AUTO-REPEAT
 *                      toggle stamped onto every issued order, and a
 *                      one-line feedback strip.
 *   • OPEN ORDERS    — live rows (kind · status · phase · progress%) with a
 *                      per-row [✕] cancel; server truth via `delegation_*`
 *                      frames, re-rendered through {@link refresh}.
 *   • QUEUE          — locally queued drafts waiting for the single server
 *                      slot (the "mine & build" composite enqueues BUILD
 *                      behind MINE; the host pops it on completion).
 *   • TAKE CONTROL   — explicit `[Take Manual Control]` (§3.2 takeover).
 *   • WHILE AWAY     — the login "While You Were Away" briefing: production
 *                      totals plus the bounded recent activity feed.
 *
 * Every interactive element carries `data-delegation-*` test hooks; every
 * listener is attached through optional-chaining so a fake DOM without
 * `addEventListener` still renders, and {@link dispose} detaches the root.
 */

// ---------------------------------------------------------------------------
// DOM structural contracts (mirrors the GarageTerminalUI Elementish pair;
// kept local so this module has no runtime dependency on any other bundle).
// ---------------------------------------------------------------------------

interface ClassListish {
  add(name: string): void;
  /** Real DOM accepts several names at once; fakes may honour only the first. */
  remove(...names: string[]): void;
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
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
}

interface Documentish {
  createElement(tag: string): Elementish;
  body?: Elementish;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
}

// ---------------------------------------------------------------------------
// Public constants & view-model types (harness-friendly, wire-agnostic)
// ---------------------------------------------------------------------------

/** Root element id for the delegation console modal. */
export const DELEGATION_CONSOLE_ID = 'delegation-console';

/** Closed action vocabulary emitted by the action deck. */
export type DelegationConsoleAction =
  | 'mine-and-build'
  | 'mine'
  | 'build'
  | 'haul'
  | 'maintain';

/** Wire order kinds the console can issue (mirrors `DELEGATION_ORDER_KINDS`). */
export type DelegationConsoleKind =
  | 'MINE_REGOLITH'
  | 'BUILD_OUT_BASE'
  | 'HAUL_TO_TRADING_POST'
  | 'MAINTAIN_BASE';

/** Map an action deck press onto the declarative order kind. */
export const DELEGATION_ACTION_KIND: Readonly<Record<DelegationConsoleAction, DelegationConsoleKind>> =
  {
    'mine-and-build': 'MINE_REGOLITH',
    mine: 'MINE_REGOLITH',
    build: 'BUILD_OUT_BASE',
    haul: 'HAUL_TO_TRADING_POST',
    maintain: 'MAINTAIN_BASE',
  };

/** Icon + label for each action deck button. */
export const DELEGATION_ACTION_LABELS: Readonly<Record<DelegationConsoleAction, string>> = {
  'mine-and-build': '⛏️ MINE REGOLITH & BUILD OUT BASE',
  mine: 'MINE REGOLITH',
  build: 'BUILD OUT BASE',
  haul: 'HAUL TO TRADING POST',
  maintain: 'MAINTAIN BASE',
};

/** One of the local player's persistent bases (COLONY selector row). */
export interface DelegationConsoleBase {
  baseId: string;
  name: string;
  x: number;
  y: number;
}

/** One order row (OPEN ORDERS / QUEUE list; open or locally queued draft). */
export interface DelegationConsoleOrder {
  orderId: string;
  kind: string;
  status: string;
  phase: string;
  progress: number;
  autoRepeat: boolean;
}

/** "While You Were Away" view model (totals + bounded recent feed). */
export interface DelegationAwayBriefing {
  regolithMinedKg: number;
  modulesBuilt: number;
  creditsEarned: number;
  recent: Array<{ eventType: string; summary: string; ts: number }>;
}

/** Emitted on every action-deck press; the host validates + sends. */
export interface DelegationIssueRequest {
  kind: DelegationConsoleKind;
  /** Composite composite flag: host queues BUILD_OUT_BASE behind this order. */
  composite: boolean;
  baseId: string;
  autoRepeat: boolean;
  action: DelegationConsoleAction;
}

export interface DelegationConsoleOptions {
  /** Injected document (browser global or harness fake). Absent → inert. */
  document?: Documentish;
  /** Local player's persistent bases (empty until the shard ships them). */
  getBases?: () => DelegationConsoleBase[];
  /** Open (PENDING/RUNNING/PAUSED) orders for the local player. */
  getOpenOrders?: () => DelegationConsoleOrder[];
  /** Locally queued drafts waiting for the single server slot. */
  getQueuedOrders?: () => DelegationConsoleOrder[];
  /** Last "While You Were Away" briefing (null → section renders empty). */
  getAwayBriefing?: () => DelegationAwayBriefing | null;
  /** Action deck press (validation + wire send live in the host). */
  onIssueOrder?: (request: DelegationIssueRequest) => void;
  /** Per-row [✕] cancel on an open order. */
  onCancelOrder?: (orderId: string) => void;
  /** `[Take Manual Control]` press (§3.2 explicit takeover). */
  onTakeControl?: () => void;
  /** Modal dismissed via [✕]. */
  onClose?: () => void;
}

/** Format one order row: `MINE_REGOLITH · RUNNING · MINING · 42%`. */
export function formatDelegationOrderRow(order: DelegationConsoleOrder): string {
  const pct = Math.round(Math.min(1, Math.max(0, order.progress)) * 100);
  const phase = order.phase.length > 0 ? order.phase : '—';
  return `${order.kind} · ${order.status} · ${phase} · ${String(pct)}%`;
}

/** Format the away-briefing totals line (keeps a silent zero-state terse). */
export function formatAwayTotals(briefing: DelegationAwayBriefing): string {
  return (
    `mined ${String(briefing.regolithMinedKg)} kg · ` +
    `built ${String(briefing.modulesBuilt)} modules · ` +
    `+${String(briefing.creditsEarned)} cr`
  );
}

/** Deterministic UTC HH:MM stamp for activity feed rows (no local TZ). */
export function formatActivityStamp(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '--:--';
  const iso = new Date(ts).toISOString();
  return iso.slice(11, 16);
}

// ---------------------------------------------------------------------------
// Console
// ---------------------------------------------------------------------------

export class DelegationConsoleUI {
  private readonly doc: Documentish | null;
  private readonly options: DelegationConsoleOptions;
  private root: Elementish | null = null;

  private basesHost: Elementish | null = null;
  private ordersHost: Elementish | null = null;
  private queueHost: Elementish | null = null;
  private awayTotals: Elementish | null = null;
  private awayLog: Elementish | null = null;
  private feedback: Elementish | null = null;
  private autoRepeatButton: Elementish | null = null;

  /** Sticky colony selection (orders default to it; survives refreshes). */
  private selectedBaseId = '';
  /** AUTO-REPEAT toggle state stamped onto every issued order. */
  private autoRepeat = false;
  private visible = false;
  private disposed = false;

  constructor(options: DelegationConsoleOptions = {}) {
    this.options = options;
    this.doc = options.document ?? null;
    if (this.doc !== null) this.build();
  }

  // -- lifecycle -------------------------------------------------------------

  /** Modal visibility (harness readback). */
  isOpen(): boolean {
    return this.visible && !this.disposed;
  }

  show(): void {
    if (this.disposed || this.root === null) return;
    this.refresh();
    this.root.classList.remove('is-hidden');
    this.visible = true;
  }

  hide(): void {
    if (this.disposed || this.root === null) return;
    this.root.classList.add('is-hidden');
    this.visible = false;
  }

  toggle(): boolean {
    if (this.isOpen()) {
      this.hide();
      return false;
    }
    this.show();
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.visible = false;
    if (this.root !== null) this.root.remove();
    this.root = null;
    this.basesHost = null;
    this.ordersHost = null;
    this.queueHost = null;
    this.awayTotals = null;
    this.awayLog = null;
    this.feedback = null;
    this.autoRepeatButton = null;
  }

  // -- state accessors (harness readback) -------------------------------------

  getSelectedBaseId(): string {
    return this.selectedBaseId;
  }

  isAutoRepeat(): boolean {
    return this.autoRepeat;
  }

  setAutoRepeat(on: boolean): void {
    this.autoRepeat = on === true;
    this.renderAutoRepeat();
  }

  /** One-line feedback strip (host reports send results here). */
  setFeedback(text: string, tone: 'info' | 'ok' | 'error' = 'info'): void {
    if (this.feedback === null) return;
    this.feedback.textContent = text;
    this.feedback.classList.remove('is-info', 'is-ok', 'is-error');
    this.feedback.classList.add(`is-${tone}`);
    this.feedback.setAttribute('data-delegation-feedback-tone', tone);
  }

  /** Re-render every dynamic section from the injected view-model getters. */
  refresh(): void {
    if (this.disposed || this.root === null) return;
    this.renderBases();
    this.renderOrders();
    this.renderQueue();
    this.renderAway();
  }

  // -- DOM construction --------------------------------------------------------

  private el(tag: string, className: string, text?: string): Elementish | null {
    if (this.doc === null) return null;
    const node = this.doc.createElement(tag);
    node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  private build(): void {
    if (this.doc === null) return;
    const root = this.el('div', 'delegation-console is-hidden');
    if (root === null) return;
    root.setAttribute('id', DELEGATION_CONSOLE_ID);
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', 'Delegation Console');

    // Header: title + close.
    const header = this.el('div', 'delegation-console-header');
    if (header !== null) {
      const title = this.el('span', 'delegation-console-title', 'DELEGATION CONSOLE');
      if (title !== null) header.appendChild(title);
      const close = this.el('button', 'delegation-close', '✕');
      if (close !== null) {
        close.setAttribute('data-delegation-action', 'close');
        close.addEventListener?.('click', () => {
          this.hide();
          this.options.onClose?.();
        });
        header.appendChild(close);
      }
      root.appendChild(header);
    }

    // COLONY selector.
    const colonySection = this.buildSection('COLONY', 'bases');
    if (colonySection !== null) {
      this.basesHost = colonySection.host;
      root.appendChild(colonySection.section);
    }

    // ISSUE ORDER deck.
    const deckSection = this.buildSection('ISSUE ORDER', 'deck');
    if (deckSection !== null && this.doc !== null) {
      const actions: readonly DelegationConsoleAction[] = [
        'mine-and-build',
        'mine',
        'build',
        'haul',
        'maintain',
      ];
      for (const action of actions) {
        const button = this.el('button', 'delegation-action', DELEGATION_ACTION_LABELS[action]);
        if (button === null) continue;
        button.setAttribute('data-delegation-action', action);
        button.addEventListener?.('click', () => this.pressAction(action));
        deckSection.host.appendChild(button);
      }
      const autoRepeat = this.el('button', 'delegation-auto-repeat', 'AUTO-REPEAT: OFF');
      if (autoRepeat !== null) {
        autoRepeat.setAttribute('data-delegation-action', 'toggle-auto-repeat');
        autoRepeat.setAttribute('data-delegation-auto-repeat', 'off');
        autoRepeat.setAttribute('aria-pressed', 'false');
        autoRepeat.addEventListener?.('click', () => {
          this.setAutoRepeat(!this.autoRepeat);
        });
        deckSection.host.appendChild(autoRepeat);
        this.autoRepeatButton = autoRepeat;
      }
      const feedback = this.el('div', 'delegation-feedback', '');
      if (feedback !== null) {
        feedback.setAttribute('data-delegation-feedback', '');
        deckSection.section.appendChild(feedback);
        this.feedback = feedback;
      }
      root.appendChild(deckSection.section);
    }

    // OPEN ORDERS.
    const ordersSection = this.buildSection('OPEN ORDERS', 'orders');
    if (ordersSection !== null) {
      this.ordersHost = ordersSection.host;
      root.appendChild(ordersSection.section);
    }

    // QUEUE (locally queued composite drafts).
    const queueSection = this.buildSection('QUEUE', 'queue');
    if (queueSection !== null) {
      this.queueHost = queueSection.host;
      root.appendChild(queueSection.section);
    }

    // TAKE MANUAL CONTROL.
    const takeControl = this.el('button', 'delegation-take-control', '🕹 TAKE MANUAL CONTROL');
    if (takeControl !== null) {
      takeControl.setAttribute('data-delegation-action', 'take-control');
      takeControl.addEventListener?.('click', () => {
        this.options.onTakeControl?.();
      });
      root.appendChild(takeControl);
    }

    // WHILE YOU WERE AWAY briefing.
    const awaySection = this.el('div', 'delegation-section delegation-away');
    if (awaySection !== null) {
      awaySection.setAttribute('data-delegation-section', 'away');
      const label = this.el('div', 'delegation-section-label', 'WHILE YOU WERE AWAY');
      if (label !== null) awaySection.appendChild(label);
      const totals = this.el('div', 'delegation-away-totals', '—');
      if (totals !== null) {
        totals.setAttribute('data-delegation-away-totals', '');
        awaySection.appendChild(totals);
        this.awayTotals = totals;
      }
      const log = this.el('div', 'delegation-away-log');
      if (log !== null) {
        log.setAttribute('data-delegation-away-log', '');
        awaySection.appendChild(log);
        this.awayLog = log;
      }
      root.appendChild(awaySection);
    }

    if (this.doc.body !== undefined) this.doc.body.appendChild(root);
    this.root = root;
  }

  private buildSection(
    label: string,
    sectionId: string,
  ): { section: Elementish; host: Elementish } | null {
    if (this.doc === null) return null;
    const section = this.el('div', `delegation-section delegation-section-${sectionId}`);
    const host = this.el('div', `delegation-host delegation-host-${sectionId}`);
    if (section === null || host === null) return null;
    section.setAttribute('data-delegation-section', sectionId);
    const caption = this.el('div', 'delegation-section-label', label);
    if (caption !== null) section.appendChild(caption);
    section.appendChild(host);
    return { section, host };
  }

  // -- dynamic rendering --------------------------------------------------------

  private renderBases(): void {
    if (this.basesHost === null || this.doc === null) return;
    for (const child of [...this.basesHost.children]) child.remove();
    const bases = this.options.getBases?.() ?? [];
    if (bases.length === 0) {
      const empty = this.el('div', 'delegation-empty', 'no persistent colonies yet');
      if (empty !== null) {
        empty.setAttribute('data-delegation-empty', 'bases');
        this.basesHost.appendChild(empty);
      }
      this.selectedBaseId = '';
      return;
    }
    // Keep the sticky selection valid; default to the first colony.
    if (!bases.some((base) => base.baseId === this.selectedBaseId)) {
      this.selectedBaseId = bases[0]?.baseId ?? '';
    }
    for (const base of bases) {
      const row = this.el('button', 'delegation-base');
      if (row === null) continue;
      row.setAttribute('data-delegation-base', base.baseId);
      const selected = base.baseId === this.selectedBaseId;
      row.setAttribute('aria-pressed', selected ? 'true' : 'false');
      if (selected) row.classList.add('is-selected');
      row.textContent = `${base.name} (${String(Math.round(base.x))}, ${String(Math.round(base.y))})`;
      row.addEventListener?.('click', () => {
        this.selectedBaseId = base.baseId;
        this.renderBases();
      });
      this.basesHost.appendChild(row);
    }
  }

  private renderOrders(): void {
    if (this.ordersHost === null || this.doc === null) return;
    for (const child of [...this.ordersHost.children]) child.remove();
    const orders = this.options.getOpenOrders?.() ?? [];
    if (orders.length === 0) {
      const empty = this.el('div', 'delegation-empty', 'no orders delegated');
      if (empty !== null) {
        empty.setAttribute('data-delegation-empty', 'orders');
        this.ordersHost.appendChild(empty);
      }
      return;
    }
    for (const order of orders) {
      const row = this.el('div', 'delegation-order');
      if (row === null) continue;
      row.setAttribute('data-delegation-order', order.orderId);
      row.setAttribute('data-delegation-order-status', order.status);
      row.setAttribute('data-delegation-order-progress', String(order.progress));
      row.setAttribute('data-delegation-order-auto-repeat', order.autoRepeat ? 'on' : 'off');
      const text = this.el('span', 'delegation-order-text', formatDelegationOrderRow(order));
      if (text !== null) row.appendChild(text);
      const cancel = this.el('button', 'delegation-order-cancel', '✕');
      if (cancel !== null) {
        cancel.setAttribute('data-delegation-action', 'cancel-order');
        cancel.setAttribute('data-delegation-order-id', order.orderId);
        cancel.addEventListener?.('click', () => {
          this.options.onCancelOrder?.(order.orderId);
        });
        row.appendChild(cancel);
      }
      this.ordersHost.appendChild(row);
    }
  }

  private renderQueue(): void {
    if (this.queueHost === null || this.doc === null) return;
    for (const child of [...this.queueHost.children]) child.remove();
    const queued = this.options.getQueuedOrders?.() ?? [];
    if (queued.length === 0) {
      const empty = this.el('div', 'delegation-empty', 'queue clear');
      if (empty !== null) {
        empty.setAttribute('data-delegation-empty', 'queue');
        this.queueHost.appendChild(empty);
      }
      return;
    }
    for (const order of queued) {
      const row = this.el('div', 'delegation-queued');
      if (row === null) continue;
      row.setAttribute('data-delegation-queued', order.kind);
      row.textContent = `QUEUED · ${formatDelegationOrderRow(order)}`;
      this.queueHost.appendChild(row);
    }
  }

  private renderAway(): void {
    if (this.awayTotals === null || this.awayLog === null || this.doc === null) return;
    for (const child of [...this.awayLog.children]) child.remove();
    const briefing = this.options.getAwayBriefing?.() ?? null;
    if (briefing === null) {
      this.awayTotals.textContent = '—';
      this.awayTotals.setAttribute('data-delegation-away-state', 'none');
      return;
    }
    this.awayTotals.textContent = formatAwayTotals(briefing);
    this.awayTotals.setAttribute('data-delegation-away-state', 'briefed');
    let index = 0;
    for (const entry of briefing.recent) {
      const row = this.el(
        'div',
        'delegation-activity',
        `[${formatActivityStamp(entry.ts)}] ${entry.summary}`,
      );
      if (row === null) continue;
      row.setAttribute('data-delegation-activity', String(index));
      row.setAttribute('data-delegation-activity-type', entry.eventType);
      this.awayLog.appendChild(row);
      index += 1;
    }
  }

  private renderAutoRepeat(): void {
    if (this.autoRepeatButton === null) return;
    this.autoRepeatButton.textContent = this.autoRepeat ? 'AUTO-REPEAT: ON' : 'AUTO-REPEAT: OFF';
    this.autoRepeatButton.setAttribute(
      'data-delegation-auto-repeat',
      this.autoRepeat ? 'on' : 'off',
    );
    this.autoRepeatButton.setAttribute('aria-pressed', this.autoRepeat ? 'true' : 'false');
  }

  // -- action routing -------------------------------------------------------------

  private pressAction(action: DelegationConsoleAction): void {
    if (this.disposed) return;
    this.setFeedback(
      this.selectedBaseId.length === 0
        ? 'select a colony first'
        : `issuing ${DELEGATION_ACTION_LABELS[action]}…`,
      'info',
    );
    this.options.onIssueOrder?.({
      kind: DELEGATION_ACTION_KIND[action],
      composite: action === 'mine-and-build',
      baseId: this.selectedBaseId,
      autoRepeat: this.autoRepeat,
      action,
    });
  }
}

export default DelegationConsoleUI;
