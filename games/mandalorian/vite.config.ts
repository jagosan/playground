/**
 * Frontier Bounty: Dustport — Vite configuration (Spec 41 §3 Phase 1).
 *
 * The browser client lives under `src/client`. `root` is pinned to `src/client`
 * so the entry HTML lands at `dist/index.html` and a static host serves it as the
 * site root. The HUD stylesheet outside the root (`../ui/hunter-hud.css`) and the
 * shared lunar-frontier sources are whitelisted through `server.fs.allow`.
 *
 * Unlike the Spec 40 smoke-only stub, this is a real production client bundle:
 * Babylon/three are bundled (no `external` escape hatch), so `dist/` is fully
 * self-contained and CDN-droppable.
 */
import { defineConfig } from 'vite';
import { resolve } from 'node:path';

const PACKAGE_ROOT = import.meta.dirname;
const CLIENT_ROOT = resolve(PACKAGE_ROOT, 'src/client');

export default defineConfig({
  // Relative asset URLs → the build is host-path agnostic (Cloudflare Pages,
  // Nginx sub-folder, GitHub Pages project pages).
  base: './',
  root: CLIENT_ROOT,
  // Spec 44 §2.5.4: `public/` holds manifest.webmanifest, sw.js + PWA icons;
  // Vite serves it at `/` in dev and copies it verbatim into `dist/`.
  publicDir: resolve(PACKAGE_ROOT, 'public'),
  server: {
    host: '0.0.0.0',
    port: 5175,
    allowedHosts: ['.ts.net'],
    open: false,
    fs: {
      allow: [
        PACKAGE_ROOT,
        resolve(PACKAGE_ROOT, '../lunar-frontier'),
      ],
    },
  },
  preview: {
    host: '0.0.0.0',
    port: 5175,
  },
  resolve: {
    alias: {
      '@lunar': resolve(PACKAGE_ROOT, '../lunar-frontier/src'),
    },
  },
  optimizeDeps: {
    exclude: ['@lunar'],
  },
  build: {
    target: 'es2022',
    outDir: resolve(PACKAGE_ROOT, 'dist'),
    emptyOutDir: true,
    // Babylon is one large dependency; keep chunking predictable rather than
    // failing the build on the default 500 kB warning threshold.
    chunkSizeWarningLimit: 4096,
    sourcemap: false,
  },
});
