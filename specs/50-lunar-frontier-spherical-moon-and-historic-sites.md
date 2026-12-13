# Spec 50: Lunar Frontier — True-Scale Spherical Moon, Real Geography & Historic Preservation Sites

> **Target Systems:** `games/lunar-frontier/src/world/SphericalLunarCoords.ts` (new), `games/lunar-frontier/src/world/LunarDEMProvider.ts` (new), `games/lunar-frontier/src/world/HistoricSites.ts` (new), `games/lunar-frontier/src/world/LunarWorldGenerator.ts`, `games/lunar-frontier/src/engine/WorldScene.ts`, `games/lunar-frontier/src/engine/CameraRig.ts`, `games/lunar-frontier/src/physics/TraversalPhysics.ts`.  
> **Platforms:** WebGL2/WebGPU Client + Authoritative Server.  
> **Preceding Specs:** Spec 25 (12 km Horizon Skirt), Spec 29 (Radio Tower), Spec 47 (Cloud Shards).  
> **Verification Suite:** `games/lunar-frontier/scripts/smoke-spec50-spherical-moon.ts` (geodesic math, floating-origin rebasing, DEM sampling, and Apollo/Chang'e geofence gates under `NullEngine`).

---

## 1. Executive Summary & Long-Term Vision

Currently, Lunar Frontier simulates a flat local tangent plain (`x, y` meters, `z` up) with a 12 km horizon skirt. This long-term specification transitions the world into an **actual 3D sphere** matching the **true size and geography of Earth's Moon**:
- **Mean Lunar Radius:** $R_\text{moon} = 1,737,400\,\text{m}$ ($1,737.4\,\text{km}$; circumference $\approx 10,916\,\text{km}$).
- **Real Lunar Geography:** Elevation and terrane classification driven by real lunar altimetry (NASA LRO LOLA / Kaguya DEM tiles) blended with deterministic high-frequency procedural crater/regolith micro-relief.
- **Historic Preservation Zones & Artifacts:**
  - **Apollo 11 — Tranquility Base (`0.67408° N, 23.47297° E`):** Protected by an active **Heritage Exclusion Barrier** (keep-out geofence + holographic perimeter markers + telemetry plaque) preventing mining or rover tracks from disturbing the historic site.
  - **Chinese Lunar Exploration Artifacts:** Accurate-coordinate landmarks for **Chang'e 3 / Yutu** (`44.1214° N, 19.5116° W`, Mare Imbrium), **Chang'e 4 / Yutu-2** (`45.4561° S, 177.5885° E`, Von Kármán crater on the Far Side), and **Chang'e 5 / Chang'e 6** sample-return sites.

---

## 2. Technology Stack Impact Analysis ("Does This Change Our Early Tech Choices?")

### 2.1 Short Answer: Keep Babylon.js & Fastify/TS — Change Coordinate & Terrain Architecture
We **do NOT need to abandon Babylon.js (WebGL2/WebGPU) or TypeScript/Fastify**. Babylon.js supports large-world rendering, custom vertex buffers, and thin instances cleanly. However, moving from a 12 km flat plane to a $1,737.4\,\text{km}$ sphere **breaks three foundational assumptions** from Specs 12–39 and requires an explicit architectural migration:

1. **32-Bit GPU `Float32` Precision Jitter (Critical):**
   - WebGL/WebGPU vertex positions and shader matrices use `Float32` (only ~7 decimal digits of precision). At $R = 1,737,400\,\text{m}$, $1\,\text{ULP} \approx 0.125\text{--}0.25\,\text{m}$, causing severe **camera shake, Z-fighting, and suit/buggy vertex jitter**.
   - **Required Change:** Adopt **Floating-Origin (Camera-Relative) Rendering**. Store all authoritative positions on CPU & Server in **64-bit `Float64` Planet-Centered Planet-Fixed (PCPF) ECEF `(X, Y, Z)`** or **Selenographic `(latDeg, lonDeg, altM)`**. Before rendering, subtract the local `originECEF` (rebased whenever the camera moves $>500\,\text{m}$ from local `(0,0,0)`) so all Babylon.js meshes live within $[-1000, +1000]\,\text{m}$ of origin with sub-millimeter precision.

2. **Fixed `+Y` Up vs. Radial Spherical Normal $\hat{r}$:**
   - Currently `TraversalPhysics.ts`, `CameraRig.ts`, `AstronautSuit.ts`, and `OpenBuggy.ts` hardcode world `z` as up (`worldToBabylon(x, y, z) -> (x, z, -y)`).
   - **Required Change:** Introduce a **Local Tangent Frame (ENU: East-North-Up)** anchored at the current floating origin. Within a $1\,\text{km}$ physics bubble, local `z` remains radial-up with $<0.3\,\text{m}$ curvature drop; as the player traverses across the globe, the local ENU basis rotates smoothly along the sphere normal $\hat{r} = \vec{P}/\|\vec{P}\|$ (updating gravity direction $\vec{g} = -g_\text{moon}\hat{r}$ and `CameraRig` up-vector).

3. **Terrain Generation: Flat Grid $\to$ Cube-Sphere Quadtree (CDLOD) + Real DEM:**
   - `LunarWorldGenerator.ts` cannot pre-generate a 10,916 km circumference mesh.
   - **Required Change:** Replace the static terrain + 12 km skirt with a **6-Face Cube-Sphere Quadtree** (LOD 0 global orbital sphere $\to$ LOD 14 sub-meter surface patches around active cameras). Sample a compact quantized **LRO LOLA global DEM** (e.g. 16 ppd / ~1.9 km base resolution, ~4–8 MB binary asset) for true maria (Mare Tranquillitatis, Oceanus Procellarum, Mare Imbrium, South Pole–Aitken Basin) and highlands, layered with deterministic simplex/crater micro-relief at close range.

---

## 3. Accurate Geography & Historic Preservation Sites

### 3.1 Selenographic Coordinate System
- Standard IAU Moon 2000 Mean Earth / Polar Axis frame (`lat` $\in [-90^\circ, +90^\circ]$, `lon` $\in [-180^\circ, +180^\circ]$).
- Great-circle geodesic distance: $d = R_\text{moon} \cdot \Delta\sigma$ via Haversine/Vincenty; existing `LunarWorldGenerator` coordinates `(x, y)` can map cleanly to a starter sector centered near Mare Tranquillitatis or Sinus Medii (`0° N, 0° E`) for backward compatibility.

### 3.2 Historic Preservation Barrier — Apollo 11 Tranquility Base
- **Coordinates:** `0.67408° N, 23.47297° E` (Mare Tranquillitatis).
- **Preservation Mechanics (`HistoricSites.ts`):**
  - **Outer Advisory Perimeter ($R = 2,000\,\text{m}$):** Subtle holographic boundary pylons + HUD comms notice: *"Entering NASA/International Lunar Heritage Zone — Tranquility Base (1969). No Mining / No Surface Disturbance."*
  - **Inner Exclusion Barrier ($R = 150\,\text{m}$):** Hard physics & server claim barrier (`CLAIM` / `MINE` / buggy entry blocked with gentle repulsive forcefield and non-destructive stop) preserving the **Eagle Lunar Module descent stage**, **EASEP seismometer & laser retroreflector**, **US Flag**, and **historic bootprint tracks** visible from the observation perimeter.

### 3.3 Chinese Lunar Exploration Artifacts (CNSA Heritage Sites)
Rendered as accurate-coordinate procedural monuments with inspection plaques and low-power telemetry beacons:
- **Chang'e 3 & Yutu Rover (`44.1214° N, 19.5116° W` — Mare Imbrium):** Gold-foil multi-legged lander + 6-wheeled Yutu rover artifact + UV telescope mast.
- **Chang'e 4 & Yutu-2 Rover (`45.4561° S, 177.5885° E` — Von Kármán Crater, Far Side):** Historic first Far-Side soft landing site + Yutu-2 track arc + Queqiao relay link indicator.
- **Chang'e 5 (`43.0576° N, 51.9161° W` — Mons Rümker) & Chang'e 6 (`41.6385° S, 153.9852° W` — Apollo Basin):** Sample-return descent stages with core-drill collars and commemorative markers.

---

## 4. Phased Implementation Plan

### Phase 1: Selenographic Math, PCPF Float64 & Floating-Origin Rebasing (`SphericalLunarCoords.ts`)
- Implement `latLonAltToECEF`, `ecefToLatLonAlt`, great-circle distance, ENU tangent basis, and `FloatingOriginManager` with unit tests verifying $<10^{-4}\,\text{m}$ precision at $1,737.4\,\text{km}$.

### Phase 2: Cube-Sphere Quadtree & LRO LOLA DEM Streaming (`LunarDEMProvider.ts`, `WorldScene.ts`)
- Bundle compact quantized global LOLA DEM (`public/data/moon_lola_16ppd.bin` + deterministic procedural fallback for headless CI) and implement 6-face cube-sphere LOD terrain chunks.

### Phase 3: Tangent-Frame Physics & Camera Migration (`TraversalPhysics.ts`, `CameraRig.ts`, `AstronautSuit.ts`, `OpenBuggy.ts`)
- Migrate physics gravity/up-vector and camera orientation to dynamic ENU tangent frames with seamless origin rebasing during high-speed buggy traversal or orbital flight.

### Phase 4: Historic Sites & Preservation Barriers (`HistoricSites.ts`, `LunarServer.ts`)
- Place **Apollo 11 Tranquility Base** (with 2,000 m advisory + 150 m hard exclusion barrier) and **Chang'e 3/4/5/6 + Yutu/Yutu-2** procedural landmarks at true selenographic coordinates; enforce claim/mining exclusion on `LunarServer`.

### Phase 5: Headless Spherical & Heritage Verification (`smoke-spec50-spherical-moon.ts`)
- Verify spherical circumference/radius accuracy, floating-origin jitter elimination, seamless antipodal traversal, Apollo 11 barrier enforcement, and Chang'e artifact placement under `NullEngine`.
