#!/usr/bin/env node
/**
 * Rebuilds public/vendor/ (three.js, MediaPipe WASM runtime and ML models).
 *
 * You do NOT need to run this to use the app - everything is already committed
 * so the app works offline right after `git clone`. It exists so that every
 * binary in the repository is reproducible and verifiable.
 *
 *   node scripts/vendor.mjs           # download and rebuild public/vendor
 *   node scripts/vendor.mjs --verify  # only check the committed files
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR = join(ROOT, 'public', 'vendor');
const MANIFEST = join(VENDOR, 'manifest.json');

const PACKAGES = {
  three: {
    url: 'https://registry.npmjs.org/three/-/three-0.188.0.tgz',
    integrity: 'sha512-GaivmqgAanchd5Jcw3qV2BY6HwWjkJsYDIuG7MHFNAiVFqrJJjgUtZR+wfCNNIfoWb7pFGcI5nywzfeyvCamYg==',
  },
  tasksVision: {
    url: 'https://registry.npmjs.org/@mediapipe/tasks-vision/-/tasks-vision-1.5.0.tgz',
    integrity: 'sha512-xO/MMBsBGxJAdFMWOh4B95tPC4sP1p7qIYL3M3Is69r/h7/Vc0dfYAj4+MQRXQDG8TwwPzflgldiH/2FGrX6EQ==',
  },
  poseModels: {
    url: 'https://registry.npmjs.org/@yosefsabag/mediapipe-pose/-/mediapipe-pose-0.5.3.tgz',
    integrity: 'sha512-zz19qZtotcJIoiiwM49K9R/ydujj3oZ7G8FIoxkd0Psi7pihmFgy3Hn3nzGOGwgkDnqCUykORAqEU+Tco/OFEA==',
  },
  otherModels: {
    url: 'https://registry.npmjs.org/ptmaker-vision-models/-/ptmaker-vision-models-1.1.0.tgz',
    integrity: 'sha512-bGy9vtSmmlWxZpmEkgtxJPap5k14dgPIXB5pDWPRLrA5Y4YM2QNCm9zsrjLXFJAmgYRvuskIFhdqMZCm/0POoQ==',
  },
};

// Google's MediaPipe models, as redistributed by the npm packages above. The
// SHA-256 pins keep the committed files reproducible. They have NOT been
// compared with Google's own download server
// (https://storage.googleapis.com/mediapipe-models/...); do that if the
// provenance of the models matters to you.
const MODELS = {
  'pose_landmarker_lite.task': ['poseModels', 'assets/pose_landmarker_lite.task', '59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a'],
  'pose_landmarker_full.task': ['poseModels', 'assets/pose_landmarker_full.task', '5134a3aad27a58b93da0088d431f366da362b44e3ccfbe3462b3827a839011b1'],
  'pose_landmarker_heavy.task': ['poseModels', 'assets/pose_landmarker_heavy.task', '64437af838a65d18e5ba7a0d39b465540069bc8aae8308de3e318aad31fcbc7b'],
  'hand_landmarker.task': ['otherModels', 'hand_landmarker.task', 'fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1'],
  'face_landmarker.task': ['otherModels', 'face_landmarker.task', '64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff'],
};

// three.js entry points; their relative imports are followed automatically.
const THREE_ENTRIES = [
  'build/three.module.js',
  'examples/jsm/controls/OrbitControls.js',
  'examples/jsm/environments/RoomEnvironment.js',
  'examples/jsm/exporters/GLTFExporter.js',
  'examples/jsm/loaders/DRACOLoader.js',
  'examples/jsm/loaders/FBXLoader.js',
  'examples/jsm/loaders/GLTFLoader.js',
  'examples/jsm/loaders/KTX2Loader.js',
  'examples/jsm/loaders/MTLLoader.js',
  'examples/jsm/loaders/OBJLoader.js',
  'examples/jsm/loaders/STLLoader.js',
  'examples/jsm/loaders/TGALoader.js',
  'examples/jsm/libs/meshopt_decoder.module.js',
  'examples/jsm/utils/BufferGeometryUtils.js',
  'examples/jsm/utils/WebGLTextureUtils.js',
];
const THREE_EXTRA = [
  'LICENSE',
  'examples/jsm/libs/draco/gltf/draco_decoder.js',
  'examples/jsm/libs/draco/gltf/draco_decoder.wasm',
  'examples/jsm/libs/draco/gltf/draco_wasm_wrapper.js',
  'examples/jsm/libs/basis/basis_transcoder.js',
  'examples/jsm/libs/basis/basis_transcoder.wasm',
];

const MEDIAPIPE_FILES = {
  'vision_bundle.mjs': 'vision_bundle.mjs',
  'wasm/vision_wasm_module_internal.js': 'wasm/vision_wasm_module_internal.js',
  'wasm/vision_wasm_module_internal.wasm': 'wasm/vision_wasm_module_internal.wasm',
  LICENSE: 'LICENSE',
  NOTICE: 'NOTICE',
};

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function download(name) {
  const { url, integrity } = PACKAGES[name];
  process.stdout.write(`downloading ${url} ... `);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const actual = 'sha512-' + createHash('sha512').update(buf).digest('base64');
  if (actual !== integrity) throw new Error(`integrity mismatch for ${url}`);
  console.log('ok');
  return untar(gunzipSync(buf));
}

/** Minimal ustar/pax reader - enough for npm tarballs. */
function untar(tar) {
  const files = new Map();
  let off = 0;
  let longName = null;
  while (off + 512 <= tar.length) {
    const header = tar.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const str = (from, len) => header.subarray(from, from + len).toString('utf8').replace(/\0.*$/, '');
    const size = parseInt(str(124, 12).trim() || '0', 8);
    const type = String.fromCharCode(header[156] || 48);
    const prefix = str(345, 155);
    let name = (prefix ? prefix + '/' : '') + str(0, 100);
    const data = tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = data.toString('utf8').replace(/\0.*$/, ''); continue; }
    if (type === 'x') {
      const m = data.toString('utf8').match(/\d+ path=([^\n]*)\n/);
      if (m) longName = m[1];
      continue;
    }
    if (longName) { name = longName; longName = null; }
    if (type === '0' || type === '\0') files.set(name.replace(/^package\//, ''), data);
  }
  return files;
}

function get(files, path) {
  const data = files.get(path);
  if (!data) throw new Error(`missing ${path} in package`);
  return data;
}

async function emit(out, relPath, data) {
  const target = join(VENDOR, relPath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, data);
  out[relPath] = sha256(data);
}

async function build() {
  await rm(VENDOR, { recursive: true, force: true });
  const manifest = {};

  const three = await download('three');
  const queue = [...THREE_ENTRIES];
  const seen = new Set();
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const src = get(three, file).toString('utf8');
    for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) {
      queue.push(posix.normalize(posix.join(posix.dirname(file), m[1])));
    }
  }
  // "build/" becomes "core/": many tools (and .gitignore templates) drop directories called build.
  const rename = (f) => 'three/' + f.replace(/^examples\/jsm\//, 'addons/').replace(/^build\//, 'core/');
  for (const f of [...seen, ...THREE_EXTRA].sort()) await emit(manifest, rename(f), get(three, f));

  const tasks = await download('tasksVision');
  for (const [from, to] of Object.entries(MEDIAPIPE_FILES)) {
    await emit(manifest, `mediapipe/${to}`, get(tasks, from));
  }

  const packages = {};
  for (const [file, [pkg, path, hash]] of Object.entries(MODELS)) {
    packages[pkg] ??= await download(pkg);
    const data = get(packages[pkg], path);
    if (sha256(data) !== hash) throw new Error(`SHA-256 mismatch for ${file}`);
    await emit(manifest, `models/${file}`, data);
  }

  await writeFile(MANIFEST, JSON.stringify(manifest, null, 2) + '\n');
  console.log(`wrote ${Object.keys(manifest).length} files to public/vendor`);
}

async function verify() {
  const manifest = JSON.parse(await readFile(MANIFEST, 'utf8'));
  let bad = 0;
  for (const [file, hash] of Object.entries(manifest)) {
    const actual = await readFile(join(VENDOR, file)).then(sha256, () => 'missing');
    if (actual !== hash) { bad++; console.error(`FAIL ${file}: ${actual}`); }
  }
  for (const [file, [, , hash]] of Object.entries(MODELS)) {
    if (manifest[`models/${file}`] !== hash) { bad++; console.error(`FAIL ${file}: not the official model`); }
  }
  console.log(bad ? `${bad} problem(s)` : `all ${Object.keys(manifest).length} vendored files verified`);
  process.exitCode = bad ? 1 : 0;
}

await (process.argv.includes('--verify') ? verify() : build());
