# Structural Symbol Map (Playground)

## Architecture & Subsystems
- `docs/architecture/01-playground-lobby.md`: 3D lobby architecture, Three.js engine ADR, equipment contracts.
- `docs/architecture/02-moon-buggy.md`: Lunar rover raycast suspension, 1/6th gravity, procedural terrain.
- `docs/architecture/03-moonbuggy2.md`: High-fidelity Apollo LRV simulation, Pacejka slip, PBR regolith, Win Max 2 gamepad.
- `docs/architecture/08-artemis-ltv-and-robotic-arm.md`: Next-gen Artemis LTV skin, airless lattice wheels, directed robotic arm retrieval rig.
- `docs/architecture/09-3d-assembly-and-kinematics-fix.md`: Artemis LTV 3D assembly and kinematics rectification, wheel X-axle alignment, 4-DOF joint hierarchy.
- `docs/architecture/10-road-network-and-dynamics-overhaul.md`: Graded dirt road network with banked curves, chase camera perspective fix, volumetric shadow and contact shading, and boosted powertrain dynamics.
- `docs/architecture/11-npc-competitors-and-collision-physics.md`: NPC rover competitors, autonomous harvesting state machine, dedicated science stations, rover-to-rover collision impulses, hull damage models, and timed wave system.
- `docs/architecture/12-lunar-frontier-economy-and-multiplayer.md`: Babylon.js 3D engine, Fastify WebSocket authoritative server, SQLite persistent moon economy, rail lines, mine tunnels, EVA suit and buggy.
- `docs/architecture/13-lunar-frontier-interactive-client-and-market.md`: Interactive Babylon.js web client, WebSocket replication, life-support HUD, dynamic market economy and commodity trading.
- `docs/architecture/14-lunar-frontier-ux-infrastructure-and-visual-overhaul.md`: Controls inversion fix, micro-relief normal tiling, 3D waypoint compass, infrastructure mounting (bases, tunnels, rails), tutorial onboarding, and articulated walking.
- `docs/architecture/15-lunar-buggy-overhaul.md`: Lunar rover visual overhaul, cohesive chassis assembly, straight-line stability, progressive acceleration/braking & keyboard/gamepad controller calibration.
- `docs/architecture/16-lunar-rover-experience-overhaul.md`: Dramatic lunar rover experience, cockpit beacon fix, damped chassis kinematics, terrain smoothing, shadow frustum, mineral nav arrow & agile powertrain tuning.
- `docs/architecture/17-lunar-buggy-simulation-track-and-control-refinement.md`: Terrestrial proving grounds racetrack, speed-sensitive steering, ABS trigger braking, elevated velocity-vector chase camera & realistic buggy visual overhaul.
- `docs/architecture/18-new-player-ux-and-quest-framework.md`: New player onboarding, narrative quest engine, 3D hint arrow spatial guidance, buggy dash telemetry & 4-tier lunar industrial loop.
- `docs/architecture/19-lunar-frontier-gamepad-controls-and-mining-ux.md`: Gamepad controls overhaul, Linux trigger mapping, brake-to-reverse, right-stick look pitch, offline mining fallback, 3D mining laser & tiered cargo capacity.
- `docs/architecture/20-lunar-frontier-hill-hold-drift-fix-and-stick-layout.md`: Buggy hill-hold zero-drift braking, coast regen torque, slope gravity cancellation, decoupled dual-stick layout (drive-right / look-left).
- `docs/architecture/21-lunar-frontier-world-building-and-navigation.md`: Surface detritus & salvage, balanced lighting & chassis floodlights, automated freight train, tunnel portals & locked vaults, holographic topo map, and gamepad activation.
- `docs/architecture/22-playground-lunar-frontier-lobby-integration.md`: 3D launch complex equipment, full-viewport bridge overlay, dual-engine isolation, shard telemetry, and URL deep-linking.
- `docs/architecture/23-lunar-frontier-surface-rendering-and-lighting.md`: Surface rendering overhaul, multi-scale regolith detail, stadium headlights, volumetric beam cones & visor exposure compensation.
- `docs/architecture/24-lunar-frontier-transport-flight-and-landing-experience.md`: Transport flight, orbital descent, retro touchdown, cabin depressurization, ramp walkout & intro test/replay suite.
- `docs/architecture/25-lunar-frontier-misc-general-cleanup.md`: Extended horizon terrain skirt, rail ballast grounding, powertrain hill-hold & zero drift, autonomous NPC prospector bots with flags, derelict rival bases, and procedural Web Audio engine.
- `docs/architecture/26-x-corp-citadel-and-rail-heist.md`: X-Corp Citadel monolith, impenetrable kinetic shield defense grid, 3.5km elevated high-speed maglev guideway, Apex Express train consist, and high-speed train heist director.
- `docs/architecture/27-mass-accelerator-export-minigame.md`: Mare Mass Accelerator 180m coilgun, orbital Keplerian transport traffic, vacuum ballistics & lead calculator, contraband laundering, and USP heat countdown.
- `docs/architecture/28-lunar-frontier-ftue-eva-mechanics-and-controls.md`: FTUE arrival boot pipeline, retro-modern slimmer EVA suit avatar, low-g bounding kinematics, and gamepad stick rectification.
- `docs/architecture/29-lunar-frontier-radio-tower-and-climbing.md`: 52m titanium lattice radio tower landmark, vertical ladder kinematics, observation deck at +48.0m, panoramic Citadel/maglev vista, and procedural climbing audio.
- `docs/architecture/30-lunar-frontier-eva-locomotion-stormtrooper-suit-and-ui-cleanup.md`: Stormtrooper stylized composite armor hierarchy, asymmetric unilateral "Steelpush" bounding locomotion, contact-brace compression, alternating regolith footfall dust bursts, and dedicated browser-safe [U]/[H]/R3 UI toggle controls.
- `docs/architecture/31-lunar-frontier-steelpush-locomotion-athletic-hustle-and-hydraulic-assist.md`: High-speed Steelpush locomotion, Olympic triple-jump airborne hitch-kick & stutter step, dynamic sprint rake & thoracic counter-yaw, hydraulic assist boots & procedural Web Audio.
- `docs/architecture/32-lunar-frontier-locomotion-acrobatics-and-wayfinding-overhaul.md`: Forward-flexing anatomical elbows, mid-air acrobatic tuck & flip cycle, PLSS compressed-air jump boost, clockwise compass tape rectification & POI nav system, and true 3D untethered rover ballistics.
- `docs/architecture/33-lunar-frontier-mobile-touch-client-and-responsive-hud.md`: Mobile touch architecture, floating virtual dual-sticks, safe-area responsive HUD, PWA harness, high-DPI scaling & tactile haptics.
- `docs/architecture/34-lunar-frontier-dual-sticks-view-toggle-and-pwa-installability.md`: Virtual dual-sticks, dedicated view touch toggle, default behind-camera & PWA installability harness.
- `docs/architecture/35-lunar-frontier-fluid-low-g-airborne-tuck-and-bounding.md`: Fluid low-G airborne leg tuck into torso, zero root somersault flip, quintic smoothstep limb folding & pre-touchdown claw uncurl.
- `docs/architecture/36-lunar-frontier-train-heist-overhaul-moving-cargo-toss-and-catch.md`: High-speed moving train heist overhaul, water/air pressurized canister loot, dynamic ballistic cargo toss, buggy magnetic hopper catch & moving re-boarding leap.
- `docs/architecture/37-lunar-frontier-buggy-garage-modular-upgrades-and-progression.md`: Outpost garage workshop, 4 modular upgrade branches (extended flatbeds, 35 m/s quad hyper motors, nitrogen dampers, chassis RCS jump jets) & economic credit loops.
- `docs/architecture/38-lunar-frontier-subterranean-excavation-and-deep-core-mining.md`: Rotary core drill rig, 3-tier vertical subterranean base excavation (Z = 0 to -95m), slag brick sintering, deep volcanic lava tube caverns & rare fissure mining.
- `docs/architecture/39-lunar-frontier-home-base-life-support-solar-grids-and-farming.md`: Colony life-support infrastructure, dual-axis sun-tracking solar arrays, molten-salt night storage, closed-loop water/O2 refining, hydroponic algae bioreactors & colony export hauling.
- `docs/architecture/40-mandalorian-nevarro-frontier.md`: Mandalorian Nevarro Frontier (M1) — standalone Babylon.js game reusing LunarWorldGenerator, 9.81 m/s² grounded walking, Z-6 jetpack flight, Season 1 Nevarro town, and Playground lobby entry.
- `docs/architecture/44-mandalorian-android-mobile-ux-and-pwa.md`: Frontier Hunter (Mandalorian) Android mobile UX — floating virtual dual-sticks, combat/utility touch cluster, tactile haptics, DPR clamping, safe-area HUD, and fullscreen PWA.
- `docs/architecture/45-mandalorian-mobile-hud-and-touch-visual-polish.md`: Frontier Hunter mobile HUD & touch visual polish — circular glassmorphic discs, thumb-arc layout, compact landscape telemetry, and symmetrical dual-stick rings.
- `docs/architecture/15-subagent-context-pruning-and-turn-budgeting.md`: Subagent context pruning, N-3 turn-budget circuit breaker, AST extraction, and Beehive Neo4j symbol discovery.
- `specs/`:
  - `specs/00-system-overview.md`: Project vision, minigame architecture, rendering stack.
  - `specs/01-playground-lobby.md`: 3D retro playground hub, equipment-to-minigame selector.
  - `specs/02-moon-buggy.md`: 1/6th gravity lunar rover physics, controls, rock collection loop.
  - `specs/03-moonbuggy2.md` / `specs/04-moonbuggy2-m2.md` / `specs/06-moonbuggy2-engine-m2.md`: Realistic Apollo LRV physics, Pacejka slip, 25 km/h speed, robotic arm, Three.js GLTF loader integration.
  - `specs/05-blender-asset-pipeline.md` / `specs/07-asset-pipeline-handoff.md`: Headless Blender 4.2 asset generator (bpy), PBR materials, multi-agent handoff.
  - `specs/08-artemis-ltv-and-robotic-arm.md`: Artemis LTV 3D model hierarchy, PBR materials, 4-DOF arm kinematics, sample collection.
  - `specs/12-lunar-frontier.md`: Persistent multiplayer moon economy, Babylon.js client, SQLite state, rail lines, mine tunnels, suit and buggy.
  - `specs/15-lunar-buggy-overhaul.md`: Lunar rover visual overhaul, unified kinematics, straight-line stability & keyboard/gamepad controller tuning.
  - `specs/16-lunar-rover-experience-overhaul.md`: Dramatic lunar rover experience, cockpit beacon removal, critically damped suspension, terrain flattening & shadows, mineral nav arrow, snappy acceleration & rapid turnaround.
  - `specs/17-lunar-buggy-simulation-track-and-control-refinement.md`: Terrestrial proving grounds racetrack, speed-sensitive steering, ABS trigger braking, elevated velocity-vector chase camera, realistic buggy overhaul & lunar migration.
  - `specs/18-new-player-ux-and-quest-framework.md`: New player UX, narrative quest engine, 3D hint arrows, buggy dashboard telemetry & 4-tier lunar resource progression.
  - `specs/19-lunar-frontier-gamepad-controls-and-mining-ux.md`: Gamepad controls overhaul, mining UX & audio-visuals, offline extraction fallback & suit/buggy cargo capacities.
  - `specs/20-lunar-frontier-hill-hold-drift-fix-and-stick-layout.md`: Buggy hill-hold zero-drift braking, coast regen torque, slope gravity cancellation, decoupled dual-stick layout (drive-right / look-left).
  - `specs/21-lunar-frontier-world-building-and-navigation.md`: Surface detritus & salvage, balanced lighting & chassis floodlights, automated freight train, tunnel portals & locked vaults, holographic topo map, and gamepad activation.
  - `specs/22-playground-lunar-frontier-lobby-integration.md`: 3D launch complex equipment, full-viewport bridge overlay, dual-engine isolation, shard telemetry, and URL deep-linking.
  - `specs/23-lunar-frontier-surface-rendering-and-lighting.md`: Surface rendering overhaul, multi-scale regolith detail, stadium headlights, volumetric beam cones & visor exposure compensation.
  - `specs/24-lunar-frontier-transport-flight-and-landing-experience.md`: Transport flight, orbital descent, retro touchdown, cabin depressurization, ramp walkout & intro test/replay suite.
  - `specs/25-lunar-frontier-misc-general-cleanup.md`: Extended horizon terrain skirt, rail ballast grounding, powertrain hill-hold & zero drift, autonomous NPC prospector bots with flags, derelict rival bases, and procedural Web Audio engine.
  - `specs/26-x-corp-citadel-and-rail-heist.md`: X-Corp Citadel monolith, impenetrable kinetic shield defense grid, 3.5km elevated high-speed maglev guideway, Apex Express train consist, and high-speed train heist director.
  - `specs/27-mass-accelerator-export-minigame.md`: Mare Mass Accelerator 180m coilgun, orbital Keplerian transport traffic, vacuum ballistics & lead calculator, contraband laundering, and USP heat countdown.
  - `specs/28-lunar-frontier-ftue-eva-mechanics-and-controls.md`: First-time user experience (FTUE) boot pipeline, retro-modern slimmer EVA suit avatar, low-g bounding locomotion, and gamepad stick rectification.
  - `specs/29-lunar-frontier-radio-tower-and-climbing.md`: Frontier Radio Tower landmark, vertical ladder climbing kinematics, summit observation platform & panoramic vista.
  - `specs/30-lunar-frontier-eva-locomotion-stormtrooper-suit-and-ui-cleanup.md`: EVA locomotion overhaul, Stormtrooper stylized suit aesthetics, asymmetric Mistborn Steelpush bounding dynamics & dedicated UI toggle controls.
  - `specs/31-lunar-frontier-steelpush-locomotion-athletic-hustle-and-hydraulic-assist.md`: High-speed Steelpush locomotion overhaul, Olympic triple-jump mid-air cycling & stutter step, dynamic sprint hustle & hydraulic assist boots.
  - `specs/32-lunar-frontier-locomotion-acrobatics-and-wayfinding-overhaul.md`: Locomotion acrobatics, forward elbow flexion, RCS jump boost & O2 draw, clockwise compass nav & 3D ballistic rover crater jumping.
  - `specs/33-lunar-frontier-mobile-touch-client-and-responsive-hud.md`: Mobile touch client, floating virtual dual-sticks, responsive safe-area HUD, PWA standalone shell & tactile haptics.
  - `specs/34-lunar-frontier-dual-sticks-view-toggle-and-pwa-installability.md`: Virtual dual-sticks, dedicated view touch toggle, default behind-camera & PWA installability harness.
  - `specs/35-lunar-frontier-fluid-low-g-airborne-tuck-and-bounding.md`: Fluid low-G airborne leg tuck into torso, zero root somersault flip, quintic smoothstep limb folding & pre-touchdown claw uncurl.
  - `specs/36-lunar-frontier-train-heist-overhaul-moving-cargo-toss-and-catch.md`: High-speed moving train heist overhaul, water/air pressurized canister loot, dynamic ballistic cargo toss, buggy magnetic hopper catch & moving re-boarding leap.
  - `specs/37-lunar-frontier-buggy-garage-modular-upgrades-and-progression.md`: Outpost garage workshop, 4 modular upgrade branches (extended flatbeds, 35 m/s quad hyper motors, nitrogen dampers, chassis RCS jump jets) & economic credit loops.
  - `specs/38-lunar-frontier-subterranean-excavation-and-deep-core-mining.md`: Rotary core drill rig, 3-tier vertical subterranean base excavation (Z = 0 to -95m), slag brick sintering, deep volcanic lava tube caverns & rare fissure mining.
  - `specs/39-lunar-frontier-home-base-life-support-solar-grids-and-farming.md`: Colony life-support infrastructure, dual-axis sun-tracking solar arrays, molten-salt night storage, closed-loop water/O2 refining, hydroponic algae bioreactors & colony export hauling.
  - `specs/40-mandalorian-nevarro-frontier.md`: Mandalorian Nevarro Frontier (M1) — Season 1 town walk & Z-6 jetpack flight, LunarWorldGenerator reuse, Beskar avatar & Playground lobby integration.
  - `specs/44-mandalorian-android-mobile-ux-and-pwa.md`: Frontier Hunter (Mandalorian) Android mobile UX — floating virtual dual-sticks, full combat/utility touch cluster, tactile haptics, 1.5x DPR clamping, safe-area HUD, and fullscreen PWA.
  - `specs/45-mandalorian-mobile-hud-and-touch-visual-polish.md`: Frontier Hunter mobile HUD & touch visual polish — circular glassmorphic action discs, zero-collision thumb arc, compact landscape telemetry, and symmetrical dual-stick rings.

## Lunar Frontier Multiplayer & Economy Subsystem (Spec 12)
- `games/lunar-frontier/server/`: Fastify + `ws` server, SQLite schema, market pricing, 20Hz tick (`LunarServer.ts`, `Database.ts`).
- `games/lunar-frontier/src/economy/`: Automated market pricing, commodity liquidity pools (`MarketEngine.ts`).
- `games/lunar-frontier/src/engine/`: Babylon.js scene manager, lighting, vacuum shadows (`WorldScene.ts`, `CameraRig.ts`).
- `games/lunar-frontier/src/entities/`: Astronaut suit EVA controller, open-top buggy, dock mechs (`AstronautSuit.ts`, `OpenBuggy.ts`, `LoadingDockMech.ts`).
- `games/lunar-frontier/src/infrastructure/`: Procedural tunnel mesh builder, rail line spline renderer, ore cart runner, X-Corp citadel monolith, high-speed maglev, 180m Mare mass accelerator, Keplerian orbital transports, and 52m Frontier radio tower lattice relay with ladder-proximity math and observation deck (`TunnelNetwork.ts`, `RailSystem.ts`, `XCorpCitadel.ts`, `HighSpeedMaglev.ts`, `MassAccelerator.ts`, `OrbitalTransportSystem.ts`, `RadioTower.ts`).
- `games/lunar-frontier/src/physics/`: Vacuum ballistics, 60Hz lead solver, closed-form intercept math (`BallisticTrajectoryEngine.ts`).
- `games/lunar-frontier/src/quests/`: High-speed train heist director, export minigame director, USP intercept threat engine (`TrainHeistDirector.ts`, `ExportMinigameDirector.ts`).
- `games/lunar-frontier/src/network/`: WebSocket client, state delta interpolator, player manager (`NetworkClient.ts`).
- `games/lunar-frontier/src/ui/`: Glassmorphic telemetry HUD, life support meters, commodity trade modal, hint arrow & comms terminal (`LunarHUD.ts`, `hud.css`).
- `games/lunar-frontier/src/client/`: Interactive Babylon.js client game loop, quest engine, hint navigation, touch input controller, mobile settings, and Vite web entry (`ClientApp.ts`, `TouchInputController.ts`, `MobileSettings.ts`, `QuestEngine.ts`, `HintArrowSystem.ts`, `main.ts`).
- `games/lunar-frontier/src/audio/`: Procedural Web Audio life support, motor whine, mining laser hum, climbing acoustics & tactile haptic synthesis (`LunarAudioSystem.ts`, `TactileHaptics.ts`).
- `docs/runbooks/lunar-frontier-operations.md`: Operational runbook, controller layouts, test commands, and production build deployment.

## Blender Asset Pipeline (Spec 05)
- `scripts/build_lunar_assets.py`: Standalone Blender 4.2 headless asset generator (`--all` / per-phase flags; previews + `manifest.json`).
- `scripts/lunar_assets/`: bpy builders — `rover_builder.build_apollo_lrv(out)`, `rocks_builder.build_lunar_rocks(out)`, `terrain_station_builder.build_terrain(out)`/`build_station(out)`; each main `os._exit(0)`-guarded (Blender 4.2 teardown).
- `scripts/run_blender_pipeline.sh`: hardened wrapper (setsid process group, `PIPELINE_TIMEOUT_S`, RSS sampling, orphan check, `PIPELINE_STATUS=OK|FAIL:<reason>`).
- `tests/verify_m3_assets.py`: Spec 05 contract verification (glTF magic, node hierarchy, manifest consistency, PNG previews, re-run determinism).
- `public/models/`: Exported binary glTF assets (`apollo_lrv.glb`, `lunar_rocks.glb`, `lunar_terrain_tile.glb`, `lunar_drop_station.glb`).
- `public/models/manifest.json`: Asset metadata, polygon counts, material slots, file sizes.

## Core Modules & Entities
- `src/main.ts`: Application bootstrap, scene loop, minigame transition switching.
- `src/engine/Events.ts`: Typed event bus (`EventBus`, `GameEventMap`, `EquipmentRef`).
- `src/engine/SceneManager.ts`: Retro pixelated canvas setup (`PIXEL_SCALE = 0.5`), render loop, scene lifecycle.
- `src/entities/Player.ts`: First-person and third-person character controller, WASD/arrows, camera pitch/yaw.
- `src/entities/Equipment.ts`: Procedural playground objects (Swing Set, Tower Slide, Merry-Go-Round, Moon Buggy Ride).
- `src/systems/ProximitySystem.ts`: Distance checking against interaction radius and HUD prompt triggers.
- `src/systems/QuestManager.ts`: Local persistent progression (`localStorage`), badges, exploration objectives.
- `src/ui/HUD.ts`: Retro pixelated HUD overlay, crosshair, objective box, controls guide.
- `src/ui/LunarFrontierOverlay.ts`: Glassmorphic top navigation bar, shard telemetry ping, iframe embedding & dual-engine lifecycle.

## Moon Buggy Minigame Modules (Spec 02)
- `src/minigames/moon-buggy/LunarTerrain.ts`: Procedural cratered lunar surface heightfield (`getHeightAt`, `getNormalAt`).
- `src/minigames/moon-buggy/MoonRover.ts`: 1/6th gravity vehicle physics body, suspension raycasting, 4 wheels, mesh rig.
- `src/minigames/moon-buggy/ChaseCamera.ts`: Damped follow camera tracking rover trajectory and orientation.
- `src/minigames/moon-buggy/MoonBuggyHUD.ts`: Cockpit instruments (speedometer, lunar gravity readout, pitch/roll, exit button).
- `src/minigames/moon-buggy/MoonBuggyScene.ts`: Full minigame scene container, lighting, starfield, game loop integration.

## Moonbuggy 2 High-Fidelity Modules (Spec 03 / 06)
- `src/minigames/moonbuggy2/GLTFAssetLoader.ts`: Async loader with Three.js `GLTFLoader` + fallback for `/models/*.glb`.
- `src/minigames/moonbuggy2/LRVPhysics.ts`: 120Hz sub-stepped dynamics, Pacejka slip, double-wishbone suspension, dynamic cargo mass (+35kg/rock), 25km/h governor, battery gauge.
- `src/minigames/moonbuggy2/PhotorealisticTerrain.ts`: PBR lunar regolith terrain with Hapke retro-reflection, micro-craters, normal map generation.
- `src/minigames/moonbuggy2/LunarRockField.ts`: Instanced lunar boulder scatter from `lunar_rocks.glb`, proximity spatial query.
- `src/minigames/moonbuggy2/RoboticArmController.ts`: 3-joint boom kinematics (`RoboticArm_Base`, `RoboticArm_Bicep`, `RoboticArm_Claw`), rock pickup trigger.
- `src/minigames/moonbuggy2/ScienceDropStation.ts`: Drop station at (0, 0) from `lunar_drop_station.glb`, 6m docking beacon, cargo unload & battery recharge loop.
- `src/minigames/moonbuggy2/ApolloRoverModel.ts`: High-detail Apollo 15/16/17 LRV geometry + asynchronous GLB hierarchy binding (`apollo_lrv.glb`).
- `src/minigames/moonbuggy2/GamepadController.ts`: GPD Win Max 2 / Xbox gamepad polling with analog trigger throttle/braking.
- `src/minigames/moonbuggy2/Moonbuggy2Scene.ts`: Photorealistic vacuum lighting, Earthshine bounce, dual camera modes (chase/cockpit), game loop coordinator.
- `src/minigames/moonbuggy2/Moonbuggy2HUD.ts`: Advanced Apollo LRV digital/analog glass cockpit telemetry (speedometer, battery bar, rock payload, station compass).
