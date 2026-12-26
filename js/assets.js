import * as THREE from 'three';
import { GLTFLoader } from '../vendor/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from '../vendor/addons/loaders/DRACOLoader.js';
import { JerezTrack } from './track.js';

/**
 * Asset library — loads vehicles.json, the Draco-compressed GLB models and the
 * Jerez centerline. Progress is reported through an optional callback so the
 * loading screen can show real numbers.
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Fetches with a few retries so a flaky mobile connection does not kill boot. */
async function fetchWithRetry(url, { attempts = 3, cache = 'no-cache' } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await fetch(url, { cache });
      if (!response.ok) {
        const error = new Error(`${url} → HTTP ${response.status}`);
        const retryable = response.status >= 500 || response.status === 408 || response.status === 429;
        if (!retryable) throw Object.assign(error, { retryable: false });
        lastError = error;
      } else {
        return response;
      }
    } catch (error) {
      if (error?.retryable === false) throw error;
      lastError = error;
    }
    if (attempt < attempts - 1) await sleep(350 * (attempt + 1) + Math.random() * 250);
  }
  throw lastError;
}

export class AssetLibrary {
  constructor({ dracoPath = './vendor/draco/' } = {}) {
    this.manifest = null;
    this.dracoPath = dracoPath;
    this.track = null;
    this.trackScene = null;
    this.bikeSpec = null;
    this.bikeScene = null;
    this._gltf = null;
    this._draco = null;
  }

  /** Shared GLTFLoader with the Draco decoder wired up. */
  get gltfLoader() {
    if (!this._gltf) {
      const draco = new DRACOLoader();
      draco.setDecoderPath(this.dracoPath);
      draco.setDecoderConfig({ type: 'wasm' });
      const loader = new GLTFLoader();
      loader.setDRACOLoader(draco);
      this._draco = draco;
      this._gltf = loader;
    }
    return this._gltf;
  }

  async _loadJson(url) {
    const response = await fetchWithRetry(url);
    return response.json();
  }

  /** Loads a GLB, retrying both the file itself and the Draco decoder download. */
  async _loadGltf(url, onProgress) {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await new Promise((resolve, reject) => {
          this.gltfLoader.load(url, resolve, onProgress, reject);
        });
      } catch (error) {
        lastError = error;
        const status = error?.target?.status ?? 0;
        if (status >= 400 && status < 500 && status !== 408 && status !== 429) break;
        // DRACOLoader caches a rejected decoder promise forever; clear it so the retry re-fetches.
        if (this._draco) {
          this._draco.decoderPending = null;
          this._draco.workerSourceURL = '';
        }
        if (attempt < 2) await sleep(450 * (attempt + 1) + Math.random() * 300);
      }
    }
    const reason = lastError?.message || lastError?.type || lastError || 'unknown error';
    throw new Error(`could not load ${url} (${reason})`);
  }

  async load({ base = '.', onProgress = null } = {}) {
    const report = (frac, label) => onProgress?.({ frac, label });
    report(0.02, 'manifest');
    this.manifest = await this._loadJson(`${base}/vehicles.json`);

    report(0.08, 'circuit data');
    const trackSpec = this.manifest.track;
    const centerline = await this._loadJson(base + trackSpec.centerline.replace(/^\.\//, '/'));
    this.track = new JerezTrack(centerline);

    report(0.16, 'Circuito de Jerez');
    const trackUrl = base + trackSpec.model.replace(/^\.\//, '/');
    const trackGltf = await this._loadGltf(trackUrl, (e) => {
      if (e?.total) report(0.16 + 0.42 * (e.loaded / e.total), 'Circuito de Jerez');
    });
    this.trackScene = trackGltf.scene;
    this.trackScale = trackSpec.scale || 1;

    const bikeSpec = this.manifest.bikes.find((b) => b.available) || this.manifest.bikes[0];
    report(0.6, bikeSpec.name);
    const bikeUrl = base + bikeSpec.model.replace(/^\.\//, '/');
    const bikeGltf = await this._loadGltf(bikeUrl, (e) => {
      if (e?.total) report(0.6 + 0.38 * (e.loaded / e.total), bikeSpec.name);
    });
    this.bikeScene = bikeGltf.scene;
    this.bikeSpec = bikeSpec;

    report(1, 'ready');
    return this;
  }

  dispose() {
    this.trackScene?.traverse?.((obj) => {
      if (obj.isMesh) {
        obj.geometry?.dispose?.();
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) m?.dispose?.();
      }
    });
    this.bikeScene?.traverse?.((obj) => {
      if (obj.isMesh) {
        obj.geometry?.dispose?.();
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) m?.dispose?.();
      }
    });
    this.trackScene = null;
    this.bikeScene = null;
  }
}

/** Small canvas noise texture used for asphalt micro-detail. */
export function makeNoiseTexture(size = 256, mono = true) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(size, size);
  const data = img.data;
  for (let i = 0; i < size * size; i++) {
    // Two octaves of hash noise for multi-scale grain.
    const x = i % size;
    const y = (i / size) | 0;
    const h = (n) => {
      const s = Math.sin(n * 127.1 + 311.7) * 43758.5453;
      return s - Math.floor(s);
    };
    const n1 = h(x * 0.21 + y * 0.17);
    const n2 = h(x * 0.04 + y * 0.06);
    const v = Math.floor(255 * (0.5 * n1 + 0.32 * n2 + 0.18 * h(x + y * 57.3)));
    data[i * 4] = v;
    data[i * 4 + 1] = mono ? v : Math.floor(255 * h(x * 0.9 + y * 1.1));
    data[i * 4 + 2] = mono ? v : Math.floor(255 * h(x * 1.3 + y * 0.7));
    data[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  return tex;
}
