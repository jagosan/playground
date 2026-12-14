/**
 * Spec 48 Phase 4 probe — Delegation Console UI & Offline Briefing.
 *
 * Runs headless (`npx tsx scripts/probe-spec48-phase4.ts`), exits 0 only when
 * every check passes. Four layers:
 *
 *   A. DelegationConsoleUI (fake DOM) — glass modal builds its five sections
 *      (COLONY / ISSUE ORDER / OPEN ORDERS / QUEUE / WHILE YOU WERE AWAY),
 *      empty states render, sticky colony selection, AUTO-REPEAT toggle,
 *      action-deck presses emit `DelegationIssueRequest`s (composite flag on
 *      "Mine Regolith & Build Out Base"), order rows carry kind/status/
 *      progress hooks with per-row [✕] cancel, away briefing totals + feed,
 *      show/hide/toggle/dispose lifecycle, inert without a document.
 *
 *   B. NetworkClient wire lane — welcome hydration of `bases` /
 *      `delegations` / `offlineSummary`, `base_updated` colony registry,
 *      `delegation_issued` / `delegation_updated` row upserts,
 *      `delegation_cancelled` / `delegation_paused` terminal status stamps,
 *      corrupt-row degradation (bad params_json survives, bad base drops),
 *      malformed frames dispatch errors without throwing, and
 *      `delegateOrder()` input validation before the wire.
 *
 *   C. WorldScene persistent colonies (Babylon NullEngine) — idempotent
 *      fingerprint-diffed reconciliation, procedural module archetypes per
 *      kind with fallback, own-vs-neighbour beacon colours, raise-never-bury
 *      ground clamp, prune-on-vanish, dispose teardown. No DOM/canvas/GLB.
 *
 *   D. Cross-layer vocabulary — console kinds mirror the wire kinds, action
 *      map is total over the deck.
 */
import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';

import NetworkClient from '../src/network/NetworkClient.ts';
import {
  DELEGATION_ORDER_KINDS,
} from '../src/network/NetworkClient.ts';
import { WorldScene } from '../src/engine/index.ts';
import { worldToBabylon } from '../src/engine/CameraRig.ts';
import {
  COLONY_BEACON_NEIGHBOR_COLOR,
  COLONY_BEACON_OWN_COLOR,
  COLONY_MODULE_STYLES,
  colonyStringHash32,
} from '../src/engine/WorldScene.ts';
import {
  DELEGATION_ACTION_KIND,
  DELEGATION_ACTION_LABELS,
  DELEGATION_CONSOLE_ID,
  DelegationConsoleUI,
  formatActivityStamp,
  formatAwayTotals,
  formatDelegationOrderRow,
  type DelegationConsoleAction,
  type DelegationAwayBriefing,
  type DelegationConsoleBase,
  type DelegationConsoleOrder,
  type DelegationIssueRequest,
} from '../src/ui/DelegationConsoleUI.ts';

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let passed = 0;
const failures: string[] = [];
function check(label: string, ok: boolean, detail = ''): void {
  if (ok) {
    passed++;
    console.log(`  ✔ ${label}`);
  } else {
    failures.push(label);
    console.log(`  ✘ ${label}${detail.length > 0 ? ` — ${detail}` : ''}`);
  }
}
function section(title: string): void {
  console.log(`\n[${title}]`);
}

// ---------------------------------------------------------------------------
// Minimal fake DOM (same Elementish contract GarageTerminalUI harnesses use)
// ---------------------------------------------------------------------------

class FElement {
  id = '';
  className = '';
  textContent = '';
  children: FElement[] = [];
  parent: FElement | null = null;
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  readonly classList = {
    add: (...names: string[]): void => {
      const tokens = new Set(this.className.split(' ').filter((t) => t.length > 0));
      for (const name of names) tokens.add(name);
      this.className = [...tokens].join(' ');
    },
    remove: (...names: string[]): void => {
      const drop = new Set(names);
      this.className = this.className
        .split(' ')
        .filter((t) => drop.has(t) === false && t.length > 0)
        .join(' ');
    },
    contains: (name: string): boolean =>
      this.className.split(' ').includes(name),
  };

  appendChild<T extends FElement>(child: T): T {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  remove(): void {
    const parent = this.parent;
    if (parent === null) return;
    const index = parent.children.indexOf(this);
    if (index >= 0) parent.children.splice(index, 1);
    this.parent = null;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(): void {
    /* harness never detaches before dispose */
  }

  click(): void {
    for (const listener of this.listeners.get('click') ?? []) listener({});
  }
}

class FDocument {
  readonly body = new FElement();
  createElement(_tag: string): FElement {
    return new FElement();
  }
}

function findAll(node: FElement, predicate: (el: FElement) => boolean): FElement[] {
  const out: FElement[] = [];
  const stack: FElement[] = [node];
  while (stack.length > 0) {
    const el = stack.pop() as FElement;
    if (predicate(el)) out.push(el);
    stack.push(...el.children);
  }
  return out;
}

function findByAttr(node: FElement, name: string, value?: string): FElement | null {
  const hits = findAll(
    node,
    (el) => el.getAttribute(name) !== null && (value === undefined || el.getAttribute(name) === value),
  );
  return hits[0] ?? null;
}

// ---------------------------------------------------------------------------
// A — DelegationConsoleUI over the fake DOM
// ---------------------------------------------------------------------------

section('A1. formatters (pure)');

check(
  'formatDelegationOrderRow renders kind · status · phase · pct',
  formatDelegationOrderRow({
    orderId: 'o1',
    kind: 'MINE_REGOLITH',
    status: 'RUNNING',
    phase: 'MINING',
    progress: 0.42,
    autoRepeat: false,
  }) === 'MINE_REGOLITH · RUNNING · MINING · 42%',
);
check(
  'formatDelegationOrderRow clamps progress + dashes empty phase',
  formatDelegationOrderRow({
    orderId: 'o',
    kind: 'K',
    status: 'PENDING',
    phase: '',
    progress: 5,
    autoRepeat: false,
  }) === 'K · PENDING · — · 100%',
);
check(
  'formatAwayTotals ships the three totals',
  formatAwayTotals({ regolithMinedKg: 120, modulesBuilt: 2, creditsEarned: 30 }) ===
    'mined 120 kg · built 2 modules · +30 cr',
);
check(
  'formatActivityStamp is deterministic UTC HH:MM',
  formatActivityStamp(1_700_000_000_000) === '22:13' && formatActivityStamp(0) === '--:--',
);

section('A2. modal build + empty states');

const doc = new FDocument();
let issued: DelegationIssueRequest[] = [];
let cancelled: string[] = [];
let takeControl = 0;

const basesVM: DelegationConsoleBase[] = [
  { baseId: 'b1', name: 'Camp One', x: 10, y: -20 },
  { baseId: 'b2', name: 'Camp Two', x: 300, y: 400 },
];
let ordersVM: DelegationConsoleOrder[] = [];
let queueVM: DelegationConsoleOrder[] = [];
let awayVM: DelegationAwayBriefing | null = null;

const term = new DelegationConsoleUI({
  document: doc as never,
  getBases: () => basesVM,
  getOpenOrders: () => ordersVM,
  getQueuedOrders: () => queueVM,
  getAwayBriefing: () => awayVM,
  onIssueOrder: (request) => issued.push(request),
  onCancelOrder: (orderId) => cancelled.push(orderId),
  onTakeControl: () => {
    takeControl += 1;
  },
});

const root = findByAttr(doc.body, 'id', DELEGATION_CONSOLE_ID);
check('root modal appended to body with #delegation-console id', root !== null);
if (root !== null) {
  check('starts hidden', term.isOpen() === false && root.classList.contains('is-hidden'));
  const wantedSections = ['bases', 'deck', 'orders', 'queue', 'away'];
  const haveSections = wantedSections.every(
    (name) => findByAttr(root, 'data-delegation-section', name) !== null,
  );
  check('all five sections render (bases/deck/orders/queue/away)', haveSections);
  check(
    'composite action button labelled "MINE REGOLITH & BUILD OUT BASE"',
    findByAttr(root, 'data-delegation-action', 'mine-and-build') !== null,
  );
  const deckButtons = findAll(
    root,
    (el) => el.className.split(' ').includes('delegation-action'),
  );
  check('deck carries the composite + 4 primitives', deckButtons.length === 5);
}

section('A3. selection, auto-repeat, action presses');

term.refresh(); // hydrate the dynamic sections from the view-model getters
check('sticky selection defaults to first colony', term.getSelectedBaseId() === 'b1');
const base2 = root !== null ? findByAttr(root, 'data-delegation-base', 'b2') : null;
check('COLONY selector row for b2 exists', base2 !== null);
base2?.click();
check('pressing b2 selects it (aria-pressed)', term.getSelectedBaseId() === 'b2');

const repeatBtn = root !== null ? findByAttr(root, 'data-delegation-action', 'toggle-auto-repeat') : null;
check('AUTO-REPEAT starts off', term.isAutoRepeat() === false && repeatBtn?.getAttribute('data-delegation-auto-repeat') === 'off');
repeatBtn?.click();
check(
  'AUTO-REPEAT toggle flips on (label + attr + aria)',
  term.isAutoRepeat() === true &&
    repeatBtn?.getAttribute('data-delegation-auto-repeat') === 'on' &&
    repeatBtn?.getAttribute('aria-pressed') === 'true' &&
    (repeatBtn?.textContent ?? '').includes('ON'),
);

const compositeBtn = root !== null ? findByAttr(root, 'data-delegation-action', 'mine-and-build') : null;
compositeBtn?.click();
check('composite press emits ONE request', issued.length === 1);
const req = issued[0] as DelegationIssueRequest;
check(
  'composite request: kind MINE_REGOLITH + composite flag + selected base + autoRepeat',
  req.kind === 'MINE_REGOLITH' && req.composite === true && req.baseId === 'b2' && req.autoRepeat === true,
);
const maintainBtn = root !== null ? findByAttr(root, 'data-delegation-action', 'maintain') : null;
maintainBtn?.click();
check(
  'primitive press maps to MAINTAIN_BASE (non-composite)',
  issued.length === 2 && issued[1]?.kind === 'MAINTAIN_BASE' && issued[1]?.composite === false,
);

const takeBtn = root !== null ? findByAttr(root, 'data-delegation-action', 'take-control') : null;
takeBtn?.click();
check('[Take Manual Control] press routes to onTakeControl', takeControl === 1);

section('A4. order rows, queue rows, away briefing');

ordersVM = [
  { orderId: 'o9', kind: 'MINE_REGOLITH', status: 'RUNNING', phase: 'MINING', progress: 0.5, autoRepeat: true },
];
queueVM = [
  { orderId: 'draft:BUILD_OUT_BASE:b2', kind: 'BUILD_OUT_BASE', status: 'PENDING', phase: '', progress: 0, autoRepeat: true },
];
awayVM = {
  regolithMinedKg: 250,
  modulesBuilt: 3,
  creditsEarned: 88,
  recent: [
    { eventType: 'MODULE_BUILT', summary: 'installed solar_array', ts: 1_700_000_000_000 },
    { eventType: 'MINE_COMPLETED', summary: 'vein tapped out', ts: 1_700_000_060_000 },
  ],
};
term.refresh();
if (root !== null) {
  const orderRow = findByAttr(root, 'data-delegation-order', 'o9');
  check(
    'OPEN ORDERS row carries status/progress/auto-repeat attrs',
    orderRow !== null &&
      orderRow.getAttribute('data-delegation-order-status') === 'RUNNING' &&
      orderRow.getAttribute('data-delegation-order-progress') === '0.5' &&
      orderRow.getAttribute('data-delegation-order-auto-repeat') === 'on',
  );
  const rowText =
    orderRow !== null
      ? (findAll(orderRow, (el) => el.className.includes('delegation-order-text'))[0]?.textContent ?? '')
      : '';
  check('order row text formatted', rowText === 'MINE_REGOLITH · RUNNING · MINING · 50%', rowText);
  const cancelBtn = orderRow !== null ? findByAttr(orderRow, 'data-delegation-action', 'cancel-order') : null;
  cancelBtn?.click();
  check('per-row [✕] emits cancel with order id', cancelled.length === 1 && cancelled[0] === 'o9');

  const queuedRow = findByAttr(root, 'data-delegation-queued', 'BUILD_OUT_BASE');
  check('QUEUE lists the composite draft', queuedRow !== null && (queuedRow.textContent ?? '').includes('QUEUED'));

  const totals = findByAttr(root, 'data-delegation-away-totals');
  check(
    'WHILE YOU WERE AWAY totals + state=briefed',
    totals !== null &&
      totals.getAttribute('data-delegation-away-state') === 'briefed' &&
      (totals.textContent ?? '').includes('250 kg'),
  );
  const activity = findAll(root, (el) => el.getAttribute('data-delegation-activity') !== null)
    .sort((a, b) => Number(a.getAttribute('data-delegation-activity')) -
      Number(b.getAttribute('data-delegation-activity')));
  check('away feed renders both entries with UTC stamps in order',
    activity.length === 2 &&
      (activity[0]?.textContent ?? '').startsWith('[22:13]') &&
      (activity[1]?.textContent ?? '').startsWith('[22:14]'));
}

section('A5. lifecycle + headless inertness');

check('show() opens', term.show() === undefined && term.isOpen() === true);
check('toggle() closes', term.toggle() === false && term.isOpen() === false);
term.dispose();
const stillMounted = root !== null && findByAttr(doc.body, 'id', DELEGATION_CONSOLE_ID) !== null;
check('dispose() detaches root from body', stillMounted === false);
const headless = new DelegationConsoleUI({});
check(
  'no document → inert console (isOpen false, refresh/press no-throw)',
  headless.isOpen() === false && (headless.refresh(), true),
);

// ---------------------------------------------------------------------------
// B — NetworkClient wire lane (driven through handleFrame)
// ---------------------------------------------------------------------------

section('B1. welcome hydration — bases / delegations / offlineSummary');

const net = new NetworkClient({ url: 'ws://virtual.test/ws', heartbeatIntervalMs: 0 });

const welcomeFrame = {
  type: 'welcome',
  player: { id: 'me', username: 'J', faction: 'unaffiliated', role: 'surveyor', credits: 10 },
  state: {},
  bases: [
    {
      base: { base_id: 'b1', owner_id: 'me', name: 'Camp One', x: 10, y: -20, z: 0 },
      modules: [
        { module_id: 'm1', base_id: 'b1', kind: 'solar_array', tier: 1, x: 12, y: -20, z: 0, yaw: 0.5 },
        { module_id: 'm2', base_id: 'b1', kind: 'battery_vault', tier: 2, x: 8, y: -18, z: 0, yaw: 1.5 },
      ],
    },
    // Base without base_id must be dropped, not crash the join.
    { base: { owner_id: 'ghost', name: 'No-Id', x: 0, y: 0, z: 0 }, modules: [] },
  ],
  delegations: [
    {
      order_id: 'o1',
      player_id: 'me',
      kind: 'MINE_REGOLITH',
      status: 'RUNNING',
      phase: 'MINING',
      progress: 0.4,
      mined_kg: 120,
      created_at: 1,
      updated_at: 2,
      params_json: JSON.stringify({ baseId: 'b1', autoRepeat: true, targetAmountKg: 500 }),
    },
    // Corrupt params blob → row survives with defaults.
    {
      order_id: 'o2',
      player_id: 'me',
      kind: 'MAINTAIN_BASE',
      status: 'PENDING',
      progress: 0,
      mined_kg: 0,
      created_at: 1,
      updated_at: 1,
      params_json: '{oops',
    },
  ],
  offlineSummary: {
    totals: { regolithMinedKg: 120, modulesBuilt: 1, creditsEarned: 30 },
    recent: [{ eventType: 'MODULE_BUILT', summary: 'built solar_array', ts: 1_700_000_000_000 }],
  },
};
net.handleFrame(JSON.stringify(welcomeFrame));

const basesView = net.persistentBasesView();
check('welcome.bases hydrates registry (valid base only, bad row dropped)',
  basesView.length === 1 && basesView[0]?.baseId === 'b1' && basesView[0]?.modules.length === 2);
const b1 = net.getPersistentBase('b1');
check('module rows unpack wire snake_case → camel (yaw/tier)',
  b1?.modules[0]?.kind === 'solar_array' && b1?.modules[0]?.yaw === 0.5 && b1?.modules[1]?.tier === 2);

const mine = net.delegationsView('me').find((o) => o.orderId === 'o1');
check('welcome.delegations hydrate + params_json unpacks baseId/autoRepeat/target',
  mine !== undefined && mine.status === 'RUNNING' && mine.baseId === 'b1' &&
    mine.autoRepeat === true && mine.targetAmountKg === 500 && mine.phase === 'MINING');
const maint = net.delegationsView('me').find((o) => o.orderId === 'o2');
check('corrupt params_json degrades to defaults, row survives',
  maint !== undefined && maint.baseId === '' && maint.autoRepeat === false && maint.targetAmountKg === null);
check('delegationsView scopes by playerId',
  net.delegationsView('someone-else').length === 0 && net.delegationsView().length === 2);

const summary = net.offlineSummaryView;
check('offlineSummary hydration ("While You Were Away")',
  summary !== null && summary.totals.regolithMinedKg === 120 && summary.recent.length === 1 &&
    summary.recent[0]?.eventType === 'MODULE_BUILT');

section('B2. base_updated / delegation_* frames');

net.handleFrame(JSON.stringify({
  type: 'base_updated',
  seq: 7,
  base: { base_id: 'b2', owner_id: 'neighbour', name: 'Other Camp', x: 100, y: 100, z: 1 },
  modules: [{ module_id: 'm9', base_id: 'b2', kind: 'garage_bay', tier: 1, x: 100, y: 100, z: 1, yaw: 0 }],
}));
check('base_updated upserts new colony', net.getPersistentBase('b2')?.modules.length === 1);

net.handleFrame(JSON.stringify({
  type: 'base_updated',
  base: { owner_id: 'ghost' },
  modules: [],
}));
check('base_updated without base_id rejected (registry untouched)', net.persistentBasesView().length === 2);

let updatedEvents = 0;
net.on('delegation_updated', () => { updatedEvents += 1; });
net.handleFrame(JSON.stringify({
  type: 'delegation_updated',
  seq: 8,
  delegation: {
    order_id: 'o1', player_id: 'me', kind: 'MINE_REGOLITH', status: 'RUNNING',
    phase: 'HAUL_TO_BASE', progress: 0.9, mined_kg: 500, created_at: 1, updated_at: 9,
    params_json: JSON.stringify({ baseId: 'b1', autoRepeat: false }),
  },
}));
const o1 = net.delegationsView('me').find((o) => o.orderId === 'o1');
check('delegation_updated upserts row (phase/progress/minedKg)',
  updatedEvents === 1 && o1?.phase === 'HAUL_TO_BASE' && o1?.minedKg === 500 && o1?.autoRepeat === false);

let pausedFired = 0;
net.on('delegation_paused', (ev) => {
  pausedFired += 1;
  void ev;
});
net.handleFrame(JSON.stringify({ type: 'delegation_paused', player_id: 'me', paused_order_ids: ['o1'] }));
check('delegation_paused stamps PAUSED on known rows + dispatches',
  pausedFired === 1 && net.delegationsView('me').find((o) => o.orderId === 'o1')?.status === 'PAUSED');

net.handleFrame(JSON.stringify({ type: 'delegation_cancelled', player_id: 'me', cancelled_order_ids: ['o1', 'o2'] }));
const afterCancel = net.delegationsView('me');
check('delegation_cancelled stamps CANCELLED on every listed row',
  afterCancel.length === 2 && afterCancel.every((o) => o.status === 'CANCELLED'));

section('B3. dispatcher hardening + delegateOrder validation');

let wireErrors = 0;
net.on('error', (ev) => {
  if (ev.code === 'bad_json' || ev.code === 'bad_frame' || ev.code === 'bad_base_frame' || ev.code === 'bad_delegation_frame') {
    wireErrors += 1;
  }
});
net.handleFrame('{not json');
net.handleFrame(JSON.stringify([1, 2, 3]));
net.handleFrame(JSON.stringify({ type: 'delegation_updated', seq: 1 }));
check('malformed / empty delegation frames dispatch errors, never throw', wireErrors === 3);

const quiet = new NetworkClient({ url: 'ws://virtual.test/ws', heartbeatIntervalMs: 0 });
let threw = 0;
try { quiet.delegateOrder({ kind: 'NAP_TIME' as never, baseId: 'b1' }); } catch (err) { threw += err instanceof TypeError ? 1 : 0; }
try { quiet.delegateOrder({ kind: 'MINE_REGOLITH', baseId: '   ' }); } catch (err) { threw += err instanceof TypeError ? 1 : 0; }
try { quiet.delegateOrder({ kind: 'MINE_REGOLITH', baseId: 'b1', targetAmountKg: -5 }); } catch (err) { threw += err instanceof TypeError ? 1 : 0; }
try { quiet.delegateOrder({ kind: 'BUILD_OUT_BASE', baseId: 'b1', blueprintQueue: [] }); } catch (err) { threw += err instanceof TypeError ? 1 : 0; }
check('delegateOrder rejects bad kind/base/target/blueprint before the wire', threw === 4);
let wellFormedThrew = false;
try {
  quiet.delegateOrder({ kind: 'MINE_REGOLITH', baseId: 'b1', targetAmountKg: 100, autoRepeat: true });
  quiet.cancelDelegation();
  quiet.takeManualControl();
} catch {
  wellFormedThrew = true;
}
check('well-formed delegateOrder/cancel/takeManualControl never throw socketless', wellFormedThrew === false);
net.destroy();
quiet.destroy();

// ---------------------------------------------------------------------------
// C — WorldScene persistent colonies on NullEngine
// ---------------------------------------------------------------------------

section('C1. syncPersistentColonies on NullEngine');

const engine = new NullEngine({ renderWidth: 640, renderHeight: 360 });
const world = new WorldScene({ seed: 'colony-probe-48', terrainSize: 1024, terrainResolution: 129 });
world.init(engine);

const groundAt = (x: number, y: number): number => world.getGroundHeightAt(x, y);

world.syncPersistentColonies([
  {
    baseId: 'own1',
    ownerId: 'me',
    name: 'Home',
    x: 40,
    y: 60,
    z: 0,
    isOwn: true,
    modules: [
      { moduleId: 'sa', kind: 'solar_array', x: 44, y: 60, z: 0 },
      { moduleId: 'bv', kind: 'battery_vault', x: 36, y: 62, z: 0 },
      { moduleId: 'wtf', kind: 'quantum_disco_ball', x: 40, y: 66, z: 0 },
      // Deliberately far below terrain → must be clamped up, never buried.
      { moduleId: 'deep', kind: 'core_shaft', x: 41, y: 55, z: -500 },
    ],
  },
  {
    baseId: 'nbr1',
    ownerId: 'other',
    name: 'Neighbour',
    x: -80,
    y: -40,
    z: 0,
    isOwn: false,
    modules: [{ moduleId: 'gh', kind: 'garage_bay', x: -80, y: -40, z: 0 }],
  },
]);

const ids = world.getPersistentColonyIds();
check('both colonies rendered', ids.length === 2 && ids.includes('own1') && ids.includes('nbr1'));

const ownMeshes = world.getPersistentColonyMeshes('own1');
check('own colony = pad + beacon + 4 module meshes', ownMeshes.length === 6, `got ${String(ownMeshes.length)}`);
const pad = ownMeshes.find((m) => m.name === 'colony-pad-own1');
const beacon = ownMeshes.find((m) => m.name === 'colony-beacon-own1');
check('pad + beacon named per base', pad !== undefined && beacon !== undefined);

const ownBeaconMat = beacon?.material as { diffuseColor?: { r: number; g: number; b: number } } | undefined;
const nbrBeacon = world.getPersistentColonyMeshes('nbr1').find((m) => m.name === 'colony-beacon-nbr1');
const nbrBeaconMat = nbrBeacon?.material as { diffuseColor?: { r: number; g: number; b: number } } | undefined;
check('beacon colours: own amber, neighbour cyan',
  ownBeaconMat?.diffuseColor.r === COLONY_BEACON_OWN_COLOR.r &&
    nbrBeaconMat?.diffuseColor.r === COLONY_BEACON_NEIGHBOR_COLOR.r);

const deepModule = ownMeshes.find((m) => m.name === 'colony-mod-own1-deep');
const expectedDeepY = worldToBabylon({ x: 41, y: 55, z: groundAt(41, 55) + 0.75 }).y;
check('raise-never-bury: z=-500 module clamped onto terrain surface',
  deepModule !== undefined && Math.abs(deepModule.position.y - expectedDeepY) < 1e-6,
  `got y=${String(deepModule?.position.y)} expected ${String(expectedDeepY)}`);

const solarModule = ownMeshes.find((m) => m.name === 'colony-mod-own1-sa');
check('unknown module kinds still render (fallback)',
  ownMeshes.some((m) => m.name === 'colony-mod-own1-wtf') && solarModule !== undefined);
check('solar array is the wide panel archetype', solarModule !== undefined &&
  Math.abs(solarModule.getBoundingInfo().boundingBox.extendSize.x) > 1);
// Yaw default is the FNV-1a hash angle: (hash(moduleId) % 3600) / 1000 · 2π.
check('module yaw default is the deterministic hash angle',
  solarModule !== undefined &&
    Math.abs(solarModule.rotation.y - ((colonyStringHash32('sa') % 3600) / 1000) * Math.PI * 2) < 1e-9);

section('C2. fingerprint idempotency, rebuild, prune, teardown');

const before = world.getPersistentColonyMeshes('own1');
world.syncPersistentColonies([
  {
    baseId: 'own1', ownerId: 'me', name: 'Home', x: 40, y: 60, z: 0, isOwn: true,
    modules: [
      { moduleId: 'sa', kind: 'solar_array', x: 44, y: 60, z: 0 },
      { moduleId: 'bv', kind: 'battery_vault', x: 36, y: 62, z: 0 },
      { moduleId: 'wtf', kind: 'quantum_disco_ball', x: 40, y: 66, z: 0 },
      { moduleId: 'deep', kind: 'core_shaft', x: 41, y: 55, z: -500 },
    ],
  },
  {
    baseId: 'nbr1', ownerId: 'other', name: 'Neighbour', x: -80, y: -40, z: 0, isOwn: false,
    modules: [{ moduleId: 'gh', kind: 'garage_bay', x: -80, y: -40, z: 0 }],
  },
]);
const after = world.getPersistentColonyMeshes('own1');
check('identical re-sync is a no-op (same mesh instances, no churn)',
  after.length === before.length && after.every((m, i) => m === before[i]));

world.syncPersistentColonies([
  {
    baseId: 'own1', ownerId: 'me', name: 'Home', x: 40, y: 60, z: 0, isOwn: true,
    modules: [
      { moduleId: 'sa', kind: 'solar_array', x: 44, y: 60, z: 0 },
      { moduleId: 'bv', kind: 'battery_vault', x: 36, y: 62, z: 0 },
      { moduleId: 'wtf', kind: 'quantum_disco_ball', x: 40, y: 66, z: 0 },
      { moduleId: 'deep', kind: 'core_shaft', x: 41, y: 55, z: -500 },
      { moduleId: 'new1', kind: 'hydroponic_vat', x: 38, y: 58, z: 0 },
    ],
  },
]);
check('module-set change rebuilds colony (+1 mesh) and prunes vanished nbr1',
  world.getPersistentColonyMeshes('own1').length === 7 &&
    world.getPersistentColonyIds().includes('nbr1') === false);

const orphaned = world.getPersistentColonyMeshes('nbr1');
check('pruned colony releases its handle (empty mesh list)', orphaned.length === 0);
check('removePersistentColony idempotent (false on unknown)', world.removePersistentColony('nbr1') === false);

world.dispose();
check('scene dispose tears down every colony', world.getPersistentColonyIds().length === 0);
engine.dispose();

// ---------------------------------------------------------------------------
// D — cross-layer vocabulary consistency
// ---------------------------------------------------------------------------

section('D1. console ⇄ wire vocabulary');

const wireKinds = new Set<string>(DELEGATION_ORDER_KINDS);
const consoleKinds = new Set<string>(Object.values(DELEGATION_ACTION_KIND));
check('every action-deck mapping target is a wire kind',
  [...consoleKinds].every((kind) => wireKinds.has(kind)));
check('every wire kind is issuable from the deck',
  wireKinds.size === consoleKinds.size && [...wireKinds].every((kind) => consoleKinds.has(kind)));
const deckActions: readonly DelegationConsoleAction[] = ['mine-and-build', 'mine', 'build', 'haul', 'maintain'];
check('labels total over the deck (no undefined captions)',
  deckActions.every((a) => (DELEGATION_ACTION_LABELS[a] ?? '').length > 0));
check('composite label matches spec text "MINE REGOLITH & BUILD OUT BASE"',
  DELEGATION_ACTION_LABELS['mine-and-build'].includes('MINE REGOLITH & BUILD OUT BASE'));
check('COLONY_MODULE_STYLES covers the base module vocabulary',
  ['solar_array', 'battery_vault', 'water_purifier', 'hydroponic_vat', 'core_shaft',
    'regolith_smelter', 'garage_bay', 'storage_hopper'].every((kind) => COLONY_MODULE_STYLES[kind] !== undefined));

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log(`\n${'='.repeat(64)}`);
if (failures.length === 0) {
  console.log(`SPEC48-PHASE4 PROBE PASSED — ${String(passed)} checks, 0 failures`);
  process.exit(0);
} else {
  console.log(`SPEC48-PHASE4 PROBE FAILED — ${String(passed)} passed, ${String(failures.length)} failed:`);
  for (const f of failures) console.log(`  ✘ ${f}`);
  process.exit(1);
}
