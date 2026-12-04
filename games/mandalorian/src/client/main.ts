/**
 * Frontier Bounty: Dustport — browser entry point (Spec 41 §3 Phase 1).
 *
 * Instantiates the Babylon.js WebGL2 `Engine` against `#renderCanvas`
 * (antialias + adaptToDeviceRatio), wires a clean window-resize handler, bootstraps
 * `HunterApp`, starts the render loop, and exposes `window.__hunterApp` for
 * diagnostics/inspection.
 *
 * Run (dev):  npx vite --host 0.0.0.0 --port 5175   →  /src/client/index.html
 * Build:      npx vite build
 */

import '../ui/hunter-hud.css';
import { Engine } from '@babylonjs/core/Engines/engine';
import { HunterApp } from './HunterApp.ts';

/** Global diagnostics handle (also consumed by the headless smoke suite). */
interface HunterGlobal {
  __hunterApp?: HunterApp;
}

function failToPage(message: string): void {
  const hud = document.getElementById('hunter-hud');
  if (hud !== null) {
    hud.innerHTML = `<div class="hunter-panel" style="color:#ef4444">Boot error: ${message}</div>`;
  }
}

function boot(): HunterApp | null {
  const canvas = document.getElementById('renderCanvas') as HTMLCanvasElement | null;
  if (canvas === null) {
    failToPage('index.html is missing its <canvas id="renderCanvas">');
    return null;
  }

  // WebGL2 engine: antialias on, adapt to device pixel ratio for crisp HiDPI.
  const engine = new Engine(canvas, true, undefined, true);

  const app = new HunterApp(engine, canvas);
  app.run();

  // Spec 44 §2.3.1: on touch devices cap the render resolution at 1.5x DPR
  // (3x phones otherwise raster ~10 MP/frame and thermal throttle). The
  // window-resize handler below re-applies it via `app.resize()`.
  app.applyDprClamp();

  (globalThis as HunterGlobal).__hunterApp = app;

  // Clean window-resize handling → keep the backbuffer in lock-step with the
  // viewport so HiDPI canvases never blur or letterbox.
  globalThis.addEventListener?.('resize', () => {
    app.resize();
  });

  document.dispatchEvent(new CustomEvent('frontier:ready', { detail: { app } }));
  return app;
}

try {
  boot();
} catch (err) {
  failToPage((err as Error)?.message ?? String(err));
}

/**
 * Spec 44 §2.5.4: PWA Service Worker registration (`./sw.js`).
 *
 * Guarded so headless Node / NullEngine smoke environments without a real
 * `navigator` (or browsers with Service Workers disabled) no-op silently.
 * Fire-and-forget so a failed SW never blocks the game boot.
 */
export function registerServiceWorker(): void {
  const nav = (globalThis as { navigator?: Navigator }).navigator;
  if (nav == null || !('serviceWorker' in nav) || nav.serviceWorker == null) {
    return;
  }
  const register = (): void => {
    nav.serviceWorker
      .register('./sw.js')
      .then(() => {
        // eslint-disable-next-line no-console
        console.log('[pwa] Service Worker registered');
      })
      .catch((err: unknown) => {
        // eslint-disable-next-line no-console
        console.warn('[pwa] Service Worker registration failed:', err);
      });
  };
  if (typeof document !== 'undefined' && document.readyState === 'complete') {
    register();
  } else if (typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('load', register, { once: true });
  } else {
    register();
  }
}

registerServiceWorker();

