# Spec 47: Lunar Frontier — Real-Time Multiplayer System, Scale Assumptions & Cloud Shards

> **Target Systems:** `games/lunar-frontier/src/server/LunarServer.ts`, `games/lunar-frontier/src/server/InterestManager.ts` (new), `games/lunar-frontier/src/network/NetworkClient.ts`, `games/lunar-frontier/src/client/ClientApp.ts`, `games/lunar-frontier/src/engine/WorldScene.ts`, `games/lunar-frontier/src/database.ts`, `games/lunar-frontier/deploy/` (new Dockerfile, Helm/K8s manifests).  
> **Platforms:** Cloud Kubernetes / Containerized Node.js Server + Static CDN Web Client.  
> **Preceding Specs:** Spec 12 (Server Baseline), Spec 13 (NetworkClient), Spec 46 (Avatar Heraldry).  
> **Verification Suite:** `games/lunar-frontier/scripts/smoke-spec47-realtime-multiplayer.ts` (multi-client WebSocket integration + `NullEngine` remote entity replication).

---

## 1. Executive Summary & Criticality

Multiplayer is **critical** to Lunar Frontier. While `LunarServer.ts` and `NetworkClient.ts` established an early 20 Hz WebSocket skeleton, full end-to-end real-time replication across suits, buggies, shared mining veins, claims, and world events must be hardened and deployed to a proper cloud provider so friends and collaborators can play together seamlessly from anywhere.

---

## 2. Scale Assumptions & Explicit Expansion Triggers

### 2.1 Phase 1 Baseline Assumptions ("A Handful of Players")
- **Concurrent Players (CCU) per Shard:** **2–16 players** (nominal **4–8** friends/testers).
- **Server Tick Rate:** **20 Hz** (50 ms tick budget); client render at **60 Hz** with snapshot interpolation (`100 ms` buffer) and velocity dead-reckoning.
- **Bandwidth Budget per Player:**
  - Inbound (`MOVE` @ 20 Hz): ~80 B JSON $\approx 1.6\,\text{KB/s}$.
  - Outbound (`world_delta` @ 20 Hz for 8 peers): ~400 B $\approx 8\,\text{KB/s}$ (64 kbps) — trivial for residential broadband and mobile 4G/5G.
- **Compute & Storage Footprint:**
  - 1× Node.js/Fastify shard pod (`1 vCPU / 2 GB RAM` limit, `<150 MB` steady RSS).
  - SQLite in WAL mode backed by **Litestream** continuous S3/GCS replication (zero-ops durability for $\le 16$ CCU).
  - Static Vite client bundle (`dist/`) served via CDN / Cloud Storage + TLS Ingress.

### 2.2 Quantitative Expansion Triggers (When to Scale Up)
Do not over-engineer premature sharding for 4 players; instead, instrument Prometheus metrics (`/metrics`) and trigger architectural upgrades at explicit thresholds:

| Tier | Trigger Threshold | Bottleneck Addressed | Architectural Expansion |
| :--- | :--- | :--- | :--- |
| **Tier 1: Handful** (Launch) | `1–16 CCU`, `< 20 ms` tick time | Baseline | Single shard pod, JSON WebSocket deltas, SQLite WAL + Litestream. |
| **Tier 2: Squads** | **`> 16 CCU` sustained** OR **p95 tick duration `> 25 ms`** OR **outbound bandwidth `> 50 KB/s/client`** | $O(N^2)$ broadcast fan-out & JSON serialization | Enable `InterestManager` (500 m spatial grid AOI culling), switch `world_delta` to binary/MessagePack encoding, migrate DB to managed PostgreSQL. |
| **Tier 3: Colony Sectors** | **`> 64 CCU` sustained** OR **single-shard CPU `> 70%`** OR **`> 1,000` active entities** | Single-threaded Node.js event loop & world sim | Horizontal multi-shard partitioning by lunar sector/crater; add Redis pub/sub for cross-shard chat/market sync and a Matchmaker/Gateway router. |

---

## 3. Technical Specification: Real-Time Multiplayer Hardening

### 3.1 Full Remote Entity Replication (`ClientApp.ts`, `WorldScene.ts`)
- **Remote Player Pool:** On `welcome` and `world_delta`, `ClientApp` spawns/updates a `RemotePeerRig` in `WorldScene`:
  - Renders the peer's `AstronautSuit` (when `mode === 'suit'`) OR `OpenBuggy` (when `mode === 'buggy'`), skinned with their Spec 46 `PlayerHeraldry`.
  - Smoothly interpolates position, heading (`yaw`), and velocity (`vx, vy, vz`) at 60 Hz using `NetworkClient.getRenderPosition(id)` and drives procedural leg-bounding / wheel-spin animations from replicated velocity.
  - Displays a floating **callsign + heraldry badge** billboard above peers within 150 m.
- **Shared World State Sync:**
  - **Resource Veins:** Authoritative depletion/regeneration on `LunarServer` broadcast via `vein_updated` deltas so two players cannot infinitely double-mine the same depleted node.
  - **Shared Infrastructure:** Rail tracks, subterranean shafts, claim beacons, and base modules (Spec 48) sync on `welcome` and incremental `infra_added` events.
  - **Proximity Voice/Text Comms & Pings:** Lightweight `CHAT` / `PING_WAYPOINT` WebSocket frames so players can drop 3D map/compass waypoints visible to squadmates.

### 3.2 Connection Resilience, Prediction & Auth
- **Session Reconnect & Token Auth:**
  - Issue a signed short-lived session token (JWT or HMAC-SHA256) on `POST /api/auth/session` (supporting guest callsign + persistent player UUID stored in `localStorage` for seamless reconnects).
  - On WebSocket drop, `NetworkClient` reconnects with exponential backoff (`250ms` $\to$ `5s`) and sends `RESUME { token, lastSeq }` to recover missed world events without resetting the player's position.
- **Server-Side Movement Sanity:** Clamp delta displacement per tick against `SUIT_MAX_SPEED` / `BUGGY_MAX_SPEED` (with vertical tolerance for ballistic crater leaps from Spec 32) and log anomalies without rubber-banding legitimate low-G jumps.

### 3.3 Cloud Provider Serving Architecture
- **Containerization (`deploy/Dockerfile`):** Multi-stage Node 22 Alpine image running `src/server/index.ts` as non-root user; separate static Nginx/CDN build for Vite `dist/`.
- **Kubernetes / Cloud Run / GKE Deployment (`deploy/k8s/`):**
  - `Deployment` (1 replica initially, `Recreate` or graceful drain strategy for stateful SQLite PVC, or `RollingUpdate` once on Postgres).
  - `ReadinessProbe` (`GET /ready` verifying DB + tick loop healthy) and `LivenessProbe` (`GET /health`).
  - `Ingress` / Gateway API with TLS termination, `wss://` WebSocket upgrade timeouts (`3600s`), and CORS restricted to the production web origin.
  - **Observability:** Structured JSON logs + `/metrics` (connected players, tick p50/p95/p99 ms, WS bytes/sec, DB query latency).

---

## 4. Phased Implementation Plan

### Phase 1: Remote Peer Suit/Buggy Replication & Interpolation (`ClientApp.ts`, `WorldScene.ts`, `NetworkClient.ts`)
- Wire `RemotePeerRig` spawning, `suit` $\leftrightarrow$ `buggy` mode switching, velocity-driven animation, and floating callsign tags.

### Phase 2: Authoritative Shared World & Waypoint Pings (`LunarServer.ts`, `NetworkClient.ts`)
- Sync vein depletion, claim beacons, and squad `PING_WAYPOINT` / `CHAT` frames across all clients; add session token resume.

### Phase 3: Spatial Interest Management & Metrics (`InterestManager.ts`, `LunarServer.ts`)
- Implement 500 m grid-cell AOI filtering (feature-flagged for Tier 2 expansion) and Prometheus `/metrics` + `/ready` endpoints.

### Phase 4: Cloud Container & Kubernetes Manifests (`deploy/Dockerfile`, `deploy/k8s/`)
- Author production Dockerfile, Vite static bundle config (runtime `VITE_WS_URL` / same-origin `/ws`), K8s `Deployment`/`Service`/`Ingress` with TLS WebSocket settings, and Litestream backup sidecar config.

### Phase 5: Multi-Client Headless Verification Suite (`smoke-spec47-realtime-multiplayer.ts`)
- Spin up `LunarServer` + 4 headless `NetworkClient` + `NullEngine` `WorldScene` instances; verify <100 ms state propagation, vein depletion consistency, waypoint pings, disconnect/resume, and `/metrics` counters.
