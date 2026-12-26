import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(resolve(ROOT, 'vehicles.json'), 'utf8'));

test('manifest describes the shipped BMW S1000RR and Jerez circuit', () => {
  assert.equal(manifest.version, 2);
  const bike = manifest.bikes.find((b) => b.id === 'bmw-s1000rr-2019');
  assert.ok(bike, 'S1000RR present');
  assert.equal(bike.physics.transmission.manual, true);
  assert.equal(bike.physics.transmission.gears, 6);
  assert.ok(bike.liveries.length >= 3);
  assert.equal(manifest.track.name, 'Circuito de Jerez – Ángel Nieto');
  assert.match(manifest.track.model, /jerez\.glb$/);
  assert.match(bike.model, /bmw-s1000rr-2019\.glb$/);
});

test('every catalog entry marked shipped maps to a generated GLB at its recorded size', () => {
  const bike = manifest.bikes[0];
  const track = manifest.track;
  const shipped = manifest.catalog.filter((e) => e.shipped);
  assert.ok(shipped.some((e) => e.category === 'motorcycle'));
  assert.ok(shipped.some((e) => e.category === 'track'));
  const outputs = {
    motorcycle: { rel: bike.model, bytes: bike.stats.fileBytes },
    track: { rel: track.model, bytes: track.stats.fileBytes },
  };
  for (const entry of shipped) {
    const out = outputs[entry.category];
    assert.ok(out, `shipped entry ${entry.name} (${entry.category}) has no output mapping`);
    const abs = resolve(ROOT, out.rel);
    assert.ok(existsSync(abs), `${out.rel} exists`);
    const size = statSync(abs).size;
    assert.equal(size, out.bytes, `${out.rel} matches manifest size`);
    assert.ok(size < 100 * 1024 * 1024, 'well under the 100 MB GitHub limit');
  }
  // Runtime traffic list is empty => nothing tries to fetch the un-ingested cars.
  assert.deepEqual(manifest.traffic, []);
});
