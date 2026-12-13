/**
 * Spec 46 Phase 2 Headless Verification Probe (TASK-PLAY-093b).
 *
 * Verifies 100% NullEngine-safe procedural heraldry rasterization, texture &
 * material caching, and live `applyHeraldry()` entity skinning across:
 *   - HeraldryTextureAtlas.ts
 *   - AstronautSuit.ts (EvaSuitAvatar)
 *   - OpenBuggy.ts
 *   - WorldScene.ts (claim_beacon & base_banner flags)
 */
import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';
import { PBRMaterial } from '@babylonjs/core/Materials/PBR/pbrMaterial.js';
import { RawTexture } from '@babylonjs/core/Materials/Textures/rawTexture.js';
import { Scene } from '@babylonjs/core/scene.js';

import {
  HERALDRY_LOGOS,
  hexToRgb01,
  hexToRgb255,
  resolveHeraldryColors,
  type PlayerHeraldry,
} from '../src/cosmetics/HeraldryCatalog.ts';
import {
  HERALDRY_EMBLEM_SIZE,
  HERALDRY_FLAG_HEIGHT,
  HERALDRY_FLAG_WIDTH,
  HeraldryTextureAtlas,
  getHeraldryTextureAtlas,
  parseSvgPolygons,
  pointInPolygonsEvenOdd,
  rasterizeHeraldryEmblemPixels,
  rasterizeHeraldryFlagPixels,
} from '../src/cosmetics/HeraldryTextureAtlas.ts';
import { EvaSuitAvatar } from '../src/entities/AstronautSuit.ts';
import { OpenBuggy } from '../src/entities/OpenBuggy.ts';
import { WorldScene } from '../src/engine/WorldScene.ts';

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

function approxColor(
  c: { r: number; g: number; b: number },
  hex: string,
  scale = 1,
  tol = 0.015,
): boolean {
  const expected = hexToRgb01(hex);
  return (
    Math.abs(c.r - expected.r * scale) <= tol &&
    Math.abs(c.g - expected.g * scale) <= tol &&
    Math.abs(c.b - expected.b * scale) <= tol
  );
}

function hasPixelCloseTo(
  pixels: Uint8Array,
  hex: string,
  minMatches: number,
  tolerance = 6,
): boolean {
  const target = hexToRgb255(hex);
  let matches = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const a = pixels[i + 3] ?? 0;
    if (a < 200) continue;
    const r = pixels[i] ?? 0;
    const g = pixels[i + 1] ?? 0;
    const b = pixels[i + 2] ?? 0;
    if (
      Math.abs(r - target.r) <= tolerance &&
      Math.abs(g - target.g) <= tolerance &&
      Math.abs(b - target.b) <= tolerance
    ) {
      matches += 1;
      if (matches >= minMatches) return true;
    }
  }
  return false;
}

void (() => {
  console.log('=== Spec 46 Phase 2 Probe: Heraldry Rasterizer & Entity Skinning ===');

  const crimsonPick: PlayerHeraldry = {
    paletteId: 'crimson_flare',
    logoId: 'crest_lunar_pick',
    callsignTag: 'JAG',
  };

  const cobaltHex: PlayerHeraldry = {
    paletteId: 'cobalt_orbit',
    logoId: 'crest_helium_hex',
    callsignTag: 'OR1',
  };

  const customOverride: PlayerHeraldry = {
    paletteId: 'emerald_hydro',
    customPrimaryHex: '#FF00AA',
    customSecondaryHex: '#112233',
    customVisorHex: '#00FFCC',
    logoId: 'crest_iron_shield',
    callsignTag: 'X9',
  };

  // --- 1. Pure SVG Polygon Parsing & Even-Odd Rasterization ---
  console.log('\n[1] Pure SVG polygon parser & pixel rasterizer');
  let allLogosValid = true;
  for (const logo of HERALDRY_LOGOS) {
    const polys = parseSvgPolygons(logo.svgPath);
    if (polys.length === 0 || polys.some((poly) => poly.length < 3)) {
      allLogosValid = false;
      console.error(`    Invalid polygon parse for logo: ${logo.id}`);
      break;
    }
    const px = rasterizeHeraldryEmblemPixels(
      { paletteId: 'amber_hazard', logoId: logo.id, callsignTag: 'LF' },
      64,
    );
    if (px.length !== 64 * 64 * 4 || !hasPixelCloseTo(px, '#F59E0B', 10)) {
      allLogosValid = false;
      console.error(`    Emblem rasterization produced no primary pixels for: ${logo.id}`);
      break;
    }
  }
  check(`All ${HERALDRY_LOGOS.length} catalog logos parse & rasterize non-empty crests`, allLogosValid);

  const hexLogo = HERALDRY_LOGOS.find((l) => l.id === 'crest_helium_hex');
  const hexPolys = parseSvgPolygons(hexLogo?.svgPath ?? '');
  check(
    'Even-odd fill rule punches interior cutout in crest_helium_hex',
    !pointInPolygonsEvenOdd(50, 50, hexPolys) && pointInPolygonsEvenOdd(50, 18, hexPolys),
  );

  const emblemPx = rasterizeHeraldryEmblemPixels(crimsonPick);
  const crimsonColors = resolveHeraldryColors(crimsonPick);
  check(
    'Emblem RGBA buffer matches 128x128x4 byte length',
    emblemPx.length === HERALDRY_EMBLEM_SIZE * HERALDRY_EMBLEM_SIZE * 4,
  );
  check('Emblem outer corner is transparent (alpha === 0)', (emblemPx[3] ?? -1) === 0);
  check(
    'Emblem contains primary, secondary, and emissive palette pixels',
    hasPixelCloseTo(emblemPx, crimsonColors.primaryHex, 100) &&
      hasPixelCloseTo(emblemPx, crimsonColors.secondaryHex, 100) &&
      hasPixelCloseTo(emblemPx, crimsonColors.emissiveHex, 40),
  );

  const flagPx = rasterizeHeraldryFlagPixels(cobaltHex);
  const cobaltColors = resolveHeraldryColors(cobaltHex);
  let flagAllOpaque = true;
  for (let i = 3; i < flagPx.length; i += 4) {
    if ((flagPx[i] ?? 0) !== 255) {
      flagAllOpaque = false;
      break;
    }
  }
  check(
    'Flag RGBA buffer matches 256x128x4 and is 100% opaque',
    flagPx.length === HERALDRY_FLAG_WIDTH * HERALDRY_FLAG_HEIGHT * 4 && flagAllOpaque,
  );
  check(
    'Flag contains primary field, secondary hoist/crest, and emissive stripe',
    hasPixelCloseTo(flagPx, cobaltColors.primaryHex, 500) &&
      hasPixelCloseTo(flagPx, cobaltColors.secondaryHex, 500) &&
      hasPixelCloseTo(flagPx, cobaltColors.emissiveHex, 50),
  );

  // --- 2. Headless NullEngine HeraldryTextureAtlas & Caching ---
  console.log('\n[2] Headless NullEngine HeraldryTextureAtlas & caching');
  const engine = new NullEngine({
    renderWidth: 640,
    renderHeight: 360,
    textureSize: 256,
    deterministicLockstep: false,
    lockstepMaxSteps: 4,
  });
  const scene = new Scene(engine);
  const atlas = getHeraldryTextureAtlas(scene);
  check('getHeraldryTextureAtlas returns same instance per scene', atlas === getHeraldryTextureAtlas(scene));

  const tex1 = atlas.getEmblemTexture(crimsonPick);
  const tex1Again = atlas.getEmblemTexture({ ...crimsonPick });
  const mat1 = atlas.getEmblemMaterial(crimsonPick);
  const mat1Again = atlas.getEmblemMaterial({ ...crimsonPick });
  const mat2 = atlas.getEmblemMaterial(cobaltHex);
  const flagMat1 = atlas.getFlagMaterial(crimsonPick);
  const flagMat1Again = atlas.getFlagMaterial({ ...crimsonPick });

  check('Emblem texture is Babylon RawTexture', tex1 instanceof RawTexture);
  check('Identical heraldry shares cached emblem RawTexture & PBRMaterial', tex1 === tex1Again && mat1 === mat1Again);
  check('Distinct heraldry allocates separate PBRMaterial', mat1 !== mat2);
  check('Identical heraldry shares cached flag PBRMaterial', flagMat1 === flagMat1Again && flagMat1 instanceof PBRMaterial);
  const stats = atlas.getCacheStats();
  check(
    'Atlas cache stats track hits and misses accurately',
    stats.emblemTextures === 2 &&
      stats.emblemMaterials === 2 &&
      stats.flagTextures === 1 &&
      stats.flagMaterials === 1 &&
      stats.totalHits >= 3,
    JSON.stringify(stats),
  );

  // --- 3. AstronautSuit (EvaSuitAvatar) applyHeraldry() ---
  console.log('\n[3] AstronautSuit (EvaSuitAvatar) applyHeraldry()');
  const suit = new EvaSuitAvatar({ namePrefix: 'eva-p2' });
  // Deferred application before init()
  suit.applyHeraldry(crimsonPick);
  suit.init(scene);

  check('EvaSuitAvatar preserves 56-mesh base contract', suit.getMeshes().length === 56, `got ${suit.getMeshes().length}`);
  const suitMats = suit.getHeraldryMaterials();
  check(
    'Deferred applyHeraldry tints suit armor, trim, and visor on init()',
    suitMats.armor !== null &&
      suitMats.trim !== null &&
      suitMats.visor !== null &&
      approxColor(suitMats.armor.albedoColor, crimsonColors.primaryHex) &&
      approxColor(suitMats.trim.albedoColor, crimsonColors.secondaryHex) &&
      approxColor(suitMats.visor.albedoColor, crimsonColors.visorHex) &&
      approxColor(suitMats.visor.emissiveColor, crimsonColors.emissiveHex, 0.18),
  );
  const suitDecals = suit.getHeraldryDecalMeshes();
  check(
    'EvaSuitAvatar mounts chestplate + PLSS emblem decal planes bound to atlas material',
    suitDecals.length === 2 &&
      suitDecals.every((m) => m.material === mat1) &&
      suitDecals.some((m) => m.name.includes('heraldry-chest')) &&
      suitDecals.some((m) => m.name.includes('heraldry-plss')),
  );

  // Live re-skin with custom hex overrides
  suit.applyHeraldry(customOverride);
  const customColors = resolveHeraldryColors(customOverride);
  check(
    'Live re-skin updates suit colors with custom hex overrides without duplicating decals',
    suit.getHeraldryDecalMeshes().length === 2 &&
      suitMats.armor !== null &&
      suitMats.trim !== null &&
      suitMats.visor !== null &&
      approxColor(suitMats.armor.albedoColor, customColors.primaryHex) &&
      approxColor(suitMats.trim.albedoColor, customColors.secondaryHex) &&
      approxColor(suitMats.visor.albedoColor, customColors.visorHex) &&
      suit.getHeraldryDecalMeshes().every((m) => m.material === atlas.getEmblemMaterial(customOverride)),
  );
  suit.dispose();
  check('EvaSuitAvatar dispose clears heraldry decals', suit.getHeraldryDecalMeshes().length === 0);

  // --- 4. OpenBuggy applyHeraldry() ---
  console.log('\n[4] OpenBuggy applyHeraldry()');
  const buggy = new OpenBuggy({ namePrefix: 'buggy-p2' });
  buggy.init(scene);
  check('OpenBuggy preserves 69-mesh base contract before heraldry', buggy.getMeshes().length === 69);

  buggy.applyHeraldry(cobaltHex);
  const buggyMats = buggy.getHeraldryMaterials();
  const buggyDecals = buggy.getHeraldryDecalMeshes();
  check('OpenBuggy preserves 69-mesh base contract after heraldry', buggy.getMeshes().length === 69);
  check(
    'OpenBuggy applyHeraldry tints frame, trim, and lightbar',
    buggyMats.frame !== null &&
      buggyMats.trim !== null &&
      buggyMats.lightbar !== null &&
      approxColor(buggyMats.frame.albedoColor, cobaltColors.primaryHex) &&
      approxColor(buggyMats.trim.albedoColor, cobaltColors.secondaryHex) &&
      approxColor(buggyMats.lightbar.albedoColor, cobaltColors.visorHex) &&
      approxColor(buggyMats.lightbar.emissiveColor, cobaltColors.emissiveHex),
  );
  check(
    'OpenBuggy mounts 3 emblem plates (hood + left/right sides) using shared atlas material',
    buggyDecals.length === 3 &&
      buggyDecals.every((m) => m.material === mat2) &&
      buggyDecals.some((m) => m.name.includes('heraldry-hood')) &&
      buggyDecals.some((m) => m.name.includes('heraldry-side-l')) &&
      buggyDecals.some((m) => m.name.includes('heraldry-side-r')),
  );

  buggy.applyHeraldry(crimsonPick);
  check(
    'OpenBuggy live re-skin swaps material without duplicating plates',
    buggy.getHeraldryDecalMeshes().length === 3 &&
      buggy.getHeraldryDecalMeshes().every((m) => m.material === mat1),
  );
  buggy.dispose();
  check('OpenBuggy dispose clears heraldry plates', buggy.getHeraldryDecalMeshes().length === 0);

  // Verify atlas auto-disposes cleanly on scene dispose
  const standaloneAtlas = new HeraldryTextureAtlas(scene);
  const standaloneMat = standaloneAtlas.getEmblemMaterial(crimsonPick);
  standaloneAtlas.dispose();
  check(
    'HeraldryTextureAtlas.dispose() removes materials from scene registry',
    standaloneAtlas.isDisposed() && !scene.materials.includes(standaloneMat),
  );
  scene.dispose();
  check('Scene disposal auto-disposes shared HeraldryTextureAtlas', atlas.isDisposed());
  engine.dispose();

  // --- 5. WorldScene Claim Flags & Base Banners ---
  console.log('\n[5] WorldScene claim flags & base banners');
  const world = new WorldScene({ terrainResolution: 33 });
  world.init();

  const claimFlag = world.hoistHeraldryFlag(
    { id: 'claim-he3-01', worldX: 18, worldY: -12, worldZ: -999, kind: 'claim_beacon' },
    crimsonPick,
  );
  const baseBanner = world.hoistHeraldryFlag(
    { id: 'base-entrance-alpha', worldX: -24, worldY: 16, kind: 'base_banner' },
    cobaltHex,
  );

  check('WorldScene hoists both claim_beacon and base_banner flags', claimFlag !== null && baseBanner !== null);
  check(
    'Raise-never-bury invariant clamps buried worldZ to terrain elevation',
    claimFlag !== null && claimFlag.worldPosition.z > -500,
    `seatZ=${claimFlag?.worldPosition.z}`,
  );
  check(
    'Flag cloth binds cached RawTexture PBRMaterial and beacon bulb carries emissiveHex',
    claimFlag !== null &&
      claimFlag.cloth.material instanceof PBRMaterial &&
      claimFlag.cloth.material.albedoTexture instanceof RawTexture &&
      approxColor(claimFlag.beaconMat.emissiveColor, crimsonColors.emissiveHex),
  );

  const yawBefore = claimFlag?.cloth.rotation.y ?? 0;
  world.update(250, { x: 0, y: 0, z: 2 });
  const yawAfter = claimFlag?.cloth.rotation.y ?? 0;
  check('WorldScene.update advances flag pennant flutter deterministically', yawBefore !== yawAfter);

  const updatedOne = world.applyHeraldry(customOverride, 'claim-he3-01');
  check(
    'WorldScene.applyHeraldry(heraldry, flagId) re-skins targeted flag only',
    updatedOne === 1 &&
      world.getHeraldryFlag('claim-he3-01')?.heraldry.logoId === customOverride.logoId &&
      world.getHeraldryFlag('base-entrance-alpha')?.heraldry.logoId === cobaltHex.logoId,
  );

  const updatedAll = world.applyHeraldry(crimsonPick);
  check(
    'WorldScene.applyHeraldry(heraldry) re-skins all hoisted flags',
    updatedAll === 2 &&
      world.getHeraldryFlags().every((f) => f.heraldry.paletteId === 'crimson_flare'),
  );

  const removed = world.removeHeraldryFlag('claim-he3-01');
  check('removeHeraldryFlag removes single flag cleanly', removed && world.getHeraldryFlags().length === 1);

  world.dispose();
  check('WorldScene.dispose tears down remaining heraldry flags', world.getHeraldryFlags().length === 0);

  console.log(`\n=== Summary: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) {
    process.exit(1);
  }
})();
