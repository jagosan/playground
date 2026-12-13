/**
 * Spec 46 Phase 1: Lunar Frontier Avatar Customizer & Heraldry Catalog.
 *
 * Pure, headless-safe data definitions, 16-color Among-Us-style distinct
 * palettes, 36 original-IP vector heraldry emblems, collision-avoiding
 * palette auto-assignment, and validation/sanitization helpers.
 *
 * Zero DOM, canvas, WebGL, or external asset dependencies.
 */

export type PaletteId =
  | 'apollo_white'
  | 'crimson_flare'
  | 'cobalt_orbit'
  | 'emerald_hydro'
  | 'amber_hazard'
  | 'violet_nebula'
  | 'cyan_cryo'
  | 'obsidian_stealth'
  | 'coral_sunrise'
  | 'lime_beacon'
  | 'magenta_plasma'
  | 'gold_regolith'
  | 'teal_mare'
  | 'rust_syndicate'
  | 'silver_titanium'
  | 'indigo_deep';

export interface HeraldryPalette {
  readonly id: PaletteId;
  readonly label: string;
  readonly primaryHex: string; // Suit armor / buggy tub / flag field
  readonly secondaryHex: string; // Trim / roll cage / flag border
  readonly visorHex: string; // Helmet visor / buggy lightbar accent
  readonly emissiveHex: string; // Suit beacon / LED accent
}

export type HeraldryLogoCategory =
  | 'pioneer'
  | 'industrial'
  | 'celestial'
  | 'syndicate'
  | 'geometric';

export interface HeraldryLogo {
  readonly id: string; // e.g. 'crest_lunar_pick', 'crest_orbital_ring'
  readonly name: string;
  readonly category: HeraldryLogoCategory;
  readonly svgPath: string; // Vector path in 0..100 viewBox for headless RawTexture rasterization
}

export interface PlayerHeraldry {
  paletteId: PaletteId;
  customPrimaryHex?: string;
  customSecondaryHex?: string;
  customVisorHex?: string;
  logoId: string;
  callsignTag: string; // 2-4 char hull/chest stencil (e.g. "JAG", "X1")
}

export interface ResolvedHeraldryColors {
  readonly primaryHex: string;
  readonly secondaryHex: string;
  readonly visorHex: string;
  readonly emissiveHex: string;
}

export interface HeraldryValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly normalized: PlayerHeraldry;
}

export interface Rgb01 {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export interface Rgb255 {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

/** Canonical square coordinate space (0..100) for all `HeraldryLogo.svgPath` geometry. */
export const HERALDRY_LOGO_VIEWBOX_SIZE = 100;

export const DEFAULT_PALETTE_ID: PaletteId = 'apollo_white';
export const DEFAULT_LOGO_ID = 'crest_lunar_pick';
export const DEFAULT_CALLSIGN_TAG = 'LF';

export const HERALDRY_LOGO_CATEGORIES: readonly HeraldryLogoCategory[] = [
  'pioneer',
  'industrial',
  'celestial',
  'syndicate',
  'geometric',
] as const;

/**
 * 16 curated high-contrast suit/buggy/banner palettes engineered for immediate
 * silhouette legibility against grey lunar regolith.
 */
export const HERALDRY_PALETTES: readonly HeraldryPalette[] = [
  {
    id: 'apollo_white',
    label: 'Apollo White',
    primaryHex: '#F4F6F8',
    secondaryHex: '#2B3440',
    visorHex: '#F5B731',
    emissiveHex: '#7CE8FF',
  },
  {
    id: 'crimson_flare',
    label: 'Crimson Flare',
    primaryHex: '#E63946',
    secondaryHex: '#2A1215',
    visorHex: '#FFD166',
    emissiveHex: '#FF5C6C',
  },
  {
    id: 'cobalt_orbit',
    label: 'Cobalt Orbit',
    primaryHex: '#2563EB',
    secondaryHex: '#E2E8F0',
    visorHex: '#38BDF8',
    emissiveHex: '#60A5FA',
  },
  {
    id: 'emerald_hydro',
    label: 'Emerald Hydro',
    primaryHex: '#10B981',
    secondaryHex: '#0F2922',
    visorHex: '#A7F3D0',
    emissiveHex: '#34D399',
  },
  {
    id: 'amber_hazard',
    label: 'Amber Hazard',
    primaryHex: '#F59E0B',
    secondaryHex: '#1F2421',
    visorHex: '#FDE68A',
    emissiveHex: '#FBBF24',
  },
  {
    id: 'violet_nebula',
    label: 'Violet Nebula',
    primaryHex: '#8B5CF6',
    secondaryHex: '#1E1633',
    visorHex: '#E9D5FF',
    emissiveHex: '#A78BFA',
  },
  {
    id: 'cyan_cryo',
    label: 'Cyan Cryo',
    primaryHex: '#06B6D4',
    secondaryHex: '#0E2A36',
    visorHex: '#CFFAFE',
    emissiveHex: '#22D3EE',
  },
  {
    id: 'obsidian_stealth',
    label: 'Obsidian Stealth',
    primaryHex: '#262B36',
    secondaryHex: '#64748B',
    visorHex: '#F43F5E',
    emissiveHex: '#FB7185',
  },
  {
    id: 'coral_sunrise',
    label: 'Coral Sunrise',
    primaryHex: '#FB7185',
    secondaryHex: '#3B1822',
    visorHex: '#FFE4E6',
    emissiveHex: '#FDA4AF',
  },
  {
    id: 'lime_beacon',
    label: 'Lime Beacon',
    primaryHex: '#84CC16',
    secondaryHex: '#1A2E05',
    visorHex: '#ECFCCB',
    emissiveHex: '#A3E635',
  },
  {
    id: 'magenta_plasma',
    label: 'Magenta Plasma',
    primaryHex: '#D946EF',
    secondaryHex: '#2E1038',
    visorHex: '#F5D0FE',
    emissiveHex: '#E879F9',
  },
  {
    id: 'gold_regolith',
    label: 'Gold Regolith',
    primaryHex: '#D4AF37',
    secondaryHex: '#2C2412',
    visorHex: '#FEF08A',
    emissiveHex: '#FACC15',
  },
  {
    id: 'teal_mare',
    label: 'Teal Mare',
    primaryHex: '#0D9488',
    secondaryHex: '#132A2E',
    visorHex: '#99F6E4',
    emissiveHex: '#2DD4BF',
  },
  {
    id: 'rust_syndicate',
    label: 'Rust Syndicate',
    primaryHex: '#C2410C',
    secondaryHex: '#291711',
    visorHex: '#FED7AA',
    emissiveHex: '#F97316',
  },
  {
    id: 'silver_titanium',
    label: 'Silver Titanium',
    primaryHex: '#94A3B8',
    secondaryHex: '#1E293B',
    visorHex: '#38BDF8',
    emissiveHex: '#CBD5E1',
  },
  {
    id: 'indigo_deep',
    label: 'Indigo Deep',
    primaryHex: '#4338CA',
    secondaryHex: '#1B1940',
    visorHex: '#C7D2FE',
    emissiveHex: '#818CF8',
  },
] as const;

export const PALETTE_IDS: readonly PaletteId[] = HERALDRY_PALETTES.map((p) => p.id);

/**
 * 36 original-IP vector heraldry crests spanning 5 thematic categories.
 * Every `svgPath` uses closed `M`/`L`/`Z` polygonal subpaths in `[0, 100] x [0, 100]`
 * so both headless `RawTexture` rasterizers and inline SVG UI render them identically.
 */
export const HERALDRY_LOGOS: readonly HeraldryLogo[] = [
  // --- Pioneer (8) ---
  {
    id: 'crest_lunar_pick',
    name: 'Lunar Pick',
    category: 'pioneer',
    svgPath: 'M 20 28 L 50 14 L 80 28 L 74 38 L 55 29 L 55 86 L 45 86 L 45 29 L 26 38 Z',
  },
  {
    id: 'crest_pioneer_chevron',
    name: 'Pioneer Chevron',
    category: 'pioneer',
    svgPath: 'M 14 72 L 50 20 L 86 72 L 72 72 L 50 40 L 28 72 Z M 34 80 L 50 58 L 66 80 Z',
  },
  {
    id: 'crest_frontier_flag',
    name: 'Frontier Flag',
    category: 'pioneer',
    svgPath: 'M 22 14 L 30 14 L 30 88 L 22 88 Z M 30 18 L 82 32 L 30 50 Z',
  },
  {
    id: 'crest_compass_rose',
    name: 'Compass Rose',
    category: 'pioneer',
    svgPath: 'M 50 8 L 60 40 L 92 50 L 60 60 L 50 92 L 40 60 L 8 50 L 40 40 Z',
  },
  {
    id: 'crest_lander_silhouette',
    name: 'Lander Crest',
    category: 'pioneer',
    svgPath: 'M 36 18 L 64 18 L 72 42 L 64 56 L 36 56 L 28 42 Z M 34 56 L 16 84 L 26 84 L 42 56 Z M 66 56 L 84 84 L 74 84 L 58 56 Z',
  },
  {
    id: 'crest_crater_boot',
    name: 'Crater Bootprint',
    category: 'pioneer',
    svgPath: 'M 34 14 L 66 14 L 70 30 L 30 30 Z M 30 38 L 70 38 L 70 52 L 30 52 Z M 32 60 L 68 60 L 66 72 L 34 72 Z M 36 78 L 64 78 L 60 88 L 40 88 Z',
  },
  {
    id: 'crest_horizon_arch',
    name: 'Horizon Arch',
    category: 'pioneer',
    svgPath: 'M 12 76 L 24 44 L 50 26 L 76 44 L 88 76 L 74 76 L 66 52 L 50 40 L 34 52 L 26 76 Z M 44 62 L 56 62 L 56 76 L 44 76 Z',
  },
  {
    id: 'crest_trailblazer_spear',
    name: 'Trailblazer Spear',
    category: 'pioneer',
    svgPath: 'M 50 10 L 68 42 L 56 42 L 56 88 L 44 88 L 44 42 L 32 42 Z',
  },

  // --- Industrial (7) ---
  {
    id: 'crest_regolith_drill',
    name: 'Regolith Drill',
    category: 'industrial',
    svgPath: 'M 26 14 L 74 14 L 74 28 L 26 28 Z M 30 34 L 70 34 L 62 56 L 38 56 Z M 40 62 L 60 62 L 50 90 Z',
  },
  {
    id: 'crest_maglev_rail',
    name: 'Maglev Rail',
    category: 'industrial',
    svgPath: 'M 14 26 L 86 26 L 78 40 L 22 40 Z M 26 46 L 74 46 L 66 60 L 34 60 Z M 18 68 L 82 68 L 86 80 L 14 80 Z',
  },
  {
    id: 'crest_mass_driver',
    name: 'Mass Driver',
    category: 'industrial',
    svgPath: 'M 16 82 L 72 16 L 84 26 L 28 90 Z M 46 16 L 84 16 L 84 54 L 72 42 L 72 28 L 58 28 Z',
  },
  {
    id: 'crest_helium_hex',
    name: 'Helium-3 Hex',
    category: 'industrial',
    svgPath: 'M 50 10 L 84 30 L 84 70 L 50 90 L 16 70 L 16 30 Z M 50 28 L 68 39 L 68 61 L 50 72 L 32 61 L 32 39 Z',
  },
  {
    id: 'crest_foundry_anvil',
    name: 'Foundry Anvil',
    category: 'industrial',
    svgPath: 'M 14 30 L 86 30 L 76 48 L 64 48 L 68 72 L 80 82 L 20 82 L 32 72 L 36 48 L 24 48 Z',
  },
  {
    id: 'crest_solar_wing',
    name: 'Solar Wing',
    category: 'industrial',
    svgPath: 'M 46 16 L 54 16 L 54 84 L 46 84 Z M 10 26 L 42 26 L 42 48 L 10 48 Z M 58 26 L 90 26 L 90 48 L 58 48 Z M 10 54 L 42 54 L 42 74 L 10 74 Z M 58 54 L 90 54 L 90 74 L 58 74 Z',
  },
  {
    id: 'crest_reactor_core',
    name: 'Reactor Core',
    category: 'industrial',
    svgPath: 'M 50 12 L 66 36 L 34 36 Z M 84 74 L 54 74 L 68 48 Z M 16 74 L 32 48 L 46 74 Z M 44 44 L 56 44 L 56 56 L 44 56 Z',
  },

  // --- Celestial (7) ---
  {
    id: 'crest_orbital_ring',
    name: 'Orbital Ring',
    category: 'celestial',
    svgPath: 'M 50 18 L 72 30 L 72 70 L 50 82 L 28 70 L 28 30 Z M 10 56 L 90 36 L 90 46 L 10 66 Z',
  },
  {
    id: 'crest_crescent_mare',
    name: 'Crescent Mare',
    category: 'celestial',
    svgPath: 'M 64 14 L 40 22 L 24 42 L 24 62 L 40 80 L 64 86 L 46 72 L 38 52 L 46 30 Z',
  },
  {
    id: 'crest_nova_star',
    name: 'Nova Star',
    category: 'celestial',
    svgPath: 'M 50 10 L 60 36 L 88 36 L 66 54 L 74 84 L 50 66 L 26 84 L 34 54 L 12 36 L 40 36 Z',
  },
  {
    id: 'crest_eclipse_crown',
    name: 'Eclipse Crown',
    category: 'celestial',
    svgPath: 'M 50 14 L 74 28 L 84 52 L 74 76 L 50 86 L 26 76 L 16 52 L 26 28 Z M 50 28 L 66 38 L 70 52 L 66 66 L 50 72 L 34 66 L 30 52 L 34 38 Z',
  },
  {
    id: 'crest_comet_arc',
    name: 'Comet Arc',
    category: 'celestial',
    svgPath: 'M 68 18 L 84 26 L 76 42 L 60 34 Z M 56 36 L 14 74 L 24 84 L 64 44 Z M 52 26 L 18 54 L 22 60 L 56 32 Z',
  },
  {
    id: 'crest_zenith_sun',
    name: 'Zenith Sun',
    category: 'celestial',
    svgPath: 'M 50 28 L 66 38 L 66 62 L 50 72 L 34 62 L 34 38 Z M 46 8 L 54 8 L 54 22 L 46 22 Z M 46 78 L 54 78 L 54 92 L 46 92 Z M 8 46 L 22 46 L 22 54 L 8 54 Z M 78 46 L 92 46 L 92 54 L 78 54 Z',
  },
  {
    id: 'crest_binary_moons',
    name: 'Binary Moons',
    category: 'celestial',
    svgPath: 'M 36 22 L 56 34 L 56 58 L 36 70 L 16 58 L 16 34 Z M 72 44 L 86 52 L 86 70 L 72 78 L 58 70 L 58 52 Z',
  },

  // --- Syndicate (7) ---
  {
    id: 'crest_iron_shield',
    name: 'Iron Shield',
    category: 'syndicate',
    svgPath: 'M 20 14 L 80 14 L 80 54 L 50 88 L 20 54 Z M 34 28 L 66 28 L 66 48 L 50 68 L 34 48 Z',
  },
  {
    id: 'crest_viper_fang',
    name: 'Viper Fang',
    category: 'syndicate',
    svgPath: 'M 18 18 L 44 18 L 36 86 Z M 56 18 L 82 18 L 64 86 Z',
  },
  {
    id: 'crest_obsidian_crown',
    name: 'Obsidian Crown',
    category: 'syndicate',
    svgPath: 'M 14 78 L 14 30 L 34 52 L 50 20 L 66 52 L 86 30 L 86 78 Z',
  },
  {
    id: 'crest_corsair_blade',
    name: 'Corsair Blade',
    category: 'syndicate',
    svgPath: 'M 18 16 L 32 16 L 84 68 L 70 82 Z M 82 16 L 68 16 L 16 68 L 30 82 Z',
  },
  {
    id: 'crest_talon_crest',
    name: 'Talon Crest',
    category: 'syndicate',
    svgPath: 'M 16 24 L 38 14 L 32 76 L 18 54 Z M 42 14 L 58 14 L 50 88 Z M 62 14 L 84 24 L 82 54 L 68 76 Z',
  },
  {
    id: 'crest_jackal_mask',
    name: 'Jackal Mask',
    category: 'syndicate',
    svgPath: 'M 24 12 L 42 36 L 58 36 L 76 12 L 72 58 L 50 88 L 28 58 Z',
  },
  {
    id: 'crest_vault_sigil',
    name: 'Vault Sigil',
    category: 'syndicate',
    svgPath: 'M 28 16 L 72 16 L 84 36 L 72 56 L 28 56 L 16 36 Z M 42 56 L 58 56 L 64 86 L 36 86 Z',
  },

  // --- Geometric (7) ---
  {
    id: 'crest_tri_prism',
    name: 'Tri-Prism',
    category: 'geometric',
    svgPath: 'M 50 12 L 88 82 L 12 82 Z M 50 36 L 68 70 L 32 70 Z',
  },
  {
    id: 'crest_diamond_lattice',
    name: 'Diamond Lattice',
    category: 'geometric',
    svgPath: 'M 50 10 L 86 50 L 50 90 L 14 50 Z M 50 28 L 68 50 L 50 72 L 32 50 Z',
  },
  {
    id: 'crest_hex_grid',
    name: 'Hex Grid',
    category: 'geometric',
    svgPath: 'M 32 16 L 50 26 L 50 46 L 32 56 L 14 46 L 14 26 Z M 68 16 L 86 26 L 86 46 L 68 56 L 50 46 L 50 26 Z M 50 48 L 68 58 L 68 78 L 50 88 L 32 78 L 32 58 Z',
  },
  {
    id: 'crest_twin_wings',
    name: 'Twin Wings',
    category: 'geometric',
    svgPath: 'M 10 24 L 46 44 L 46 76 L 16 56 Z M 90 24 L 84 56 L 54 76 L 54 44 Z',
  },
  {
    id: 'crest_chevron_stack',
    name: 'Chevron Stack',
    category: 'geometric',
    svgPath: 'M 18 44 L 50 18 L 82 44 L 70 44 L 50 28 L 30 44 Z M 18 68 L 50 42 L 82 68 L 70 68 L 50 52 L 30 68 Z M 18 90 L 50 64 L 82 90 L 70 90 L 50 74 L 30 90 Z',
  },
  {
    id: 'crest_octa_frame',
    name: 'Octa Frame',
    category: 'geometric',
    svgPath: 'M 34 12 L 66 12 L 88 34 L 88 66 L 66 88 L 34 88 L 12 66 L 12 34 Z M 40 26 L 60 26 L 74 40 L 74 60 L 60 74 L 40 74 L 26 60 L 26 40 Z',
  },
  {
    id: 'crest_infinity_knot',
    name: 'Infinity Knot',
    category: 'geometric',
    svgPath: 'M 14 34 L 42 34 L 58 66 L 86 66 L 86 34 L 58 34 L 42 66 L 14 66 Z',
  },
] as const;

const PALETTE_BY_ID: ReadonlyMap<PaletteId, HeraldryPalette> = new Map(
  HERALDRY_PALETTES.map((palette) => [palette.id, palette]),
);

const LOGO_BY_ID: ReadonlyMap<string, HeraldryLogo> = new Map(
  HERALDRY_LOGOS.map((logo) => [logo.id, logo]),
);

const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
const CALLSIGN_RE = /^[A-Z0-9]{2,4}$/;

/** Deterministic 32-bit FNV-1a hash for overflow palette assignment. */
function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function isValidPaletteId(value: unknown): value is PaletteId {
  return typeof value === 'string' && PALETTE_BY_ID.has(value as PaletteId);
}

export function isValidLogoId(value: unknown): value is string {
  return typeof value === 'string' && LOGO_BY_ID.has(value);
}

export function isValidHexColor(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOR_RE.test(value);
}

export function normalizeHexColor(value: unknown): string | undefined {
  if (!isValidHexColor(value)) {
    return undefined;
  }
  return value.toUpperCase();
}

export function isValidCallsignTag(value: unknown): value is string {
  return typeof value === 'string' && CALLSIGN_RE.test(value);
}

/**
 * Sanitizes an arbitrary callsign into a 2-4 character uppercase alphanumeric stencil.
 * Falls back to `DEFAULT_CALLSIGN_TAG` (or a valid custom fallback) if fewer than 2 valid chars remain.
 */
export function sanitizeCallsignTag(raw: unknown, fallback: string = DEFAULT_CALLSIGN_TAG): string {
  const cleanedFallback =
    typeof fallback === 'string'
      ? fallback.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4)
      : DEFAULT_CALLSIGN_TAG;
  const safeFallback = cleanedFallback.length >= 2 ? cleanedFallback : DEFAULT_CALLSIGN_TAG;

  if (typeof raw !== 'string') {
    return safeFallback;
  }
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  if (cleaned.length < 2) {
    return safeFallback;
  }
  return cleaned;
}

export function getPaletteById(id: string): HeraldryPalette | undefined {
  return PALETTE_BY_ID.get(id as PaletteId);
}

export function getPaletteOrDefault(id?: string): HeraldryPalette {
  if (id !== undefined) {
    const found = PALETTE_BY_ID.get(id as PaletteId);
    if (found !== undefined) {
      return found;
    }
  }
  const fallback = HERALDRY_PALETTES[0];
  if (fallback === undefined) {
    throw new Error('HERALDRY_PALETTES catalog is unexpectedly empty');
  }
  return fallback;
}

export function getLogoById(id: string): HeraldryLogo | undefined {
  return LOGO_BY_ID.get(id);
}

export function getLogoOrDefault(id?: string): HeraldryLogo {
  if (id !== undefined) {
    const found = LOGO_BY_ID.get(id);
    if (found !== undefined) {
      return found;
    }
  }
  const fallback = HERALDRY_LOGOS[0];
  if (fallback === undefined) {
    throw new Error('HERALDRY_LOGOS catalog is unexpectedly empty');
  }
  return fallback;
}

export function getLogosByCategory(category: HeraldryLogoCategory): readonly HeraldryLogo[] {
  return HERALDRY_LOGOS.filter((logo) => logo.category === category);
}

/**
 * Collision-avoiding Among-Us-style palette auto-assignment.
 *
 * 1. Scans `HERALDRY_PALETTES` in catalog order and returns the first `PaletteId`
 *    not present in `activePalettes`.
 * 2. When all 16 palettes are occupied (>16 active players on a shard):
 *    - If `seed` (e.g. player ID) is supplied, returns a deterministic hash-mapped palette.
 *    - Otherwise, picks the least-frequently-used palette in catalog order so repeated
 *      unseeded calls distribute evenly across all 16 palettes.
 */
export function assignDistinctPalette(
  activePalettes: Iterable<string>,
  seed?: string,
): PaletteId {
  const counts = new Map<PaletteId, number>();
  for (const palette of HERALDRY_PALETTES) {
    counts.set(palette.id, 0);
  }

  for (const rawId of activePalettes) {
    if (isValidPaletteId(rawId)) {
      counts.set(rawId, (counts.get(rawId) ?? 0) + 1);
    }
  }

  // First pass: pick the first completely unused palette.
  for (const palette of HERALDRY_PALETTES) {
    if ((counts.get(palette.id) ?? 0) === 0) {
      return palette.id;
    }
  }

  // Overflow (>16 active palettes): deterministic hash when seed is provided.
  if (typeof seed === 'string' && seed.length > 0) {
    const idx = fnv1a32(seed) % HERALDRY_PALETTES.length;
    const chosen = HERALDRY_PALETTES[idx];
    if (chosen !== undefined) {
      return chosen.id;
    }
  }

  // Unseeded overflow fallback: least-used palette in deterministic catalog order.
  let bestId: PaletteId = DEFAULT_PALETTE_ID;
  let bestCount = Number.POSITIVE_INFINITY;
  for (const palette of HERALDRY_PALETTES) {
    const count = counts.get(palette.id) ?? 0;
    if (count < bestCount) {
      bestCount = count;
      bestId = palette.id;
    }
  }
  return bestId;
}

/**
 * Builds a guaranteed-valid default `PlayerHeraldry` using collision-avoiding palette selection.
 */
export function createDefaultHeraldry(
  activePalettes: Iterable<string> = [],
  seed?: string,
  callsignTag?: string,
): PlayerHeraldry {
  const paletteId = assignDistinctPalette(activePalettes, seed);
  return {
    paletteId,
    logoId: DEFAULT_LOGO_ID,
    callsignTag: sanitizeCallsignTag(callsignTag ?? seed, DEFAULT_CALLSIGN_TAG),
  };
}

/**
 * Resolves effective colors for a `PlayerHeraldry`, merging valid custom hex overrides
 * on top of the selected base palette.
 */
export function resolveHeraldryColors(heraldry: PlayerHeraldry): ResolvedHeraldryColors {
  const base = getPaletteOrDefault(heraldry.paletteId);
  return {
    primaryHex: normalizeHexColor(heraldry.customPrimaryHex) ?? base.primaryHex,
    secondaryHex: normalizeHexColor(heraldry.customSecondaryHex) ?? base.secondaryHex,
    visorHex: normalizeHexColor(heraldry.customVisorHex) ?? base.visorHex,
    emissiveHex: base.emissiveHex,
  };
}

/**
 * Validates an untrusted `PlayerHeraldry` payload (e.g. from WebSocket `SET_HERALDRY`
 * or SQLite hydration) and returns both strict error diagnostics and a sanitized copy.
 */
export function validatePlayerHeraldry(
  input: unknown,
  fallbackPaletteId: PaletteId = DEFAULT_PALETTE_ID,
): HeraldryValidationResult {
  const errors: string[] = [];
  const safeFallbackPalette = isValidPaletteId(fallbackPaletteId)
    ? fallbackPaletteId
    : DEFAULT_PALETTE_ID;

  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return {
      valid: false,
      errors: ['heraldry payload must be a non-null object'],
      normalized: {
        paletteId: safeFallbackPalette,
        logoId: DEFAULT_LOGO_ID,
        callsignTag: DEFAULT_CALLSIGN_TAG,
      },
    };
  }

  const record = input as Record<string, unknown>;

  let paletteId: PaletteId = safeFallbackPalette;
  if (isValidPaletteId(record['paletteId'])) {
    paletteId = record['paletteId'];
  } else {
    errors.push(`invalid paletteId: ${String(record['paletteId'])}`);
  }

  let logoId = DEFAULT_LOGO_ID;
  if (isValidLogoId(record['logoId'])) {
    logoId = record['logoId'];
  } else {
    errors.push(`invalid logoId: ${String(record['logoId'])}`);
  }

  const rawCallsign = record['callsignTag'];
  let callsignTag: string;
  if (isValidCallsignTag(rawCallsign)) {
    callsignTag = rawCallsign;
  } else {
    errors.push(`invalid callsignTag: ${String(rawCallsign)}`);
    callsignTag = sanitizeCallsignTag(rawCallsign, DEFAULT_CALLSIGN_TAG);
  }

  const normalized: PlayerHeraldry = {
    paletteId,
    logoId,
    callsignTag,
  };

  const optionalHexFields = [
    ['customPrimaryHex', 'customPrimaryHex'],
    ['customSecondaryHex', 'customSecondaryHex'],
    ['customVisorHex', 'customVisorHex'],
  ] as const;

  for (const [field] of optionalHexFields) {
    const rawVal = record[field];
    if (rawVal !== undefined && rawVal !== null && rawVal !== '') {
      const hex = normalizeHexColor(rawVal);
      if (hex !== undefined) {
        normalized[field] = hex;
      } else {
        errors.push(`invalid ${field}: ${String(rawVal)}`);
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    normalized,
  };
}

/**
 * Convenience wrapper returning a guaranteed-valid `PlayerHeraldry` from untrusted input.
 */
export function sanitizePlayerHeraldry(
  input: unknown,
  fallbackPaletteId: PaletteId = DEFAULT_PALETTE_ID,
): PlayerHeraldry {
  return validatePlayerHeraldry(input, fallbackPaletteId).normalized;
}

/**
 * Converts a `#RRGGBB` hex color string into 0..255 integer RGB channels.
 * Throws if the hex string is malformed.
 */
export function hexToRgb255(hex: string): Rgb255 {
  if (!isValidHexColor(hex)) {
    throw new Error(`Invalid hex color: ${hex}`);
  }
  const value = Number.parseInt(hex.slice(1), 16);
  return {
    r: (value >> 16) & 0xff,
    g: (value >> 8) & 0xff,
    b: value & 0xff,
  };
}

/**
 * Converts a `#RRGGBB` hex color string into normalized `[0, 1]` RGB channels
 * suitable for Babylon.js `Color3(r, g, b)` without importing Babylon in the catalog.
 */
export function hexToRgb01(hex: string): Rgb01 {
  const { r, g, b } = hexToRgb255(hex);
  return {
    r: r / 255,
    g: g / 255,
    b: b / 255,
  };
}

/**
 * Deterministic cache identifier for sharing PBR materials and decal textures
 * across players with identical heraldry configurations.
 */
export function heraldryCacheId(heraldry: PlayerHeraldry): string {
  const colors = resolveHeraldryColors(heraldry);
  const logo = getLogoOrDefault(heraldry.logoId);
  return `${heraldry.paletteId}:${logo.id}:${colors.primaryHex}:${colors.secondaryHex}:${colors.visorHex}`;
}
