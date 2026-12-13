# Architecture 48: Cross-Session Base Persistence, Offline Sim & Avatar Delegation

## Dual-Tick Server Architecture
```
  [ LunarServer ]
   ├── 20 Hz Movement & Physics Tick
   │     ├── Connected Players (manual client MOVE)
   │     └── AvatarDelegationEngine (drives autonomous player/drone waypoints)
   └── 1 Hz Macro-Simulation Tick (24/7, even when owner offline)
         └── OfflineBaseSimulator
               ├── Solar angle vs BasePowerGrid (battery SoC)
               ├── WaterPurifier & LifeSupportHydroponics
               ├── Regolith Smelters -> storage_hopper
               └── activity_logs ("While You Were Away" briefing)
```

## Seamless Takeover
- Delegated avatars appear as live moving entities in `world_delta` to all online peers.
- Sending manual `MOVE` (`manualOverride: true`) pauses the active `DelegationOrder` cleanly in-place with zero teleporting.
