import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from '../public/vendor/three/core/three.module.js';
import { bakeConstraints, readConstraints } from '../public/js/rig/constraints.js';
import { describeSkeleton } from '../public/js/rig/skeleton.js';

// shoulder -> [sleeve (aimed at the elbow), upper arm -> (twist helper, elbow)]
function arm() {
  const root = new THREE.Group();
  const add = (parent, name, x) => {
    const bone = new THREE.Bone();
    bone.name = name;
    bone.position.x = x;
    parent.add(bone);
    return bone;
  };
  const shoulder = add(root, 'shoulder', 0);
  const sleeve = add(shoulder, 'sleeve', 0.05);
  const tip = add(sleeve, 'sleeveTip', 0.2);
  const upper = add(shoulder, 'upper', 0.05);
  const twist = add(upper, 'twist', 0.15);
  const elbow = add(upper, 'elbow', 0.3);
  const skeleton = describeSkeleton(root);
  const at = (bone) => skeleton.indexOf.get(bone);
  return { root, skeleton, sleeve, tip, upper, twist, elbow, at };
}

test('reads VRMC_node_constraint from glTF JSON', () => {
  const json = { nodes: [{}, { extensions: { VRMC_node_constraint: { constraint: { roll: { source: 0, rollAxis: 'Y', weight: 0.5 } } } } }] };
  assert.deepEqual(readConstraints(json), [{ node: 1, source: 0, type: 'roll', axis: 'Y', weight: 0.5 }]);
});

test('aim and roll constraints follow their source and are baked as tracks', () => {
  const model = arm();
  model.constraints = [
    { node: model.at(model.twist), source: model.at(model.elbow), type: 'roll', axis: 'X', weight: 0.5 },
    { node: model.at(model.sleeve), source: model.at(model.elbow), type: 'aim', axis: 'PositiveX', weight: 1 },
  ];
  // the upper arm swings down 80 degrees, the elbow twists 60 degrees about its length
  const down = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), -THREE.MathUtils.degToRad(80));
  const roll = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), THREE.MathUtils.degToRad(60));
  const result = {
    times: new Float32Array([0]),
    rotations: new Map([[model.at(model.upper), new Float32Array(down.toArray())], [model.at(model.elbow), new Float32Array(roll.toArray())]]),
    positions: new Map(),
  };
  bakeConstraints(model, result);
  const sleeve = new THREE.Quaternion().fromArray(result.rotations.get(model.at(model.sleeve)));
  const twist = new THREE.Quaternion().fromArray(result.rotations.get(model.at(model.twist)));

  model.upper.quaternion.copy(down);
  model.sleeve.quaternion.copy(sleeve);
  model.root.updateMatrixWorld(true);
  const from = model.sleeve.getWorldPosition(new THREE.Vector3());
  const aimed = model.tip.getWorldPosition(new THREE.Vector3()).sub(from).normalize();
  const wanted = model.elbow.getWorldPosition(new THREE.Vector3()).sub(from).normalize();
  assert.ok(aimed.angleTo(wanted) < 1e-3, 'sleeve points at the elbow');

  const half = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), THREE.MathUtils.degToRad(30));
  assert.ok(twist.angleTo(half) < 1e-3, 'twist helper takes half of the roll');
});
