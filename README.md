# RIDGELINE — 3D Downhill Bike Game

A fast, free, golden-hour 3D downhill mountain-bike game that runs entirely in your browser.
Carve a procedurally generated ridge, launch off kickers, spin 360s and backflips, grab golden
rings, blast through checkpoint gates and beat the clock. Keyboard or touch. No installs, no
accounts, no build step, no third-party CDN.

![RIDGELINE icon](icons/icon-512.png)

## Play

Once GitHub Pages is enabled for this repository, the game is live at:

```
https://<your-github-username>.github.io/<repository-name>/
```

Or play locally (see below). The game is a static site, so any static host works (GitHub Pages,
Netlify, Cloudflare Pages, a USB stick on a local server…).

## Controls

| Action | Keyboard | Touch |
| --- | --- | --- |
| Steer / carve | `A` `D` or `←` `→` | ◀ ▶ |
| Pedal harder | `W` or `↑` | auto-pedal |
| Brake | `S` or `↓` | BRAKE |
| Jump / hop | `Space` | JUMP |
| Nitro boost (hold) | `Shift` | BOOST |
| Air spin (hold) | `A` / `D` or `←` / `→` | ◀ ▶ |
| Backflip (hold) | `W` / `↑` or `F` | FLIP |
| Frontflip (hold) | `S` / `↓` | BRAKE |
| Pause / resume | `Esc` or `P` | pause button |
| Mute / unmute | `M` | sound button |
| Start / confirm | `Enter` | tap a button |

On touch screens the bike pedals automatically unless you hold BRAKE, so there is no throttle
button on a phone. Auto-pedal never triggers air tricks — hold FLIP to backflip.

## How to play

- **The clock starts at 55 seconds.** The run ends when it reaches zero.
- **Gates** every 260 m add **+13 seconds**, **+300 × multiplier** points and +12 nitro.
- **Golden rings** give **+50 × multiplier** points, +7 nitro and one combo step.
- **Orange flags** mark kickers. Hit the ramp near the centre at speed (nitro helps) and the lip
  launches you automatically. Tapping JUMP on a ramp gives an extra pop.
- **Tricks** are scored on a clean landing:
  - 360 spin — 320 pts
  - Backflip or frontflip — 650 pts
  - Spin + flip in one jump — 1,220 pts plus the trick gets a combo name like `BACKFLIP 360`
  - Big air (over ~1 second of hang time) — 120 pts
- **Combos:** every ring, trick, big air and gate adds one to the combo counter. The multiplier is
  `1 + floor(combo / 3)`, capped at **x5**. Crash and the combo (and multiplier) resets.
- **Landing:** let go of the trick inputs before touchdown and the rider auto-levels toward the
  nearest full rotation. Land while still mid-spin and you wipe out.
- **Crashes:** hitting a rock, log or stump (or landing sideways) costs **−3 seconds**, plays a
  short tumble and puts you back on the trail a few metres uphill with brief invulnerability.
- **Distance** scores `0.8 × multiplier` per metre, continuously.
- **Nitro** drains while held (31 m/s top speed vs 23.5 pedalling / 17.5 coasting / 5.5 braking).
  Refill it with rings, tricks and gates.

Your best score, longest ride and run count are saved in `localStorage`.

## Run it locally

Everything is static files. Any web server works — the project ships with a tiny Python
standard-library server that sets the right MIME types and no-cache headers for development.

```bash
# Python 3.9+ (no pip packages needed)
python3 server.py                 # http://localhost:8000 and opens your browser
python3 server.py --port 9000     # different port
python3 server.py --no-open       # don't launch a browser
python3 server.py --host 0.0.0.0  # let phones on the same Wi-Fi connect
```

Or with the included npm script (npm is only a shortcut here; there are no dependencies):

```bash
npm start
```

> Opening `index.html` directly via `file://` will not work because browsers block ES modules and
> WebGL texture loads on `file://`. Use the local server or a hosted URL.

Requirements: a modern browser with WebGL and ES modules (Chrome, Edge, Firefox, Safari).

## Tests

The logic is tested headlessly with Node's built-in test runner (no npm installs, no browser, no
Playwright). The simulation tests build the real Three.js world in Node with a tiny DOM stub.

```bash
npm test
# or: node --test tests/*.test.mjs
```

What is covered:

- `tests/track.test.mjs` — trail curve, kicker shape, terrain blending, deterministic chunk layout,
  gate/kicker placement, collision helpers, trick rotation math.
- `tests/game.test.mjs` — boot/menu/start flow, HUD values, timer and results, kicker launches,
  backflips, 360s, mixed tricks, big air, sloppy-landing crashes, obstacle crashes and respawn,
  gates, rings, pause/resume, speed/boost tuning, chunk streaming, and a 150-second random-input
  fuzz run that checks for NaN, sunk riders and broken invariants.
- `tests/input.test.mjs` — keyboard mapping, edge-triggered jump/confirm, focused-button rules,
  multitouch buttons and the touch auto-pedal guard.

## Project layout

```
Bikegame/
├── index.html                  Markup: canvas, HUD, overlays, touch controls, import map
├── css/style.css               All styling (glass HUD, screens, responsive/touch layouts)
├── js/
│   ├── main.js                 Boot: renderer, scene, save data, input glue, main loop, PWA
│   ├── game.js                 Run state machine, physics, tricks, scoring, camera
│   ├── world.js                Procedural scenery: sky, mountains, terrain, props, rings, gates
│   ├── rider.js                Low-poly bike + rider model and animation
│   ├── track.js                Trail math, kicker/terrain functions, chunk layouts, collisions
│   ├── input.js                Keyboard + multitouch controls
│   ├── audio.js                Procedural Web Audio music, engine and sound effects
│   ├── particles.js            Pooled particle system (dust, sparks, confetti)
│   └── ui.js                   DOM overlay controller
├── vendor/three.module.min.js  Three.js r160 (MIT), vendored so the game works offline
├── fonts/                      Bungee + Outfit (SIL OFL) and their licence files
├── icons/                      App icons (SVG + PNG, generated by tools/make_icons.py)
├── tools/make_icons.py         Pure-stdlib PNG icon generator
├── server.py                   Local dev server (Python standard library only)
├── sw.js                       Service worker for offline play
├── manifest.webmanifest        PWA manifest
├── tests/                      Node test runner suites + headless harness
└── .github/workflows/pages.yml GitHub Actions workflow that tests and deploys to Pages
```

## Deploying to GitHub Pages

The workflow in `.github/workflows/pages.yml` runs the tests and publishes the repository root
whenever you push to `main`. In the repository settings, set **Pages → Build and deployment →
Source** to **GitHub Actions** once. See the Termux guide for the full copy-paste walkthrough.

## Tech notes

- **No bundler, no npm packages.** ES modules load directly in the browser; an import map maps
  `three` to the vendored file. Node is only used for the test runner.
- **Procedural everything.** The trail, terrain ribbon, trees, rocks, gates and sky are generated
  in code; the only image assets are the four app icons. Textures and gate banners are painted to
  canvas at runtime. Sound effects and music are synthesised with the Web Audio API.
- **Chunk streaming.** The ridge is endless. Scenery is built in 90 m chunks a few chunks ahead of
  the rider and disposed behind, so memory stays flat no matter how far you ride.
- **PWA.** `manifest.webmanifest` + `sw.js` let you install the game and play offline after the
  first visit (service workers require HTTPS or localhost).

## Credits & licences

- Game code and artwork: MIT (see [LICENSE](LICENSE)).
- [Three.js](https://threejs.org/) r160 — MIT.
- [Bungee](https://fonts.google.com/specimen/Bungee) — SIL Open Font License 1.1 (`fonts/OFL-Bungee.txt`).
- [Outfit](https://fonts.google.com/specimen/Outfit) — SIL Open Font License 1.1 (`fonts/OFL-Outfit.txt`).

Ride hard. Land clean.
