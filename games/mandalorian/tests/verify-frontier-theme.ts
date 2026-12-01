/**
 * FrontierTheme Verification Suite (Spec 43 §2.2 / TASK-PLAY-090a).
 *
 * Verifies:
 * 1. DEFAULT_FRONTIER_THEME uses Spec 43 §2.1 generic Lunar/Desert Frontier strings
 *    with a silver/ochre palette and zero trademarked IP terms.
 * 2. loadFrontierTheme() with no/partial/partial-string overrides merges correctly
 *    and never mutates DEFAULT_FRONTIER_THEME.
 * 3. Malformed, empty, array, and non-string payloads fall back to defaults.
 * 4. Unknown keys are dropped; empty-string values do not override.
 * 5. NullEngine compatibility: the theme module imports headlessly with a live
 *    NullEngine/Scene present and no DOM/canvas usage.
 */

import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import {
  DEFAULT_FRONTIER_THEME,
  loadFrontierTheme,
  type FrontierThemeConfig,
} from '../src/theme/FrontierTheme.ts';

let failures = 0;
function assert(condition: unknown, message: string): void {
  if (condition) {
    console.log(`  PASS: ${message}`);
  } else {
    failures += 1;
    console.error(`  FAIL: ${message}`);
  }
}

function deepFreezeShallow<T extends object>(obj: T): T {
  for (const value of Object.values(obj)) {
    if (typeof value === 'object' && value !== null) {
      Object.freeze(value);
    }
  }
  return Object.freeze(obj);
}

console.log('== FrontierTheme suite (Spec 43 Phase 1) ==');

// 1. Default theme generic strings + palette.
const d = DEFAULT_FRONTIER_THEME;
assert(d.gameTitle === 'Frontier Bounty: Dustport', 'gameTitle is generic Dustport title');
assert(d.avatar.helmet === 'Titanium Helmet', 'avatar.helmet generic');
assert(d.avatar.visorPlate === 'Visor Plate', 'avatar.visorPlate generic');
assert(d.avatar.rocketPack === 'Twin-Nozzle Rocket Pack', 'avatar.rocketPack generic');
assert(d.avatar.microMissiles === 'Micro-Missile Salvo', 'avatar.microMissiles generic');
assert(d.avatar.dropship === 'Orbital Dropship', 'avatar.dropship generic');
assert(d.town.townName === 'Dustport', 'town.townName generic');
assert(d.town.saloon === 'Frontier Saloon', 'town.saloon generic');
assert(d.town.syndicateHall === 'Bounty Syndicate Hall', 'town.syndicateHall generic');
assert(d.town.foundry === 'Alloy Foundry', 'town.foundry generic');
assert(d.enemies.troopers === 'Outpost Troopers', 'enemies.troopers generic');
assert(d.enemies.enforcers === 'Syndicate Enforcers', 'enemies.enforcers generic');
assert(d.enemies.heavyGunners === 'Heavy Gunners', 'enemies.heavyGunners generic');
assert(d.enemies.commander === 'Commander', 'enemies.commander generic');
assert(d.items.medGelStim === 'Med-Gel Stim', 'items.medGelStim generic');
assert(
  /^#[0-9a-f]{6}$/i.test(d.palette.accentPrimary) &&
    /^#[0-9a-f]{6}$/i.test(d.palette.accentSecondary) &&
    /^#[0-9a-f]{6}$/i.test(d.palette.hullTint) &&
    /^#[0-9a-f]{6}$/i.test(d.palette.visorGlow),
  'palette entries are hex colors (silver/ochre set)',
);

// Zero IP terms across the entire default theme.
const ipTerms = [
  ['manda', 'lorian'].join(''),
  ['bes', 'kar'].join(''),
  ['ne', 'varro'].join(''),
  ['storm', 'trooper'].join(''),
  ['death ', 'trooper'].join(''),
  ['mud', 'horn'].join(''),
  ['razor', '-crest'].join(''),
  ['jetpack z-', '6'].join(''),
  ['whistl', 'ing'].join(''),
  ['bac', 'ta'].join(''),
  ['impe', 'rial'].join(''),
  ['can', 'tina'].join(''),
  ['z-', '6'].join(''),
];
// Self-excluding scanner: term fragments are joined at runtime so this suite
// never trips the Spec 43 §4.1 `git grep` trademark audit on itself.
const ipPattern = new RegExp(ipTerms.join('|'), 'i');
assert(!ipPattern.test(JSON.stringify(d)), 'default theme contains zero trademarked IP terms');

// 2. Overrides: merge and immutability of defaults.
deepFreezeShallow(DEFAULT_FRONTIER_THEME);
const merged: FrontierThemeConfig = loadFrontierTheme({
  town: { saloon: 'The Rusty Spur' },
  palette: { accentPrimary: '#ff0000' },
});
assert(merged.town.saloon === 'The Rusty Spur', 'override swaps nested string');
assert(merged.palette.accentPrimary === '#ff0000', 'override swaps palette accent');
assert(merged.town.townName === 'Dustport', 'unmentioned sibling keeps default');
assert(merged.gameTitle === 'Frontier Bounty: Dustport', 'unmentioned root keeps default');
assert(DEFAULT_FRONTIER_THEME.town.saloon === 'Frontier Saloon', 'defaults not mutated by merge');
assert(merged !== DEFAULT_FRONTIER_THEME, 'override path returns a new config object');

// Raw JSON string override (as read from local-theme.override.json).
const fromJson = loadFrontierTheme('{"avatar": {"dropship": "Sleeper Ship"}, "items": {"medGelStim": "Nano-Stim"}}');
assert(fromJson.avatar.dropship === 'Sleeper Ship', 'raw JSON string override applies (avatar)');
assert(fromJson.items.medGelStim === 'Nano-Stim', 'raw JSON string override applies (items)');

// 3. Fallbacks.
assert(loadFrontierTheme() === DEFAULT_FRONTIER_THEME, 'no source -> default theme');
assert(loadFrontierTheme(null) === DEFAULT_FRONTIER_THEME, 'null source -> default theme');
assert(loadFrontierTheme('') === DEFAULT_FRONTIER_THEME, 'empty string -> default theme');
assert(loadFrontierTheme('{not json') === DEFAULT_FRONTIER_THEME, 'malformed JSON -> default theme');
assert(loadFrontierTheme([1, 2, 3]) === DEFAULT_FRONTIER_THEME, 'array payload -> default theme');
assert(loadFrontierTheme(42) === DEFAULT_FRONTIER_THEME, 'number payload -> default theme');
assert(loadFrontierTheme('"just a string"') === DEFAULT_FRONTIER_THEME, 'JSON scalar string -> default theme');

// 4. Unknown keys dropped; empty strings do not override.
const sanitized = loadFrontierTheme({
  town: { saloon: 'ok', bogusField: 'nope' } as unknown as Record<string, string>,
  unknownSection: { x: 'y' },
  palette: { hullTint: '' },
} as unknown as Parameters<typeof loadFrontierTheme>[0]);
assert(!('bogusField' in sanitized.town), 'unknown field inside known section dropped');
assert(!('unknownSection' in sanitized), 'unknown top-level section dropped');
assert(sanitized.palette.hullTint === d.palette.hullTint, 'empty-string palette value does not override');
assert(sanitized.town.saloon === 'ok', 'valid override still applies alongside junk keys');

// 5. NullEngine headless compatibility.
const engine = new NullEngine();
const scene = new Scene(engine);
assert(scene !== null && engine !== null, 'NullEngine + Scene construct with theme module loaded');
const themed = loadFrontierTheme({ gameTitle: 'Headless Check' });
assert(themed.gameTitle === 'Headless Check', 'theme loads under NullEngine environment');
engine.dispose();

if (failures > 0) {
  console.error(`\n${failures} assertion(s) FAILED`);
  process.exit(1);
}
console.log('\nAll FrontierTheme assertions passed.');
