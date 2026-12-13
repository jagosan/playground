# Spec 49: Lunar Frontier — Agent-Management Paradigm on Kubernetes, Agent Substrate & Google AX

> **Target Systems:** `games/lunar-frontier/src/agents/FrontierAgentBridge.ts` (new), `games/lunar-frontier/src/server/LunarServer.ts`, `games/lunar-frontier/src/ui/AgentOpsConsoleUI.ts` (new), `games/lunar-frontier/deploy/ax/` (new AX CRDs, Substrate sandbox profile, MCP bridge).  
> **Platforms:** Cloud Kubernetes (GKE Standard / local `k3d` dev parity) + Agent Substrate + `github.com/google/ax` (`ax.io/v1alpha1`).  
> **Preceding Specs:** Spec 47 (Cloud Shards), Spec 48 (Persistent Bases & Delegation), `hermes-ax` Specs 00–04.  
> **Verification Suite:** `games/lunar-frontier/scripts/smoke-spec49-agent-management.ts` (headless mock AX Task lifecycle + MCP tool bridge contract).

---

## 1. Executive Summary & Paradigm Shift

Lunar Frontier is evolving from a **constant hands-on first-person game** into a **multiplayer agent-management endeavor**—where players act as **Colony Commanders** who configure, prompt, constrain, and supervise autonomous AI agents operating their suits, buggies, and bases in the shared lunar world, while retaining the ability to drop into tactile 3D EVA/buggy control whenever they want to personally drive a heist or inspect a crater.

To execute this cleanly at cloud scale with strong isolation and low idle cost, this spec explores and defines deploying player agents on **Kubernetes**, using **Agent Substrate** as the sandbox runtime and **`github.com/google/ax`** as the declarative task lifecycle framework.

---

## 2. Why Kubernetes + Agent Substrate + Google AX?

In Spec 48, simple deterministic behavior trees (`MINE_REGOLITH`, `BUILD_OUT_BASE`) handle rigid loops. However, once players issue open-ended strategic goals (*"Keep my helium-3 output above X-Corp raid losses, coordinate with Alice's base on water trades, and expand Tier 2 solar before lunar night"*), agents need:
1. **Stateful Reasoning & Memory:** A persistent workspace holding base telemetry, trade history, and mission plans.
2. **Hard Sandbox Isolation (Zero-Trust):** Player-configured prompts/plugins must never access host secrets, other players' credentials, or raw cluster APIs.
3. **Sub-Second Suspend/Resume Economics:** If 50 players have persistent agents, keeping 50 LLM agent containers hot 24/7 wastes compute. **Agent Substrate** suspends idle agent sandboxes (`MEMORY` + `ROOTFS` + `VOLUMES` snapshot) in `<500 ms` during long transit/charging waits and resumes them on game events!

### 2.1 Architecture Mapping: Game $\leftrightarrow$ AX (`ax.io/v1alpha1`) $\leftrightarrow$ Substrate
```
  [ Player Browser / Commander HUD ]
          │  (Prompt / Goal / Budget / Approve Build)
          ▼
  [ LunarServer (Shard) ] ◄──(MCP / WebSocket Bridge)──► [ AX Gateway / atenet-egress ]
          │                                                       │
          │  Emits Game Events (LowPower, VeinDepleted, Raid)     │ Injects Per-Player Token
          ▼                                                       ▼
  [ Google AX Control Plane (ax.io/v1alpha1) ]          [ Agent Substrate Sandbox (gVisor) ]
   ├── Workspace: player-<id>-colony (PVC/Snapshot)      ├── Frontier Agent Runtime (Node/Py)
   ├── Model: tier/fast-planner (LLM endpoint)           ├── Zero secrets in env/rootfs
   └── Task: "mine-regolith-and-expand-t1"               └── Tools: scan, move, mine, build, trade
```

| Game Concept | `google/ax` Primitive | Agent Substrate Role |
| :--- | :--- | :--- |
| **Player Colony Memory & Blueprints** | `Workspace` (`ax.io/v1alpha1`) | Persistent volume + snapshot durability across sessions |
| **Delegated Mission** (*"Mine regolith & build base"*) | `Task` (`ax.io/v1alpha1`) | Sandboxed `gVisor` / `Cloud Hypervisor` execution with CPU/RAM/token quotas |
| **Waiting on 20-min Lunar Transit / Night Charge** | `ax suspend` / `ax resume` | `<500 ms` memory+rootfs snapshot to object store; `$0` idle compute |
| **Player-to-Game-Server Auth** | `Gateway` + `atenet-egress` | Zero-credential container; egress proxy injects scoped player JWT |
| **Safety & Cost Guardrails** | `Task` spec policy + OpenFGA | Prevents runaway credit spending or unauthorized PvP/demolition |

---

## 3. Commander Gameplay Loop & Human-in-the-Loop Controls

1. **Issue Mission (`AX Task` Creation):**
   - From the in-game **Agent Ops Console**, the player types or selects a mission (e.g., *"Mine 500 kg regolith, sinter slag bricks, and add 2 solar arrays"*), sets a **Credit Budget Cap** (e.g. `maxCreditsSpend: 2000`), and picks an **Autonomy Policy** (`auto_execute` vs `ask_before_building`).
2. **Watch or Walk Away:**
   - The AX `Task` plans steps using the constrained **Frontier MCP Toolset** (`get_base_status`, `scan_veins`, `dispatch_move`, `mine_vein`, `place_module`, `query_market`, `send_squad_ping`).
   - Every physical action still goes through `LunarServer` authoritative physics/economy validation—the agent cannot cheat speeds, teleport, or bypass resource costs.
   - Other online players see the agent-controlled avatar/buggy operating live in 3D space.
3. **Suspend-on-Idle & Event Wakeup:**
   - When the agent queues a 10-minute automated smelt or waits for dawn, it calls `sleep_until_event(['SOLAR_DAWN', 'HOPPER_FULL', 'HOSTILE_PROXIMITY'])` $\to$ AX suspends the Substrate sandbox $\to$ `LunarServer` fires a webhook to resume the `Task` when the event arrives.
4. **Seamless Drop-In Takeover:**
   - At any moment, the player can click `[Assume Direct Control]` to pause the AX `Task` (`ax suspend`) and pilot the suit or buggy manually in first/third person.

---

## 4. Local-First Validation Path (`$0` Cloud Burn)

Consistent with `hermes-ax` Spec 00:
- **Local Dev:** Run `k3d` + Agent Substrate + AX CRDs locally (`$0/mo`), routing `Model` requests to `chunkito:11434` (or a deterministic rule-based planner in CI).
- **Cloud Promotion:** Deploy the exact same Helm chart & AX CRDs onto GKE Standard with `ComputeClass` spot pools when serving external players.

---

## 5. Phased Implementation Plan

### Phase 1: Frontier MCP / HTTP Agent Bridge (`FrontierAgentBridge.ts`, `LunarServer.ts`)
- Expose a scoped, rate-limited JSON-RPC/MCP tool surface (`scan_veins`, `move_to`, `mine`, `build_module`, `trade`, `get_status`) authenticated per player/agent token.

### Phase 2: AX CRD Templates & Substrate Sandbox Profile (`deploy/ax/`)
- Author `Workspace`, `Task`, `Model`, and `Gateway` manifests (`ax.io/v1alpha1`), `atenet-egress` policy, and `ax suspend`/`resume` webhook adapter in `LunarServer`.

### Phase 3: Agent Ops Console UI & Approval Gates (`AgentOpsConsoleUI.ts`, `ClientApp.ts`)
- Build the in-game **Agent Ops Console** showing active AX `Task` state (`Running` / `Suspended` / `Awaiting Approval`), live reasoning/action log, credit budget bar, and `[Assume Direct Control]` toggle.

### Phase 4: Headless Agent-Management Verification (`smoke-spec49-agent-management.ts`)
- Verify the `FrontierAgentBridge` tool contracts, credit-cap enforcement, `suspend`/`resume` state handoff, and zero-trust token scoping under `NullEngine`.
