/**
 * Spec 45 Phase 1 (TASK-PLAY-092a) verification — Circular Glassmorphic
 * Action Discs & Icon/Label DOM (`HunterTouchControls.ts`) + legacy
 * `.hunter-touch-cluster` suppression (`HunterHUD.ts` / `HunterApp.ts`).
 *
 * Headless + 100% NullEngine-safe (synthetic DOM only, no canvas/GLB):
 *   1. Pure `TOUCH_ACTION_BUTTON_SPECS` table: 7 discs, labels FIRE/BIRDS/
 *      RUN/USE/JET/VIEW/UI, zero `[` `]` brackets, unique `btn-touch-*` ids.
 *   2. State-only `HunterTouchControls` behaviour without any DOM.
 *   3. Synthetic DOM overlay: every button mounts
 *      `.frontier-touch-action-icon` + `.frontier-touch-action-label` spans
 *      (bracket-free), aria-labels intact, no bracketed text directly on the
 *      button element.
 *   4. `HunterHUD.setTouchClusterHidden(true|false)` hides/restores BOTH
 *      legacy `.hunter-touch-cluster` panels; headless HUD is a safe no-op.
 *   5. `HunterApp.enableTouchControls()` suppresses the legacy clusters and
 *      `dispose()` restores them.
 *
 * Run:
 *   npx tsx scripts/verify-spec45-action-discs.ts   (from games/mandalorian)
 */

import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';

import { HunterApp } from '../src/client/HunterApp.ts';
import { HunterHUD } from '../src/ui/HunterHUD.ts';
import {
  HunterTouchControls,
  TOUCH_ACTION_BUTTON_SPECS,
  TOUCH_ACTION_NAMES,
} from '../src/client/HunterTouchControls.ts';

// ===========================================================================
// HARNESS
// ===========================================================================

let failures = 0;
let checks = 0;

function check(cond: boolean, label: string): void {
  checks += 1;
  if (cond) {
    console.log(`  PASS  ${label}`);
  } else {
    failures += 1;
    console.error(`  FAIL  ${label}`);
  }
}

function section(title: string): void {
  console.log(`\n=== ${title} ===`);
}

// ---------------------------------------------------------------------------
// Minimal synthetic DOM (same shape as smoke-frontier-android-ux.ts §3).
// ---------------------------------------------------------------------------

interface SynthEl {
  id: string;
  tagName: string;
  className: string;
  textContent: string;
  style: Record<string, string>;
  parentNode: SynthEl | null;
  children: SynthEl[];
  classList: {
    add: (c: string) => void;
    remove: (c: string) => void;
    contains: (c: string) => boolean;
  };
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  appendChild: (c: SynthEl) => SynthEl;
  removeChild: (c: SynthEl) => SynthEl;
  addEventListener: (t: string, fn: (e: unknown) => void, opts?: unknown) => void;
  removeEventListener: (t: string, fn: (e: unknown) => void) => void;
  getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
  querySelector: (selector: string) => SynthEl | null;
}

function createSynthEl(tag = 'div'): SynthEl {
  const classes = new Set<string>();
  const attrs = new Map<string, string>();
  const el: SynthEl = {
    id: '',
    tagName: tag.toUpperCase(),
    className: '',
    textContent: '',
    style: {},
    parentNode: null,
    children: [],
    classList: {
      add: (c: string) => void classes.add(c),
      remove: (c: string) => void classes.delete(c),
      contains: (c: string) => classes.has(c),
    },
    setAttribute: (k: string, v: string) => void attrs.set(k, v),
    getAttribute: (k: string) => attrs.get(k) ?? null,
    appendChild: (c: SynthEl) => {
      c.parentNode = el;
      el.children.push(c);
      return c;
    },
    removeChild: (c: SynthEl) => {
      const idx = el.children.indexOf(c);
      if (idx >= 0) el.children.splice(idx, 1);
      c.parentNode = null;
      return c;
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 64, height: 64 }),
    querySelector: (selector: string) => {
      if (selector.startsWith('.')) return collectByClass(el, selector.slice(1))[0] ?? null;
      if (selector.startsWith('#')) {
        const id = selector.slice(1);
        const walk = (node: SynthEl): SynthEl | null => {
          if (node.id === id) return node;
          for (const c of node.children) {
            const found = walk(c);
            if (found) return found;
          }
          return null;
        };
        return walk(el);
      }
      return null;
    },
  };
  return el;
}

function collectByClass(el: SynthEl, cls: string, out: SynthEl[] = []): SynthEl[] {
  if (el.className.split(/\s+/).includes(cls)) out.push(el);
  for (const child of el.children) collectByClass(child, cls, out);
  return out;
}

// ===========================================================================
// 1. PURE SPEC TABLE (NullEngine-safe, zero DOM)
// ===========================================================================

section('1. TOUCH_ACTION_BUTTON_SPECS pure data contract (Spec 45 §2.1)');
{
  check(
    TOUCH_ACTION_BUTTON_SPECS.length === 7,
    `1.1 Exactly 7 action discs defined (got ${TOUCH_ACTION_BUTTON_SPECS.length})`,
  );

  const nameSet = new Set(TOUCH_ACTION_BUTTON_SPECS.map((s) => s.name));
  const missing = TOUCH_ACTION_NAMES.filter((n) => !nameSet.has(n));
  check(
    missing.length === 0 && nameSet.size === TOUCH_ACTION_NAMES.length,
    `1.2 Disc names cover the full action set (${[...nameSet].join(',')})`,
  );

  const labels = TOUCH_ACTION_BUTTON_SPECS.map((s) => s.label).join(',');
  const expectedLabels = 'FIRE,BIRDS,RUN,USE,JET,VIEW,UI';
  check(labels === expectedLabels, `1.3 Labels are FIRE,BIRDS,RUN,USE,JET,VIEW,UI (got ${labels})`);

  const bracketed = TOUCH_ACTION_BUTTON_SPECS.filter(
    (s) =>
      /[[\]]/.test(s.icon) ||
      /[[\]]/.test(s.label) ||
      /[[\]]/.test(s.ariaLabel),
  );
  check(bracketed.length === 0, '1.4 Zero `[` `]` square brackets in any icon/label/aria text');

  const empty = TOUCH_ACTION_BUTTON_SPECS.filter((s) => s.icon.length === 0 || s.label.length === 0);
  check(empty.length === 0, '1.5 Every disc has a non-empty icon AND label');

  const ids = TOUCH_ACTION_BUTTON_SPECS.map((s) => s.id);
  const uniqueIds = new Set(ids);
  const conventionOk = TOUCH_ACTION_BUTTON_SPECS.every((s) => s.id === `btn-touch-${s.name}`);
  check(
    uniqueIds.size === ids.length && conventionOk,
    `1.6 Button ids are unique and follow btn-touch-<name> (${ids.join(', ')})`,
  );
}

// ===========================================================================
// 2. STATE-ONLY CONTROLS (no document defined in Node)
// ===========================================================================

section('2. HunterTouchControls state-only mode without any DOM');
{
  check(typeof document === 'undefined', '2.1 No global document present (NullEngine-safe baseline)');

  const events: string[] = [];
  const controls = new HunterTouchControls(
    { container: null },
    {
      onFirePress: () => void events.push('fire'),
      onJetpackHold: (held) => void events.push(held ? 'jet-on' : 'jet-off'),
    },
  );
  controls.pressActionButton('fire');
  controls.pressActionButton('jet');
  const mid = controls.fireHeld && controls.jetpackHeld;
  controls.releaseActionButton('fire');
  controls.releaseActionButton('jet');
  const cleared = !controls.fireHeld && !controls.jetpackHeld;
  check(mid, '2.2 FIRE + JET holds engage in pure state mode');
  check(cleared && events.join(',') === 'fire,jet-on,jet-off', `2.3 Hold edges dispatch cleanly (${events.join(',')})`);
  controls.dispose();
}

// ===========================================================================
// 3. SYNTHETIC DOM: ICON/LABEL SPAN STRUCTURE (Spec 45 §2.1 core)
// ===========================================================================

section('3. Synthetic DOM mounts .frontier-touch-action-icon + .frontier-touch-action-label spans');
{
  const synthBody = createSynthEl('body');
  const synthDoc = {
    body: synthBody,
    documentElement: createSynthEl('html'),
    createElement: (tag: string) => createSynthEl(tag),
  };
  const prevDoc = (globalThis as { document?: unknown }).document;
  Object.defineProperty(globalThis, 'document', { value: synthDoc, configurable: true });

  try {
    const controls = new HunterTouchControls({ container: synthBody as unknown as HTMLElement });
    const overlay = synthBody.children.find((c) => c.id === 'frontier-touch-controls');
    check(overlay !== undefined, '3.1 Overlay #frontier-touch-controls mounts under synthetic body');

    let allStructuresOk = true;
    let allBracketFree = true;
    for (const spec of TOUCH_ACTION_BUTTON_SPECS) {
      const btn = overlay?.children.find((c) => c.id === spec.id);
      if (!btn) {
        allStructuresOk = false;
        continue;
      }
      const kids = btn.children;
      const iconSpan = kids[0];
      const labelSpan = kids[1];
      const structureOk =
        kids.length === 2 &&
        iconSpan !== undefined &&
        iconSpan.tagName === 'SPAN' &&
        iconSpan.className === 'frontier-touch-action-icon' &&
        iconSpan.textContent === spec.icon &&
        labelSpan !== undefined &&
        labelSpan.tagName === 'SPAN' &&
        labelSpan.className === 'frontier-touch-action-label' &&
        labelSpan.textContent === spec.label &&
        btn.getAttribute('aria-label') === spec.ariaLabel;
      if (!structureOk) allStructuresOk = false;
      // No bracketed text node directly on the button (spans carry all text).
      if (/[[\]]/.test(btn.textContent) || btn.textContent.length > 0) allBracketFree = false;
    }
    check(allStructuresOk, '3.2 All 7 buttons render icon span + label span with exact Spec 45 classes/text');
    check(allBracketFree, '3.3 Zero bracketed text set directly on any button element');

    const iconCount = collectByClass(overlay ?? synthBody, 'frontier-touch-action-icon').length;
    const labelCount = collectByClass(overlay ?? synthBody, 'frontier-touch-action-label').length;
    check(
      iconCount === 7 && labelCount === 7,
      `3.4 Exactly 7 icon spans and 7 label spans in the overlay (got ${iconCount}/${labelCount})`,
    );

    const legacyInOverlay = collectByClass(overlay ?? synthBody, 'hunter-touch-cluster').length;
    check(legacyInOverlay === 0, '3.5 Overlay itself contains no legacy .hunter-touch-cluster nodes');

    controls.dispose();
  } finally {
    if (prevDoc === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      Object.defineProperty(globalThis, 'document', { value: prevDoc, configurable: true });
    }
  }
}

// ===========================================================================
// 4. LEGACY CLUSTER SUPPRESSION (HunterHUD.ts, Spec 45 §2.2.5)
// ===========================================================================

section('4. HunterHUD.setTouchClusterHidden suppresses legacy .hunter-touch-cluster panels');
{
  const synthBody = createSynthEl('body');
  const hudContainer = createSynthEl('div');
  synthBody.appendChild(hudContainer);
  const synthDoc = {
    body: synthBody,
    documentElement: createSynthEl('html'),
    createElement: (tag: string) => createSynthEl(tag),
  };
  const prevDoc = (globalThis as { document?: unknown }).document;
  Object.defineProperty(globalThis, 'document', { value: synthDoc, configurable: true });

  try {
    const hud = new HunterHUD(hudContainer as unknown as HTMLElement);
    const clusters = collectByClass(hudContainer, 'hunter-touch-cluster');
    check(clusters.length === 2, `4.1 HUD mounts both legacy clusters, right + combat (got ${clusters.length})`);

    hud.setTouchClusterHidden(true);
    const hiddenOk = clusters.every(
      (c) => c.style.display === 'none' && c.classList.contains('is-hidden'),
    );
    check(hiddenOk, '4.2 setTouchClusterHidden(true) → display:none + .is-hidden on BOTH clusters');

    hud.setTouchClusterHidden(false);
    const restoredOk = clusters.every(
      (c) => c.style.display === '' && !c.classList.contains('is-hidden'),
    );
    check(restoredOk, '4.3 setTouchClusterHidden(false) restores display and removes .is-hidden');

    const headlessHud = new HunterHUD(null);
    let threw = false;
    try {
      headlessHud.setTouchClusterHidden(true);
    } catch {
      threw = true;
    }
    check(!threw && headlessHud.isHeadless(), '4.4 Headless HUD setTouchClusterHidden is a safe no-op');

    hud.dispose();
    headlessHud.dispose();
  } finally {
    if (prevDoc === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      Object.defineProperty(globalThis, 'document', { value: prevDoc, configurable: true });
    }
  }
}

// ===========================================================================
// 5. HUNTERAPP WIRING (NullEngine integration, Spec 45 §2.2.5)
// ===========================================================================

section('5. HunterApp.enableTouchControls suppresses & dispose restores legacy clusters');
{
  const engine = new NullEngine();
  const app = new HunterApp(engine, null);

  const hiddenCalls: boolean[] = [];
  const original = app.hud.setTouchClusterHidden.bind(app.hud);
  app.hud.setTouchClusterHidden = (hidden: boolean): void => {
    hiddenCalls.push(hidden);
    original(hidden);
  };

  const tc = app.enableTouchControls(null);
  check(tc !== null && app.touchControls === tc, '5.1 enableTouchControls(null) returns state-only controls');
  check(
    hiddenCalls.length === 1 && hiddenCalls[0] === true,
    `5.2 enableTouchControls suppressed legacy clusters exactly once (${hiddenCalls.join(',')})`,
  );

  app.dispose();
  check(
    hiddenCalls.length === 2 && hiddenCalls[1] === false,
    `5.3 app.dispose() restores legacy clusters exactly once (${hiddenCalls.join(',')})`,
  );
}

// ===========================================================================
// SUMMARY
// ===========================================================================

console.log(`\n${failures === 0 ? 'ALL PASS' : 'FAILURES'}: ${checks - failures}/${checks} checks passed`);
if (failures > 0) process.exitCode = 1;
