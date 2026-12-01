/**
 * Godson Local Theme Override Verification Suite (Spec 43 §2.2 / Phase 3 / TASK-PLAY-090c).
 *
 * IP-FREE BY DESIGN: this tracked test never embeds or prints the override's
 * display strings — it validates structure, git-ignore hygiene, and merge
 * behaviour only. The override JSON itself is git-ignored and machine-local.
 *
 * Verifies:
 * 1. When `local-theme.override.json` is present it is git-ignored (rule
 *    `games/mandalorian/local-theme.override.json`), so it can never be
 *    committed or pushed upstream.
 * 2. It parses and merges via `loadFrontierTheme()` into a fully-populated
 *    theme whose strings are non-empty and that differs from the default.
 * 3. Every override section/key is a known schema field (typos can't silently
 *    no-op the reskin).
 * 4. Palette override values are valid 6-digit hex colors.
 * 5. The out-of-repo backup copy (when present on this machine) matches the
 *    live override byte-for-byte after JSON normalization.
 * 6. NullEngine safety: the merge evaluation runs headlessly with a live
 *    NullEngine/Scene and no DOM/canvas usage.
 *
 * When the override file is absent (e.g. CI / other nodes), the suite skips
 * checks 1–5 and asserts the default-theme fallback instead.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine';
import { Scene } from '@babylonjs/core/scene';
import {
  DEFAULT_FRONTIER_THEME,
  loadFrontierTheme,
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

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, '..');
const overridePath = resolve(packageRoot, 'local-theme.override.json');
const backupPath = '/home/jagosan/.hermes/patches/godson-frontier-theme.json';
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

type StringMap = Record<string, string>;

/** Known schema keys per section, derived from the default theme (single source of truth). */
const defaultSections: Record<string, StringMap> = {
  avatar: DEFAULT_FRONTIER_THEME.avatar as unknown as StringMap,
  town: DEFAULT_FRONTIER_THEME.town as unknown as StringMap,
  enemies: DEFAULT_FRONTIER_THEME.enemies as unknown as StringMap,
  items: DEFAULT_FRONTIER_THEME.items as unknown as StringMap,
  palette: DEFAULT_FRONTIER_THEME.palette as unknown as StringMap,
};

function gitIsIgnored(filePath: string): boolean {
  try {
    execFileSync('git', ['check-ignore', '-q', filePath], {
      cwd: packageRoot,
      stdio: 'ignore',
    });
    return true; // exit 0 → path matches an ignore rule
  } catch {
    return false; // exit 1 (not ignored) or git unavailable
  }
}

/** Count leaf string values in the merged theme that differ from the default. */
function countDifferingFields(merged: Record<string, unknown>): number {
  let count = 0;
  for (const [section, sectionVal] of Object.entries(defaultSections)) {
    const mergedSection = merged[section] as StringMap | undefined;
    if (mergedSection === undefined) {
      continue;
    }
    for (const key of Object.keys(sectionVal)) {
      if (mergedSection[key] !== undefined && mergedSection[key] !== sectionVal[key]) {
        count += 1;
      }
    }
  }
  if (merged['gameTitle'] !== DEFAULT_FRONTIER_THEME.gameTitle) {
    count += 1;
  }
  return count;
}

console.log('== Godson local theme override suite (Spec 43 Phase 3) ==');

// NullEngine headless context (invariant 1: no DOM/canvas/GLB dependencies).
const engine = new NullEngine();
const scene = new Scene(engine);
assert(scene !== undefined, 'NullEngine/Scene bootstrapped headlessly');

if (!existsSync(overridePath)) {
  console.log('  SKIP: local-theme.override.json absent (CI/other node) — asserting default fallback.');
  assert(loadFrontierTheme() === DEFAULT_FRONTIER_THEME, 'absent override -> default upstream theme');
} else {
  const rawText = readFileSync(overridePath, 'utf-8');

  // 1. Git-ignore hygiene: the override must never be tracked or pushable.
  assert(gitIsIgnored(overridePath), 'local-theme.override.json matches a .gitignore rule');

  // 2. Parses and merges into a fully-populated theme.
  const raw = JSON.parse(rawText) as Record<string, unknown>;
  const merged = loadFrontierTheme(rawText) as unknown as Record<string, unknown>;
  assert(merged['avatar'] !== undefined, 'override merges through loadFrontierTheme() without throwing');

  let leafCount = 0;
  for (const [section, sectionVal] of Object.entries(defaultSections)) {
    const mergedSection = merged[section] as StringMap | undefined;
    assert(mergedSection !== undefined, `section "${section}" present in merged theme`);
    if (mergedSection === undefined) {
      continue;
    }
    for (const key of Object.keys(sectionVal)) {
      const value = mergedSection[key];
      leafCount += 1;
      assert(typeof value === 'string' && value.length > 0, `merged ${section}.${key} non-empty string`);
    }
  }

  // 3. No typo'd keys in the override: every provided section/key must be schema-known.
  let unknownKeys = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'gameTitle') {
      if (typeof value !== 'string' || value.length === 0) {
        unknownKeys += 1;
      }
      continue;
    }
    const known = defaultSections[key];
    if (known === undefined || typeof value !== 'object' || value === null) {
      unknownKeys += 1;
      continue;
    }
    for (const innerKey of Object.keys(value as StringMap)) {
      if (known[innerKey] === undefined) {
        unknownKeys += 1;
      }
    }
  }
  assert(unknownKeys === 0, `override contains only known schema keys (unknown: ${unknownKeys})`);

  // 4. Palette values are valid hex colors.
  const palette = raw['palette'];
  const paletteEntries = Object.entries((palette as StringMap | undefined) ?? {});
  const badPalette = paletteEntries.filter(([, v]) => typeof v !== 'string' || !HEX_COLOR.test(v));
  assert(badPalette.length === 0, `override palette values are valid hex colors (${paletteEntries.length} checked)`);

  // 2b. The reskin actually changes something visible.
  const differing = countDifferingFields(merged);
  assert(differing >= 10, `override meaningfully reskins the theme (${differing}/${leafCount + 1} fields differ)`);

  // 5. Out-of-repo backup matches the live override (JSON-normalized), if present.
  if (existsSync(backupPath)) {
    const backup = JSON.parse(readFileSync(backupPath, 'utf-8')) as Record<string, unknown>;
    const live = JSON.parse(rawText) as Record<string, unknown>;
    assert(
      JSON.stringify(backup) === JSON.stringify(live),
      '~/.hermes/patches backup copy matches live override',
    );
  } else {
    console.log('  SKIP: backup copy not present on this machine.');
  }
}

scene.dispose();
engine.dispose();

if (failures > 0) {
  console.error(`\n${failures} FAILURE(S)`);
  process.exitCode = 1;
} else {
  console.log('\nAll override checks passed.');
}
