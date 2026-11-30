/**
 * Mandalorian: Nevarro Frontier — Main Application Entry Point (Spec 41 Phase 1).
 *
 * Phase 1 provides the minimal bootstrap surface `main.ts` needs to stand up a
 * live browser client: it owns the Babylon `Scene`, builds the pure-procedural
 * `NevarroWorldScene` (terrain, town, atmosphere — all NullEngine-safe), and
 * drives the render loop. Phases 2–3 extend this class with the chase camera,
 * landmark discovery tracker, input arbiter, and mobile touch controls.
 *
 * Strict Invariants:
 * - The world construction path is 100% procedural (NullEngine-safe).
 * - TypeScript strict compliance (verbatimModuleSyntax, import type,
 *   noUncheckedIndexedAccess).
 */

import { Engine } from '@babylonjs/core/Engines/engine';
import { Scene } from '@babylonjs/core/scene';
import { NevarroWorldScene } from '../world/NevarroWorldScene.ts';

/**
 * Mandalorian application shell. Owns the Babylon scene and render loop.
 */
export class MandoApp {
  /** The Babylon engine driving this client. */
  public readonly engine: Engine;
  /** The active Babylon scene. */
  public readonly scene: Scene;
  /** The procedural Nevarro world (terrain + town + atmosphere). */
  public readonly world: NevarroWorldScene;

  /**
   * Create the application bound to a live engine and canvas.
   * @param engine WebGL2 engine created by main.ts against #renderCanvas.
   * @param _canvas The render canvas (reserved for Phase 2 input wiring).
   */
  constructor(engine: Engine, _canvas: HTMLCanvasElement) {
    this.engine = engine;
    this.scene = new Scene(engine);
    this.world = new NevarroWorldScene(this.scene);
  }

  /**
   * Start the render loop.
   */
  run(): void {
    this.engine.runRenderLoop(() => {
      this.scene.render();
    });
  }

  /**
   * Resize the engine backbuffer to its canvas (window-resize hook).
   */
  resize(): void {
    this.engine.resize();
  }
}
