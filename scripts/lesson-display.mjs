// Run on the deployment host with its own licensed RDKDino display directory.
// node scripts/lesson-display.mjs DISPLAY_DIR MESHOPT_DIR OUTPUT_GLB
// MESHOPT_DIR contains the unpacked meshoptimizer 0.24.0 package.
// This optional display cache never enters the source tree or the physics engine.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
const [dir, tool, out] = process.argv.slice(2);
const { MeshoptSimplifier: simplifier } = await import(
  pathToFileURL(resolve(tool, 'meshopt_simplifier.module.js'))
);
await simplifier.ready;
const src = readFileSync(resolve(dir, 'robot_visual.glb'));
const source = createHash('sha256').update(src).digest('hex');
assert.equal(source, 'e612c18cc3105e343e6048c895744d3faf363dc2eb7c17f3f6a2cf745b60abb1');
const length = src.readUInt32LE(12);
const original = JSON.parse(src.subarray(20, 20 + length));
const parts = JSON.parse(readFileSync(resolve(dir, 'robot_kinematics.json'))).bodies.flatMap(
  (b) => b.geometries,
);
const visible = new Set(parts.filter((g) => !g.collision_only).map((g) => g.mesh));
const model = {
  asset: {
    version: '2.0',
    copyright:
      'Hiwonder RDK-Dino · https://github.com/Hiwonder/rdk-dino_rl · CC BY-NC-SA 4.0 · https://creativecommons.org/licenses/by-nc-sa/4.0/ · Adapted for display: reduced mesh detail and removed collision meshes.',
    extras: { source },
  },
  scene: 0,
  scenes: [{ nodes: [] }],
  nodes: [],
  meshes: [],
  accessors: [],
  bufferViews: [],
  buffers: [],
};
function read(i) {
  const a = original.accessors[i],
    v = original.bufferViews[a.bufferView];
  const Type = { 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array }[a.componentType];
  assert.ok(!v.byteStride);
  return new Type(
    src.buffer,
    src.byteOffset + 28 + length + (v.byteOffset || 0) + (a.byteOffset || 0),
    a.count * (a.type === 'SCALAR' ? 1 : 3),
  );
}
const chunks = [];
let n = 0;
function add(data, componentType, stride, min, max) {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength),
    pad = (4 - (bytes.length % 4)) % 4;
  chunks.push(bytes, Buffer.alloc(pad));
  const index = model.bufferViews.length;
  model.bufferViews.push({
    buffer: 0,
    byteOffset: n,
    byteLength: bytes.length,
    target: stride === 1 ? 34963 : 34962,
  });
  n += bytes.length + pad;
  model.accessors.push({
    bufferView: index,
    componentType,
    type: stride === 1 ? 'SCALAR' : 'VEC3',
    count: data.length / stride,
    min,
    max,
    normalized: componentType === 5120 || undefined,
  });
  return index;
}
let count = 0;
for (const { name, primitives } of original.meshes) {
  if (!visible.has(name)) continue;
  assert.equal(primitives.length, 1);
  const p = primitives[0];
  const sourceIndices = Uint32Array.from(read(p.indices));
  const pos = read(p.attributes.POSITION),
    nor = p.attributes.NORMAL == null ? null : read(p.attributes.NORMAL);
  const [tri] = simplifier.simplify(
    sourceIndices,
    pos,
    3,
    Math.min(sourceIndices.length, Math.max(180, 3 * Math.floor(sourceIndices.length / 42))),
    0.006,
    ['Prune'],
  );
  assert.ok(tri.length);
  const [map, size] = simplifier.compactMesh(tri);
  assert.ok(size < 65536);
  const coords = new Float32Array(size * 3),
    normals = new Int8Array(size * 4);
  const min = [Infinity, Infinity, Infinity],
    max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < map.length; i++) {
    if (map[i] >= size) continue;
    for (let j = 0; j < 3; j++) {
      const v = pos[3 * i + j];
      coords[3 * map[i] + j] = v;
      if (nor) normals[4 * map[i] + j] = Math.round(nor[3 * i + j] * 127);
      min[j] = Math.min(min[j], v);
      max[j] = Math.max(max[j], v);
    }
  }
  // glTF requires 4-byte alignment per vertex for byte normals.
  const POSITION = add(coords, 5126, 3, min, max),
    NORMAL = nor ? add(normals, 5120, 4) : undefined;
  if (nor) model.bufferViews[NORMAL].byteStride = 4;
  const indices = add(Uint16Array.from(tri), 5123, 1);
  model.scenes[0].nodes.push(model.nodes.length);
  model.nodes.push({ name, mesh: model.meshes.length });
  model.meshes.push({ name, primitives: [{ attributes: { POSITION, NORMAL }, indices, mode: 4 }] });
  count += size;
}
assert.equal(model.meshes.length, visible.size);
model.extensionsUsed = model.extensionsRequired = ['KHR_mesh_quantization'];
model.buffers = [{ byteLength: n }];
const json = Buffer.from(JSON.stringify(model));
const padded = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 32)]);
const header = Buffer.alloc(20),
  bin = Buffer.alloc(8);
header.write('glTF');
header.writeUInt32LE(2, 4);
header.writeUInt32LE(28 + padded.length + n, 8);
header.writeUInt32LE(padded.length, 12);
header.write('JSON', 16);
bin.writeUInt32LE(n);
bin.write('BIN', 4);
writeFileSync(out, Buffer.concat([header, padded, bin, ...chunks]));
console.log({ visible: visible.size, count, bytes: n + padded.length + 28 });
