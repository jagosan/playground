/**
 * Spec 46 Phase 5 Headless Smoke Gate (TASK-PLAY-093e).
 *
 * End-to-end verification suite for the Avatar Builder, Color Palettes &
 * Heraldry Customizer spec. Covers every verification requirement:
 *
 *   [1] Distinct auto-assignment across 8 simulated players (catalog level)
 *   [2] RawTexture generation under NullEngine (HeraldryTextureAtlas)
 *   [3] Material tinting on EVA suit, open buggy, claim flags & base banners
 *   [4] database.ts `player_heraldry` persistence roundtrip
 *   [5] Live LunarServer: 8-player JOIN auto-assignment & DB persistence
 *   [6] Live SET_HERALDRY broadcast, validation & session-resume roundtrip
 *
 * 100% headless — no DOM, canvas, or GLB dependencies. Babylon renders under
 * NullEngine; the server tier runs over real loopback WebSockets against a
 * scratch SQLite database that is removed on teardown.
 */
import fs from 'node:fs';

import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';
import { PBRMaterial } from '@babylonjs/core/Materials/PBR/pbrMaterial.js';
import { RawTexture } from '@babylonjs/core/Materials/Textures/rawTexture.js';
import { Scene } from '@babylonjs/core/scene.js';
import WebSocket from 'ws';

import DatabaseManager from '../src/database.ts';
import LunarServer, { DEFAULT_PORT } from '../src/server/LunarServer.ts';
import {
  HERALDRY_PALETTES,
  PALETTE_IDS,
  assignDistinctPalette,
  createDefaultHeraldry,
  hexToRgb01,
  hexToRgb255,
  isValidCallsignTag,
  isValidLogoId,
  isValidPaletteId,
  resolveHeraldryColors,
  type PlayerHeraldry,
} from '../src/cosmetics/HeraldryCatalog.ts';
import {
  HERALDRY_EMBLEM_SIZE,
  HERALDRY_FLAG_HEIGHT,
  HERALDRY_FLAG_WIDTH,
  getHeraldryTextureAtlas,
  rasterizeHeraldryEmblemPixels,
  rasterizeHeraldryFlagPixels,
} from '../src/cosmetics/HeraldryTextureAtlas.ts';
import { EvaSuitAvatar } from '../src/entities/AstronautSuit.ts';
import { OpenBuggy } from '../src/entities/OpenBuggy.ts';
import { WorldScene } from '../src/engine/WorldScene.ts';

const PORT = DEFAULT_PORT + 746; // 3746 — reserved for the Spec 46 smoke gate
const DB_PATH = './.smoke-spec46-avatar-heraldry.db';
const STANDALONE_DB_PATH = './.smoke-spec46-avatar-heraldry-standalone.db';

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function rmDbFiles(base: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(base + suffix, { force: true });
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

// ---------------------------------------------------------------------------
// Raw-WebSocket frame recorder (mirrors probe-spec46-phase3.ts conventions)
// ---------------------------------------------------------------------------

interface Frame {
  type?: string;
  code?: string;
  player_id?: string;
  heraldry?: PlayerHeraldry;
  __seen?: boolean;
  [key: string]: unknown;
}

interface FrameRecorder {
  inbox: Frame[];
  waitFor: (
    predicate: (m: Frame) => boolean,
    label: string,
    timeoutMs?: number,
  ) => Promise<Frame>;
}

function record(ws: WebSocket): FrameRecorder {
  const inbox: Frame[] = [];
  let waiter: (() => void) | null = null;
  ws.on('message', (raw: WebSocket.RawData) => {
    try {
      const msg = JSON.parse(raw.toString()) as Frame;
      msg.__seen = false;
      inbox.push(msg);
      if (waiter !== null) waiter();
    } catch {
      /* ignore non-JSON test frames */
    }
  });
  const waitFor = async (
    predicate: (m: Frame) => boolean,
    label: string,
    timeoutMs = 8000,
  ): Promise<Frame> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = inbox.find((m) => m.__seen !== true && predicate(m));
      if (hit !== undefined) {
        hit.__seen = true;
        return hit;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `timed out waiting for: ${label} — inbox: ` +
            JSON.stringify(inbox.map((m) => ({ type: m.type, code: m.code }))),
        );
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          waiter = null;
          resolve();
        }, remaining);
        waiter = () => {
          clearTimeout(timer);
          waiter = null;
          resolve();
        };
      });
    }
  };
  return { inbox, waitFor };
}

async function openWs(port: number): Promise<{ ws: WebSocket; rec: FrameRecorder }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const rec = record(ws); // listener attached before 'open'
  await new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve());
    ws.on('error', (err) => reject(err));
  });
  await rec.waitFor((m) => m.type === 'hello', 'hello');
  return { ws, rec };
}

async function joinPlayer(
  ws: WebSocket,
  rec: FrameRecorder,
  username: string,
): Promise<Frame> {
  ws.send(JSON.stringify({ type: 'JOIN', payload: { username } }));
  return rec.waitFor((m) => m.type === 'welcome', `welcome (${username})`);
}

function welcomePlayerId(welcome: Frame): string {
  const player = welcome['player'] as Record<string, unknown> | undefined;
  return String(player?.['id'] ?? '');
}

// ---------------------------------------------------------------------------

interface SimPlayer {
  ws: WebSocket;
  rec: FrameRecorder;
  id: string;
  heraldry: PlayerHeraldry;
}

async function main(): Promise<void> {
  console.log('=== Spec 46 Phase 5 Smoke Gate: Avatar Customizer & Heraldry ===');

  // =========================================================================
  // [1] Catalog-level distinct auto-assignment (8 simulated players)
  // =========================================================================
  console.log('\n[1] Catalog distinct auto-assignment (8 simulated players)');
  {
    const activePalettes: string[] = [];
    const simulated: PlayerHeraldry[] = [];
    for (let i = 0; i < 8; i += 1) {
      const heraldry = createDefaultHeraldry(activePalettes, `sim-player-${i}`, `sim${i + 1}`);
      activePalettes.push(heraldry.paletteId);
      simulated.push(heraldry);
    }
    const distinctCount = new Set(simulated.map((h) => h.paletteId)).size;
    check(
      '8 sequential simulated players receive 8 distinct palettes',
      distinctCount === 8,
      `distinct=${distinctCount}`,
    );
    check(
      'first simulated player drops into the first catalog palette',
      simulated[0]?.paletteId === HERALDRY_PALETTES[0]?.id,
      `got ${simulated[0]?.paletteId}`,
    );
    check(
      'every simulated heraldry validates against the catalog',
      simulated.every(
        (h) =>
          isValidPaletteId(h.paletteId) &&
          isValidLogoId(h.logoId) &&
          isValidCallsignTag(h.callsignTag),
      ),
    );
    check(
      'auto-assigned callsigns stencil the username (sim1 → SIM1)',
      simulated[0]?.callsignTag === 'SIM1' && simulated[7]?.callsignTag === 'SIM8',
      `${simulated[0]?.callsignTag}..${simulated[7]?.callsignTag}`,
    );
    const overflowA = assignDistinctPalette(PALETTE_IDS, 'player-x');
    const overflowB = assignDistinctPalette(PALETTE_IDS, 'player-x');
    check(
      '16-palette overflow stays deterministic under a fixed seed',
      overflowA === overflowB && PALETTE_IDS.includes(overflowA),
      `${overflowA} vs ${overflowB}`,
    );
  }

  // =========================================================================
  // [2] NullEngine RawTexture generation (HeraldryTextureAtlas)
  // =========================================================================
  console.log('\n[2] NullEngine RawTexture generation (HeraldryTextureAtlas)');
  const engine = new NullEngine({
    renderWidth: 640,
    renderHeight: 360,
    textureSize: 256,
    deterministicLockstep: false,
    lockstepMaxSteps: 4,
  });
  const scene = new Scene(engine);
  const atlas = getHeraldryTextureAtlas(scene);

  const heraldryA: PlayerHeraldry = {
    paletteId: 'crimson_flare',
    logoId: 'crest_lunar_pick',
    callsignTag: 'JAG',
  };
  const heraldryB: PlayerHeraldry = {
    paletteId: 'cobalt_orbit',
    logoId: 'crest_helium_hex',
    callsignTag: 'OR1',
  };

  const emblemTexA = atlas.getEmblemTexture(heraldryA);
  const emblemTexAAgain = atlas.getEmblemTexture({ ...heraldryA });
  const emblemTexB = atlas.getEmblemTexture(heraldryB);
  const flagTexA = atlas.getFlagTexture(heraldryA);
  const flagTexB = atlas.getFlagTexture(heraldryB);

  check('emblem textures are Babylon RawTexture instances', emblemTexA instanceof RawTexture);
  check('flag textures are Babylon RawTexture instances', flagTexA instanceof RawTexture);
  check('emblem texture carries alpha (transparent corners)', emblemTexA.hasAlpha);
  check(
    'identical heraldry shares the cached RawTexture (cache hit)',
    emblemTexA === emblemTexAAgain && flagTexA === atlas.getFlagTexture({ ...heraldryA }),
  );
  check(
    'distinct heraldry allocates separate RawTextures',
    emblemTexA !== emblemTexB && flagTexA !== flagTexB,
  );

  const emblemPx = rasterizeHeraldryEmblemPixels(heraldryA);
  const flagPx = rasterizeHeraldryFlagPixels(heraldryA);
  const colorsA = resolveHeraldryColors(heraldryA);
  check(
    'emblem RGBA buffer matches 128x128x4 and contains palette pixels',
    emblemPx.length === HERALDRY_EMBLEM_SIZE * HERALDRY_EMBLEM_SIZE * 4 &&
      hasPixelCloseTo(emblemPx, colorsA.primaryHex, 100),
  );
  let flagAllOpaque = true;
  for (let i = 3; i < flagPx.length; i += 4) {
    if ((flagPx[i] ?? 0) !== 255) {
      flagAllOpaque = false;
      break;
    }
  }
  check(
    'flag RGBA buffer matches 256x128x4 and is fully opaque',
    flagPx.length === HERALDRY_FLAG_WIDTH * HERALDRY_FLAG_HEIGHT * 4 && flagAllOpaque,
  );

  const stats = atlas.getCacheStats();
  check(
    'atlas cache stats track 2 emblem + 2 flag textures with hits',
    stats.emblemTextures === 2 &&
      stats.flagTextures === 2 &&
      stats.totalHits >= 2 &&
      stats.totalMisses === 4,
    JSON.stringify(stats),
  );

  // =========================================================================
  // [3] Material tinting — EVA suit, open buggy, claim flag, base banner
  // =========================================================================
  console.log('\n[3] Material tinting — suit / buggy / claim flag / base banner');

  // -- EVA suit (deferred applyHeraldry before init) -------------------------
  const suit = new EvaSuitAvatar({ namePrefix: 'eva-p5' });
  suit.applyHeraldry(heraldryA);
  suit.init(scene);
  const suitMats = suit.getHeraldryMaterials();
  check(
    'EvaSuitAvatar preserves the 56-mesh base contract',
    suit.getMeshes().length === 56,
    `got ${suit.getMeshes().length}`,
  );
  check(
    'suit armor/trim/visor tinted to resolved heraldry colors',
    suitMats.armor !== null &&
      suitMats.trim !== null &&
      suitMats.visor !== null &&
      approxColor(suitMats.armor.albedoColor, colorsA.primaryHex) &&
      approxColor(suitMats.trim.albedoColor, colorsA.secondaryHex) &&
      approxColor(suitMats.visor.albedoColor, colorsA.visorHex) &&
      approxColor(suitMats.visor.emissiveColor, colorsA.emissiveHex, 0.18),
  );
  const suitDecals = suit.getHeraldryDecalMeshes();
  check(
    'suit mounts chestplate + PLSS emblem decals bound to the atlas material',
    suitDecals.length === 2 &&
      suitDecals.every((m) => m.material === atlas.getEmblemMaterial(heraldryA)) &&
      suitDecals.some((m) => m.name.includes('heraldry-chest')) &&
      suitDecals.some((m) => m.name.includes('heraldry-plss')),
  );

  suit.applyHeraldry(heraldryB);
  const colorsB = resolveHeraldryColors(heraldryB);
  check(
    'live suit re-skin swaps tint + decals without duplicating meshes',
    suit.getHeraldryDecalMeshes().length === 2 &&
      suitMats.armor !== null &&
      approxColor(suitMats.armor.albedoColor, colorsB.primaryHex) &&
      suit.getHeraldryDecalMeshes().every(
        (m) => m.material === atlas.getEmblemMaterial(heraldryB),
      ),
  );
  suit.dispose();
  check('suit dispose clears heraldry decals', suit.getHeraldryDecalMeshes().length === 0);

  // -- Open buggy -------------------------------------------------------------
  const buggy = new OpenBuggy({ namePrefix: 'buggy-p5' });
  buggy.init(scene);
  check(
    'OpenBuggy preserves the 69-mesh base contract',
    buggy.getMeshes().length === 69,
    `got ${buggy.getMeshes().length}`,
  );
  buggy.applyHeraldry(heraldryB);
  const buggyMats = buggy.getHeraldryMaterials();
  check(
    'buggy frame/trim/lightbar tinted to resolved heraldry colors',
    buggyMats.frame !== null &&
      buggyMats.trim !== null &&
      buggyMats.lightbar !== null &&
      approxColor(buggyMats.frame.albedoColor, colorsB.primaryHex) &&
      approxColor(buggyMats.trim.albedoColor, colorsB.secondaryHex) &&
      approxColor(buggyMats.lightbar.albedoColor, colorsB.visorHex) &&
      approxColor(buggyMats.lightbar.emissiveColor, colorsB.emissiveHex),
  );
  const buggyDecals = buggy.getHeraldryDecalMeshes();
  check(
    'buggy mounts 3 emblem plates (hood + sides) bound to the atlas material',
    buggyDecals.length === 3 &&
      buggyDecals.every((m) => m.material === atlas.getEmblemMaterial(heraldryB)) &&
      buggyDecals.some((m) => m.name.includes('heraldry-hood')) &&
      buggyDecals.some((m) => m.name.includes('heraldry-side-l')) &&
      buggyDecals.some((m) => m.name.includes('heraldry-side-r')),
  );
  buggy.dispose();
  check('buggy dispose clears heraldry plates', buggy.getHeraldryDecalMeshes().length === 0);

  // -- WorldScene claim flags & base banners ----------------------------------
  const world = new WorldScene({ terrainResolution: 33 });
  world.init();
  const claim = world.hoistHeraldryFlag(
    { id: 'claim-p5', worldX: 18, worldY: -12, worldZ: -999, kind: 'claim_beacon' },
    heraldryA,
  );
  const banner = world.hoistHeraldryFlag(
    { id: 'banner-p5', worldX: -24, worldY: 16, kind: 'base_banner' },
    heraldryB,
  );
  check('WorldScene hoists claim beacon + base banner', claim !== null && banner !== null);
  check(
    'raise-never-bury invariant clamps a buried flag seat to terrain',
    claim !== null && claim.worldPosition.z > -500,
    `seatZ=${claim?.worldPosition.z}`,
  );
  const claimClothMat = claim?.cloth.material ?? null;
  check(
    'claim flag cloth binds a PBR material with a RawTexture albedo',
    claimClothMat instanceof PBRMaterial && claimClothMat.albedoTexture instanceof RawTexture,
  );
  check(
    'claim flag beacon bulb carries the emissive accent color',
    claim !== null && approxColor(claim.beaconMat.emissiveColor, colorsA.emissiveHex),
  );
  const bannerClothMat = banner?.cloth.material ?? null;
  check(
    'base banner cloth binds the same cached flag material family',
    bannerClothMat instanceof PBRMaterial &&
      bannerClothMat.albedoTexture instanceof RawTexture &&
      bannerClothMat !== claimClothMat,
  );
  const reSkinCount = world.applyHeraldry(heraldryB);
  check(
    'WorldScene.applyHeraldry re-skins every hoisted flag',
    reSkinCount === 2 &&
      world.getHeraldryFlags().every((f) => f.heraldry.paletteId === heraldryB.paletteId),
    `updated=${reSkinCount}`,
  );
  world.dispose();
  check('WorldScene.dispose tears down heraldry flags', world.getHeraldryFlags().length === 0);

  scene.dispose();
  engine.dispose();

  // =========================================================================
  // [4] database.ts player_heraldry persistence roundtrip (standalone)
  // =========================================================================
  console.log('\n[4] database.ts player_heraldry persistence roundtrip');
  rmDbFiles(STANDALONE_DB_PATH);
  {
    const db = new DatabaseManager(STANDALONE_DB_PATH);
    await db.initialize();
    await db.createPlayer({
      id: 'p-roundtrip',
      username: 'roundtrip',
      faction: 'unaffiliated',
      credits: 0,
      role: 'surveyor',
    });

    const customBlob = JSON.stringify({ callsignTag: 'RTP', customPrimaryHex: '#00FFAA' });
    await db.setPlayerHeraldry({
      player_id: 'p-roundtrip',
      palette_id: 'cyan_cryo',
      logo_id: 'crest_orbital_ring',
      custom_json: customBlob,
      updated_at: 1_700_000_100_000,
    });
    const row = await db.getPlayerHeraldry('p-roundtrip');
    check(
      'setPlayerHeraldry → getPlayerHeraldry roundtrips every column',
      row !== undefined &&
        row.palette_id === 'cyan_cryo' &&
        row.logo_id === 'crest_orbital_ring' &&
        row.custom_json === customBlob &&
        row.updated_at === 1_700_000_100_000,
      JSON.stringify(row),
    );
    check(
      'getPlayerHeraldry returns undefined for an unknown player',
      (await db.getPlayerHeraldry('nobody')) === undefined,
    );

    await db.setPlayerHeraldry({
      player_id: 'p-roundtrip',
      palette_id: 'gold_regolith',
      logo_id: 'crest_nova_star',
      custom_json: null,
      updated_at: 1_700_000_101_000,
    });
    const rows = await db.listPlayerHeraldries();
    const afterUpsert = await db.getPlayerHeraldry('p-roundtrip');
    check(
      'setPlayerHeraldry upserts in place (single row per player_id)',
      rows.filter((r) => r.player_id === 'p-roundtrip').length === 1 &&
        afterUpsert?.palette_id === 'gold_regolith' &&
        afterUpsert?.custom_json === null,
      JSON.stringify(afterUpsert),
    );

    await db.deletePlayer('p-roundtrip');
    check(
      'deletePlayer cascades into player_heraldry',
      (await db.getPlayerHeraldry('p-roundtrip')) === undefined,
    );

    await db.close();
    rmDbFiles(STANDALONE_DB_PATH);
  }

  // =========================================================================
  // Live server tier — sections [5] & [6]
  // =========================================================================
  rmDbFiles(DB_PATH);
  const server = new LunarServer({ port: PORT, dbPath: DB_PATH });
  const sockets: WebSocket[] = [];
  // A second read-only manager inspects rows while the server holds its write
  // handle (WAL mode allows concurrent readers on the same file).
  const reader = new DatabaseManager(DB_PATH);
  await reader.initialize();
  await server.start();

  try {
    // -- [5] 8-player JOIN auto-assignment & persistence ----------------------
    console.log('\n[5] Live LunarServer — 8-player JOIN auto-assignment & persistence');
    const players: SimPlayer[] = [];
    for (let i = 0; i < 8; i += 1) {
      const conn = await openWs(PORT);
      sockets.push(conn.ws);
      const welcome = await joinPlayer(conn.ws, conn.rec, `sky${i + 1}`);
      const heraldry = welcome.heraldry;
      if (heraldry === undefined) {
        throw new Error(`sky${i + 1} welcome carried no heraldry`);
      }
      players.push({ ws: conn.ws, rec: conn.rec, id: welcomePlayerId(welcome), heraldry });
    }

    const liveDistinct = new Set(players.map((p) => p.heraldry.paletteId)).size;
    check(
      '8 live JOINs receive 8 distinct collision-avoiding palettes',
      liveDistinct === 8,
      `distinct=${liveDistinct} palettes=${players.map((p) => p.heraldry.paletteId).join(',')}`,
    );
    check(
      'first live player drops into the first catalog palette',
      players[0]?.heraldry.paletteId === HERALDRY_PALETTES[0]?.id,
      `got ${players[0]?.heraldry.paletteId}`,
    );
    check(
      'every live heraldry validates against the catalog',
      players.every(
        (p) =>
          isValidPaletteId(p.heraldry.paletteId) &&
          isValidLogoId(p.heraldry.logoId) &&
          isValidCallsignTag(p.heraldry.callsignTag),
      ),
    );
    check(
      'live callsigns stencil the usernames (sky1 → SKY1 … sky8 → SKY8)',
      players[0]?.heraldry.callsignTag === 'SKY1' &&
        players[7]?.heraldry.callsignTag === 'SKY8',
      `${players[0]?.heraldry.callsignTag}..${players[7]?.heraldry.callsignTag}`,
    );

    const liveRows = await reader.listPlayerHeraldries();
    const rowsByPalette = new Set(liveRows.map((r) => r.palette_id));
    check(
      'auto-assignment persists 8 rows immediately (one per JOIN)',
      liveRows.length === 8 &&
        players.every((p) => rowsByPalette.has(p.heraldry.paletteId)),
      `rows=${liveRows.length} palettes=${[...rowsByPalette].join(',')}`,
    );

    // -- [6] SET_HERALDRY broadcast, validation & session-resume roundtrip ----
    console.log('\n[6] Live SET_HERALDRY broadcast, validation & session-resume roundtrip');
    const sky1 = players[0];
    const sky2 = players[1];
    if (sky1 === undefined || sky2 === undefined) {
      throw new Error('expected at least two joined players');
    }

    const reskin: PlayerHeraldry = {
      paletteId: 'violet_nebula',
      logoId: 'crest_orbital_ring',
      callsignTag: 'SKY',
      customPrimaryHex: '#FF6600',
    };
    sky1.ws.send(JSON.stringify({ type: 'SET_HERALDRY', payload: { heraldry: reskin } }));

    let fanoutOk = true;
    let fanoutDetail = '';
    for (const p of players) {
      const evt = await p.rec.waitFor(
        (m) => m.type === 'heraldry_updated' && m.player_id === sky1.id,
        `heraldry_updated fan-out (${p.id})`,
      );
      if (
        evt.heraldry?.paletteId !== reskin.paletteId ||
        evt.heraldry?.logoId !== reskin.logoId ||
        evt.heraldry?.callsignTag !== reskin.callsignTag
      ) {
        fanoutOk = false;
        fanoutDetail = JSON.stringify(evt.heraldry);
        break;
      }
    }
    check(
      'SET_HERALDRY broadcasts heraldry_updated to the author and all 7 peers',
      fanoutOk,
      fanoutDetail,
    );

    const savedRow = await reader.getPlayerHeraldry(sky1.id);
    const savedCustom =
      savedRow?.custom_json !== null && savedRow?.custom_json !== undefined
        ? (JSON.parse(savedRow.custom_json) as Record<string, unknown>)
        : {};
    check(
      'SET_HERALDRY persists palette/logo/custom_json to SQLite',
      savedRow?.palette_id === reskin.paletteId &&
        savedRow?.logo_id === reskin.logoId &&
        savedCustom['customPrimaryHex'] === reskin.customPrimaryHex &&
        savedCustom['callsignTag'] === reskin.callsignTag,
      JSON.stringify(savedRow),
    );

    // Malformed payloads must be rejected with bad_heraldry and never persist.
    const sky2PaletteBefore = (await reader.getPlayerHeraldry(sky2.id))?.palette_id;
    sky2.ws.send(
      JSON.stringify({
        type: 'SET_HERALDRY',
        payload: {
          heraldry: {
            paletteId: 'chartreuse',
            logoId: 'crest_orbital_ring',
            callsignTag: 'SKY',
          },
        },
      }),
    );
    const badFrame = await sky2.rec.waitFor((m) => m.type === 'error', 'bad_heraldry');
    check('unknown paletteId rejected with bad_heraldry', badFrame.code === 'bad_heraldry');
    const sky2PaletteAfter = (await reader.getPlayerHeraldry(sky2.id))?.palette_id;
    check(
      'rejected payloads never reach the database',
      sky2PaletteAfter === sky2PaletteBefore && sky2PaletteAfter !== undefined,
      `${sky2PaletteBefore} → ${sky2PaletteAfter}`,
    );

    // Session resume: the persisted heraldry survives a re-JOIN (DB roundtrip).
    sky1.ws.close();
    await sleep(200); // let the server process player_left
    const resumedConn = await openWs(PORT);
    sockets.push(resumedConn.ws);
    const resumedWelcome = await joinPlayer(resumedConn.ws, resumedConn.rec, 'sky1');
    const resumed = resumedWelcome.heraldry;
    check(
      're-JOIN hydrates the persisted heraldry (no re-assignment)',
      resumed?.paletteId === reskin.paletteId &&
        resumed?.logoId === reskin.logoId &&
        resumed?.callsignTag === reskin.callsignTag,
      JSON.stringify(resumed),
    );
    resumedConn.ws.close();
  } finally {
    for (const ws of sockets) {
      try {
        ws.close();
      } catch {
        /* already closed */
      }
    }
    await reader.close().catch(() => undefined);
    await server.stop();
    rmDbFiles(DB_PATH);
  }

  console.log(`\n=== Summary: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) {
    process.exit(1);
  }
}

void main().catch((err: unknown) => {
  console.error('smoke-spec46-avatar-heraldry crashed:', err);
  process.exit(1);
});