# Architecture 47: Real-Time Multiplayer System, Scale Assumptions & Cloud Shards

## Topology & Scale Tiers
- **Tier 1 (Launch: 2–16 CCU, nominal 4–8):** Single Fastify + `ws` pod (`20 Hz` tick, `<20 ms` p95), SQLite WAL + Litestream S3/GCS backup, Vite static bundle on CDN behind TLS `wss://` Ingress.
- **Tier 2 (>16 CCU or >25 ms tick):** Enable `InterestManager` (500 m spatial grid AOI culling), MessagePack binary deltas, managed PostgreSQL.
- **Tier 3 (>64 CCU or >70% CPU):** Sector-sharded pods + Redis pub/sub cross-shard market/chat + Gateway Matchmaker.

## Replication Pipeline
```
  [ ClientApp 60Hz ] ──(MOVE / MINE / PING_WAYPOINT)──► [ LunarServer 20Hz ]
         ▲                                                      │
         │ (world_delta + vein_updated + infra_added)           ▼
  [ RemotePeerRig Pool ] ◄──(Interpolate + Dead-Reckon)── [ Authoritative State ]
   (AstronautSuit / OpenBuggy + Heraldry + Callsign)
```
