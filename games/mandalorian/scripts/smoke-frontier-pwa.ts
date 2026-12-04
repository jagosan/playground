/**
 * Spec 44 Phase 3 smoke verification suite (TASK-PLAY-091c).
 *
 * Headless, NullEngine-safe verification of the Fullscreen PWA Manifest,
 * Service Worker (`fh-pwa-v1`), geometric Titanium icons, Vite `publicDir`
 * config, `index.html` links/meta, and `main.ts` Service Worker registration:
 *
 *   1. `public/manifest.webmanifest` schema & Spec 44 §2.5.1 contract:
 *      name="Frontier Bounty: Dustport", short_name="Dustport",
 *      id="frontier-dustport", start_url="./?pwa=1", scope="./",
 *      display="fullscreen", display_override=["fullscreen", "standalone"],
 *      orientation="landscape", theme_color="#0f172a",
 *      background_color="#000000", icons 192x192 & 512x512 (any maskable).
 *   2. `public/icons/*.png` binary PNG header validation (magic bytes, IHDR
 *      exact pixel dimensions 192x192, 512x512, 180x180, RGBA color type 6).
 *   3. `public/sw.js` syntax compilation + mock ServiceWorkerGlobalScope
 *      execution: install (pre-cache via Promise.allSettled + skipWaiting),
 *      activate (purge old `fh-pwa-*` caches + clients.claim), and fetch
 *      (network-first with cache fallback, bypassing non-GET / `/ws` / `/api`).
 *   4. `vite.config.ts`, `src/client/index.html`, `src/client/main.ts`
 *      wiring + `dist/` output verification.
 *   5. IP hygiene check across all Phase 3 PWA files.
 *
 * Run: npx tsx scripts/smoke-frontier-pwa.ts   (exit 0 == all green)
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let failures = 0;
let checks = 0;

function check(cond: boolean, msg: string): void {
  checks += 1;
  if (!cond) {
    failures += 1;
    console.error(`FAIL: ${msg}`);
  }
}

function readText(rel: string): string {
  return readFileSync(path.join(PACKAGE_ROOT, rel), 'utf8');
}

// ===========================================================================
// A. manifest.webmanifest schema & contract (Spec 44 §2.5.1)
// ===========================================================================
interface ManifestIcon {
  src: string;
  sizes: string;
  type: string;
  purpose?: string;
}

interface WebManifest {
  name: string;
  short_name: string;
  description?: string;
  id: string;
  start_url: string;
  scope: string;
  display: string;
  display_override: string[];
  orientation: string;
  theme_color: string;
  background_color: string;
  icons: ManifestIcon[];
}

{
  const mfPath = path.join(PACKAGE_ROOT, 'public/manifest.webmanifest');
  check(existsSync(mfPath), 'A1 public/manifest.webmanifest exists');
  const raw = readText('public/manifest.webmanifest');
  let mf: WebManifest | null = null;
  try {
    mf = JSON.parse(raw) as WebManifest;
    check(true, 'A2 manifest.webmanifest parses as strict JSON');
  } catch (err) {
    check(false, `A2 manifest.webmanifest parses as strict JSON (${String(err)})`);
  }

  if (mf !== null) {
    check(mf.name === 'Frontier Bounty: Dustport', 'A3 name is "Frontier Bounty: Dustport"');
    check(mf.short_name === 'Dustport', 'A4 short_name is "Dustport"');
    check(mf.id === 'frontier-dustport', 'A5 id is "frontier-dustport"');
    check(mf.start_url === './?pwa=1', 'A6 start_url is "./?pwa=1"');
    check(mf.scope === './', 'A7 scope is "./"');
    check(mf.display === 'fullscreen', 'A8 display is "fullscreen"');
    check(
      Array.isArray(mf.display_override) &&
        mf.display_override.join(',') === 'fullscreen,standalone',
      'A9 display_override is ["fullscreen", "standalone"]',
    );
    check(mf.orientation === 'landscape', 'A10 orientation is "landscape"');
    check(mf.theme_color === '#0f172a', 'A11 theme_color is "#0f172a"');
    check(mf.background_color === '#000000', 'A12 background_color is "#000000"');
    check(Array.isArray(mf.icons) && mf.icons.length === 2, 'A13 2 icons declared');

    const icon192 = mf.icons.find((i) => i.sizes === '192x192');
    const icon512 = mf.icons.find((i) => i.sizes === '512x512');
    check(
      icon192 !== undefined &&
        icon192.src === './icons/icon-192.png' &&
        icon192.type === 'image/png',
      'A14 192x192 icon points to ./icons/icon-192.png (image/png)',
    );
    check(
      icon512 !== undefined &&
        icon512.src === './icons/icon-512.png' &&
        icon512.type === 'image/png' &&
        (icon512.purpose ?? '').includes('maskable'),
      'A15 512x512 icon points to ./icons/icon-512.png with maskable purpose',
    );
  }
}

// ===========================================================================
// B. PNG Icon Binary Header & Dimension Verification (Spec 44 §2.5.2)
// ===========================================================================
{
  const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const expectedIcons: Array<{ rel: string; width: number; height: number }> = [
    { rel: 'public/icons/icon-192.png', width: 192, height: 192 },
    { rel: 'public/icons/icon-512.png', width: 512, height: 512 },
    { rel: 'public/icons/apple-touch-icon.png', width: 180, height: 180 },
  ];

  for (const spec of expectedIcons) {
    const abs = path.join(PACKAGE_ROOT, spec.rel);
    const exists = existsSync(abs);
    check(exists, `B-${spec.rel} exists on disk`);
    if (exists) {
      const buf = readFileSync(abs);
      check(
        buf.length > 1024 && buf.subarray(0, 8).equals(PNG_MAGIC),
        `B-${spec.rel} has valid PNG magic header and non-trivial payload (${buf.length} B)`,
      );
      const ihdrTag = buf.subarray(12, 16).toString('ascii');
      const w = buf.readUInt32BE(16);
      const h = buf.readUInt32BE(20);
      const bitDepth = buf.readUInt8(24);
      const colorType = buf.readUInt8(25);
      check(
        ihdrTag === 'IHDR' && w === spec.width && h === spec.height && bitDepth === 8 && colorType === 6,
        `B-${spec.rel} IHDR is ${w}x${h} 8-bit RGBA (expected ${spec.width}x${spec.height})`,
      );
    }
  }
}

// ===========================================================================
// C. Service Worker (`public/sw.js`) Syntax & Lifecycle Simulation (Spec 44 §2.5.3)
// ===========================================================================
await (async () => {
  const swPath = path.join(PACKAGE_ROOT, 'public/sw.js');
  check(existsSync(swPath), 'C1 public/sw.js exists');
  const swSrc = readText('public/sw.js');

  let script: vm.Script | null = null;
  try {
    script = new vm.Script(swSrc, { filename: 'sw.js' });
    check(true, 'C2 public/sw.js compiles as valid JS');
  } catch (err) {
    check(false, `C2 public/sw.js compiles as valid JS (${String(err)})`);
  }

  check(swSrc.includes("const CACHE_NAME = 'fh-pwa-v1'"), 'C3 cache name is fh-pwa-v1');
  check(swSrc.includes('Promise.allSettled'), 'C4 install uses Promise.allSettled');
  check(swSrc.includes('skipWaiting()'), 'C5 install calls skipWaiting()');
  check(swSrc.includes('clients.claim()'), 'C6 activate calls clients.claim()');

  if (script !== null) {
    const listeners = new Map<string, (ev: unknown) => void>();
    const addedUrls: string[] = [];
    const putUrls: string[] = [];
    const deletedCaches: string[] = [];
    let skipWaitingCalled = false;
    let claimCalled = false;

    const mockCache = {
      add: async (url: string): Promise<void> => {
        addedUrls.push(url);
      },
      put: async (req: { url: string }, _res: unknown): Promise<void> => {
        putUrls.push(req.url);
      },
    };

    const mockCaches = {
      open: async (_name: string) => mockCache,
      keys: async () => ['fh-pwa-v0', 'fh-pwa-old', 'fh-pwa-v1', 'other-cache'],
      delete: async (k: string) => {
        deletedCaches.push(k);
        return true;
      },
      match: async (req: { url?: string } | string) => {
        const u = typeof req === 'string' ? req : (req.url ?? '');
        if (u.includes('cached-asset') || u === './index.html') {
          return { ok: true, status: 200, source: 'cache', clone: () => ({}) };
        }
        return undefined;
      },
    };

    let networkOnline = true;
    const sandbox = {
      self: {
        location: { origin: 'https://chunkito.tailnet.ts.net:5175' },
        addEventListener: (type: string, fn: (ev: unknown) => void) => {
          listeners.set(type, fn);
        },
        skipWaiting: async () => {
          skipWaitingCalled = true;
        },
        clients: {
          claim: async () => {
            claimCalled = true;
          },
        },
      },
      caches: mockCaches,
      URL,
      Promise,
      console,
      Response: {
        error: () => ({ ok: false, status: 0, source: 'error' }),
      },
      fetch: async (req: { url: string }) => {
        if (!networkOnline) {
          throw new Error('offline');
        }
        return {
          ok: true,
          status: 200,
          source: 'network',
          url: req.url,
          clone: () => ({ ok: true, status: 200 }),
        };
      },
    };

    script.runInNewContext(sandbox);

    check(
      listeners.has('install') && listeners.has('activate') && listeners.has('fetch'),
      'C7 sw.js registers install, activate, and fetch listeners',
    );

    // 1. Test install lifecycle
    let installPromise: Promise<unknown> = Promise.resolve();
    listeners.get('install')?.({
      waitUntil: (p: Promise<unknown>) => {
        installPromise = p;
      },
    });
    await installPromise;
    check(
      addedUrls.includes('./') &&
        addedUrls.includes('./index.html') &&
        addedUrls.includes('./manifest.webmanifest') &&
        addedUrls.includes('./icons/icon-192.png') &&
        addedUrls.includes('./icons/icon-512.png') &&
        addedUrls.includes('./icons/apple-touch-icon.png'),
      'C8 install pre-caches shell HTML, manifest, and all 3 icons',
    );
    check(skipWaitingCalled, 'C9 install awaited skipWaiting()');

    // 2. Test activate lifecycle
    let activatePromise: Promise<unknown> = Promise.resolve();
    listeners.get('activate')?.({
      waitUntil: (p: Promise<unknown>) => {
        activatePromise = p;
      },
    });
    await activatePromise;
    check(
      deletedCaches.sort().join(',') === 'fh-pwa-old,fh-pwa-v0',
      `C10 activate purges stale fh-pwa-* caches while preserving fh-pwa-v1 and unrelated caches (deleted: ${deletedCaches.join(',')})`,
    );
    check(claimCalled, 'C11 activate called clients.claim()');

    // 3. Test fetch lifecycle (network-first + cache fallback + bypasses)
    const dispatchFetch = async (req: {
      method: string;
      url: string;
      mode?: string;
    }): Promise<{ intercepted: boolean; response?: { source?: string } }> => {
      let respPromise: Promise<{ source?: string }> | null = null;
      listeners.get('fetch')?.({
        request: req,
        respondWith: (p: Promise<{ source?: string }>) => {
          respPromise = p;
        },
      });
      if (respPromise === null) {
        return { intercepted: false };
      }
      const response = await (respPromise as Promise<{ source?: string }>);
      return { intercepted: true, response };
    };

    const postRes = await dispatchFetch({
      method: 'POST',
      url: 'https://chunkito.tailnet.ts.net:5175/telemetry',
    });
    check(postRes.intercepted === false, 'C12 non-GET requests are bypassed');

    const wsRes = await dispatchFetch({
      method: 'GET',
      url: 'https://chunkito.tailnet.ts.net:5175/ws',
    });
    check(wsRes.intercepted === false, 'C13 /ws requests are bypassed');

    const crossRes = await dispatchFetch({
      method: 'GET',
      url: 'https://example.com/other.js',
    });
    check(crossRes.intercepted === false, 'C14 cross-origin GET requests are bypassed');

    const onlineRes = await dispatchFetch({
      method: 'GET',
      url: 'https://chunkito.tailnet.ts.net:5175/assets/app.js',
    });
    check(
      onlineRes.intercepted === true &&
        onlineRes.response?.source === 'network' &&
        putUrls.includes('https://chunkito.tailnet.ts.net:5175/assets/app.js'),
      'C15 online same-origin GET resolves from network and updates cache',
    );

    networkOnline = false;
    const offlineCached = await dispatchFetch({
      method: 'GET',
      url: 'https://chunkito.tailnet.ts.net:5175/assets/cached-asset.js',
    });
    check(
      offlineCached.intercepted === true && offlineCached.response?.source === 'cache',
      'C16 offline same-origin GET falls back to cached response',
    );

    const offlineNav = await dispatchFetch({
      method: 'GET',
      url: 'https://chunkito.tailnet.ts.net:5175/?pwa=1',
      mode: 'navigate',
    });
    check(
      offlineNav.intercepted === true && offlineNav.response?.source === 'cache',
      'C17 offline navigate request falls back to cached ./index.html shell',
    );
  }
})();

// ===========================================================================
// D. vite.config.ts, index.html & main.ts PWA Wiring (Spec 44 §2.5.4)
// ===========================================================================
{
  const viteSrc = readText('vite.config.ts');
  check(
    viteSrc.includes("publicDir: resolve(PACKAGE_ROOT, 'public')"),
    "D1 vite.config.ts configures publicDir: resolve(PACKAGE_ROOT, 'public')",
  );

  const htmlSrc = readText('src/client/index.html');
  check(
    /<link\s+rel="manifest"\s+href="\.\/manifest\.webmanifest"\s*\/?>/.test(htmlSrc),
    'D2 index.html links ./manifest.webmanifest',
  );
  check(
    /<link\s+rel="apple-touch-icon"\s+href="\.\/icons\/apple-touch-icon\.png"\s*\/?>/.test(htmlSrc),
    'D3 index.html links ./icons/apple-touch-icon.png',
  );
  check(
    /<meta\s+name="theme-color"\s+content="#0f172a"\s*\/?>/.test(htmlSrc),
    'D4 index.html declares theme-color #0f172a',
  );

  const mainSrc = readText('src/client/main.ts');
  check(
    mainSrc.includes('function registerServiceWorker()') &&
      mainSrc.includes("register('./sw.js')") &&
      mainSrc.includes('registerServiceWorker();'),
    "D5 main.ts defines and invokes registerServiceWorker() for './sw.js'",
  );

  // Verify production dist/ output if present on disk
  const distDir = path.join(PACKAGE_ROOT, 'dist');
  if (existsSync(distDir)) {
    check(
      existsSync(path.join(distDir, 'manifest.webmanifest')) &&
        existsSync(path.join(distDir, 'sw.js')) &&
        existsSync(path.join(distDir, 'icons/icon-192.png')) &&
        existsSync(path.join(distDir, 'icons/icon-512.png')) &&
        existsSync(path.join(distDir, 'icons/apple-touch-icon.png')),
      'D6 dist/ contains manifest.webmanifest, sw.js, and all 3 PNG icons',
    );
  }
}

// ===========================================================================
// E. IP Hygiene Gate (Spec 43 & Spec 44 §1)
// ===========================================================================
{
  const forbidden = /\b(mandalorian|din\s+djarin|beskar|nevarro|grogu|star\s+wars|lucasfilm)\b/i;
  for (const rel of [
    'public/manifest.webmanifest',
    'public/sw.js',
    'src/client/index.html',
    'src/client/main.ts',
    'vite.config.ts',
  ]) {
    const text = readText(rel);
    check(!forbidden.test(text), `E-${rel} is 100% IP-clean (Frontier Hunter / Dustport naming)`);
  }
}

if (failures > 0) {
  console.error(`\nFAIL: ${failures}/${checks} checks failed in smoke-frontier-pwa.ts`);
  process.exit(1);
}
console.log(`\nPASS: ${checks}/${checks} checks passed in smoke-frontier-pwa.ts`);
