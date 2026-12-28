// Live camera driving the model: the newest frames of a rolling window are
// solved and written onto the model that is on screen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from '../public/vendor/three/core/three.module.js';
import { LivePose, LIVE_WINDOW_SECONDS } from '../public/js/motion/live.js';
import { landmarks, rigFor, rotateWorld } from './helpers.mjs';

const V = THREE.Vector3;

/** What MediaPipe would report for a mannequin seen by a pinhole camera. */
function observe(lm, position, width = 1280, height = 720) {
  const hips = lm[23].clone().add(lm[24]).multiplyScalar(0.5);
  const world = new Float32Array(33 * 3);
  const norm = new Float32Array(33 * 4);
  const f = 0.8 * Math.max(width, height);
  lm.forEach((p, i) => {
    const c = [p.x - hips.x, -(p.y - hips.y), -(p.z - hips.z)];
    world.set(c, i * 3);
    const [x, y, z] = [c[0] + position[0], c[1] + position[1], c[2] + position[2]];
    norm.set([(f * x) / z / width + 0.5, (f * y) / z / height + 0.5, c[2] / position[2], 0.99], i * 4);
  });
  return { norm, world };
}

/** A model object shaped like setupModel()'s result, with a rig on top of it. */
function modelFor(options = {}) {
  const rigged = rigFor(options);
  return { ...rigged, rig: rigged.rig, faceChannels: [] };
}

/** One frame of the rolling window, as the tracking worker returns it. */
function detect(model, { frame = 0, pose = null, people = 1 } = {}) {
  return { time: frame / 30, people, pose, hands: null, face: null, head: null, duplicate: false, handsImage: null };
}

/** Waves with the left arm: a pose the rest pose cannot be mistaken for. */
function wavingFrames(model, count, { people = 1 } = {}) {
  const source = rigFor();
  rotateWorld(source.bones.LeftArm, new V(0, 0, 1), 75);
  rotateWorld(source.bones.RightUpLeg, new V(1, 0, 0), -25);
  source.group.updateMatrixWorld(true);
  const pose = observe(landmarks(source.bones), [0, 0.1, 3]);
  return Array.from({ length: count }, (_, frame) => detect(model, { frame, pose, people }));
}

const movedBones = (model, before) => model.rig.nodes
  .filter((node, i) => node.object.quaternion.angleTo(before[i]) > 0.02)
  .length;

const pause = (model) => model.rig.nodes.map((node) => node.object.quaternion.clone());

test('a live window poses the bones of the model on screen', () => {
  const model = modelFor();
  const before = pause(model);
  const result = new LivePose().update(model, wavingFrames(model, 30), { fps: 30, width: 1280, height: 720 });
  assert.equal(result.applied, true);
  assert.ok(movedBones(model, before) > 5, 'the model did not move at all');
});

test('the model is moved through its node objects, not the rest-pose snapshot', () => {
  const model = modelFor();
  const restSnapshot = model.rig.nodes.map((node) => node.quaternion.clone());
  const before = pause(model);
  new LivePose().update(model, wavingFrames(model, 30), { fps: 30, width: 1280, height: 720 });
  assert.ok(movedBones(model, before) > 5);
  // the snapshot is what every later solve is measured against, so it must stay put
  model.rig.nodes.forEach((node, i) => assert.ok(node.quaternion.equals(restSnapshot[i])));
});

/** Height of a hand above the hips in the model's own space. */
function handHeight(model, name = 'LeftHand') {
  model.root.updateMatrixWorld(true);
  const hand = model.rig.nodes.find((node) => node.name === name).object.getWorldPosition(new V());
  const hips = model.rig.nodes.find((node) => node.name === 'Hips').object.getWorldPosition(new V());
  return hand.y - hips.y;
}

test('the newest frames decide the pose', () => {
  const model = modelFor();
  const pose = new LivePose();
  const options = { fps: 30, width: 1280, height: 720 };
  const still = Array.from({ length: 30 }, (_, frame) =>
    detect(model, { frame, pose: observe(landmarks(rigFor().bones), [0, 0.1, 3]) }));
  pose.update(model, still, options);
  const armDown = handHeight(model);
  pose.update(model, wavingFrames(model, 30), options);
  const armUp = handHeight(model);
  assert.ok(armUp - armDown > 0.2, `the arm should rise: ${armDown.toFixed(2)} -> ${armUp.toFixed(2)}`);
  pose.update(model, still, options);
  assert.ok(Math.abs(handHeight(model) - armDown) < 0.05, 'lowering the arm again should lower the model arm');
});

test('a window without a person leaves the model alone', () => {
  const model = modelFor();
  const before = pause(model);
  const empty = Array.from({ length: 30 }, (_, frame) => detect(model, { frame, pose: null, people: 0 }));
  const result = new LivePose().update(model, empty, { fps: 30, width: 1280, height: 720 });
  assert.equal(result.applied, false);
  assert.equal(result.seen, 0);
  assert.equal(movedBones(model, before), 0);
});

test('a window too short to smooth leaves the model alone', () => {
  const model = modelFor();
  const before = pause(model);
  const result = new LivePose().update(model, wavingFrames(model, 3), { fps: 30, width: 1280, height: 720 });
  assert.equal(result.applied, false);
  assert.equal(movedBones(model, before), 0);
});

test('a model without a rig is ignored instead of throwing', () => {
  const result = new LivePose().update({ rig: null }, wavingFrames(modelFor(), 30), { fps: 30 });
  assert.equal(result.applied, false);
});

test('mirroring the camera swaps which arm the model raises', () => {
  const plain = modelFor();
  const mirrored = modelFor();
  const frames = wavingFrames(plain, 30);
  const options = { fps: 30, width: 1280, height: 720 };
  new LivePose().update(plain, frames, { ...options, mirror: false });
  new LivePose().update(mirrored, frames, { ...options, mirror: true });
  const raised = (model) => {
    model.root.updateMatrixWorld(true);
    const y = (name) => model.rig.nodes.find((node) => node.name === name).object
      .getWorldPosition(new V()).y;
    return y('LeftHand') - y('RightHand');
  };
  assert.ok(raised(plain) > 0.15, `left hand should be up, is at ${raised(plain).toFixed(2)}`);
  assert.ok(raised(mirrored) < -0.15, `mirrored: right hand should be up, is at ${raised(mirrored).toFixed(2)}`);
});

test('the rolling window holds about a second of history', () => {
  assert.ok(LIVE_WINDOW_SECONDS >= 0.5 && LIVE_WINDOW_SECONDS <= 2);
});
