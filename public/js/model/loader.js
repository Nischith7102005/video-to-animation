// Reads user model files (GLB, glTF, VRM, FBX, OBJ, STL, or a ZIP of these
// with textures) entirely in the browser.
import * as THREE from '../../vendor/three/core/three.module.js';
import { DRACOLoader } from '../../vendor/three/addons/loaders/DRACOLoader.js';
import { FBXLoader } from '../../vendor/three/addons/loaders/FBXLoader.js';
import { GLTFLoader } from '../../vendor/three/addons/loaders/GLTFLoader.js';
import { KTX2Loader } from '../../vendor/three/addons/loaders/KTX2Loader.js';
import { MTLLoader } from '../../vendor/three/addons/loaders/MTLLoader.js';
import { OBJLoader } from '../../vendor/three/addons/loaders/OBJLoader.js';
import { STLLoader } from '../../vendor/three/addons/loaders/STLLoader.js';
import { TGALoader } from '../../vendor/three/addons/loaders/TGALoader.js';
import { unzipSync } from '../../vendor/three/addons/libs/fflate.module.js';
import { MeshoptDecoder } from '../../vendor/three/addons/libs/meshopt_decoder.module.js';
import { readConstraints } from '../rig/constraints.js';
import { vrmHumanoid } from '../rig/mapping.js';

const TYPES = ['vrm', 'glb', 'gltf', 'fbx', 'obj', 'stl'];
const WHITE_PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
const DEFAULT_PARSE_TIMEOUT_MS = 30000;

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const extension = (name) => name.slice(name.lastIndexOf('.') + 1).toLowerCase();
const baseName = (path) => path.split(/[\\/]/).pop().split('?')[0].toLowerCase();

async function expand(files) {
  const entries = [];
  for (const file of files) {
    if (extension(file.name) === 'zip') {
      const unzipped = unzipSync(new Uint8Array(await file.arrayBuffer()));
      for (const [path, data] of Object.entries(unzipped)) {
        if (data.length && !path.startsWith('__MACOSX')) entries.push({ name: path, blob: new Blob([data]) });
      }
    } else {
      entries.push({ name: file.name, blob: file });
    }
  }
  return entries;
}

/** Loading manager that resolves texture/buffer references to the dropped files. */
function createManager(entries, warnings) {
  const urls = new Map();
  for (const { name, blob } of entries) urls.set(baseName(name), URL.createObjectURL(blob));
  const manager = new THREE.LoadingManager();
  manager.addHandler(/\.tga$/i, new TGALoader(manager));
  manager.setURLModifier((url) => {
    if (url.startsWith('data:') || url.startsWith('blob:')) return url;
    let key;
    try { key = baseName(decodeURIComponent(url)); } catch { key = baseName(url); }
    if (urls.has(key)) return urls.get(key);
    if (/\.(png|jpe?g|bmp|gif|webp|tga|tiff?|psd)$/.test(key)) {
      warnings.add(`Texture "${key}" was not included, so it is shown in plain white. Drop it together with the model (or zip them).`);
      return WHITE_PIXEL;
    }
    return url;
  });
  let busy = 0;
  let idle = [];
  const { itemStart, itemEnd } = manager;
  manager.itemStart = (url) => { busy++; itemStart(url); };
  manager.itemEnd = (url) => {
    itemEnd(url);
    if (--busy === 0) { idle.forEach((done) => done()); idle = []; }
  };
  const settled = () => new Promise((resolve) => {
    if (busy === 0) resolve();
    else { idle.push(resolve); setTimeout(resolve, 20000); }
  });
  const dispose = () => urls.forEach((u) => URL.revokeObjectURL(u));
  return { manager, settled, dispose, urls };
}

function gltfLoader(manager, renderer) {
  const draco = new DRACOLoader(manager).setDecoderPath(new URL('../../vendor/three/addons/libs/draco/gltf/', import.meta.url).href);
  const loader = new GLTFLoader(manager).setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder);
  if (renderer) {
    const ktx2 = new KTX2Loader(manager)
      .setTranscoderPath(new URL('../../vendor/three/addons/libs/basis/', import.meta.url).href)
      .detectSupport(renderer);
    loader.setKTX2Loader(ktx2);
  }
  return loader;
}

/** Turns VRM metadata into live objects: humanoid bones and expressions. */
async function vrmInfo(gltf) {
  const json = gltf.parser.json;
  const humanoid = vrmHumanoid(json);
  if (!humanoid) return null;
  const node = (i) => gltf.parser.getDependency('node', i);
  const bones = {};
  for (const [bone, index] of Object.entries(humanoid.map)) bones[bone] = await node(index);
  const expressions = {};
  const presets = json.extensions.VRMC_vrm?.expressions?.preset;
  if (presets) {
    for (const [name, preset] of Object.entries(presets)) {
      expressions[name] = [];
      for (const bind of preset.morphTargetBinds ?? []) {
        expressions[name].push({ object: await node(bind.node), index: bind.index, weight: bind.weight });
      }
    }
  }
  const legacy = { a: 'aa', i: 'ih', u: 'ou', e: 'ee', o: 'oh', joy: 'happy', sorrow: 'sad', fun: 'relaxed', blink_l: 'blinkLeft', blink_r: 'blinkRight' };
  for (const group of json.extensions.VRM?.blendShapeMaster?.blendShapeGroups ?? []) {
    const name = legacy[group.presetName] ?? group.presetName;
    if (!name || name === 'unknown') continue;
    expressions[name] = [];
    for (const bind of group.binds ?? []) {
      for (const [object, association] of gltf.parser.associations) {
        if (object.isMesh && association.meshes === bind.mesh) {
          expressions[name].push({ object, index: bind.index, weight: bind.weight / 100 });
        }
      }
    }
  }
  const constraints = [];
  for (const c of readConstraints(json)) {
    constraints.push({ ...c, node: await node(c.node), source: await node(c.source) });
  }
  return { version: humanoid.version, bones, expressions, constraints };
}

function cleanUp(root) {
  const unwanted = [];
  root.traverse((o) => {
    if (o.isLight || o.isCamera) unwanted.push(o);
    if (o.isMesh || o.isSkinnedMesh) {
      o.castShadow = true;
      o.receiveShadow = true;
      o.frustumCulled = false;
    }
  });
  unwanted.forEach((o) => o.removeFromParent());
}

/**
 * @param files File objects picked or dropped by the user
 * @returns {root, name, format, vrm, warnings}
 */
export async function loadModelFiles(files, { renderer, timeoutMs = DEFAULT_PARSE_TIMEOUT_MS } = {}) {
  const entries = await expand(files);
  const main = TYPES.flatMap((type) => entries.filter((e) => extension(e.name) === type))[0];
  if (!main) {
    throw new Error(`No model found. Supported: ${TYPES.map((t) => `.${t}`).join(', ')} or a .zip containing one.`);
  }
  const format = extension(main.name);
  const warnings = new Set();
  const { manager, settled } = createManager(entries, warnings);
  let root;
  let vrm = null;
  const buffer = await main.blob.arrayBuffer();

  if (format === 'glb' || format === 'gltf' || format === 'vrm') {
    const loader = gltfLoader(manager, renderer);
    const data = format === 'gltf' ? new TextDecoder().decode(buffer) : buffer;
    let gltf;
    try {
      gltf = await withTimeout(
        loader.parseAsync(data, ''),
        timeoutMs,
        `Timed out while decoding ${main.name} (a mesh or texture decoder may have crashed or hung).`,
      );
    } catch (error) {
      throw new Error(`Could not read ${main.name}: ${error.message ?? error}. A .gltf needs its .bin and texture files dropped with it.`);
    }
    root = gltf.scene;
    vrm = await withTimeout(
      vrmInfo(gltf),
      timeoutMs,
      `Timed out while reading VRM metadata from ${main.name}.`,
    );
  } else if (format === 'fbx') {
    root = new FBXLoader(manager).parse(buffer, '');
  } else if (format === 'obj') {
    const loader = new OBJLoader(manager);
    const mtl = entries.find((e) => extension(e.name) === 'mtl');
    if (mtl) {
      const materials = new MTLLoader(manager).parse(await mtl.blob.text(), '');
      materials.preload();
      loader.setMaterials(materials);
    }
    root = loader.parse(new TextDecoder().decode(buffer));
  } else {
    const geometry = new STLLoader().parse(buffer);
    geometry.computeVertexNormals();
    root = new THREE.Group();
    root.add(new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({
      color: geometry.hasColors ? 0xffffff : 0xb9bfd0, vertexColors: !!geometry.hasColors, roughness: 0.6,
    })));
  }
  await settled();
  cleanUp(root);
  return { root, name: main.name.split(/[\\/]/).pop().replace(/\.[^.]+$/, ''), format, vrm, warnings: [...warnings] };
}
