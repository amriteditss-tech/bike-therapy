import * as THREE from 'three';
import { Input } from './input.js';
import { AudioEngine } from './audio.js';
import { GameUI } from './ui.js';
import { Game } from './game.js';
import { AssetLibrary } from './assets.js';
import { World, QUALITY_TIERS } from './world.js';

/** Visible in the fatal panel so stale cached builds are easy to spot. */
const BUILD = '2026-12-26.1';
const SAVE_KEY = 'ridgeline-gp.save.v1';
const DEFAULT_SAVE = {
  bestLap: 0,
  races: 0,
  topSpeed: 0,
  sound: true,
  quality: null, // auto-detect on first run
  livery: 0,
  setup: 'race',
  laps: 3,
};

function loadSave() {
  try {
    const raw = localStorage.getItem(SAVE_KEY);
    if (!raw) return { ...DEFAULT_SAVE };
    const data = JSON.parse(raw);
    return {
      bestLap: Math.max(0, Number(data.bestLap) || 0),
      races: Math.max(0, Math.floor(Number(data.races) || 0)),
      topSpeed: Math.max(0, Number(data.topSpeed) || 0),
      sound: data.sound !== false,
      quality: data.quality || null,
      livery: Math.max(0, Math.floor(Number(data.livery) || 0)),
      setup: data.setup || 'race',
      laps: [1, 3, 5].includes(data.laps) ? data.laps : 3,
    };
  } catch {
    return { ...DEFAULT_SAVE };
  }
}

function persist(save) {
  try {
    localStorage.setItem(SAVE_KEY, JSON.stringify(save));
  } catch {
    /* private mode / quota — persistence is optional */
  }
}

function detectQuality() {
  const mem = navigator.deviceMemory || navigator.hardwareConcurrency || 4;
  const dpr = window.devicePixelRatio || 1;
  const coarse = window.matchMedia?.('(pointer: coarse)')?.matches ?? false;
  if (mem >= 8 && dpr <= 2 && !coarse) return 'ultra';
  if (mem >= 6) return 'high';
  return coarse ? 'balanced' : 'high';
}

function showFatal(message, error = null) {
  const loading = document.getElementById('screen-loading');
  if (!loading) return;
  loading.innerHTML = '';
  const title = document.createElement('p');
  title.className = 'loader-word';
  title.textContent = 'RIDGELINE GP';
  const text = document.createElement('p');
  text.className = 'loader-small';
  text.style.maxWidth = '34ch';
  text.style.textAlign = 'center';
  text.style.lineHeight = '1.6';
  text.textContent = message;

  const nodes = [title, text];
  if (error) {
    const detail = document.createElement('pre');
    detail.className = 'loader-error';
    detail.style.cssText =
      'max-width:46ch;margin:0;padding:10px 12px;border-radius:8px;background:rgba(0,0,0,0.35);' +
      'font:11px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;color:#ffc2b4;text-align:left;' +
      'white-space:pre-wrap;word-break:break-word;user-select:text;-webkit-user-select:text';
    const stage = error.stage ? `stage=${error.stage}\n` : '';
    const head = `${error.name || 'Error'}: ${error.message || String(error)}`;
    const stack = String(error.stack || '')
      .split('\n')
      .filter((line) => /js\/|vendor\//.test(line) && !line.includes('showFatal'))
      .slice(0, 2)
      .join('\n');
    detail.textContent = `${head}\n${stage}${stack ? stack + '\n' : ''}build ${BUILD}`;
    nodes.push(detail);
  }

  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'btn btn-primary';
  retry.textContent = 'RELOAD';
  retry.addEventListener('click', () => window.location.reload());
  nodes.push(retry);

  const wrap = document.createElement('div');
  wrap.style.cssText = 'display:flex;flex-direction:column;align-items:center;gap:14px;padding:20px;max-width:92vw';
  wrap.append(...nodes);
  loading.append(wrap);
  document.body.dataset.state = 'fatal';
}

/** Runs a boot step and tags any thrown error with the step name. */
async function step(name, fn) {
  try {
    return await fn();
  } catch (error) {
    if (error && typeof error === 'object' && !error.stage) error.stage = name;
    throw error;
  }
}

async function boot() {
  const canvas = document.getElementById('game-canvas');
  const save = loadSave();
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false;
  let quality = save.quality || detectQuality();
  if (!QUALITY_TIERS[quality]) quality = detectQuality();
  console.info(`[RIDGELINE GP] build ${BUILD} · quality ${quality}`);

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: quality !== 'balanced',
      powerPreference: 'high-performance',
      alpha: false,
      stencil: false,
    });
  } catch (error) {
    console.error('WebGL init failed', error);
    showFatal(
      'RIDGELINE GP needs WebGL to draw the Jerez circuit. Try enabling hardware acceleration or a newer browser.',
      error,
    );
    return;
  }

  const tier = QUALITY_TIERS[quality];
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, tier.pixelRatioCap));
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.06;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(
    58,
    window.innerWidth / Math.max(1, window.innerHeight),
    0.1,
    4000,
  );
  camera.position.set(3.5, 1.4, 3.5);
  camera.rotation.order = 'YXZ';

  const audio = new AudioEngine(save.sound);
  const handlers = {};
  const ui = new GameUI(handlers);

  const assets = new AssetLibrary();
  await step('assets', () =>
    assets.load({
      base: '.',
      onProgress: ({ frac, label }) => ui.setLoadingProgress({ frac, label }),
    }),
  );

  const world = await step('world', () => {
    const w = new World(renderer, scene, camera, assets, {
      quality,
      reducedMotion,
      maxAnisotropy: 16,
    });
    w.buildMinimap(150, 150);
    return w;
  });

  /* ----------------------------- game + handlers ----------------------------- */

  const game = new Game({
    camera,
    input: null,
    audio,
    ui,
    world,
    manifest: assets.manifest,
    save,
    reducedMotion,
  });
  game.selection.liveryIndex = save.livery;
  game.selection.setupId = save.setup;
  game.selection.laps = save.laps;

  const input = new Input({
    onPause: () => game.togglePause(),
    onAnyInput: () => audio.unlock(),
  });
  input.setPlayingGuard(() => game.state === 'racing' || game.state === 'grid');
  game.input = input;

  Object.assign(handlers, {
    onStart: () => {
      audio.unlock();
      audio.play('click');
      game.startRace();
    },
    onResume: () => {
      audio.unlock();
      game.resumeRace();
    },
    onRestart: () => {
      audio.unlock();
      game.startRace();
    },
    onAgain: () => {
      audio.unlock();
      game.startRace();
    },
    onQuit: () => {
      audio.unlock();
      audio.play('back');
      game.quitToMenu();
      refreshGarage();
    },
    onMenu: () => {
      audio.unlock();
      audio.play('back');
      game.quitToMenu();
      refreshGarage();
    },
    onPauseToggle: () => {
      audio.unlock();
      game.togglePause();
    },
    onSoundToggle: () => toggleSound(),
    onSelectLivery: (index) => {
      audio.unlock();
      audio.play('click');
      save.livery = game.selectLivery(index) ? index : save.livery;
      persist(save);
    },
    onSelectSetup: (id) => {
      audio.unlock();
      audio.play('click');
      game.selectSetup(id);
      save.setup = id;
      persist(save);
    },
    onSelectLaps: (laps) => {
      audio.unlock();
      audio.play('click');
      game.selection.laps = laps;
      save.laps = laps;
      persist(save);
    },
    onSelectQuality: (q) => {
      audio.unlock();
      audio.play('click');
      save.quality = q;
      persist(save);
      applyQuality(q, true);
    },
  });

  function refreshGarage() {
    ui.buildGarage({
      bike: assets.manifest.bikes[0],
      track: assets.manifest.track,
      garage: assets.manifest.garage,
      selection: game.selection,
      quality,
    });
    ui.updateBest({ bestLap: save.bestLap, races: save.races, topSpeed: save.topSpeed });
  }

  function applyQuality(q, rebuild = false) {
    const t = QUALITY_TIERS[q];
    if (!t) return;
    quality = q;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, t.pixelRatioCap));
    const size = new THREE.Vector2();
    renderer.getSize(size);
    world.composer?.setSize(size.x, size.y);
    if (world.bloomPass) {
      world.bloomPass.enabled = t.bloom;
      world.bloomPass.strength = t.bloomStrength;
    }
    if (world.ssaoPass) world.ssaoPass.enabled = t.ssao;
    if (rebuild) refreshGarage();
  }

  function toggleSound() {
    save.sound = !save.sound;
    audio.setEnabled(save.sound);
    audio.unlock();
    if (save.sound) audio.play('click');
    ui.setSound(save.sound);
    persist(save);
  }

  game.onRunEnd = (summary) => {
    const newBest = !save.bestLap || (summary.bestLap && summary.bestLap < save.bestLap);
    if (newBest && summary.bestLap) save.bestLap = summary.bestLap;
    save.topSpeed = Math.max(save.topSpeed, Math.round(summary.topSpeedKmh || 0));
    save.races += 1;
    persist(save);
    ui.updateBest({ bestLap: save.bestLap, races: save.races, topSpeed: save.topSpeed });
    if (newBest) window.setTimeout(() => audio.play('newbest'), 900);
  };

  /* ----------------------------- keyboard glue ----------------------------- */

  window.addEventListener('keydown', (e) => {
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.code !== 'KeyM') return;
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || e.target?.isContentEditable) return;
    e.preventDefault();
    toggleSound();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && (game.state === 'racing' || game.state === 'grid')) game.pauseRace();
  });

  function resize() {
    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    world.setSize(w, h);
    ui._syncTouch?.();
  }
  window.addEventListener('resize', resize);
  window.addEventListener('orientationchange', () => window.setTimeout(resize, 140));
  resize();

  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    if (game.state === 'racing' || game.state === 'grid') game.pauseRace();
  });

  /* ----------------------------- main loop ----------------------------- */

  let last = performance.now();
  let elapsed = 0;
  let cameraQueued = false;

  function frame(now) {
    requestAnimationFrame(frame);

    let dt = (now - last) / 1000;
    last = now;
    if (!Number.isFinite(dt) || dt < 0) dt = 0;
    dt = Math.min(dt, 0.05);
    elapsed += dt;

    // Enter starts races / resumes; V cycles the race camera.
    if (input.consumeConfirm()) {
      if (game.state === 'menu') {
        if (ui.howOpen) ui.closeHow();
        else {
          audio.unlock();
          game.startRace();
        }
      } else if (game.state === 'over') {
        game.startRace();
      } else if (game.state === 'paused') {
        audio.unlock();
        game.resumeRace();
      }
    }
    if (input.consumeCamera?.() && (game.state === 'racing' || game.state === 'grid')) {
      const label = game.selectCamera();
      ui.popup(label, '', 'teal', true);
    }

    game.update(dt, elapsed);
    world.render();
  }

  /* ----------------------------- go ----------------------------- */

  await step('menu', async () => {
    ui.setSound(save.sound);
    applyQuality(quality);
    refreshGarage();
    game.enterMenu();
  });
  requestAnimationFrame(frame);

  if ('serviceWorker' in navigator) {
    const local = location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    if (local) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch(() => {
          /* offline caching is a progressive enhancement */
        });
      });
    }
  }
}

boot().catch((error) => {
  console.error(`[RIDGELINE GP] boot failed (build ${BUILD})`, error);
  const message =
    error?.stage === 'assets'
      ? 'Could not load the Jerez circuit and bike models. Check your connection and reload to try again.'
      : 'Something went wrong while rolling the bike out of the garage. Reload the page to try again.';
  showFatal(message, error);
});
