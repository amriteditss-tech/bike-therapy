#!/usr/bin/env node
/**
 * Offline GLB finisher used by tools/ingest_models.py.
 *
 * Input: a GLB whose textures were already resized/re-encoded by Pillow.
 * Output: the same scene with KHR_draco_mesh_compression enabled.
 *
 * Only @gltf-transform/core + @gltf-transform/extensions + draco3dgltf are
 * imported (not the functions/CLI barrel) so this works on Termux/Android,
 * where the optional `sharp` native library is not available.
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFileSync, statSync } from 'node:fs';

const [input, output, modulesDir] = process.argv.slice(2);
if (!input || !output || !modulesDir) {
  console.error('usage: optimize_glb.mjs <in.glb> <out.glb> <node_modules-dir>');
  process.exit(2);
}

const load = (rel) => import(pathToFileURL(join(modulesDir, rel)).href);
const { NodeIO } = await load('@gltf-transform/core/dist/index.js');
const { ALL_EXTENSIONS, KHRDracoMeshCompression } = await load('@gltf-transform/extensions/dist/index.js');
const draco3d = (await load('draco3dgltf/draco3dgltf.js')).default;

const io = new NodeIO()
  .registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({
    'draco3d.decoder': await draco3d.createDecoderModule(),
    'draco3d.encoder': await draco3d.createEncoderModule(),
  });

const doc = await io.read(input);

// Keep the node hierarchy and transform pivots intact: ModelRig uses the
// original named nodes (wheel_lf, forks_u, swingarm, ...) as animation
// anchors. Only Draco geometry compression is applied here.
doc.createExtension(KHRDracoMeshCompression).setRequired(true);
await io.write(output, doc);

// Report final metrics for the Python orchestrator and for reviewers.
const outBytes = readFileSync(output);
const jsonLength = outBytes.readUInt32LE(12);
const json = JSON.parse(outBytes.subarray(20, 20 + jsonLength).toString('utf8'));
let tris = 0;
for (const mesh of json.meshes || []) {
  for (const prim of mesh.primitives || []) {
    const count = prim.indices !== undefined
      ? json.accessors[prim.indices].count
      : json.accessors[prim.attributes.POSITION].count;
    tris += Math.floor(count / 3);
  }
}
const summary = {
  bytes: statSync(output).size,
  triangles: tris,
  meshes: (json.meshes || []).length,
  materials: (json.materials || []).length,
  images: (json.images || []).length,
  draco: Boolean(json.extensionsRequired?.includes('KHR_draco_mesh_compression')),
};
process.stdout.write(JSON.stringify(summary));
