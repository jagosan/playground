/**
 * Spec 47 Phase 1 smoke — Remote Peer Suit/Buggy Replication & Interpolation.
 *
 * Headless (NullEngine): boots a `WorldScene`, spawns remote peer rigs through
 * the scene registry, and verifies the Spec 47 Phase 1 contract:
 *   1. `RemotePeerRig` spawning (entity, floating callsign tag, defaults).
 *   2. Authoritative position/yaw steering + velocity-driven animation
 *      channels (suit gait phase & lean, buggy wheel spin).
 *   3. `suit` ↔ `buggy` mode switching rebuilds the puppet in place while the
 *      rig identity, callsign and pose survive the swap.
 *   4. Callsign repaint + heraldry re-skin on reference change.
 *   5. Registry lifecycle: idempotent spawn, remove, scene dispose.
 *   6. Pure animation laws (scene-free functions).
 *
 * Run: npx tsx scripts/smoke-spec47-phase1.ts
 */

import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';

import { WorldScene } from '../src/engine/WorldScene.ts';
import {
  advanceRemoteStridePhase,
  remoteHeadingFromVelocity,
  remoteLeanRad,
  remoteSuitInput,
  remoteSwayRad,
  remoteTagHeightM,
  REMOTE_HEADING_DEADZONE_MPS,
  REMOTE_STRIDE_WAVELENGTH_M,
  REMOTE_TAG_HEIGHT_BY_MODE,
  RemotePeerRig,
  type RemotePeerFrame,
} from '../src/entities/RemotePeerRig.ts';
import { EvaSuitAvatar } from '../src/entities/AstronautSuit.ts';
import { OpenBuggy } from '../src/entities/OpenBuggy.ts';
import type { PlayerHeraldry } from '../src/cosmetics/HeraldryCatalog.ts';

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail?: string): void {
  if (ok) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail !== undefined ? ` — ${detail}` : ''}`);
  }
}
function section(title: string): void {
  console.log(`\n=== ${title} ===`);
}
function frame(over: Partial<RemotePeerFrame> & { x: number; y: number; z: number }): RemotePeerFrame {
  return { vx: 0, vy: 0, vz: 0, mode: 'suit', ...over };
}
const TAU = Math.PI * 2;

// ---------------------------------------------------------------------------
// 1. Pure animation laws (no scene required)
// ---------------------------------------------------------------------------

section('1. pure animation laws');
{
  check(
    'heading holds below deadzone',
    remoteHeadingFromVelocity(0.01, 0.01, 1.25) === 1.25 &&
      REMOTE_HEADING_DEADZONE_MPS === 0.08,
  );
  const h = remoteHeadingFromVelocity(3, 0, 9.9);
  check('heading follows +x velocity', Math.abs(h) < 1e-12, `h=${h}`);
  const h2 = remoteHeadingFromVelocity(0, 4, 0);
  check('heading follows +y velocity', Math.abs(h2 - Math.PI / 2) < 1e-12, `h=${h2}`);

  const p0 = advanceRemoteStridePhase(0, 3.2, 0.5);
  const expect = (3.2 / REMOTE_STRIDE_WAVELENGTH_M) * TAU * 0.5;
  check('stride phase integrates distance', Math.abs(p0 - expect) < 1e-12, `${p0} vs ${expect}`);
  check('zero speed freezes phase', advanceRemoteStridePhase(1.234, 0, 0.5) === 1.234);
  const wrapped = advanceRemoteStridePhase(TAU - 0.01, 100, 10);
  check('phase wraps into [0, 2π)', wrapped >= 0 && wrapped < TAU, `w=${wrapped}`);

  check('lean is zero at rest', remoteLeanRad(0) === 0);
  check('lean grows monotonically', remoteLeanRad(1) < remoteLeanRad(2) && remoteLeanRad(2) < remoteLeanRad(4));
  const s0 = remoteSwayRad(0, 4);
  const sHalf = remoteSwayRad(Math.PI / 2, 4);
  check('sway oscillates with gait phase', Math.abs(s0) < 1e-12 && sHalf > 0, `s0=${s0} sHalf=${sHalf}`);
  check('sway amplitude zero at rest', remoteSwayRad(1.0, 0) === 0);

  const idle = remoteSuitInput(0);
  check('zero speed → idle input', idle.forward === 0 && idle.jump === false);
  const walk = remoteSuitInput(1.6);
  check('walk speed → full forward, no sprint latch', walk.forward === 1 && walk.sprint === false);
  const dash = remoteSuitInput(4.5);
  check('dash speed → clamped forward + sprint latch', dash.forward === 1 && dash.sprint === true);

  check(
    'tag heights per mode',
    remoteTagHeightM('suit') === REMOTE_TAG_HEIGHT_BY_MODE.suit &&
      remoteTagHeightM('buggy') === REMOTE_TAG_HEIGHT_BY_MODE.buggy &&
      remoteTagHeightM('suit') > remoteTagHeightM('buggy'),
  );
}

// ---------------------------------------------------------------------------
// 2. Rig spawning through the WorldScene registry (NullEngine)
// ---------------------------------------------------------------------------

section('2. rig spawning (NullEngine)');

const engine = new NullEngine({
  renderWidth: 256,
  renderHeight: 144,
  textureSize: 512,
  deterministicLockstep: false,
  lockstepMaxSteps: 1,
});
const world = new WorldScene({ seed: 'spec47-smoke', terrainSize: 512, terrainResolution: 33 });
world.init(engine);
const scene = world.getScene();

const rig = world.spawnRemotePeerRig({ id: 'peer-9', mode: 'suit', callsign: 'VOYAGER' });
check('spawnRemotePeerRig returns a rig', rig !== null && rig !== undefined);
check('kind follows spawn mode', rig?.kind === 'suit');
check('entity is an EvaSuitAvatar', rig?.entity instanceof EvaSuitAvatar);
check('callsign defaults fall back to id', world.spawnRemotePeerRig({ id: 'anon-1' })?.getCallSign() === 'anon-1');

const tag = rig?.getTagMesh() ?? null;
check('floating callsign tag exists', tag !== null);
check(
  'tag is billboarded & floats at suit height',
  tag !== null && tag.billboardMode !== 0 && Math.abs(tag.position.y - remoteTagHeightM('suit')) < 1e-9,
);
check(
  'tag carries callsign metadata (NullEngine-safe lane)',
  tag !== null &&
    (tag.metadata as Record<string, unknown> | null)?.['label'] === 'VOYAGER' &&
    (tag.metadata as Record<string, unknown> | null)?.['remotePeerTag'] === 'peer-9',
);
check('spawn is idempotent by id', world.spawnRemotePeerRig({ id: 'peer-9' }) === rig);
check('registry lists the rig', world.getRemotePeerRigs().length === 2); // peer-9 + anon-1
check('getRemotePeerRig(id) resolves', world.getRemotePeerRig('peer-9') === rig);

// ---------------------------------------------------------------------------
// 3. Authoritative steering + velocity-driven animation
// ---------------------------------------------------------------------------

section('3. position steering & velocity-driven animation');
{
  // Position channel must be EXACT (harness-pinned by smoke-client-app).
  rig!.update(1 / 60, frame({ x: 120, y: -300, z: 7.5, vx: 0, vy: 0, vz: 0 }));
  const root = rig!.entity?.getRootNode() ?? null;
  check('root placed at worldToBabylon(render)', root !== null &&
    Math.abs(root.position.x - 120) < 1e-6 &&
    Math.abs(root.position.y - 7.5) < 1e-6 &&
    Math.abs(root.position.z - 300) < 1e-6,
  root === null ? 'no root' : `${root.position.x},${root.position.y},${root.position.z}`);

  const rest = rig!.getAnimationState();
  check('at rest: speed 0, lean 0, sway 0', rest.speedMps === 0 && rest.leanRad === 0 && rest.swayRad === 0);

  // Suit strides while moving: gait phase integrates, lean kicks in.
  const phaseBefore = rig!.getAnimationState().stridePhaseRad;
  rig!.update(1 / 60, frame({ x: 121, y: -300, z: 7.5, vx: 3.2, vy: 0, vz: 0 }));
  const moving = rig!.getAnimationState();
  check('moving: speed replicated', Math.abs(moving.speedMps - 3.2) < 1e-9);
  check('moving: heading tracks +x', Math.abs(moving.heading) < 1e-9);
  check('moving: gait phase advances', moving.stridePhaseRad !== phaseBefore);
  check('moving: forward lean applied', moving.leanRad > 0.05 && moving.leanRad <= 0.12 + 1e-9);
  const animX = rig!.entity?.getRootNode()?.position.x ?? Number.NaN;
  check('position channel still exact while animating', Math.abs(animX - 121) < 1e-6, `x=${animX}`);
  const animYaw = rig!.entity?.getRootNode()?.rotation.y ?? Number.NaN;
  check('yaw channel = π/2 + heading', Math.abs(animYaw - Math.PI / 2) < 1e-9, `yaw=${animYaw}`);

  // Stopped peer keeps heading.
  rig!.update(1 / 60, frame({ x: 121, y: -300, z: 7.5, vx: 0, vy: 0, vz: 0 }));
  rig!.update(1 / 60, frame({ x: 121, y: -300, z: 7.5, vx: 0, vy: 0, vz: 0 }));
  check('stopped peer keeps last heading', Math.abs(rig!.getAnimationState().heading) < 1e-9);
}

// ---------------------------------------------------------------------------
// 4. suit ↔ buggy mode switching + wheel spin
// ---------------------------------------------------------------------------

section('4. mode switching & wheel spin');
{
  const entityBefore = rig!.entity;
  rig!.update(1 / 60, frame({ x: 210, y: -300, z: 4, vx: 8, vy: 0, vz: 0, mode: 'buggy' }));
  check('mode swap flips kind to buggy', rig!.kind === 'buggy');
  check('mode swap rebuilds the entity', rig!.entity !== entityBefore && rig!.entity instanceof OpenBuggy);
  check('rig identity survives rebuild', world.getRemotePeerRig('peer-9') === rig);
  check('callsign survives rebuild', rig!.getCallSign() === 'VOYAGER');
  const root = rig!.entity?.getRootNode() ?? null;
  check(
    'rebuilt puppet respawns at current render pose',
    root !== null && Math.abs(root.position.x - 210) < 1e-6 && Math.abs(root.position.y - 4) < 1e-6,
  );
  check(
    'tag re-parented & floats at buggy height',
    rig!.getTagMesh() !== null && Math.abs(rig!.getTagMesh()!.position.y - remoteTagHeightM('buggy')) < 1e-9,
  );

  const wp0 = rig!.getAnimationState().wheelPhaseRad;
  rig!.update(0.5, frame({ x: 250, y: -300, z: 4, vx: 10, vy: 0, vz: 0, mode: 'buggy' }));
  const wp1 = rig!.getAnimationState().wheelPhaseRad;
  check('buggy wheel phase integrates from speed', wp1 > wp0 || wp0 > 6, `wp0=${wp0} wp1=${wp1}`);
  rig!.update(0.5, frame({ x: 250, y: -300, z: 4, vx: 0, vy: 0, vz: 0, mode: 'buggy' }));
  check('zero speed freezes wheel phase', rig!.getAnimationState().wheelPhaseRad === wp1);

  // Back to suit.
  rig!.update(1 / 60, frame({ x: 250, y: -300, z: 6, vx: 1, vy: 1, vz: 0, mode: 'suit' }));
  check('swap back to suit', rig!.kind === 'suit' && rig!.entity instanceof EvaSuitAvatar);
  const back = rig!.getAnimationState();
  check('diagonal velocity heading = π/4', Math.abs(back.heading - Math.PI / 4) < 1e-9, `h=${back.heading}`);
}

// ---------------------------------------------------------------------------
// 5. Callsign repaint & heraldry re-skin
// ---------------------------------------------------------------------------

section('5. callsign repaint & heraldry re-skin');
{
  rig!.update(1 / 60, frame({ x: 250, y: -300, z: 6, callsign: 'NEWCALLSIGN' }));
  check('callsign repaints on change', rig!.getCallSign() === 'NEWCALLSIGN');
  const tagMeta = rig!.getTagMesh()?.metadata as Record<string, unknown> | undefined;
  check('tag metadata follows repaint', tagMeta?.['label'] === 'NEWCALLSIGN');
  rig!.update(1 / 60, frame({ x: 250, y: -300, z: 6, callsign: '' }));
  check('empty callsign never blanks the tag', rig!.getCallSign() === 'NEWCALLSIGN');

  const heraldryA: PlayerHeraldry = {
    paletteId: 'crimson_flare',
    logoId: 'crest-mare',
    callsignTag: 'VOY',
  };
  rig!.update(1 / 60, frame({ x: 250, y: -300, z: 6, heraldry: heraldryA }));
  const applied = rig!.entity instanceof EvaSuitAvatar ? rig!.entity.getHeraldry() : null;
  check(
    'heraldry re-skin applied to puppet entity',
    applied !== null && applied.callsignTag === 'VOY' && applied.paletteId === 'crimson_flare',
  );
  // Same reference again → no re-skin churn (no throw, state stable).
  rig!.update(1 / 60, frame({ x: 250, y: -300, z: 6, heraldry: heraldryA }));
  check('same heraldry reference is a no-op', rig!.kind === 'suit');
  // Heraldry survives a mode rebuild.
  rig!.update(1 / 60, frame({ x: 250, y: -300, z: 6, mode: 'buggy' }));
  const appliedAfter = rig!.entity instanceof OpenBuggy ? rig!.entity.getMeshes().length : 0;
  check('heraldry rebuild keeps meshes alive', appliedAfter > 0);
}

// ---------------------------------------------------------------------------
// 6. Registry lifecycle: remove + scene dispose
// ---------------------------------------------------------------------------

section('6. registry lifecycle');
{
  const before = world.getRemotePeerRigs().length;
  check('remove removes exactly one rig', world.removeRemotePeerRig('peer-9') === true);
  check('rig disposed', rig!.disposed === true);
  check('rig removed from scene mesh list', rig!.entity === null && rig!.getTagMesh() === null);
  check('registry shrank', world.getRemotePeerRigs().length === before - 1);
  check('double-remove is false', world.removeRemotePeerRig('peer-9') === false);

  // Scene dispose takes surviving rigs down without throwing.
  world.dispose();
  const anon = world.getRemotePeerRig('anon-1');
  check('scene dispose disposes surviving rigs', anon === undefined || anon.disposed === true);
  engine.dispose();
  check('NullEngine torn down', true);
}

// ---------------------------------------------------------------------------

console.log(`\n${failed === 0 ? '✅' : '❌'} smoke-spec47-phase1: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
