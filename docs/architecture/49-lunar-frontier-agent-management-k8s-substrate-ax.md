# Architecture 49: Agent-Management Paradigm on Kubernetes, Agent Substrate & Google AX

## System Architecture
```
  [ Browser Commander HUD (AgentOpsConsoleUI) ]
          │  Goal Prompt + Credit Cap + Approval Gate
          ▼
  [ LunarServer ] ◄──(MCP / FrontierAgentBridge)──► [ AX Gateway / atenet-egress ]
          │                                                    │
          │  Game Events (Dawn, HopperFull, Raid)              │ Injects Player JWT
          ▼                                                    ▼
  [ Google AX (ax.io/v1alpha1) ]                    [ Agent Substrate (gVisor) ]
   ├── Workspace: player-<id>-colony                 ├── Frontier Agent Runtime
   ├── Model: tier/fast-planner                      ├── Zero secrets in rootfs/env
   └── Task: lifecycle + ax suspend/resume (<500ms)  └── Scoped tools (scan, move, mine, build)
```

## Key Design Principles
- **Zero-Trust Sandbox:** Agents run inside `gVisor` / `Cloud Hypervisor` with zero credentials; `atenet-egress` injects scoped tokens.
- **Cost Control:** Idle waits trigger `ax suspend`; game webhooks trigger `<500 ms` `ax resume`.
- **Drop-In Agency:** Players manage agents strategically and can click `[Assume Direct Control]` at any time to play first/third-person.
