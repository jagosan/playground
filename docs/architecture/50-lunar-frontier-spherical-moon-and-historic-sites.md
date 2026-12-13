# Architecture 50: True-Scale Spherical Moon, Real Geography & Historic Sites

## Coordinate & Precision Pipeline
```
  [ Server / CPU Float64 ]                [ Babylon.js GPU Float32 ]
  Selenographic (lat, lon, alt)           Floating-Origin Local ENU Frame
         │                                       ▲
         ▼                                       │  (P_ecef - Origin_ecef) -> ENU
  PCPF ECEF (X, Y, Z) @ R=1,737.4 km ────────────┘  (Rebased every >500m move)
```

## Technology Stack Impact
- **Keep:** Babylon.js (WebGL2/WebGPU), TypeScript, Fastify + `ws`.
- **Migrate:**
  1. **Floating-Origin Rendering** to eliminate `Float32` precision jitter at $1.737 \times 10^6\,\text{m}$.
  2. **Dynamic ENU Tangent-Frame Gravity/Camera** replacing fixed `+Z` world-up.
  3. **6-Face Cube-Sphere Quadtree (CDLOD)** streaming LRO LOLA DEM + procedural micro-relief.

## Historic Preservation Zones (`HistoricSites.ts`)
- **Apollo 11 Tranquility Base (`0.67408° N, 23.47297° E`):** 2,000 m advisory perimeter + 150 m hard exclusion barrier (blocks mining/claims/entry).
- **CNSA Heritage Sites:** Chang'e 3/Yutu (`44.1214° N, 19.5116° W`), Chang'e 4/Yutu-2 (`45.4561° S, 177.5885° E`), Chang'e 5 & Chang'e 6.
