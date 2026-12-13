/**
 * Spec 46 Phase 2: Headless-Safe Procedural Heraldry Emblem & Flag Rasterizer.
 *
 * Rasterizes vector `HeraldryLogo.svgPath` geometry (`M`/`L`/`Z` polygonal
 * subpaths in `[0, 100] x [0, 100]`) directly into RGBA `Uint8Array` pixel
 * buffers and wraps them in Babylon.js `RawTexture` + cached `PBRMaterial`s.
 *
 * Zero DOM, HTMLCanvasElement, or external image dependencies — 100%
 * compatible with Babylon.js `NullEngine` headless CI and WebGL2/WebGPU.
 */
import { Color3 } from '@babylonjs/core/Maths/math.color.js';
import { PBRMaterial } from '@babylonjs/core/Materials/PBR/pbrMaterial.js';
import { RawTexture } from '@babylonjs/core/Materials/Textures/rawTexture.js';
import { Texture } from '@babylonjs/core/Materials/Textures/texture.js';
import type { Scene } from '@babylonjs/core/scene.js';

import {
  HERALDRY_LOGO_VIEWBOX_SIZE,
  getLogoOrDefault,
  heraldryCacheId,
  hexToRgb01,
  hexToRgb255,
  resolveHeraldryColors,
  sanitizePlayerHeraldry,
  type PlayerHeraldry,
  type Rgb255,
} from './HeraldryCatalog.ts';

/** Default square dimension (px) for suit/buggy emblem RawTextures. */
export const HERALDRY_EMBLEM_SIZE = 128;

/** Default width (px) for claim-flag and base-banner RawTextures. */
export const HERALDRY_FLAG_WIDTH = 256;

/** Default height (px) for claim-flag and base-banner RawTextures. */
export const HERALDRY_FLAG_HEIGHT = 128;

export interface PolygonPoint {
  readonly x: number;
  readonly y: number;
}

export interface HeraldryAtlasOptions {
  readonly emblemSize?: number;
  readonly flagWidth?: number;
  readonly flagHeight?: number;
}

export interface HeraldryCacheStats {
  readonly emblemTextures: number;
  readonly emblemMaterials: number;
  readonly flagTextures: number;
  readonly flagMaterials: number;
  readonly totalHits: number;
  readonly totalMisses: number;
}

/**
 * Converts a `#RRGGBB` hex string into a Babylon.js `Color3`.
 */
export function createHeraldryColor3(hex: string): Color3 {
  const { r, g, b } = hexToRgb01(hex);
  return new Color3(r, g, b);
}

/**
 * Parses a polygonal SVG path (`M`, `L`, `H`, `V`, `Z` — absolute or relative)
 * into closed vertex rings in viewBox coordinates.
 */
export function parseSvgPolygons(svgPath: string): PolygonPoint[][] {
  const tokens = svgPath.match(/[MLHVZmlhvz]|-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g);
  if (tokens === null || tokens.length === 0) {
    return [];
  }

  const polygons: PolygonPoint[][] = [];
  let current: PolygonPoint[] = [];
  let cmd = '';
  let curX = 0;
  let curY = 0;
  let startX = 0;
  let startY = 0;
  let idx = 0;

  const isCommand = (token: string): boolean => /^[MLHVZmlhvz]$/.test(token);

  const readNumber = (): number | undefined => {
    const raw = tokens[idx];
    if (raw === undefined || isCommand(raw)) {
      return undefined;
    }
    idx += 1;
    const parsed = Number.parseFloat(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  };

  const flushCurrent = (): void => {
    if (current.length >= 3) {
      polygons.push(current);
    }
    current = [];
  };

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === undefined) break;

    if (isCommand(tok)) {
      cmd = tok;
      idx += 1;
      if (cmd === 'Z' || cmd === 'z') {
        flushCurrent();
        curX = startX;
        curY = startY;
        cmd = '';
      }
      continue;
    }

    if (cmd === 'M' || cmd === 'm') {
      const x = readNumber();
      const y = readNumber();
      if (x === undefined || y === undefined) break;
      flushCurrent();
      curX = cmd === 'm' ? curX + x : x;
      curY = cmd === 'm' ? curY + y : y;
      startX = curX;
      startY = curY;
      current.push({ x: curX, y: curY });
      // Subsequent coordinate pairs after M/m are implicit L/l segments.
      cmd = cmd === 'm' ? 'l' : 'L';
    } else if (cmd === 'L' || cmd === 'l') {
      const x = readNumber();
      const y = readNumber();
      if (x === undefined || y === undefined) break;
      curX = cmd === 'l' ? curX + x : x;
      curY = cmd === 'l' ? curY + y : y;
      current.push({ x: curX, y: curY });
    } else if (cmd === 'H' || cmd === 'h') {
      const x = readNumber();
      if (x === undefined) break;
      curX = cmd === 'h' ? curX + x : x;
      current.push({ x: curX, y: curY });
    } else if (cmd === 'V' || cmd === 'v') {
      const y = readNumber();
      if (y === undefined) break;
      curY = cmd === 'v' ? curY + y : y;
      current.push({ x: curX, y: curY });
    } else {
      // Unknown or stray numeric token — skip to guarantee progress.
      idx += 1;
    }
  }

  flushCurrent();
  return polygons;
}

/**
 * Even-odd point-in-polygon hit test across all subpaths in a vector logo.
 * Supports both disjoint shapes and concentric interior cutouts (shields,
 * rings, prisms, hex frames).
 */
export function pointInPolygonsEvenOdd(
  px: number,
  py: number,
  polygons: readonly (readonly PolygonPoint[])[],
): boolean {
  let inside = false;
  for (let p = 0; p < polygons.length; p += 1) {
    const poly = polygons[p];
    if (poly === undefined || poly.length < 3) continue;
    const len = poly.length;
    for (let i = 0, j = len - 1; i < len; j = i, i += 1) {
      const pi = poly[i];
      const pj = poly[j];
      if (pi === undefined || pj === undefined) continue;
      const yi = pi.y;
      const yj = pj.y;
      if ((yi > py) !== (yj > py)) {
        const intersectX = ((pj.x - pi.x) * (py - yi)) / (yj - yi) + pi.x;
        if (px < intersectX) {
          inside = !inside;
        }
      }
    }
  }
  return inside;
}

function blendPixel(
  dst: Uint8Array,
  offset: number,
  fg: Rgb255,
  coverage: number,
  alpha: number,
): void {
  const c = coverage < 0 ? 0 : coverage > 1 ? 1 : coverage;
  const inv = 1 - c;
  const r0 = dst[offset] ?? 0;
  const g0 = dst[offset + 1] ?? 0;
  const b0 = dst[offset + 2] ?? 0;
  dst[offset] = Math.round(r0 * inv + fg.r * c);
  dst[offset + 1] = Math.round(g0 * inv + fg.g * c);
  dst[offset + 2] = Math.round(b0 * inv + fg.b * c);
  dst[offset + 3] = Math.round(alpha);
}

/** 2x2 subpixel offsets for crisp anti-aliased polygon rasterization. */
const SS_OFFSETS: readonly (readonly [number, number])[] = [
  [0.25, 0.25],
  [0.75, 0.25],
  [0.25, 0.75],
  [0.75, 0.75],
];

/**
 * Rasterizes a player's heraldry emblem into an RGBA `Uint8Array` of length
 * `size * size * 4`. Renders a chamfered octagonal mission patch with:
 * - Transparent outer corners (alpha = 0)
 * - `emissiveHex` bevel trim ring
 * - `secondaryHex` badge field
 * - 2x2 supersampled `primaryHex` vector crest from `HeraldryCatalog`
 */
export function rasterizeHeraldryEmblemPixels(
  heraldry: PlayerHeraldry,
  size: number = HERALDRY_EMBLEM_SIZE,
): Uint8Array {
  const safeSize = Math.max(16, Math.min(512, Math.floor(size)));
  const sanitized = sanitizePlayerHeraldry(heraldry);
  const colors = resolveHeraldryColors(sanitized);
  const logo = getLogoOrDefault(sanitized.logoId);
  const polygons = parseSvgPolygons(logo.svgPath);

  const primary = hexToRgb255(colors.primaryHex);
  const secondary = hexToRgb255(colors.secondaryHex);
  const emissive = hexToRgb255(colors.emissiveHex);

  const pixels = new Uint8Array(safeSize * safeSize * 4);
  const margin = 0.14;
  const span = 1 - margin * 2;

  for (let py = 0; py < safeSize; py += 1) {
    const ny = (py + 0.5) / safeSize;
    const cy = Math.abs(ny - 0.5) * 2; // 0 at center, 1 at edge

    for (let px = 0; px < safeSize; px += 1) {
      const nx = (px + 0.5) / safeSize;
      const cx = Math.abs(nx - 0.5) * 2;
      const offset = (py * safeSize + px) * 4;

      // Chamfered octagon signed-distance metric (0 at center, ~0.96 at rim).
      const octDist = Math.max(cx, cy, (cx + cy) * 0.72);
      if (octDist > 0.96) {
        // Transparent outside the mission patch silhouette.
        pixels[offset] = 0;
        pixels[offset + 1] = 0;
        pixels[offset + 2] = 0;
        pixels[offset + 3] = 0;
        continue;
      }

      if (octDist > 0.89) {
        // Outer accent trim ring.
        pixels[offset] = emissive.r;
        pixels[offset + 1] = emissive.g;
        pixels[offset + 2] = emissive.b;
        pixels[offset + 3] = 255;
        continue;
      }

      // Interior badge field in secondaryHex.
      pixels[offset] = secondary.r;
      pixels[offset + 1] = secondary.g;
      pixels[offset + 2] = secondary.b;
      pixels[offset + 3] = 255;

      // 2x2 supersampled logo coverage in primaryHex.
      let hits = 0;
      for (let s = 0; s < SS_OFFSETS.length; s += 1) {
        const sub = SS_OFFSETS[s];
        if (sub === undefined) continue;
        const sx = (px + sub[0]) / safeSize;
        const sy = (py + sub[1]) / safeSize;
        const vx = ((sx - margin) / span) * HERALDRY_LOGO_VIEWBOX_SIZE;
        const vy = ((sy - margin) / span) * HERALDRY_LOGO_VIEWBOX_SIZE;
        if (
          vx >= 0 &&
          vx <= HERALDRY_LOGO_VIEWBOX_SIZE &&
          vy >= 0 &&
          vy <= HERALDRY_LOGO_VIEWBOX_SIZE &&
          pointInPolygonsEvenOdd(vx, vy, polygons)
        ) {
          hits += 1;
        }
      }

      if (hits > 0) {
        blendPixel(pixels, offset, primary, hits / SS_OFFSETS.length, 255);
      }
    }
  }

  return pixels;
}

/**
 * Rasterizes a player's heraldry into an opaque 2:1 claim-flag / base-banner
 * RGBA `Uint8Array` of length `width * height * 4`:
 * - `primaryHex` flag field
 * - `secondaryHex` hoist band & outer border trim
 * - `emissiveHex` pinstripe separating hoist from field
 * - Centered `logoId` crest in `secondaryHex` (2x2 supersampled)
 */
export function rasterizeHeraldryFlagPixels(
  heraldry: PlayerHeraldry,
  width: number = HERALDRY_FLAG_WIDTH,
  height: number = HERALDRY_FLAG_HEIGHT,
): Uint8Array {
  const safeW = Math.max(32, Math.min(512, Math.floor(width)));
  const safeH = Math.max(16, Math.min(512, Math.floor(height)));
  const sanitized = sanitizePlayerHeraldry(heraldry);
  const colors = resolveHeraldryColors(sanitized);
  const logo = getLogoOrDefault(sanitized.logoId);
  const polygons = parseSvgPolygons(logo.svgPath);

  const primary = hexToRgb255(colors.primaryHex);
  const secondary = hexToRgb255(colors.secondaryHex);
  const emissive = hexToRgb255(colors.emissiveHex);

  const pixels = new Uint8Array(safeW * safeH * 4);

  const hoistEndX = safeW * 0.11;
  const stripeEndX = safeW * 0.135;
  const borderPx = Math.max(2, Math.round(safeH * 0.055));

  // Center the square emblem in the main field region to the right of the hoist.
  const emblemBoxSize = safeH * 0.72;
  const fieldCenterX = (stripeEndX + (safeW - borderPx)) * 0.5;
  const fieldCenterY = safeH * 0.5;
  const emblemMinX = fieldCenterX - emblemBoxSize * 0.5;
  const emblemMinY = fieldCenterY - emblemBoxSize * 0.5;

  for (let py = 0; py < safeH; py += 1) {
    const inTopBottomBorder = py < borderPx || py >= safeH - borderPx;

    for (let px = 0; px < safeW; px += 1) {
      const offset = (py * safeW + px) * 4;
      const inFlyBorder = px >= safeW - borderPx;

      let baseColor = primary;
      if (px < hoistEndX || inTopBottomBorder || inFlyBorder) {
        baseColor = secondary;
      } else if (px < stripeEndX) {
        baseColor = emissive;
      }

      pixels[offset] = baseColor.r;
      pixels[offset + 1] = baseColor.g;
      pixels[offset + 2] = baseColor.b;
      pixels[offset + 3] = 255;

      // Only evaluate polygon hit tests inside the emblem bounding box.
      if (
        px + 1 >= emblemMinX &&
        px <= emblemMinX + emblemBoxSize &&
        py + 1 >= emblemMinY &&
        py <= emblemMinY + emblemBoxSize
      ) {
        let hits = 0;
        for (let s = 0; s < SS_OFFSETS.length; s += 1) {
          const sub = SS_OFFSETS[s];
          if (sub === undefined) continue;
          const vx = ((px + sub[0] - emblemMinX) / emblemBoxSize) * HERALDRY_LOGO_VIEWBOX_SIZE;
          const vy = ((py + sub[1] - emblemMinY) / emblemBoxSize) * HERALDRY_LOGO_VIEWBOX_SIZE;
          if (
            vx >= 0 &&
            vx <= HERALDRY_LOGO_VIEWBOX_SIZE &&
            vy >= 0 &&
            vy <= HERALDRY_LOGO_VIEWBOX_SIZE &&
            pointInPolygonsEvenOdd(vx, vy, polygons)
          ) {
            hits += 1;
          }
        }
        if (hits > 0) {
          blendPixel(pixels, offset, secondary, hits / SS_OFFSETS.length, 255);
        }
      }
    }
  }

  return pixels;
}

/**
 * Scene-scoped GPU texture & PBR material cache for player heraldry.
 * Keys resources by `heraldryCacheId(heraldry)` (`${paletteId}:${logoId}:...`)
 * so all players sharing a palette/logo combination reuse identical GPU objects.
 */
export class HeraldryTextureAtlas {
  private readonly scene: Scene;
  private readonly emblemSize: number;
  private readonly flagWidth: number;
  private readonly flagHeight: number;

  private readonly emblemTextures = new Map<string, RawTexture>();
  private readonly emblemMaterials = new Map<string, PBRMaterial>();
  private readonly flagTextures = new Map<string, RawTexture>();
  private readonly flagMaterials = new Map<string, PBRMaterial>();

  private totalHits = 0;
  private totalMisses = 0;
  private disposed = false;

  constructor(scene: Scene, options: HeraldryAtlasOptions = {}) {
    this.scene = scene;
    this.emblemSize = options.emblemSize ?? HERALDRY_EMBLEM_SIZE;
    this.flagWidth = options.flagWidth ?? HERALDRY_FLAG_WIDTH;
    this.flagHeight = options.flagHeight ?? HERALDRY_FLAG_HEIGHT;
  }

  /** Returns (or synthesizes & caches) the RGBA RawTexture for a suit/buggy emblem. */
  getEmblemTexture(heraldry: PlayerHeraldry): RawTexture {
    if (this.disposed) {
      throw new Error('HeraldryTextureAtlas: cannot allocate texture after dispose()');
    }
    const sanitized = sanitizePlayerHeraldry(heraldry);
    const key = heraldryCacheId(sanitized);
    const cached = this.emblemTextures.get(key);
    if (cached !== undefined) {
      this.totalHits += 1;
      return cached;
    }

    this.totalMisses += 1;
    const pixels = rasterizeHeraldryEmblemPixels(sanitized, this.emblemSize);
    const tex = RawTexture.CreateRGBATexture(
      pixels,
      this.emblemSize,
      this.emblemSize,
      this.scene,
      false,
      false,
      Texture.BILINEAR_SAMPLINGMODE,
    );
    tex.name = `heraldry-emblem-tex:${key}`;
    tex.hasAlpha = true;
    tex.wrapU = Texture.CLAMP_ADDRESSMODE;
    tex.wrapV = Texture.CLAMP_ADDRESSMODE;
    this.emblemTextures.set(key, tex);
    return tex;
  }

  /** Returns (or creates & caches) the PBRMaterial for a suit/buggy emblem decal plane. */
  getEmblemMaterial(heraldry: PlayerHeraldry): PBRMaterial {
    if (this.disposed) {
      throw new Error('HeraldryTextureAtlas: cannot allocate material after dispose()');
    }
    const sanitized = sanitizePlayerHeraldry(heraldry);
    const key = heraldryCacheId(sanitized);
    const cached = this.emblemMaterials.get(key);
    if (cached !== undefined) {
      this.totalHits += 1;
      return cached;
    }

    const tex = this.getEmblemTexture(sanitized);
    const colors = resolveHeraldryColors(sanitized);

    const mat = new PBRMaterial(`heraldry-emblem-mat:${key}`, this.scene);
    mat.albedoColor = Color3.White();
    mat.albedoTexture = tex;
    mat.useAlphaFromAlbedoTexture = true;
    mat.transparencyMode = PBRMaterial.PBRMATERIAL_ALPHABLEND;
    mat.emissiveColor = createHeraldryColor3(colors.emissiveHex).scale(0.12);
    mat.metallic = 0.12;
    mat.roughness = 0.42;
    mat.environmentIntensity = 0.05;
    mat.backFaceCulling = false;

    this.emblemMaterials.set(key, mat);
    return mat;
  }

  /** Returns (or synthesizes & caches) the RGBA RawTexture for a claim flag / base banner. */
  getFlagTexture(heraldry: PlayerHeraldry): RawTexture {
    if (this.disposed) {
      throw new Error('HeraldryTextureAtlas: cannot allocate flag texture after dispose()');
    }
    const sanitized = sanitizePlayerHeraldry(heraldry);
    const key = heraldryCacheId(sanitized);
    const cached = this.flagTextures.get(key);
    if (cached !== undefined) {
      this.totalHits += 1;
      return cached;
    }

    this.totalMisses += 1;
    const pixels = rasterizeHeraldryFlagPixels(sanitized, this.flagWidth, this.flagHeight);
    const tex = RawTexture.CreateRGBATexture(
      pixels,
      this.flagWidth,
      this.flagHeight,
      this.scene,
      false,
      false,
      Texture.BILINEAR_SAMPLINGMODE,
    );
    tex.name = `heraldry-flag-tex:${key}`;
    tex.hasAlpha = false;
    tex.wrapU = Texture.CLAMP_ADDRESSMODE;
    tex.wrapV = Texture.CLAMP_ADDRESSMODE;
    this.flagTextures.set(key, tex);
    return tex;
  }

  /** Returns (or creates & caches) the double-sided PBRMaterial for a claim flag / base banner. */
  getFlagMaterial(heraldry: PlayerHeraldry): PBRMaterial {
    if (this.disposed) {
      throw new Error('HeraldryTextureAtlas: cannot allocate flag material after dispose()');
    }
    const sanitized = sanitizePlayerHeraldry(heraldry);
    const key = heraldryCacheId(sanitized);
    const cached = this.flagMaterials.get(key);
    if (cached !== undefined) {
      this.totalHits += 1;
      return cached;
    }

    const tex = this.getFlagTexture(sanitized);
    const colors = resolveHeraldryColors(sanitized);

    const mat = new PBRMaterial(`heraldry-flag-mat:${key}`, this.scene);
    mat.albedoColor = Color3.White();
    mat.albedoTexture = tex;
    mat.emissiveColor = createHeraldryColor3(colors.emissiveHex).scale(0.08);
    mat.metallic = 0.05;
    mat.roughness = 0.72;
    mat.environmentIntensity = 0.05;
    mat.backFaceCulling = false;

    this.flagMaterials.set(key, mat);
    return mat;
  }

  /** True if either an emblem or flag texture is already cached for `heraldry`. */
  hasCached(heraldry: PlayerHeraldry): boolean {
    const key = heraldryCacheId(sanitizePlayerHeraldry(heraldry));
    return this.emblemTextures.has(key) || this.flagTextures.has(key);
  }

  getCacheStats(): HeraldryCacheStats {
    return {
      emblemTextures: this.emblemTextures.size,
      emblemMaterials: this.emblemMaterials.size,
      flagTextures: this.flagTextures.size,
      flagMaterials: this.flagMaterials.size,
      totalHits: this.totalHits,
      totalMisses: this.totalMisses,
    };
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    for (const mat of this.emblemMaterials.values()) {
      try {
        mat.dispose();
      } catch {
        /* already disposed */
      }
    }
    this.emblemMaterials.clear();

    for (const mat of this.flagMaterials.values()) {
      try {
        mat.dispose();
      } catch {
        /* already disposed */
      }
    }
    this.flagMaterials.clear();

    for (const tex of this.emblemTextures.values()) {
      try {
        tex.dispose();
      } catch {
        /* already disposed */
      }
    }
    this.emblemTextures.clear();

    for (const tex of this.flagTextures.values()) {
      try {
        tex.dispose();
      } catch {
        /* already disposed */
      }
    }
    this.flagTextures.clear();
  }
}

const SCENE_ATLAS_REGISTRY = new WeakMap<Scene, HeraldryTextureAtlas>();

/**
 * Returns the shared `HeraldryTextureAtlas` bound to `scene`, creating it lazily
 * and automatically disposing it when `scene` tears down.
 */
export function getHeraldryTextureAtlas(scene: Scene): HeraldryTextureAtlas {
  const existing = SCENE_ATLAS_REGISTRY.get(scene);
  if (existing !== undefined && !existing.isDisposed()) {
    return existing;
  }

  const atlas = new HeraldryTextureAtlas(scene);
  SCENE_ATLAS_REGISTRY.set(scene, atlas);
  scene.onDisposeObservable.addOnce(() => {
    atlas.dispose();
    if (SCENE_ATLAS_REGISTRY.get(scene) === atlas) {
      SCENE_ATLAS_REGISTRY.delete(scene);
    }
  });
  return atlas;
}
