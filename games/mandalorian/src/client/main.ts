/**
 * Mandalorian: Nevarro Frontier — browser entry point (Spec 41 §3 Phase 1).
 *
 * Instantiates the Babylon.js WebGL2 `Engine` against `#renderCanvas`
 * (antialias + adaptToDeviceRatio), wires a clean window-resize handler, bootstraps
 * `MandoApp`, starts the render loop, and exposes `window.__mandoApp` for
 * diagnostics/inspection.
 *
 * Run (dev):  npx vite --root games/mandalorian   →  /src/client/index.html
 * Build:      npx vite build --root games/mandalorian
 */

import '../ui/mando-hud.css';
import { Engine } from '@babylonjs/core/Engines/engine';
import { MandoApp } from './MandoApp.ts';

/** Global diagnostics handle (also consumed by the headless smoke suite). */
interface MandoGlobal {
  __mandoApp?: MandoApp;
}

function failToPage(message: string): void {
  const hud = document.getElementById('mando-hud');
  if (hud !== null) {
    hud.innerHTML = `<div class="mando-panel" style="color:#ef4444">Boot error: ${message}</div>`;
  }
}

function boot(): MandoApp | null {
  const canvas = document.getElementById('renderCanvas') as HTMLCanvasElement | null;
  if (canvas === null) {
    failToPage('index.html is missing its <canvas id="renderCanvas">');
    return null;
  }

  // WebGL2 engine: antialias on, adapt to device pixel ratio for crisp HiDPI.
  const engine = new Engine(canvas, true, undefined, true);

  const app = new MandoApp(engine, canvas);
  app.run();

  (globalThis as MandoGlobal).__mandoApp = app;

  // Clean window-resize handling → keep the backbuffer in lock-step with the
  // viewport so HiDPI canvases never blur or letterbox.
  globalThis.addEventListener?.('resize', () => {
    app.resize();
  });

  document.dispatchEvent(new CustomEvent('mandalorian:ready', { detail: { app } }));
  return app;
}

try {
  boot();
} catch (err) {
  failToPage((err as Error)?.message ?? String(err));
}
