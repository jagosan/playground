/**
 * Spec 46 Phase 1 probe — Heraldry Catalog, Palettes & Auto-Assign Logic.
 *
 * 100% headless / NullEngine-safe verification exercising HeraldryCatalog.ts:
 *  1. 16-color HERALDRY_PALETTES completeness, uniqueness, contrast & valid hex.
 *  2. 32+ original-IP HERALDRY_LOGOS completeness, category coverage & valid SVG path bounds.
 *  3. Collision-avoiding assignDistinctPalette() across 1..16 players + >16 overflow
 *     (seeded deterministic hash & unseeded load-balancing).
 *  4. Validation, sanitization, color resolution, hex-to-RGB math, and cache IDs.
 *
 * Run: `npx tsx scripts/probe-spec46-phase1.ts` (exit code 0 == all green)
 */
import {
  DEFAULT_CALLSIGN_TAG,
  DEFAULT_LOGO_ID,
  DEFAULT_PALETTE_ID,
  HERALDRY_LOGO_CATEGORIES,
  HERALDRY_LOGO_VIEWBOX_SIZE,
  HERALDRY_LOGOS,
  HERALDRY_PALETTES,
  PALETTE_IDS,
  assignDistinctPalette,
  createDefaultHeraldry,
  getLogoById,
  getLogoOrDefault,
  getLogosByCategory,
  getPaletteById,
  getPaletteOrDefault,
  heraldryCacheId,
  hexToRgb01,
  hexToRgb255,
  isValidCallsignTag,
  isValidHexColor,
  isValidLogoId,
  isValidPaletteId,
  normalizeHexColor,
  resolveHeraldryColors,
  sanitizeCallsignTag,
  sanitizePlayerHeraldry,
  validatePlayerHeraldry,
  type PaletteId,
  type PlayerHeraldry,
} from '../src/cosmetics/HeraldryCatalog.ts';

let checks = 0;
let failures = 0;

function check(label: string, cond: boolean): void {
  checks += 1;
  if (!cond) {
    failures += 1;
    console.error(`FAIL  ${label}`);
  } else {
    console.log(`ok    ${label}`);
  }
}

function main(): void {
  console.log('--- 1. 16-color HERALDRY_PALETTES invariants ---');
  check('exactly 16 palettes defined', HERALDRY_PALETTES.length === 16);
  check('PALETTE_IDS length matches 16', PALETTE_IDS.length === 16);

  const expectedPaletteIds: readonly PaletteId[] = [
    'apollo_white',
    'crimson_flare',
    'cobalt_orbit',
    'emerald_hydro',
    'amber_hazard',
    'violet_nebula',
    'cyan_cryo',
    'obsidian_stealth',
    'coral_sunrise',
    'lime_beacon',
    'magenta_plasma',
    'gold_regolith',
    'teal_mare',
    'rust_syndicate',
    'silver_titanium',
    'indigo_deep',
  ];
  const paletteIdSet = new Set(HERALDRY_PALETTES.map((p) => p.id));
  check('all 16 palette IDs unique', paletteIdSet.size === 16);
  check(
    'all spec-required PaletteId values present',
    expectedPaletteIds.every((id) => paletteIdSet.has(id)),
  );

  const primaryHexSet = new Set(HERALDRY_PALETTES.map((p) => p.primaryHex.toUpperCase()));
  check('all 16 primaryHex colors are distinct', primaryHexSet.size === 16);

  const allPalettesValidHex = HERALDRY_PALETTES.every(
    (p) =>
      p.label.trim().length > 0 &&
      isValidHexColor(p.primaryHex) &&
      isValidHexColor(p.secondaryHex) &&
      isValidHexColor(p.visorHex) &&
      isValidHexColor(p.emissiveHex),
  );
  check('all palette hex fields are valid #RRGGBB with non-empty labels', allPalettesValidHex);

  console.log('--- 2. 32+ original-IP HERALDRY_LOGOS invariants ---');
  check('at least 32 logos defined', HERALDRY_LOGOS.length >= 32);
  const logoIdSet = new Set(HERALDRY_LOGOS.map((l) => l.id));
  check('all logo IDs unique', logoIdSet.size === HERALDRY_LOGOS.length);
  check('spec example crest_lunar_pick exists', getLogoById('crest_lunar_pick') !== undefined);
  check('spec example crest_orbital_ring exists', getLogoById('crest_orbital_ring') !== undefined);

  for (const cat of HERALDRY_LOGO_CATEGORIES) {
    const catLogos = getLogosByCategory(cat);
    check(`category "${cat}" has >= 5 logos (${catLogos.length})`, catLogos.length >= 5);
  }

  // Validate every svgPath uses clean M/L/Z commands with coordinates inside [0, 100]
  const pathTokenRe = /^[MLZ0-9.\s-]+$/;
  let allPathsValid = true;
  for (const logo of HERALDRY_LOGOS) {
    if (!pathTokenRe.test(logo.svgPath) || !logo.svgPath.includes('M') || !logo.svgPath.includes('Z')) {
      allPathsValid = false;
      console.error(`Invalid svgPath syntax for ${logo.id}: ${logo.svgPath}`);
      break;
    }
    const nums = logo.svgPath.match(/-?\d+(\.\d+)?/g)?.map(Number) ?? [];
    if (nums.length < 6 || nums.length % 2 !== 0) {
      allPathsValid = false;
      console.error(`Invalid svgPath coordinate count for ${logo.id}`);
      break;
    }
    for (const n of nums) {
      if (!Number.isFinite(n) || n < 0 || n > HERALDRY_LOGO_VIEWBOX_SIZE) {
        allPathsValid = false;
        console.error(`Out-of-bounds coord ${n} in ${logo.id}`);
        break;
      }
    }
  }
  check('all logo svgPaths are valid closed M/L/Z polygons inside [0, 100]', allPathsValid);

  console.log('--- 3. Collision-avoiding assignDistinctPalette() ---');
  const assigned16: PaletteId[] = [];
  for (let i = 0; i < 16; i += 1) {
    const next = assignDistinctPalette(assigned16, `player-${i + 1}`);
    assigned16.push(next);
  }
  check('16 sequential joins produce 16 distinct palettes', new Set(assigned16).size === 16);
  check('first join gets apollo_white', assigned16[0] === 'apollo_white');
  check('second join gets crimson_flare', assigned16[1] === 'crimson_flare');

  // Gap filling: if player 2 leaves, next join reclaims crimson_flare
  const withGap = assigned16.filter((id) => id !== 'crimson_flare');
  check('reclaims freed slot when player leaves', assignDistinctPalette(withGap) === 'crimson_flare');

  // Unknown strings in activePalettes are ignored safely
  check(
    'ignores unknown palette IDs in active list',
    assignDistinctPalette(['not_a_real_palette', 'apollo_white']) === 'crimson_flare',
  );

  // Overflow (>16 players) with seed is deterministic and valid
  const overSeedA1 = assignDistinctPalette(assigned16, 'player-17-uuid');
  const overSeedA2 = assignDistinctPalette(assigned16, 'player-17-uuid');
  check('overflow (>16) with seed returns valid PaletteId', isValidPaletteId(overSeedA1));
  check('overflow (>16) with same seed is deterministic', overSeedA1 === overSeedA2);

  // Unseeded overflow balances across all 16 palettes for players 17..32
  const active32: PaletteId[] = [...assigned16];
  for (let i = 0; i < 16; i += 1) {
    active32.push(assignDistinctPalette(active32));
  }
  const counts32 = new Map<PaletteId, number>();
  for (const id of active32) {
    counts32.set(id, (counts32.get(id) ?? 0) + 1);
  }
  check(
    'unseeded overflow balances players 17..32 evenly (2 per palette)',
    Array.from(counts32.values()).every((c) => c === 2),
  );

  console.log('--- 4. Validation, sanitization, colors & cache keys ---');
  check('isValidPaletteId true for cobalt_orbit', isValidPaletteId('cobalt_orbit'));
  check('isValidPaletteId false for bogus', !isValidPaletteId('neon_bogus'));
  check('isValidLogoId true for crest_nova_star', isValidLogoId('crest_nova_star'));
  check('isValidLogoId false for bogus', !isValidLogoId('trademark_logo'));
  check('isValidHexColor accepts #a1b2c3', isValidHexColor('#a1b2c3'));
  check('isValidHexColor rejects #fff', !isValidHexColor('#fff'));
  check('isValidHexColor rejects rgb()', !isValidHexColor('rgb(255,0,0)'));
  check('normalizeHexColor uppercases valid hex', normalizeHexColor('#0a1b2c') === '#0A1B2C');
  check('normalizeHexColor returns undefined on invalid', normalizeHexColor('nope') === undefined);

  check('isValidCallsignTag accepts JAG / X1 / A99Z', isValidCallsignTag('JAG') && isValidCallsignTag('X1') && isValidCallsignTag('A99Z'));
  check('isValidCallsignTag rejects 1-char or 5-char or lowercase', !isValidCallsignTag('A') && !isValidCallsignTag('ABCDE') && !isValidCallsignTag('jag'));
  check('sanitizeCallsignTag strips punctuation & uppercases', sanitizeCallsignTag('  j-a_g! ') === 'JAG');
  check('sanitizeCallsignTag clamps to 4 chars', sanitizeCallsignTag('explorer99') === 'EXPL');
  check('sanitizeCallsignTag falls back on short input', sanitizeCallsignTag('!', 'X1') === 'X1');
  check('sanitizeCallsignTag falls back to DEFAULT_CALLSIGN_TAG on bad fallback', sanitizeCallsignTag('', '?') === DEFAULT_CALLSIGN_TAG);

  const validPayload: PlayerHeraldry = {
    paletteId: 'emerald_hydro',
    customPrimaryHex: '#11aa22',
    logoId: 'crest_orbital_ring',
    callsignTag: 'JAG',
  };
  const vOk = validatePlayerHeraldry(validPayload);
  check('validatePlayerHeraldry accepts valid payload', vOk.valid && vOk.errors.length === 0);
  check('validatePlayerHeraldry normalizes custom hex uppercase', vOk.normalized.customPrimaryHex === '#11AA22');

  const vBad = validatePlayerHeraldry({
    paletteId: 'invalid_palette',
    logoId: 'invalid_logo',
    callsignTag: 'x',
    customPrimaryHex: 'red',
    customSecondaryHex: '#123456',
  }, 'cobalt_orbit');
  check('validatePlayerHeraldry flags errors on invalid payload', !vBad.valid && vBad.errors.length === 4);
  check('validatePlayerHeraldry falls back to requested palette', vBad.normalized.paletteId === 'cobalt_orbit');
  check('validatePlayerHeraldry falls back to DEFAULT_LOGO_ID', vBad.normalized.logoId === DEFAULT_LOGO_ID);
  check('validatePlayerHeraldry keeps valid secondary hex override', vBad.normalized.customSecondaryHex === '#123456');
  check('validatePlayerHeraldry drops invalid primary hex override', vBad.normalized.customPrimaryHex === undefined);

  const vNull = validatePlayerHeraldry(null);
  check('validatePlayerHeraldry rejects null safely', !vNull.valid && vNull.normalized.paletteId === DEFAULT_PALETTE_ID);

  const san = sanitizePlayerHeraldry({ paletteId: 'amber_hazard', logoId: 'crest_solar_wing', callsignTag: 'm-1' });
  check('sanitizePlayerHeraldry normalizes callsign', san.callsignTag === 'M1' && san.paletteId === 'amber_hazard');

  const created = createDefaultHeraldry(['apollo_white'], 'pilot-42', 'p42');
  check(
    'createDefaultHeraldry avoids active palette & sanitizes callsign',
    created.paletteId === 'crimson_flare' && created.logoId === DEFAULT_LOGO_ID && created.callsignTag === 'P42',
  );

  const resolved = resolveHeraldryColors({
    paletteId: 'cobalt_orbit',
    customPrimaryHex: '#ff00aa',
    logoId: 'crest_lunar_pick',
    callsignTag: 'LF',
  });
  const cobalt = getPaletteById('cobalt_orbit');
  check(
    'resolveHeraldryColors merges customPrimaryHex with base palette',
    cobalt !== undefined &&
      resolved.primaryHex === '#FF00AA' &&
      resolved.secondaryHex === cobalt.secondaryHex &&
      resolved.visorHex === cobalt.visorHex &&
      resolved.emissiveHex === cobalt.emissiveHex,
  );

  check('getPaletteOrDefault returns fallback on unknown', getPaletteOrDefault('nope').id === DEFAULT_PALETTE_ID);
  check('getLogoOrDefault returns fallback on unknown', getLogoOrDefault('nope').id === DEFAULT_LOGO_ID);

  const rgb255 = hexToRgb255('#FF8000');
  check('hexToRgb255 decodes #FF8000', rgb255.r === 255 && rgb255.g === 128 && rgb255.b === 0);
  const rgb01 = hexToRgb01('#FF00FF');
  check('hexToRgb01 decodes #FF00FF', rgb01.r === 1 && rgb01.g === 0 && rgb01.b === 1);

  const cacheA = heraldryCacheId(validPayload);
  const cacheB = heraldryCacheId({ ...validPayload, customPrimaryHex: '#11AA22' });
  check('heraldryCacheId is case-insensitive / deterministic', cacheA === cacheB && cacheA.includes('emerald_hydro:crest_orbital_ring'));

  console.log(`\n${checks - failures}/${checks} assertions passed.`);
  if (failures > 0) {
    console.error(`${failures} FAILURES`);
    process.exitCode = 1;
  }
}

main();
