import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from '../public/vendor/three/core/three.module.js';
import { autoRig } from '../public/js/model/autorig.js';
import { createMannequin } from '../public/js/model/mannequin.js';
import { mapSkeleton } from '../public/js/rig/mapping.js';
import { prepareRig } from '../public/js/rig/retarget.js';
import { describeSkeleton } from '../public/js/rig/skeleton.js';

const V = THREE.Vector3;

/** The mannequin's skin as one static mesh, optionally turned like a Z-up export. */
function staticMesh(options, { zUp = false, facingBack = false } = {}) {
  const { mesh } = createMannequin({ fingers: false, ...options });
  const geometry = mesh.geometry.clone();
  geometry.deleteAttribute('skinIndex');
  geometry.deleteAttribute('skinWeight');
  if (facingBack) geometry.rotateY(Math.PI);
  if (zUp) geometry.rotateX(Math.PI / 2);
  const root = new THREE.Group();
  root.add(new THREE.Mesh(geometry, mesh.material));
  return root;
}

function errors(rigged, truth) {
  rigged.updateMatrixWorld(true);
  const at = (root, name) => root.getObjectByName(name).getWorldPosition(new V());
  return ['Hips', 'Neck', 'Head', 'LeftArm', 'RightArm', 'LeftForeArm', 'RightForeArm', 'LeftHand', 'RightHand',
    'LeftUpLeg', 'RightUpLeg', 'LeftLeg', 'RightLeg', 'LeftFoot', 'RightFoot']
    .map((name) => [name, at(rigged, name).distanceTo(at(truth, name))]);
}

test('auto-rig keeps expressions, also with quantized vertex data', () => {
  const root = staticMesh({});
  const [mesh] = root.children;
  // the way KHR_mesh_quantization stores it: small integers, scaled up by the node
  mesh.geometry.computeBoundingBox();
  const size = 1 / Math.max(...mesh.geometry.boundingBox.max.toArray(), ...mesh.geometry.boundingBox.min.toArray().map(Math.abs));
  const original = mesh.geometry.attributes.position;
  const quantized = new THREE.BufferAttribute(new Int16Array(original.count * 3), 3, true);
  for (let i = 0; i < original.count; i++) quantized.setXYZ(i, original.getX(i) * size, original.getY(i) * size, original.getZ(i) * size);
  mesh.geometry.setAttribute('position', quantized);
  mesh.scale.setScalar(1 / size);
  const delta = new THREE.BufferAttribute(new Float32Array(original.count * 3), 3);
  delta.setY(0, 0.1 * size);
  mesh.geometry.morphAttributes.position = [delta];
  mesh.geometry.morphTargetsRelative = true;
  mesh.updateMorphTargets();
  mesh.morphTargetDictionary = { jawOpen: 0 };

  const { group } = autoRig(root);
  const rigged = group.getObjectByProperty('isSkinnedMesh', true);
  assert.deepEqual(rigged.morphTargetDictionary, { jawOpen: 0 });
  group.updateMatrixWorld(true);
  const still = rigged.getVertexPosition(0, new V());
  assert.ok(Math.abs(still.y - original.getY(0)) < 1e-3, `${still.y} vs ${original.getY(0)}`);
  rigged.morphTargetInfluences[0] = 1;
  assert.ok(Math.abs(rigged.getVertexPosition(0, new V()).y - still.y - 0.1) < 1e-3);
  for (const [name, error] of errors(group, createMannequin().group)) assert.ok(error < 0.085, `${name} off by ${error.toFixed(3)} m`);
});

test('a face-capture head is rigged as a head, not stretched over a whole body', () => {
  const geometry = new THREE.SphereGeometry(0.12, 24, 16);
  const delta = new THREE.BufferAttribute(new Float32Array(geometry.attributes.position.count * 3), 3);
  for (let i = 0; i < delta.count; i++) if (geometry.attributes.position.getZ(i) > 0.05) delta.setY(i, 0.01);
  geometry.morphAttributes.position = Array.from({ length: 12 }, () => delta);
  geometry.morphTargetsRelative = true;
  const mesh = new THREE.Mesh(geometry);
  mesh.updateMorphTargets();
  mesh.morphTargetDictionary = Object.fromEntries(['jawOpen', 'jawLeft', 'jawRight', 'browInnerUp', 'cheekPuff', 'mouthClose',
    'mouthLeft', 'mouthRight', 'mouthPucker', 'mouthFunnel', 'eyeWideLeft', 'eyeWideRight'].map((n, i) => [n, i]));
  const root = new THREE.Group();
  root.add(mesh);

  const { group, headOnly } = autoRig(root);
  assert.equal(headOnly, true);
  const skin = group.getObjectByProperty('isSkinnedMesh', true);
  const names = skin.skeleton.bones.map((b) => b.name);
  for (let i = 0; i < skin.geometry.attributes.position.count; i++) {
    assert.equal(names[skin.geometry.attributes.skinIndex.getX(i)], 'Head');
  }
  const skeleton = describeSkeleton(group);
  prepareRig(skeleton.nodes, mapSkeleton(skeleton.nodes).map);
  assert.equal(autoRig(staticMesh({})).headOnly, false);
});

test('auto-rig notices shapes that cannot be a standing figure', () => {
  const table = new THREE.Group();
  table.add(new THREE.Mesh(new THREE.BoxGeometry(2, 0.8, 1.2)));
  assert.equal(autoRig(table).unlikely, true);
  assert.equal(autoRig(staticMesh({})).unlikely, false);
  assert.equal(autoRig(staticMesh({ armAngle: 40 })).unlikely, false);
});

for (const [label, options, turn] of [
  ['T-pose', {}, {}],
  ['A-pose', { armAngle: 40 }, {}],
  ['Z-up, facing backwards', {}, { zUp: true, facingBack: true }],
  ['centimetres', { units: 100 }, {}],
]) {
  test(`auto-rig places joints sensibly (${label})`, () => {
    const units = options.units ?? 1;
    const { group } = autoRig(staticMesh(options, turn));
    const list = errors(group, createMannequin(options).group);
    for (const [name, error] of list) assert.ok(error / units < 0.085, `${name} off by ${(error / units).toFixed(3)} m`);
    const mean = list.reduce((s, [, e]) => s + e / units, 0) / list.length;
    assert.ok(mean < 0.04, `mean ${mean.toFixed(3)}`);

    const skeleton = describeSkeleton(group);
    const mapping = mapSkeleton(skeleton.nodes);
    assert.deepEqual(mapping.missing, []);
    prepareRig(skeleton.nodes, mapping.map);
    group.traverse((o) => {
      if (!o.isSkinnedMesh) return;
      const w = o.geometry.attributes.skinWeight;
      for (let i = 0; i < w.count; i += 97) assert.ok(Math.abs(w.getX(i) + w.getY(i) + w.getZ(i) + w.getW(i) - 1) < 1e-5);
    });
  });
}
