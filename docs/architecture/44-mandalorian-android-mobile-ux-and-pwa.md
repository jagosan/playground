# Architecture Blueprint 44: Frontier Hunter Android Mobile UX & Fullscreen PWA

- **Spec:** `specs/44-mandalorian-android-mobile-ux-and-pwa.md` (`SPEC-PLAY-044` / `TASK-PLAY-091`)
- **Scope:** `games/mandalorian` mobile touch controls, haptics, responsive safe-area HUD, DPR clamping, and PWA shell.

## Component & Event Flow

```
Android Chrome / Touch Screen (touch-action: none, passive: false)
  │
  ├─► #frontier-audio-unlock (first tap)
  │     ├─► HunterAudioSystem.unlock()
  │     └─► document.documentElement.requestFullscreen()
  │
  └─► HunterTouchControls
        ├─► hitTestActionButtons() [priority first, 6px slop]
        │     ├─► [🔥 FIRE]   ─► HunterApp.fire()     ─► HunterHaptics.blasterFire()
        │     ├─► [✨ BIRDS]  ─► HunterApp.birds()    ─► HunterHaptics.birdsSalvo()
        │     ├─► [🚀 JET]    ─► onJetpackHold()      ─► HunterHaptics.jetpackIgnite()
        │     ├─► [⚡ RUN]    ─► sprint toggle        ─► HunterHaptics.uiTap()
        │     ├─► [🤝 USE]    ─► HunterApp.interact() ─► HunterHaptics.uiTap()
        │     ├─► [🎥 VIEW]   ─► cycleCameraPreset()  ─► HunterHaptics.uiTap()
        │     └─► [👁️ UI]     ─► toggleHud()          ─► HunterHaptics.uiTap()
        │
        ├─► Left Half  ─► Floating Move Stick (deadzone 0.12, R=64px) ─► {forward, strafe}
        └─► Right Half ─► Floating Look Stick (deadzone 8px, R=54px)  ─► {omegaYaw, omegaPitch}
                            └─► pointerup: omega = 0 immediately, spring nub return (no afterglow)

PWA Shell (games/mandalorian/public/)
  ├─► manifest.webmanifest (display: fullscreen, landscape, ./?pwa=1)
  ├─► sw.js (fh-pwa-v1: pre-cache shell, network-first fetch)
  └─► icons/ (192x192, 512x512, 180x180 geometric Titanium crest)
```

## Key Invariants
1. **Button-First Claim:** Action/utility buttons always claim pointer IDs before the right virtual look stick.
2. **Zero Passive Afterglow:** `hasContact` is `true` strictly while a finger is physically down; nub spring animation never re-claims `'touch'` in `HunterInputArbiter`.
3. **Mobile GPU Budget:** `engine.setHardwareScalingLevel(1 / Math.min(dpr, 1.5))` prevents 3x DPR thermal throttling.
4. **IP Hygiene:** Tracked files and manifests use generic Frontier Hunter / Dustport naming only.
