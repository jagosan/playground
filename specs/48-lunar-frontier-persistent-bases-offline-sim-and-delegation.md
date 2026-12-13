# Spec 48: Lunar Frontier — Cross-Session Base Persistence, Real-Time Offline Simulation & Avatar Delegation

> **Target Systems:** `games/lunar-frontier/src/database.ts`, `games/lunar-frontier/src/server/LunarServer.ts`, `games/lunar-frontier/src/server/OfflineBaseSimulator.ts` (new), `games/lunar-frontier/src/server/AvatarDelegationEngine.ts` (new), `games/lunar-frontier/src/base/BasePowerGrid.ts`, `games/lunar-frontier/src/base/WaterPurifier.ts`, `games/lunar-frontier/src/base/LifeSupportHydroponics.ts`, `games/lunar-frontier/src/ui/DelegationConsoleUI.ts` (new), `games/lunar-frontier/src/client/ClientApp.ts`.  
> **Platforms:** Cloud Server (24/7 authoritative simulation) + WebGL2/WebGPU Client.  
> **Preceding Specs:** Spec 38 (Subterranean Excavation), Spec 39 (Colony Life-Support), Spec 47 (Real-Time Multiplayer).  
> **Verification Suite:** `games/lunar-frontier/scripts/smoke-spec48-persistence-and-delegation.ts` (headless server + simulated multi-hour clock advancement).

---

## 1. Executive Summary & Core Shift

To transform Lunar Frontier from a session-scoped sandbox into a living persistent colony:
1. **Bases Remain in Place Across Sessions:** Every solar array, battery bank, water purifier, hydroponic vat, subterranean shaft, and docked buggy a player builds persists in the authoritative world database and remains physically visible and interactable for all players on the shard—even when the owner logs out.
2. **Real-Time 24/7 Offline Automation:** Solar power generation, molten-salt battery charging/discharging, water electrolysis, hydroponic food production, and automated regolith smelters continue running in real time on the server while players are offline.
3. **Player-Avatar Task Delegation:** Players can issue high-level operational orders (e.g. *"mine regolith and build out base"*) to their own avatar or owned utility rovers. When delegated, the server drives the avatar/unit autonomously in real time on the shared 20 Hz multiplayer feed so online squadmates see your character actively mining, hauling, and constructing!

---

## 2. Persistent Base & World Object Architecture

### 2.1 Database Schema Extensions (`database.ts`)
- **`player_bases`:** `(base_id TEXT PK, owner_id TEXT, name TEXT, x REAL, y REAL, z REAL, claim_id TEXT, heraldry_json TEXT, created_at INTEGER)`
- **`base_modules`:** `(module_id TEXT PK, base_id TEXT, kind TEXT, tier INTEGER, x REAL, y REAL, z REAL, yaw REAL, state_json TEXT, last_sim_ts INTEGER)`
  - `kind`: `'solar_array' | 'battery_vault' | 'water_purifier' | 'hydroponic_vat' | 'core_shaft' | 'regolith_smelter' | 'garage_bay' | 'storage_hopper'`.
- **`delegated_orders`:** `(order_id TEXT PK, player_id TEXT, unit_id TEXT, kind TEXT, params_json TEXT, status TEXT, progress REAL, created_at INTEGER, updated_at INTEGER)`
- **`activity_logs`:** `(id INTEGER PK AUTOINCREMENT, player_id TEXT, base_id TEXT, event_type TEXT, summary TEXT, delta_json TEXT, ts INTEGER)` — powers the "While You Were Away" briefing modal on login.

### 2.2 Continuous 1 Hz Macro-Simulation (`OfflineBaseSimulator.ts`)
- Runs on `LunarServer` at `1 Hz` (separate from the `20 Hz` movement tick) for every registered `player_base` regardless of whether `owner_id` has an active WebSocket connection:
  - Evaluates live lunar sun elevation $\vec{L}_\text{sun}(t)$ against each `solar_array`.
  - Integrates `BasePowerGrid` battery SoC $\Delta E = (P_\text{gen} - P_\text{load})\,\Delta t$.
  - Advances `WaterPurifier`, `LifeSupportHydroponics`, and `regolith_smelter` queues, depositing outputs into the base's `storage_hopper` inventory.
  - **Catch-up on Server Restart:** On boot, computes $\Delta t_\text{downtime} = t_\text{now} - \text{last\_sim\_ts}$ and fast-integrates in bounded 60 s steps so even a server restart preserves continuous production.

---

## 3. Avatar & Unit Task Delegation (`AvatarDelegationEngine.ts`)

### 3.1 Declarative Order Primitives
Players can delegate tasks to their own avatar (entering **Autonomous Mode**) or to an owned base drone:
```ts
export type DelegationOrderKind =
  | 'MINE_REGOLITH'        // Locate nearest/target vein, mine until targetKg or hopper full, haul to base
  | 'BUILD_OUT_BASE'       // Consume stored slag/regolith/credits to construct queued base_modules
  | 'HAUL_TO_TRADING_POST' // Load surplus water/O2/food from base hopper, drive to trading post, sell
  | 'MAINTAIN_BASE';       // Patrol base, clear faults, balance purifier & hydroponic inputs

export interface DelegationOrder {
  orderId: string;
  playerId: string;
  kind: DelegationOrderKind;
  baseId: string;
  targetResource?: ResourceType;
  targetAmountKg?: number;
  blueprintQueue?: Array<{ kind: string; x: number; y: number; z: number }>;
  autoRepeat: boolean;
}
```

### 3.2 Real-Time Server Execution & Seamless Takeover
- **Shared Multiplayer Visibility:** While an order is `RUNNING` and the player is offline (or in Commander/Overview camera), `AvatarDelegationEngine` steps the player's `PlayerSimState` along deterministic waypoints (suit bounding or buggy driving at valid speeds) and emits standard `world_delta` updates at 20 Hz. Online friends see the delegated avatar driving, mining with its laser, and placing modules.
- **Instant Player Takeover:** The moment the owning player logs in and sends manual movement (`MOVE` with `manualOverride: true`) or clicks `[Take Manual Control]`, the active delegation pauses cleanly (`PAUSED`) and hands control back to the client without teleporting.
- **"While You Were Away" Summary:** On `JOIN`, `welcome` includes `offlineSummary` (resources mined, modules built, power/water net delta, credits earned).

---

## 4. Phased Implementation Plan

### Phase 1: Base & Module Persistence Schema (`database.ts`, `LunarServer.ts`)
- Add `player_bases`, `base_modules`, `delegated_orders`, and `activity_logs` tables; sync all existing bases in `welcome` and `base_updated` events.

### Phase 2: 24/7 Macro-Simulator & Restart Catch-Up (`OfflineBaseSimulator.ts`)
- Implement 1 Hz server-side power, water, hydroponics, and smelter simulation + bounded downtime catch-up on boot.

### Phase 3: Avatar Task Delegation State Machine (`AvatarDelegationEngine.ts`)
- Implement deterministic behavior loops for `MINE_REGOLITH`, `BUILD_OUT_BASE`, `HAUL_TO_TRADING_POST`, and `MAINTAIN_BASE`, driving `PlayerSimState` into the 20 Hz broadcast and handling seamless manual takeover.

### Phase 4: Delegation Console UI & Offline Briefing (`DelegationConsoleUI.ts`, `ClientApp.ts`, `WorldScene.ts`)
- Render remote/persistent player bases in `WorldScene`; add `[Delegation Console]` UI to queue orders ("Mine Regolith & Build Out Base"), toggle auto-repeat, and view the "While You Were Away" log.

### Phase 5: Headless Verification Suite (`smoke-spec48-persistence-and-delegation.ts`)
- Verify base persistence across server stop/start, 4-hour simulated offline production catch-up, autonomous avatar mining + base module construction visible to a second connected client, and clean manual takeover.
