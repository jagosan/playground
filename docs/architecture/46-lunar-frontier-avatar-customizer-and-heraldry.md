# Architecture 46: Avatar Builder, Color Palettes & Heraldry Customizer

## Component Flow
```
  [ AvatarCustomizerUI ] ──(SET_HERALDRY)──► [ NetworkClient ] ──► [ LunarServer ]
           │                                                              │
           ▼                                                              ▼
  [ HeraldryCatalog ] (16 palettes, 32+ logos)                   [ DatabaseManager ]
           │                                                     (player_heraldry)
           ▼
  [ HeraldryTextureAtlas ] (RawTexture RGBA synthesis, headless-safe)
           │
           ├──► AstronautSuit.applyHeraldry()  (armor, trim, visor, chest/PLSS crest)
           ├──► OpenBuggy.applyHeraldry()      (roll cage, tub livery, hood emblem)
           └──► WorldScene Claim/Base Flags    (pennant colors + centered crest)
```

## Key Invariants
- **Among-Us-Style Drop-In:** `assignDistinctPalette()` avoids active shard color collisions on `JOIN`.
- **Headless Compatibility:** All emblem textures are synthesized into `Uint8Array` buffers via `RawTexture` with zero DOM canvas or external PNG dependencies.
- **IP Cleanliness:** All 32+ emblems are original procedural/SVG crests.
