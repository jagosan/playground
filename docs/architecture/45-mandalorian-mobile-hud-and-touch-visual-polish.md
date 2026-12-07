# Architecture Blueprint 45: Frontier Hunter Mobile HUD & Touch Visual Polish

- **Spec:** `specs/45-mandalorian-mobile-hud-and-touch-visual-polish.md` (`SPEC-PLAY-045` / `TASK-PLAY-092`)
- **Scope:** `games/mandalorian` mobile CSS layout, circular glassmorphic touch discs, and compact landscape HUD telemetry.

## Mobile Landscape Layout (840×390 Reference)

```
┌──────────────────────────────────────────────────────────────────────┐
│ [LANDMARKS]         [🔊 Tap Audio & Fullscreen]      [BOUNTY / WAVE] │
│ [HP / SHIELD / ⚡]                                   [🎥 VIEW][👁️ UI]│
│                                                                      │
│    (Left Move Stick)                          (Right Look Stick)     │
│                                                   [🤝 USE]  [🚀 JET] │
│ [⚡ RUN]              [🚀 FUEL / ALT]        [✨ BIRDS]  [🔥 FIRE]   │
└──────────────────────────────────────────────────────────────────────┘
```

- **Zero Collisions:** Utility buttons (`VIEW`, `UI`) sit top-right below the compact Bounty header; combat discs form a bottom-right thumb arc (`FIRE`, `JET`, `BIRDS`, `USE`); `RUN` sits bottom-left; `FUEL/ALT` is a slim `150px` bottom-center pill.
- **Unobstructed Viewport:** `.hunter-landmarks ul` collapses on `@media (max-height: 520px), (pointer: coarse)`, and `.hunter-combat-panel` tucks neatly under Landmarks at `width: 155px`.
