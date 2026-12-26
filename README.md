# RIDGELINE GP — 3D Motorcycle Racing · Circuito de Jerez

Ride a **BMW S1000RR** around a photoreal **Circuito de Jerez – Ángel Nieto** in
your browser. Manual clutch, six-speed quickshifter, rev-matching, race-splits
timing, PBR clearcoat paint, heat-blued exhausts, glowing brake discs — all
built with Three.js and zero runtime dependencies beyond the vendored library.

**Play:** <https://amriteditss-tech.github.io/bike-therapy/>

## Features

### Graphics
- **Photoreal PBR**: every material on the ingested models is upgraded at
  runtime to `MeshPhysicalMaterial` — clearcoat lacquer over the M-livery
  paint, anisotropic brushed-metal fork stanchions, physical `transmission`
  glass windscreen (Ultra/High tiers), micro-roughness rubber.
- **Custom GLSL**: a procedural heat-bluing/titanium-temper shader on the
  exhaust driven by live engine temperature + RPM, and a brake-disc thermal
  glow that shifts the rotors from cold steel to cherry orange under braking.
- **IBL + shadows**: `THREE.Sky` (Preetham atmospheric model) rendered through
  `PMREMGenerator` for image-based lighting, a tight-frustum PCF-soft sun that
  follows the bike, `FogExp2` for Andalusian haze.
- **Post-processing** (`EffectComposer`): ACES tone mapping, quality-tiered
  `SSAO`, selective `UnrealBloom` for lights/rotors/backfire, plus a custom
  grade pass combining chromatic aberration, vignette and speed-driven radial
  blur.
- **Asphalt detail**: 16× anisotropic filtering across every road texture and a
  multi-scale procedural grain bump map on the racing surface.

### Simulation
- **Fixed-timestep physics** (120 Hz) decoupled from `requestAnimationFrame`,
  quaternion orientation math.
- **Motorcycle dynamics**: Pacejka Magic-Formula tyre grip with combined-grip
  (friction-circle) limits, lean-driven cornering (`v²/g` yaw rate), rake-angled
  steering geometry, longitudinal load transfer, brake dive / acceleration squat
  through damped fork + swingarm travel, aero drag with tuck, track-limits
  barriers, low-side detection when grip runs out.
- **Drivetrain**: torque-curve inline-four, friction-zone clutch (auto launch
  assist, or hold the lever and do it yourself), six-speed sequential box with
  quickshifter ignition cut, auto-blip downshifts, over-rev protection, rev
  limiter, engine braking, stall + kill switch, backfire pops on throttle snaps.
- **Race timing**: configurable 1/3/5-lap races with live lap/sector splits,
  personal bests persisted in `localStorage`.

### Ride
- **Controls**: keyboard (W/S/A/D, E/Q shift, C clutch, X kill, R reset, V
  camera), multitouch buttons, gamepad (triggers + stick + face buttons).
- **Garage**: 3D turntable studio with three lighting rigs, livery / setup
  (Race · Wet · Top Speed) / race-distance / graphics-quality selectors.
- **Audio**: 100% procedural Web Audio — stacked-sawtooth engine synth at the
  true firing frequency, filtered intake rasp, waveshaper growl, wind noise,
  scheduled backfire crackle, sector/lap chimes. No samples downloaded.
- **Rider**: procedural leathered rider with speed-driven tuck and lean-driven
  hang-off + knee-out, hands locked to the grips.

## Controls

| Action | Keyboard | Touch | Gamepad |
| --- | --- | --- | --- |
| Throttle / Brake | `W` `S` or arrows | THROTTLE / BRAKE | RT / LT |
| Steer / lean | `A` `D` | ◀ ▶ | left stick |
| Shift up / down | `E` / `Q` | ▲ / ▼ | A / B |
| Clutch (hold) | `C` | CLUTCH | — |
| Kill switch | `X` | KILL | Y |
| Reset bike | `R` | RESET | X |
| Camera | `V` | — | — |
| Pause | `Esc` / `P` | ⏸ | — |

## Asset pipeline

All 3D models are ingested from the local model library by
[`tools/ingest_models.py`](tools/ingest_models.py):

```bash
python3 tools/ingest_models.py scan                 # catalog the model library
python3 tools/ingest_models.py ingest --only bike,jerez,traffic
```

The pipeline centres and grounds pivots, normalises scale to metres, resizes
textures (≤1024 px), welds and Draco-compresses geometry, extracts the Jerez
centerline from the road-mesh boundary loops, and writes the
`vehicles.json` manifest (dimensions, rig hints, material groups, physics
parameters, liveries, garage setups) that the game's `ModelRig` consumes.

Shipped assets (after optimisation):

| Asset | Source | Shipped | Triangles |
| --- | --- | --- | --- |
| BMW S1000RR 2019 | `model.zip` → 47.6 MB GLB | **5.9 MB** Draco GLB | 272k |
| Circuito de Jerez | 77.1 MB GLB | **5.4 MB** Draco GLB | 179k |

## Development

```bash
npm test          # 56 Node tests: track math, physics, rig, input, manifest, UI, game
npm start         # local static server (python3 server.py)
```

No bundler, no npm install for the app itself: Three.js r160 is vendored in
`vendor/` and mapped through an import map; addons (GLTFLoader, DRACOLoader,
Sky, EffectComposer suite) are vendored in `vendor/addons/`, and the Draco
decoder in `vendor/draco/`.

### Quality tiers
- **Ultra** — SSAO, bloom, transmission glass, 2048² shadows, DPR ≤ 2.
- **High** — bloom + transmission glass, no SSAO (default on capable devices).
- **Balanced** — no post passes, 1024² shadows, DPR 1.

The tier is auto-detected on first load and switchable live in the garage.

### Testing
`node --test` covers the Jerez centerline math (geometry, projection,
curvature, sectors), the full motorcycle simulation (launch, limiter, clutch,
quickshift/blip, braking g, barriers, lap/sector timing — including a complete
bot-driven Jerez lap), the ModelRig (material kinds, wheel/steering/fork/
swingarm pivots, disc glow, livery tint), the input layer and the Game state
machine end-to-end (grid → racing → results with a real race).

## Limitations
- WebGL rendering is validated structurally (module graph, shaders compile at
  load time on device) — the automated test environment has no GPU.
- The AI traffic/trackside instancing hooks are prepared in `vehicles.json`
  (`traffic` targets) but traffic cars are not enabled in gameplay yet.

## License
See [LICENSE](LICENSE).
