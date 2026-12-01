/**
 * FrontierTheme — Generic Lunar/Desert Frontier skin config & local override loader
 * (Spec 43 §2.2 / TASK-PLAY-090a).
 *
 * Upstream ships ONLY generic, IP-free "Frontier Bounty: Dustport" strings and a
 * silver/ochre palette via `DEFAULT_FRONTIER_THEME`. An optional local override
 * (`local-theme.override.json` in the package root, git-ignored) can swap display
 * strings and accent colors at load time without ever touching git.
 *
 * NullEngine-safe: this module is pure procedural TypeScript — no DOM, canvas,
 * filesystem, or Babylon.js imports. Callers hand the override JSON payload
 * (object or raw string) to `loadFrontierTheme()`; this module never fetches or
 * reads disk itself, so it runs identically headless and in the browser.
 */

// ─── Section interfaces ──────────────────────────────────────────────────────

export interface FrontierAvatarTheme {
  /** Head gear name (generic: "Titanium Helmet"). */
  helmet: string;
  /** Faceplate name (generic: "Visor Plate"). */
  visorPlate: string;
  /** Flight pack name (generic: "Twin-Nozzle Rocket Pack"). */
  rocketPack: string;
  /** Guided projectile name (generic: "Micro-Missile Salvo"). */
  microMissiles: string;
  /** Personal ship name (generic: "Orbital Dropship"). */
  dropship: string;
}

export interface FrontierTownTheme {
  /** Settlement name (generic: "Dustport"). */
  townName: string;
  /** Drinking/quest hall (generic: "Frontier Saloon"). */
  saloon: string;
  /** Bounty board hall (generic: "Bounty Syndicate Hall"). */
  syndicateHall: string;
  /** Armor smithy (generic: "Alloy Foundry"). */
  foundry: string;
}

export interface FrontierEnemyTheme {
  /** Basic infantry (generic: "Outpost Troopers"). */
  troopers: string;
  /** Elite infantry (generic: "Syndicate Enforcers"). */
  enforcers: string;
  /** Heavy weapons (generic: "Heavy Gunners"). */
  heavyGunners: string;
  /** Officer-type boss (generic: "Commander"). */
  commander: string;
}

export interface FrontierItemsTheme {
  /** Healing consumable (generic: "Med-Gel Stim"). */
  medGelStim: string;
}

export interface FrontierPaletteTheme {
  /** Primary UI/UI-accent hex (ochre). */
  accentPrimary: string;
  /** Secondary UI accent hex (silver). */
  accentSecondary: string;
  /** Avatar/hull tint hex (brushed alloy silver). */
  hullTint: string;
  /** Visor glow hex (amber). */
  visorGlow: string;
}

// ─── Root config ─────────────────────────────────────────────────────────────

export interface FrontierThemeConfig {
  gameTitle: string;
  avatar: FrontierAvatarTheme;
  town: FrontierTownTheme;
  enemies: FrontierEnemyTheme;
  items: FrontierItemsTheme;
  palette: FrontierPaletteTheme;
}

/** Partial override shape accepted by `loadFrontierTheme()`. */
export interface FrontierThemeOverride {
  gameTitle?: string;
  avatar?: Partial<FrontierAvatarTheme>;
  town?: Partial<FrontierTownTheme>;
  enemies?: Partial<FrontierEnemyTheme>;
  items?: Partial<FrontierItemsTheme>;
  palette?: Partial<FrontierPaletteTheme>;
}

// ─── Default upstream theme (Spec 43 §2.1 generic nomenclature) ─────────────

export const DEFAULT_FRONTIER_THEME: FrontierThemeConfig = {
  gameTitle: 'Frontier Bounty: Dustport',
  avatar: {
    helmet: 'Titanium Helmet',
    visorPlate: 'Visor Plate',
    rocketPack: 'Twin-Nozzle Rocket Pack',
    microMissiles: 'Micro-Missile Salvo',
    dropship: 'Orbital Dropship',
  },
  town: {
    townName: 'Dustport',
    saloon: 'Frontier Saloon',
    syndicateHall: 'Bounty Syndicate Hall',
    foundry: 'Alloy Foundry',
  },
  enemies: {
    troopers: 'Outpost Troopers',
    enforcers: 'Syndicate Enforcers',
    heavyGunners: 'Heavy Gunners',
    commander: 'Commander',
  },
  items: {
    medGelStim: 'Med-Gel Stim',
  },
  palette: {
    accentPrimary: '#d9a441',
    accentSecondary: '#c0c7c8',
    hullTint: '#8a9090',
    visorGlow: '#ff9e3d',
  },
};

// ─── Loader / merge ──────────────────────────────────────────────────────────

type StringRecord = Record<string, string>;

/**
 * Merge a candidate override object over a base string section.
 * Only known, non-empty string values override; anything else is ignored.
 */
function mergeStringSection<T>(base: T, candidate: unknown): T {
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    return base;
  }
  const baseRecord = base as StringRecord;
  const out: StringRecord = { ...baseRecord };
  const src = candidate as StringRecord;
  for (const key of Object.keys(baseRecord)) {
    const value = src[key];
    if (typeof value === 'string' && value.length > 0) {
      out[key] = value;
    }
  }
  return out as unknown as T;
}

/** Coerce an unknown payload (JSON string or object) into an override record, or null. */
function coerceOverridePayload(source: unknown): FrontierThemeOverride | null {
  if (source === undefined || source === null) {
    return null;
  }
  if (typeof source === 'string') {
    if (source.trim().length === 0) {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(source);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as FrontierThemeOverride;
      }
      return null;
    } catch {
      return null; // Malformed override JSON: fall back to the default theme.
    }
  }
  if (typeof source === 'object' && !Array.isArray(source)) {
    return source as FrontierThemeOverride;
  }
  return null;
}

/** Deep-merge a typed override over the default theme. Unknown keys are dropped. */
function mergeTheme(override: FrontierThemeOverride): FrontierThemeConfig {
  return {
    gameTitle:
      typeof override.gameTitle === 'string' && override.gameTitle.length > 0
        ? override.gameTitle
        : DEFAULT_FRONTIER_THEME.gameTitle,
    avatar: mergeStringSection(DEFAULT_FRONTIER_THEME.avatar, override.avatar),
    town: mergeStringSection(DEFAULT_FRONTIER_THEME.town, override.town),
    enemies: mergeStringSection(DEFAULT_FRONTIER_THEME.enemies, override.enemies),
    items: mergeStringSection(DEFAULT_FRONTIER_THEME.items, override.items),
    palette: mergeStringSection(DEFAULT_FRONTIER_THEME.palette, override.palette),
  };
}

/**
 * Load the active frontier theme.
 *
 * @param source Optional override: a parsed JSON object (e.g. the contents of
 *   `local-theme.override.json` in the package root) or a raw JSON string. When
 *   omitted, null, malformed, or of the wrong shape, returns the default theme.
 * @returns A fully-populated {@link FrontierThemeConfig}; never mutates
 *   {@link DEFAULT_FRONTIER_THEME}.
 */
export function loadFrontierTheme(source?: unknown): FrontierThemeConfig {
  const override = coerceOverridePayload(source);
  if (override === null) {
    return DEFAULT_FRONTIER_THEME;
  }
  return mergeTheme(override);
}
