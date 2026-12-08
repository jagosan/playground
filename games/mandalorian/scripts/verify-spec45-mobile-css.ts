/**
 * Spec 45 Phase 2 (TASK-PLAY-092b) verification — Mobile HUD & Touch CSS
 * Overhaul (`src/ui/hunter-hud.css`).
 *
 * 100% headless + NullEngine-safe: pure filesystem + regex/static geometry
 * analysis of the stylesheet. Zero DOM, canvas, or GLB dependencies — the
 * script never touches `document`, `window`, or Babylon rendering; it only
 * reads the CSS text and reasons about the declared box geometry.
 *
 * Asserts:
 *   1. `.frontier-touch-action-btn` is a circular glassmorphic disc
 *      (border-radius: 50%, backdrop-filter: blur(6px), radial-gradient,
 *      padding: 0, column flex) with `:active { transform: scale(0.92) }`.
 *   2. Icon/label span typography (20px icon, 9px/700/0.08em label).
 *   3. All 7 `#btn-touch-*` id rules carry the exact Spec 45 §2.1.3 sizes
 *      and safe-area-composed anchors.
 *   4. Zero-collision geometry: on an 840x390 landscape phone viewport with
 *      zero insets, the parsed disc boxes are pairwise disjoint (even with
 *      the 6px button-claim slop shrunk away, the gaps stay non-negative).
 *   5. Ultra-compact `@media (max-height: 520px), (pointer: coarse)` rules:
 *      landmarks list collapse, compact top-left combat strip, slim jetpack
 *      pill, compact bounty header, legacy cluster suppression.
 *   6. Top-center `#frontier-audio-unlock` pill (never over the reticle).
 *   7. Symmetrical 108px glassmorphic dual-stick rings with 44px nubs.
 *   8. Legacy Spec 44 tokens preserved (superset of smoke 4.13 checks).
 *
 * Run:
 *   npx tsx scripts/verify-spec45-mobile-css.ts   (from games/mandalorian)
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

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

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CSS = readFileSync(path.join(PKG_ROOT, 'src/ui/hunter-hud.css'), 'utf8');

/** Strip `/* … *​/` comments so they never glue onto selectors. */
function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/**
 * Extract the declaration body of the LAST rule whose selector list contains
 * `selectorToken` as a whole-selector match (exact trimmed selector entry).
 * Returns null when absent.
 */
function ruleBody(selectorToken: string, css: string = CSS): string | null {
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  const source = stripComments(css);
  let found: string | null = null;
  let m: RegExpExecArray | null;
  while ((m = ruleRe.exec(source)) !== null) {
    const selectors = m[1].split(',').map((s) => s.trim().replace(/\s+/g, ' '));
    if (selectors.includes(selectorToken)) found = m[2] ?? null;
  }
  return found;
}

/** Extract the @media block whose prelude matches exactly. */
function mediaBlock(prelude: string): string | null {
  const source = stripComments(CSS);
  const idx = source.indexOf(`@media ${prelude}`);
  if (idx < 0) return null;
  const open = source.indexOf('{', idx);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  return null;
}

/** Read `prop: value;` out of a declaration body (null when absent). */
function decl(body: string | null, prop: string): string | null {
  if (body === null) return null;
  const re = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'm');
  const m = re.exec(body);
  return m?.[1]?.trim() ?? null;
}

/** Baseline (inset-free) pixel value of a `max(<px>, calc(env(...)+n))`. */
function baselinePx(value: string | null): number | null {
  if (value === null) return null;
  const m = /^max\(\s*(\d+(?:\.\d+)?)px\s*,/.exec(value);
  if (m?.[1] !== undefined) return Number(m[1]);
  const plain = /^(\d+(?:\.\d+)?)px$/.exec(value);
  if (plain?.[1] !== undefined) return Number(plain[1]);
  return null;
}

// ===========================================================================
// 0. HEADLESS BASELINE
// ===========================================================================

section('0. Headless baseline (NullEngine-safe: no DOM/canvas touched)');
check(
  typeof document === 'undefined' && typeof window === 'undefined',
  '0.1 No global document/window present — pure static CSS analysis',
);
check(CSS.length > 8000, `0.2 hunter-hud.css loaded from disk (${CSS.length} bytes)`);

// ===========================================================================
// 1. GLASSMORPHIC DISC BASE (Spec 45 §2.1.2)
// ===========================================================================

section('1. .frontier-touch-action-btn circular glassmorphic disc');
{
  const body = ruleBody('.frontier-touch-action-btn');
  const radius = decl(body, 'border-radius');
  const blur = decl(body, 'backdrop-filter');
  const bg = decl(body, 'background');
  const padding = decl(body, 'padding');
  const dir = decl(body, 'flex-direction');
  check(body !== null, '1.1 Base disc rule exists');
  check(radius === '50%', `1.2 border-radius: 50% (got ${radius})`);
  check(blur === 'blur(6px)', `1.3 backdrop-filter: blur(6px) (got ${blur})`);
  check(bg !== null && bg.includes('radial-gradient') && bg.includes('rgba(20, 28, 40, 0.55)'),
    `1.4 Translucent radial-gradient fill with rgba(20, 28, 40, 0.55) (got ${bg})`);
  check(padding === '0', `1.5 padding: 0 (got ${padding})`);
  check(dir === 'column', `1.6 flex-direction: column (icon stacked over label) (got ${dir})`);
  const gap = decl(body, 'gap');
  check(gap === '2px', `1.7 gap: 2px between icon and label (got ${gap})`);

  const active = ruleBody('.frontier-touch-action-btn:active');
  const transform = decl(active, 'transform');
  check(transform === 'scale(0.92)', `1.8 :active { transform: scale(0.92) } (got ${transform})`);
}

// ===========================================================================
// 2. ICON / LABEL TYPOGRAPHY (Spec 45 §2.1.1)
// ===========================================================================

section('2. .frontier-touch-action-icon / .frontier-touch-action-label typography');
{
  const icon = ruleBody('.frontier-touch-action-icon');
  const label = ruleBody('.frontier-touch-action-label');
  check(decl(icon, 'font-size') === '20px', `2.1 Icon font-size: 20px (got ${decl(icon, 'font-size')})`);
  check(decl(icon, 'line-height') === '1', `2.2 Icon line-height: 1 (got ${decl(icon, 'line-height')})`);
  check(decl(label, 'font-size') === '9px', `2.3 Label font-size: 9px (got ${decl(label, 'font-size')})`);
  check(decl(label, 'font-weight') === '700', `2.4 Label font-weight: 700 (got ${decl(label, 'font-weight')})`);
  check(decl(label, 'letter-spacing') === '0.08em',
    `2.5 Label letter-spacing: 0.08em (got ${decl(label, 'letter-spacing')})`);
}

// ===========================================================================
// 3. ZERO-COLLISION ID LAYOUT (Spec 45 §2.1.3)
// ===========================================================================

section('3. Seven #btn-touch-* id rules with exact Spec 45 sizes/anchors');

interface DiscBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

{
  // id -> expected size + anchor property names (baseline px verified below).
  const expected: ReadonlyArray<{
    id: string;
    w: number;
    h: number;
    anchors: ReadonlyArray<[string, number]>; // [prop, baseline px]
  }> = [
    { id: 'btn-touch-fire', w: 72, h: 72, anchors: [['right', 20], ['bottom', 20]] },
    { id: 'btn-touch-jet', w: 60, h: 60, anchors: [['right', 20], ['bottom', 104]] },
    { id: 'btn-touch-birds', w: 58, h: 58, anchors: [['right', 104], ['bottom', 20]] },
    { id: 'btn-touch-interact', w: 54, h: 54, anchors: [['right', 96], ['bottom', 96]] },
    { id: 'btn-touch-ui', w: 48, h: 48, anchors: [['top', 78], ['right', 16]] },
    { id: 'btn-touch-view', w: 48, h: 48, anchors: [['top', 78], ['right', 74]] },
    { id: 'btn-touch-sprint', w: 52, h: 52, anchors: [['left', 20], ['bottom', 20]] },
  ];

  const boxes: DiscBox[] = [];
  let allOk = true;
  for (const spec of expected) {
    const body = ruleBody(`#${spec.id}`);
    const w = baselinePx(decl(body, 'width'));
    const h = baselinePx(decl(body, 'height'));
    let ok = body !== null && w === spec.w && h === spec.h;
    let x: number | null = null;
    let y: number | null = null;
    if (ok) {
      for (const [prop, base] of spec.anchors) {
        const v = baselinePx(decl(body, prop));
        if (v !== base) ok = false;
        const insetFree = v ?? base;
        if (prop === 'right') x = 840 - insetFree - spec.w;
        if (prop === 'left') x = insetFree;
        if (prop === 'bottom') y = 390 - insetFree - spec.h;
        if (prop === 'top') y = insetFree;
      }
    }
    if (ok && x !== null && y !== null) {
      boxes.push({ id: spec.id, x, y, w: spec.w, h: spec.h });
    } else {
      allOk = false;
      console.error(`        ^ ${spec.id}: w=${w} h=${h} (expected ${spec.w}/${spec.h}) anchors mismatch`);
    }
  }
  check(allOk, `3.1 All 7 discs sized + anchored per Spec 45 §2.1.3 (${boxes.length}/7 parsed)`);

  // Every anchor must compose env(safe-area-inset-*) via max().
  let insetsOk = true;
  for (const spec of expected) {
    const body = ruleBody(`#${spec.id}`);
    for (const [prop] of spec.anchors) {
      const v = decl(body, prop) ?? '';
      if (!v.includes('max(') || !v.includes('env(safe-area-inset-')) insetsOk = false;
    }
  }
  check(insetsOk, '3.2 Every disc anchor composes max(<baseline>, env(safe-area-inset-*) + slack)');

  // Zero-collision: pairwise disjoint even after shrinking each box by the
  // 6px pointer-claim slop (i.e. raw boxes must not intersect at all).
  const overlaps: string[] = [];
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i];
      const b = boxes[j];
      if (a === undefined || b === undefined) continue;
      const xOver = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const yOver = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (xOver > 0 && yOver > 0) overlaps.push(`${a.id}⨯${b.id}`);
    }
  }
  check(overlaps.length === 0,
    `3.3 Zero overlap on 840x390 landscape viewport (inset-free)${overlaps.length > 0 ? ` — overlaps: ${overlaps.join(', ')}` : ''}`);

  // Legacy class-positioned rules must be gone (ids govern position now).
  const legacySelectors = [
    '.frontier-touch-fire-btn',
    '.frontier-touch-birds-btn',
    '.frontier-touch-jet-btn',
    '.frontier-touch-view-btn',
    '.frontier-touch-ui-btn',
    '.frontier-touch-sprint-btn',
    '.frontier-touch-interact-btn',
  ];
  const surviving = legacySelectors.filter((sel) => {
    const body = ruleBody(sel);
    return body !== null && /(^|;)\s*(right|left|bottom|top)\s*:/.test(body);
  });
  check(surviving.length === 0, `3.4 No legacy class-based positioning rules survive (${surviving.join(', ') || 'clean'})`);
}

// ===========================================================================
// 4. ULTRA-COMPACT MOBILE TELEMETRY @media (Spec 45 §2.2)
// ===========================================================================

section('4. Ultra-compact @media (max-height: 520px), (pointer: coarse) rules');
{
  const media = mediaBlock('(max-height: 520px), (pointer: coarse)');
  check(media !== null, '4.1 Compact media block exists with exact prelude');

  const landmarksUl = ruleBody('.hunter-landmarks ul', media ?? '');
  check(decl(landmarksUl, 'display') === 'none',
    `4.2 .hunter-landmarks ul collapses to display: none (got ${decl(landmarksUl, 'display')})`);

  const combat = ruleBody('.hunter-combat-panel', media ?? '');
  check(decl(combat, 'top') === 'max(46px, calc(env(safe-area-inset-top, 0px) + 38px))'
      && decl(combat, 'left') === 'max(12px, calc(env(safe-area-inset-left, 0px) + 8px))'
      && decl(combat, 'width') === '155px'
      && decl(combat, 'padding') === '5px 8px'
      && decl(combat, 'bottom') === 'auto',
    '4.3 Combat bars → compact 155px top-left strip (bottom: auto), lower-left quadrant free');

  const jet = ruleBody('.hunter-jetpack-panel', media ?? '');
  check(decl(jet, 'min-width') === '150px'
      && decl(jet, 'bottom') === 'max(12px, calc(env(safe-area-inset-bottom, 0px) + 6px))'
      && decl(jet, 'padding') === '5px 10px'
      && decl(jet, 'font-size') === '11px',
    '4.4 Jetpack pill slim: min-width 150px, bottom-hugging, 11px font');

  const bounty = ruleBody('.hunter-bounty-panel', media ?? '');
  check(decl(bounty, 'width') === '190px'
      && decl(bounty, 'padding') === '5px 8px'
      && decl(bounty, 'top') === 'max(10px, calc(env(safe-area-inset-top, 0px) + 4px))',
    '4.5 Bounty header compact: 190px, top 10px baseline (utility discs clear at top: 78px)');

  const cluster = ruleBody('.hunter-touch-cluster', media ?? '');
  check(decl(cluster, 'display') === 'none', '4.6 Legacy .hunter-touch-cluster hidden inside media block');

  const bodyClass = ruleBody('body.has-touch-controls .hunter-touch-cluster');
  check(decl(bodyClass, 'display') === 'none',
    '4.7 body.has-touch-controls .hunter-touch-cluster { display: none } suppression present');
}

// ===========================================================================
// 5. TOP-CENTER AUDIO UNLOCK PILL (Spec 45 §2.2.6)
// ===========================================================================

section('5. #frontier-audio-unlock top-center pill');
{
  const pill = ruleBody('#frontier-audio-unlock.hunter-audio-unlock-pill');
  check(decl(pill, 'top') === 'max(10px, calc(env(safe-area-inset-top, 0px) + 6px))',
    `5.1 Pill anchored top: max(10px, inset+6px) — never over the center reticle (got ${decl(pill, 'top')})`);
  check(decl(pill, 'padding') === '8px 16px' && decl(pill, 'font-size') === '12px',
    '5.2 Pill compact: padding 8px 16px, font-size 12px');
  check(decl(pill, 'left') === '50%', '5.3 Pill horizontally centered (left: 50%)');
}

// ===========================================================================
// 6. SYMMETRICAL GLASSMORPHIC DUAL-STICK RINGS (Spec 45 §2.3)
// ===========================================================================

section('6. Symmetrical 108px glassmorphic dual-stick rings + 44px nubs');
{
  const move = ruleBody('.frontier-touch-stick-base');
  const look = ruleBody('.frontier-touch-look-base');
  const moveW = decl(move, 'width');
  const lookW = decl(look, 'width');
  check(moveW === '108px' && decl(move, 'height') === '108px'
      && lookW === '108px' && decl(look, 'height') === '108px',
    `6.1 Both stick bases are symmetrical 108x108 discs (got ${moveW} / ${lookW})`);

  const moveBg = decl(move, 'background') ?? '';
  const lookBg = decl(look, 'background') ?? '';
  check(moveBg.includes('radial-gradient') && moveBg.includes('rgba(217, 164, 65, 0.14)')
      && lookBg.includes('radial-gradient') && lookBg.includes('rgba(86, 224, 255, 0.14)'),
    '6.2 Amber (217,164,65,.14) move fill + cyan (86,224,255,.14) look radial fills');

  const moveBorder = decl(move, 'border') ?? '';
  const lookBorder = decl(look, 'border') ?? '';
  check(moveBorder.startsWith('2px solid') && lookBorder.startsWith('2px solid'),
    '6.3 Crisp 2px solid rims on both rings (look ring no longer dashed gray)');

  const knob = ruleBody('.frontier-touch-stick-knob');
  const nub = ruleBody('.frontier-touch-look-nub');
  check(decl(knob, 'width') === '44px' && decl(knob, 'height') === '44px'
      && decl(nub, 'width') === '44px' && decl(nub, 'height') === '44px',
    '6.4 Both nubs are 44x44 translucent glowing discs');
}

// ===========================================================================
// 7. LEGACY TOKEN PRESERVATION (superset of smoke 4.13)
// ===========================================================================

section('7. Spec 44 anchor tokens preserved (no regression to smoke 4.13)');
{
  const tokens = [
    'env(safe-area-inset-top',
    'env(safe-area-inset-right',
    'env(safe-area-inset-bottom',
    'env(safe-area-inset-left',
    '@media (max-height: 520px), (pointer: coarse)',
    '#frontier-audio-unlock',
    '.hunter-portrait-hint',
  ];
  const missing = tokens.filter((t) => !CSS.includes(t));
  check(missing.length === 0, `7.1 All legacy tokens present${missing.length > 0 ? ` — missing: ${missing.join(', ')}` : ''}`);
  check(!CSS.includes('frontier-touch-action-btn]') && !/\[🔥/.test(CSS),
    '7.2 No bracketed pill text remains in the stylesheet');
}

// ===========================================================================
// SUMMARY
// ===========================================================================

console.log(`\n${failures === 0 ? 'ALL PASS' : 'FAILURES'}: ${checks - failures}/${checks} checks passed`);
if (failures > 0) process.exitCode = 1;
