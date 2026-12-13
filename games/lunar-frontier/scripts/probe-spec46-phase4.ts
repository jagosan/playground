/**
 * Spec 46 Phase 4 Headless Verification Probe (TASK-PLAY-093d).
 *
 * Verifies the Avatar Customizer UI Modal & Live 3D Preview:
 *   - AvatarCustomizerUI.ts — pure state layer (draft lifecycle, palette /
 *     crest selection, category filtering, callsign sanitization, keyboard +
 *     gamepad navigation, apply/cancel semantics), fake-DOM modal structure
 *     (16 swatches, 6 category chips, 36 crest cards, data-customizer-* hooks)
 *   - hud.css               — glassmorphic customizer block, >= 44px touch
 *     targets on every interactive element, responsive media query
 *   - ClientApp.ts          — NullEngine bootstrap: [P] toggle, welcome
 *     heraldry hydration, live suit/buggy preview on selection, Apply →
 *     SET_HERALDRY wire frame, heraldry_updated echo re-skin, Escape cancel
 *     restore, modal-exclusive input routing, dispose teardown
 *
 * 100% headless — no browser, no real sockets, no canvas/GLB dependencies
 * (Babylon runs on NullEngine; the DOM is a synthetic fake document).
 */
import fs from 'node:fs';

import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';

import {
  AVATAR_CUSTOMIZER_ID,
  AvatarCustomizerUI,
  CUSTOMIZER_CATEGORY_FILTERS,
} from '../src/ui/AvatarCustomizerUI.ts';
import {
  HERALDRY_LOGOS,
  HERALDRY_PALETTES,
  hexToRgb01,
  validatePlayerHeraldry,
  type PlayerHeraldry,
} from '../src/cosmetics/HeraldryCatalog.ts';
import { ClientApp } from '../src/client/ClientApp.ts';
import NetworkClient from '../src/network/NetworkClient.ts';

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean, detail?: string): void {
  if (condition) {
    passed += 1;
    console.log(`  [PASS] ${label}`);
  } else {
    failed += 1;
    console.error(`  [FAIL] ${label}${detail !== undefined ? ` — ${detail}` : ''}`);
  }
}

function section(title: string): void {
  console.log(`\n=== ${title} ===`);
}

// ---------------------------------------------------------------------------
// Minimal fake DOM (same subset the HUD / garage / customizer touch)
// ---------------------------------------------------------------------------

interface FakeElement {
  id: string;
  className: string;
  textContent: string;
  value: string;
  style: Record<string, string>;
  children: FakeElement[];
  parent: FakeElement | null;
  classList: {
    add(name: string): void;
    remove(name: string): void;
    contains(name: string): boolean;
  };
  appendChild<T>(child: T): T;
  remove(): void;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
  dispatchEvent(type: string, event: unknown): boolean;
  text(): string;
}

function makeFakeElement(tagName: string, registry: Map<string, FakeElement>): FakeElement {
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const classes = new Set<string>();
  const attributes = new Map<string, string>();
  let ownText = '';
  const el: FakeElement = {
    id: '',
    // Real-DOM semantics: `className` assignment replaces the token set and
    // stays in sync with `classList` in both directions.
    get className(): string {
      return [...classes].join(' ');
    },
    set className(value: string) {
      classes.clear();
      for (const part of value.split(/\s+/)) {
        if (part.length > 0) classes.add(part);
      }
    },
    get textContent(): string {
      return ownText;
    },
    set textContent(value: string | null) {
      ownText = value ?? '';
      for (const child of el.children) {
        if (child.id.length > 0 && registry.get(child.id) === child) registry.delete(child.id);
        child.parent = null;
      }
      el.children.length = 0;
    },
    value: '',
    style: {},
    classList: {
      add: (name: string) => classes.add(name),
      remove: (name: string) => classes.delete(name),
      contains: (name: string) => classes.has(name),
    },
    children: [],
    parent: null,
    appendChild<T>(child: T): T {
      const el2 = child as unknown as FakeElement;
      el2.parent = el;
      el.children.push(el2);
      return child;
    },
    remove(): void {
      if (el.parent !== null) {
        const index = el.parent.children.indexOf(el);
        if (index >= 0) el.parent.children.splice(index, 1);
        el.parent = null;
      }
      if (el.id.length > 0 && registry.get(el.id) === el) registry.delete(el.id);
    },
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute(name: string, value: string): void {
      attributes.set(name, value);
      if (name === 'id') {
        el.id = value;
        registry.set(value, el);
      }
    },
    addEventListener(type: string, listener: (event: unknown) => void): void {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
    removeEventListener(type: string, listener: (event: unknown) => void): void {
      const list = listeners.get(type);
      if (list === undefined) return;
      const index = list.indexOf(listener);
      if (index >= 0) list.splice(index, 1);
    },
    dispatchEvent(type: string, event: unknown): boolean {
      for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
      return true;
    },
    text(): string {
      const own = el.textContent ?? '';
      return own + el.children.map((c) => c.text()).join('');
    },
  };
  void tagName;
  return el;
}

interface FakeDocument {
  body: FakeElement;
  createElement(tag: string): FakeElement;
  createElementNS(ns: string, tag: string): FakeElement;
  getElementById(id: string): FakeElement | null;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
  dispatchEvent(type: string, event: unknown): void;
}

function makeFakeDocument(): FakeDocument {
  const registry = new Map<string, FakeElement>();
  const docListeners = new Map<string, Array<(event: unknown) => void>>();
  const body = makeFakeElement('body', registry);
  return {
    body,
    createElement: (tag: string) => makeFakeElement(tag, registry),
    createElementNS: (_ns: string, tag: string) => makeFakeElement(tag, registry),
    getElementById: (id: string) => registry.get(id) ?? null,
    addEventListener(type, listener) {
      const list = docListeners.get(type) ?? [];
      list.push(listener);
      docListeners.set(type, list);
    },
    removeEventListener(type, listener) {
      const list = docListeners.get(type);
      if (list === undefined) return;
      const index = list.indexOf(listener);
      if (index >= 0) list.splice(index, 1);
    },
    dispatchEvent(type, event) {
      for (const listener of [...(docListeners.get(type) ?? [])]) listener(event);
    },
  };
}

/** Depth-first attribute query over the fake DOM (no CSS selectors). */
function findByAttribute(root: FakeElement, attr: string, value?: string): FakeElement[] {
  const out: FakeElement[] = [];
  const walk = (node: FakeElement): void => {
    const got = node.getAttribute(attr);
    if (got !== null && (value === undefined || got === value)) out.push(node);
    for (const child of node.children) walk(child);
  };
  walk(root);
  return out;
}

// ---------------------------------------------------------------------------
// Scripted network — real NetworkClient dispatcher, no socket, harness clock
// ---------------------------------------------------------------------------

let nowMs = 1000;

function makeScriptedNetwork(): {
  net: NetworkClient;
  sent: Array<Record<string, unknown>>;
} {
  const net = new NetworkClient({
    url: 'ws://scripted.test/ws',
    socketFactory: () => {
      throw new Error('scripted network must never open a socket');
    },
    clock: () => nowMs,
    heartbeatIntervalMs: 0,
    autoReconnect: false,
  });
  const sent: Array<Record<string, unknown>> = [];
  const internals = net as unknown as {
    socketState: string;
    sendFrame(frame: Record<string, unknown>): boolean;
  };
  internals.socketState = 'open';
  internals.sendFrame = (frame: Record<string, unknown>): boolean => {
    if (internals.socketState !== 'open') return false;
    sent.push(frame);
    return true;
  };
  return { net, sent };
}

function frame(type: string, payload: Record<string, unknown> = {}): string {
  return JSON.stringify({ type, ...payload });
}

function colorNear(actual: { r: number; g: number; b: number }, hex: string): boolean {
  const want = hexToRgb01(hex);
  return (
    Math.abs(actual.r - want.r) < 1e-6 &&
    Math.abs(actual.g - want.g) < 1e-6 &&
    Math.abs(actual.b - want.b) < 1e-6
  );
}

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // A — constructor guard (must run before globalThis.document exists)
  section('A. constructor guard & pure state layer (DOM-free)');
  {
    const savedDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = undefined;
    let threw = false;
    try {
      new AvatarCustomizerUI({});
    } catch {
      threw = true;
    }
    (globalThis as { document?: unknown }).document = savedDoc;
    check('constructor throws without any DOM surface', threw);
  }

  {
    const doc = makeFakeDocument();
    const previews: PlayerHeraldry[] = [];
    const applies: PlayerHeraldry[] = [];
    let closes = 0;
    let opens = 0;
    let current: PlayerHeraldry | null = {
      paletteId: 'cobalt_orbit',
      logoId: 'crest_lunar_pick',
      callsignTag: 'JAG',
    };
    const ui = new AvatarCustomizerUI({
      document: doc,
      getHeraldry: () => current,
      onPreviewChange: (h) => previews.push(h),
      onApply: (h) => applies.push(h),
      onOpen: () => {
        opens += 1;
      },
      onClose: () => {
        closes += 1;
      },
    });

    check('draft hydrates from the heraldry provider', ui.getDraft().paletteId === 'cobalt_orbit');
    check(
      'draft callsign survives hydration',
      ui.getDraft().callsignTag === 'JAG' && ui.getDraft().logoId === 'crest_lunar_pick',
    );

    // Palette selection
    check('setPalette accepts a catalog id', ui.setPalette('crimson_flare') === true);
    check('setPalette updates the draft', ui.getDraft().paletteId === 'crimson_flare');
    check(
      'setPalette rejects unknown ids',
      ui.setPalette('not_a_palette') === false && ui.getDraft().paletteId === 'crimson_flare',
    );
    check(
      'every selection change fires a validated preview',
      previews.length >= 1 &&
        previews.every((h) => validatePlayerHeraldry(h).valid) &&
        previews[previews.length - 1]?.paletteId === 'crimson_flare',
      `previews=${previews.length}`,
    );

    // Crest selection with category auto-switch
    const celestial = HERALDRY_LOGOS.find((l) => l.category === 'celestial');
    check('catalog ships a celestial crest', celestial !== undefined);
    if (celestial !== undefined) {
      ui.setCategory('pioneer');
      check('setLogo auto-switches a hidden category', ui.setLogo(celestial.id) === true);
      check(
        'crest selection updates draft + filter',
        ui.getDraft().logoId === celestial.id && ui.getActiveCategory() === 'celestial',
      );
      check('unknown crest ids are rejected', ui.setLogo('crest_does_not_exist') === false);
    }

    // Callsign sanitization
    ui.setCallsign('JAG-7!');
    check('callsign sanitizes to uppercase alnum', ui.getDraft().callsignTag === 'JAG7');
    ui.setCallsign('x');
    check('single-char callsign degrades to previous tag', ui.getDraft().callsignTag === 'JAG7');

    // Category filtering
    ui.setCategory('all');
    check('all filter shows the full catalog', ui.getVisibleLogos().length === HERALDRY_LOGOS.length);
    let sum = 0;
    for (const category of CUSTOMIZER_CATEGORY_FILTERS) {
      if (category === 'all') continue;
      const visible = HERALDRY_LOGOS.filter((l) => l.category === category).length;
      sum += visible;
      ui.setCategory(category);
      if (ui.getVisibleLogos().length !== visible) {
        check(`category filter ${category} count`, false, `${ui.getVisibleLogos().length} != ${visible}`);
      }
    }
    check('category partitions sum to the catalog', sum === HERALDRY_LOGOS.length);
    ui.setCategory('all');

    // buildDraftHeraldry is always wire-safe
    check('buildDraftHeraldry validates against the catalog', validatePlayerHeraldry(ui.buildDraftHeraldry()).valid);

    // Selection cursor wrap
    ui.setFocusedSection('palette');
    const before = ui.getSelectedPaletteId();
    ui.moveSelection(-1);
    const after = ui.getSelectedPaletteId();
    check('palette cursor wraps backwards', before !== after && after !== null);
    check('cursor movement previews the new palette', ui.getDraft().paletteId === after);

    // Apply semantics
    ui.setPalette('emerald_hydro');
    const committed = ui.applyDraft();
    check(
      'applyDraft commits the normalized draft',
      committed !== null && committed.paletteId === 'emerald_hydro' && applies.length === 1,
    );

    // Keyboard routing (the modal must own the screen for handleKey to route)
    ui.show();
    ui.setFocusedSection('palette');
    check('TAB cycles sections', ui.handleKey('Tab', 'down') === true && ui.getFocusedSection() === 'logo');
    ui.handleKey('Tab', 'down');
    check('TAB reaches callsign then actions', ui.getFocusedSection() === 'callsign');
    ui.handleKey('Tab', 'down');
    check('TAB wraps to actions', ui.getFocusedSection() === 'actions');
    ui.setFocusedSection('palette');
    const previewCount = previews.length;
    ui.handleKey('ArrowRight', 'down');
    check('ArrowRight moves the palette cursor + previews', previews.length === previewCount + 1);
    ui.handleKey('Enter', 'down');
    check('Enter applies the draft', applies.length === 2);
    check('unknown keys pass through', ui.handleKey('KeyW', 'down') === false);
    check('Escape cancels + dismisses', ui.handleKey('Escape', 'down') === true && !ui.isOpen());
    check('onClose fired exactly once', closes === 1);
    const opensBefore = opens;
    ui.show();
    check(
      'show() re-opens + fires onOpen',
      ui.isOpen() && opens === opensBefore + 1,
      `opens=${opens} before=${opensBefore}`,
    );
    check('show() resets the draft from the provider', ui.getDraft().paletteId === 'cobalt_orbit');
    ui.handleKey('KeyP', 'down');
    check('[P] dismisses while open', !ui.isOpen());

    // Gamepad rising edges
    ui.show();
    const appliesBefore = applies.length;
    check('idle pump consumes nothing', ui.pumpGamepad([false, false, false, false, false, false, false, false, false, false, false, false]) === false);
    const padA = new Array<boolean>(16).fill(false);
    padA[0] = true; // (A) apply
    check('(A) rising edge applies', ui.pumpGamepad(padA) === true && applies.length === appliesBefore + 1);
    check('held (A) does not re-fire', ui.pumpGamepad(padA) === false);
    const padB = new Array<boolean>(16).fill(false);
    padB[1] = true; // (B) dismiss
    check('(B) rising edge cancels', ui.pumpGamepad(padB) === true && !ui.isOpen());

    // Cancel restores the authoritative draft
    ui.show();
    const closesBefore = closes;
    ui.setPalette('magenta_plasma');
    ui.cancel();
    check('cancel rolls the draft back to authoritative', ui.getDraft().paletteId === 'cobalt_orbit');
    check('cancel fires onClose', closes === closesBefore + 1);

    // Dispose
    ui.dispose();
    check('dispose removes the modal from the body', doc.getElementById(AVATAR_CUSTOMIZER_ID) === null);
    check('dispose is idempotent', (ui.dispose(), ui.isDisposed() === true));
    check('disposed UI rejects input', ui.handleKey('Enter', 'down') === false && ui.isOpen() === false);
  }

  // B — fake-DOM modal structure & touch targets
  section('B. modal DOM structure (data-customizer-* hooks)');
  {
    const doc = makeFakeDocument();
    const previews: PlayerHeraldry[] = [];
    const applies: PlayerHeraldry[] = [];
    const ui = new AvatarCustomizerUI({
      document: doc,
      getHeraldry: () => null,
      onPreviewChange: (h) => previews.push(h),
      onApply: (h) => applies.push(h),
    });

    const root = doc.getElementById(AVATAR_CUSTOMIZER_ID);
    check('root #avatar-customizer mounted in body', root !== null && root.parent === doc.body);
    check(
      'root starts hidden with dialog role',
      root !== null &&
        root.classList.contains('is-hidden') &&
        root.getAttribute('role') === 'dialog',
    );
    check(
      'null provider falls back to catalog defaults',
      ui.getDraft().paletteId === 'apollo_white' && ui.getDraft().logoId === 'crest_lunar_pick',
    );

    // Palette grid: 16 swatches with hex chips
    const swatches = findByAttribute(doc.body, 'data-customizer-palette');
    check('16 palette swatches rendered', swatches.length === HERALDRY_PALETTES.length, `${swatches.length}`);
    const hexOk = HERALDRY_PALETTES.every((p) => {
      const swatch = swatches.find((s) => s.getAttribute('data-customizer-palette') === p.id);
      if (swatch === undefined) return false;
      const chip = findByAttribute(swatch, 'data-customizer-hex')[0];
      return chip !== undefined && chip.getAttribute('data-customizer-hex') === p.primaryHex;
    });
    check('every swatch chip carries its primaryHex', hexOk);
    const chipStyle = swatches
      .map((s) => findByAttribute(s, 'data-customizer-hex')[0]?.style.backgroundColor)
      .filter((c) => c !== undefined && c.length > 0);
    check('swatch chips paint inline backgroundColor', chipStyle.length === HERALDRY_PALETTES.length);

    // Category chips: all + 5 categories (crest cards also carry
    // data-customizer-category, so filter to actual chip buttons)
    const chips = findByAttribute(doc.body, 'data-customizer-category').filter((el) =>
      el.classList.contains('customizer-chip'),
    );
    check(
      '6 category filter chips (all + 5)',
      chips.length === CUSTOMIZER_CATEGORY_FILTERS.length,
      `${chips.length}`,
    );

    // Crest grid: 36 cards with inline SVG paths
    const cards = findByAttribute(doc.body, 'data-customizer-logo');
    check('36 crest cards rendered under ALL', cards.length === HERALDRY_LOGOS.length, `${cards.length}`);
    const sample = HERALDRY_LOGOS[7];
    const sampleCard = cards.find((c) => c.getAttribute('data-customizer-logo') === sample?.id);
    const svg = sampleCard !== undefined ? sampleCard.children.find((c) => c.className === 'svg' || c.children.some((g) => g.getAttribute('d') !== null)) : undefined;
    const path = svg !== undefined ? svg.children.find((c) => c.getAttribute('d') !== null) : undefined;
    check(
      'crest cards embed the catalog svgPath vector',
      path !== undefined && path?.getAttribute('d') === sample?.svgPath,
    );

    // Click a swatch → selection state + preview
    const crimsonSwatch = swatches.find((s) => s.getAttribute('data-customizer-palette') === 'crimson_flare');
    check('crimson swatch exists', crimsonSwatch !== undefined);
    if (crimsonSwatch !== undefined) {
      crimsonSwatch.dispatchEvent('click', {});
      check(
        'click selects the palette + fires preview',
        ui.getDraft().paletteId === 'crimson_flare' &&
          crimsonSwatch.getAttribute('data-customizer-state') === 'selected' &&
          crimsonSwatch.getAttribute('aria-pressed') === 'true' &&
          previews.length === 1,
      );
    }

    // Click a category chip → grid filters
    const pioneerChip = chips.find((c) => c.getAttribute('data-customizer-category') === 'pioneer');
    if (pioneerChip !== undefined) {
      pioneerChip.dispatchEvent('click', {});
      const expected = HERALDRY_LOGOS.filter((l) => l.category === 'pioneer').length;
      check(
        'category chip click filters the crest grid',
        findByAttribute(doc.body, 'data-customizer-logo').length === expected &&
          pioneerChip.getAttribute('data-customizer-state') === 'active',
      );
    }

    // Callsign input
    const callsignInputs = findByAttribute(doc.body, 'data-customizer-callsign');
    check('callsign input present with maxlength 4', callsignInputs.length === 1 && callsignInputs[0]?.getAttribute('maxlength') === '4');
    const input = callsignInputs[0];
    if (input !== undefined) {
      input.value = 'X9';
      input.dispatchEvent('input', {});
      check('input event updates the draft callsign', ui.getDraft().callsignTag === 'X9');
    }

    // Action buttons
    const applyBtn = findByAttribute(doc.body, 'data-customizer-action', 'apply')[0];
    const cancelBtn = findByAttribute(doc.body, 'data-customizer-action', 'cancel')[0];
    const closeBtn = findByAttribute(doc.body, 'data-customizer-action', 'close')[0];
    check('apply / cancel / close buttons exist', applyBtn !== undefined && cancelBtn !== undefined && closeBtn !== undefined);

    ui.show();
    check(
      'show() clears is-hidden + flags data-customizer-open',
      !root?.classList.contains('is-hidden') && root?.getAttribute('data-customizer-open') === 'true',
    );
    check(
      'show() resets the draft to the provider baseline',
      ui.getDraft().paletteId === 'apollo_white' && ui.getDraft().callsignTag === 'LF',
    );
    applyBtn?.dispatchEvent('click', {});
    check(
      'apply button click commits through onApply',
      applies.length === 1 && applies[0]?.paletteId === 'apollo_white',
      `applies=${applies.length}`,
    );
    closeBtn?.dispatchEvent('click', {});
    check('close button click dismisses', !ui.isOpen());
    ui.dispose();
  }

  // C — hud.css glassmorphic customizer gate (>= 44px touch targets)
  section('C. hud.css customizer styles (glassmorphic + touch targets)');
  {
    const cssPath = new URL('../src/ui/hud.css', import.meta.url);
    // Strip comments before block parsing so selectors never swallow them.
    const css = fs.readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    check('hud.css defines #avatar-customizer', css.includes('#avatar-customizer'));

    // Parse rule blocks: selector { body }
    const blocks: Array<{ selector: string; body: string }> = [];
    const blockRe = /([^{}]+)\{([^{}]*)\}/g;
    let m: RegExpExecArray | null;
    while ((m = blockRe.exec(css)) !== null) {
      blocks.push({ selector: m[1] ?? '', body: m[2] ?? '' });
    }

    const rootBlock = blocks.find((b) => b.selector.trim() === '#avatar-customizer');
    check(
      'root block is glassmorphic (backdrop-filter blur)',
      rootBlock !== undefined &&
        rootBlock.body.includes('backdrop-filter') &&
        rootBlock.body.includes('blur('),
    );

    const interactive = [
      'customizer-swatch',
      'customizer-chip',
      'customizer-logo-card',
      'customizer-callsign-input',
      'customizer-apply-btn',
      'customizer-cancel-btn',
      'customizer-close-btn',
    ];
    for (const cls of interactive) {
      const hit = blocks.find(
        (b) => b.selector.includes(`.${cls}`) && b.body.includes('min-height:') && b.body.includes('min-width:'),
      );
      const minH = hit?.body.match(/min-height:\s*(\d+)px/)?.[1];
      const minW = hit?.body.match(/min-width:\s*(\d+)px/)?.[1];
      check(
        `.${cls} honours the >= 44px touch minimum`,
        hit !== undefined && Number(minH) >= 44 && Number(minW) >= 44,
        `min-height=${minH ?? 'none'} min-width=${minW ?? 'none'}`,
      );
    }

    const mediaRe = /@media[^{]+\{[\s\S]*?#avatar-customizer[\s\S]*?\n\}/;
    check('responsive @media block targets the customizer', mediaRe.test(css));
    check(
      'mobile grid densities collapse (minmax 52px palette)',
      css.includes('minmax(52px, 1fr)'),
    );
  }

  // D — ClientApp integration on NullEngine
  section('D. ClientApp integration (NullEngine + scripted network)');
  {
    const doc = makeFakeDocument();
    (globalThis as { document?: unknown }).document = doc;
    const { net, sent } = makeScriptedNetwork();
    const app = new ClientApp({
      seed: 'spec46-p4-probe',
      username: 'p4tester',
      faction: 'ARTEMIS',
      network: net,
      moveIntervalMs: 50,
      silent: true,
    });
    await app.init(new NullEngine({ renderWidth: 320, renderHeight: 240 } as never));

    check('customizer constructed beside the HUD', app.getAvatarCustomizer() !== null);
    check('customizer root landed in the fake DOM', doc.getElementById(AVATAR_CUSTOMIZER_ID) !== null);
    check('customizer starts closed', app.isCustomizerOpen() === false);

    // D1 — welcome hydrates heraldry onto suit + buggy
    net.handleFrame(
      frame('welcome', {
        player: { id: 'me', username: 'p4tester', faction: 'ARTEMIS', role: 'surveyor', credits: 100 },
        state: {},
        heraldry: { paletteId: 'cobalt_orbit', logoId: 'crest_lunar_pick', callsignTag: 'JAG' },
        inventory: {},
        market: null,
      }),
    );
    const welcome = app.getLocalHeraldry();
    check('welcome heraldry mirrored', welcome?.paletteId === 'cobalt_orbit' && welcome?.callsignTag === 'JAG');
    const suitMat = app.getSuit().getHeraldryMaterials().armor;
    const buggyMat = app.getBuggy().getHeraldryMaterials().frame;
    check(
      'welcome re-skins the EVA suit armor',
      suitMat !== null && colorNear(suitMat.albedoColor, '#2563EB'),
      suitMat === null ? 'no material' : JSON.stringify(suitMat.albedoColor),
    );
    check(
      'welcome re-skins the buggy frame',
      buggyMat !== null && colorNear(buggyMat.albedoColor, '#2563EB'),
      buggyMat === null ? 'no material' : JSON.stringify(buggyMat.albedoColor),
    );
    check('entities report the hydrated heraldry', app.getSuit().getHeraldry()?.paletteId === 'cobalt_orbit');

    // D2 — [P] toggles the modal; draft baseline = authoritative
    check('toggleCustomizer() opens', app.toggleCustomizer() === true && app.isCustomizerOpen() === true);
    const ui = app.getAvatarCustomizer();
    check('draft hydrates from the welcome heraldry', ui?.getDraft().paletteId === 'cobalt_orbit');

    // D3 — live preview re-skins entities WITHOUT committing
    check('setPalette previews live', ui?.setPalette('crimson_flare') === true);
    check(
      'suit armor follows the preview',
      suitMat !== null && colorNear(suitMat.albedoColor, '#E63946'),
      suitMat === null ? 'no material' : JSON.stringify(suitMat.albedoColor),
    );
    check(
      'buggy frame follows the preview',
      buggyMat !== null && colorNear(buggyMat.albedoColor, '#E63946'),
    );
    check('preview does NOT commit', app.getLocalHeraldry()?.paletteId === 'cobalt_orbit');

    // D4 — Apply pushes SET_HERALDRY on the wire
    const committed = ui?.applyDraft();
    const setFrames = sent.filter((f) => f['type'] === 'SET_HERALDRY');
    check('Apply fires exactly one SET_HERALDRY frame', setFrames.length === 1, `${setFrames.length}`);
    const wireHeraldry = (setFrames[0]?.['payload'] as { heraldry?: PlayerHeraldry } | undefined)?.heraldry;
    check(
      'SET_HERALDRY carries the committed draft',
      wireHeraldry?.paletteId === 'crimson_flare' && committed?.paletteId === 'crimson_flare',
    );
    check('commit updates the authoritative mirror', app.getLocalHeraldry()?.paletteId === 'crimson_flare');

    // D5 — keyboard routing: modal owns the screen while open
    check('TAB routed to the modal', app.handleKeyInput('Tab', 'down') === true);
    check('KeyP dismisses through the modal router', app.handleKeyInput('KeyP', 'down') === true);
    check('customizer closed after KeyP', app.isCustomizerOpen() === false);

    // D6 — heraldry_updated echo re-skins the local player
    net.handleFrame(
      frame('heraldry_updated', {
        player_id: 'me',
        heraldry: { paletteId: 'lime_beacon', logoId: 'crest_lunar_pick', callsignTag: 'JAG' },
      }),
    );
    check(
      'heraldry_updated echo updates the mirror',
      app.getLocalHeraldry()?.paletteId === 'lime_beacon',
    );
    check(
      'heraldry_updated echo re-skins the suit',
      suitMat !== null && colorNear(suitMat.albedoColor, '#84CC16'),
      suitMat === null ? 'no material' : JSON.stringify(suitMat.albedoColor),
    );

    // D7 — Escape cancels: uncommitted preview rolls back
    app.toggleCustomizer();
    ui?.setPalette('obsidian_stealth');
    check(
      'preview paints obsidian before cancel',
      suitMat !== null && colorNear(suitMat.albedoColor, '#262B36'),
    );
    app.handleKeyInput('Escape', 'down');
    check('Escape dismisses the modal', app.isCustomizerOpen() === false);
    check(
      'cancel rolls the suit back to authoritative lime',
      suitMat !== null && colorNear(suitMat.albedoColor, '#84CC16'),
      suitMat === null ? 'no material' : JSON.stringify(suitMat.albedoColor),
    );
    check('cancel does NOT touch the wire', sent.filter((f) => f['type'] === 'SET_HERALDRY').length === 1);

    // D8 — section focus state exposed for harnesses
    app.toggleCustomizer();
    check('focused section starts at palette', ui?.getFocusedSection() === 'palette');
    app.handleKeyInput('Escape', 'down');

    // D9 — teardown
    app.dispose();
    check('dispose removes the customizer handle', app.getAvatarCustomizer() === null);
    check('dispose removes the modal from the DOM', doc.getElementById(AVATAR_CUSTOMIZER_ID) === null);
  }

  console.log(`\n${'='.repeat(60)}`);
  console.log(`spec46-phase4 probe: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

void (async () => {
  try {
    await main();
  } catch (err) {
    console.error('probe crashed:', err);
    process.exitCode = 1;
  }
})();