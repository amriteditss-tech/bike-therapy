import * as THREE from 'three';
import { Input } from './input.js';
import { AudioEngine } from './audio.js';
import { GameUI } from './ui.js';
import { Game } from './game.js';

const SAVE_KEY = 'ridgeline.save.v1';
const DEFAULT_SAVE = { bestScore: 0, bestDistance: 0, runs: 0, sound: true };

function loadSave() {
  try {
    const raw = localStorage.getItem(SAVE_KEY);
    if (!raw) return { ...DEFAULT_SAVE };
    const data = JSON.parse(raw);
    return {
      bestScore: Math.max(0, Math.floor(Number(data.bestScore) || 0)),
      bestDistance: Math.max(0, Math.floor(Number(data.bestDistance) || 0)),
      runs: Math.max(0, Math.floor(Number(data.runs) || 0)),
      sound: data.sound !== false,
    };
  } catch {
    return { ...DEFAULT_SAVE };
  }
}

function showFatal(message) {
  const loading = document.getElementById('screen-loading');
  if (!loading) return;
  loading.innerHTML = '';
  const title = document.createElement('p');
  title.className = 'loader-word';
  title.textContent = 'RIDGELINE';
  const text = document.createElement('p');
  text.className = 'loader-small';
  text.style.maxWidth = '32ch';
  text.style.textAlign = 'center';
  text.style.lineHeight = '1.55';
  text.textContent = message;
  loading.append(title, text);
  document.body.dataset.state = 'fatal';
}

/** Faces are needed before the World paints its gate banners onto canvases. */
async function loadFonts() {
  if (!document.fonts?.load) return;
  try {
    await Promise.all([
      document.fonts.load('400 24px Bungee'),
      document.fonts.load('700 16px Outfit'),
      document.fonts.load('800 16px Outfit'),
    ]);
    await document.fonts.ready;
  } catch {
    // System fallback fonts are fine if the browser refuses the Font Loading API.
  }
}

async function boot() {
  const canvas = document.getElementById('game-canvas');
  const save = loadSave();
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false;

  await loadFonts();

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
      alpha: false,
      stencil: false,
    });
  } catch (error) {
    console.error('WebGL init failed', error);
    showFatal('RIDGELINE needs WebGL to draw its 3D ridge. Try enabling hardware acceleration or opening the game in a newer browser.');
    return;
  }

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.04;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(
    63,
    window.innerWidth / Math.max(1, window.innerHeight),
    0.1,
    1500,
  );
  camera.position.set(10, 4, -8);

  const audio = new AudioEngine(save.sound);
  let game = null;
  let ui = null;
  let input = null;

  /* ----------------------------- actions ----------------------------- */

  function beginRide() {
    if (!game) return;
    audio.unlock();
    audio.setEnabled(save.sound);
    game.startRun();
  }

  function handlePauseKey() {
    if (!game) return;
    if (game.state === 'playing') {
      game.pauseRun();
    } else if (game.state === 'paused') {
      audio.unlock();
      game.resumeRun();
    } else if (game.state === 'menu' && ui?.howOpen) {
      audio.play('back');
      ui.closeHow();
    }
  }

  function toggleSound() {
    save.sound = !save.sound;
    audio.setEnabled(save.sound);
    audio.unlock();
    if (save.sound) audio.play('click');
    ui?.setSound(save.sound);
    try {
      localStorage.setItem(SAVE_KEY, JSON.stringify(save));
    } catch {
      /* storage can be unavailable in private mode */
    }
  }

  const handlers = {
    onStart: () => beginRide(),
    onResume: () => {
      audio.unlock();
      game?.resumeRun();
    },
    onRestart: () => beginRide(),
    onQuit: () => {
      audio.unlock();
      audio.play('back');
      game?.enterMenu();
    },
    onAgain: () => beginRide(),
    onMenu: () => {
      audio.unlock();
      audio.play('back');
      game?.enterMenu();
    },
    onPauseToggle: () => {
      audio.unlock();
      game?.togglePause();
    },
    onSoundToggle: () => toggleSound(),
  };

  ui = new GameUI(handlers);
  ui.setSound(save.sound);
  ui.updateBest({ score: save.bestScore, distance: save.bestDistance, runs: save.runs });

  input = new Input({
    onPause: handlePauseKey,
    onAnyInput: () => audio.unlock(),
  });

  game = new Game({ scene, camera, input, audio, ui, reducedMotion });
  input.setPlayingGuard(() => game.state === 'playing');

  audio.setEnabled(save.sound);

  /* ----------------------------- run persistence ----------------------------- */

  game.onRunEnd = (summary) => {
    const isNewBest = summary.score > save.bestScore;
    save.bestScore = Math.max(save.bestScore, summary.score);
    save.bestDistance = Math.max(save.bestDistance, summary.distance);
    save.runs += 1;
    try {
      localStorage.setItem(SAVE_KEY, JSON.stringify(save));
    } catch {
      /* ignore quota / privacy errors */
    }

    ui.updateBest({ score: save.bestScore, distance: save.bestDistance, runs: save.runs });
    ui.showSummary({ ...summary, isNewBest });

    if (isNewBest && summary.score > 0) {
      window.setTimeout(() => {
        if (game.state === 'over') audio.play('newbest');
      }, 420);
    }
  };

  /* ----------------------------- input + viewport glue ----------------------------- */

  window.addEventListener('keydown', (e) => {
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.code !== 'KeyM') return;
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || e.target?.isContentEditable) return;
    e.preventDefault();
    toggleSound();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && game.state === 'playing') game.pauseRun();
  });

  function resize() {
    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    ui._syncTouch?.();
  }
  window.addEventListener('resize', resize);
  window.addEventListener('orientationchange', () => window.setTimeout(resize, 140));
  resize();

  /* ----------------------------- main loop ----------------------------- */

  let last = performance.now();
  let elapsed = 0;
  let revealed = false;

  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    if (game.state === 'playing') game.pauseRun();
  });
  canvas.addEventListener('webglcontextrestored', () => {
    last = performance.now();
  });

  function frame(now) {
    requestAnimationFrame(frame);

    let dt = (now - last) / 1000;
    last = now;
    if (!Number.isFinite(dt) || dt < 0) dt = 0;
    dt = Math.min(dt, 0.05); // avoid giant catch-up steps after a hidden tab
    elapsed += dt;

    // Enter starts / resumes when no button has keyboard focus.
    if (input.consumeConfirm()) {
      if (game.state === 'menu') {
        if (ui.howOpen) {
          audio.play('back');
          ui.closeHow();
        } else {
          beginRide();
        }
      } else if (game.state === 'over') {
        beginRide();
      } else if (game.state === 'paused') {
        audio.unlock();
        game.resumeRun();
      }
    }

    game.update(dt, elapsed);
    audio.update();
    renderer.render(scene, camera);

    if (!revealed) {
      revealed = true;
      game.enterMenu();
      document.body.classList.add('is-ready');
    }
  }

  requestAnimationFrame(frame);

  /* ----------------------------- offline support ----------------------------- */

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
  console.error(error);
  showFatal('Something went wrong while warming up the trail. Reload the page to try again.');
});
