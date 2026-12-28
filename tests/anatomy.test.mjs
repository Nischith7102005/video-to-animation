import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from '../public/vendor/three/core/three.module.js';
import {
  HeadStabilizer, MAX_ELBOW_FLEXION, headRelative, limitFlexion, quaternionAngle,
  stabilizeHeadTrack,
} from '../public/js/rig/anatomy.js';
import { avoidBodyCollisions } from '../public/js/rig/collision.js';
import { createSolver, solveFrame } from '../public/js/rig/retarget.js';
import { landmarks, motionFrom, rigFor, rotateWorld } from './helpers.mjs';

const V = THREE.Vector3;
const Q = THREE.Quaternion;
const Z = new V(0, 0, 1);
const Y = new V(0, 1, 0);

test('impossible elbow flexion is clamped without changing a valid bend', () => {
  const upper = new V(1, 0, 0);
  const folded = limitFlexion(upper, new V(-1, 0, 0), MAX_ELBOW_FLEXION);
  const angle = Math.acos(Math.max(-1, Math.min(1, upper.dot(folded))));
  assert.ok(angle <= MAX_ELBOW_FLEXION + 1e-4, `angle ${angle}`);
  assert.ok(angle > MAX_ELBOW_FLEXION - 0.2, 'the limb should remain folded, not snap straight');

  const valid = new V(0.5, Math.sqrt(3) / 2, 0);
  const unchanged = limitFlexion(upper, valid, MAX_ELBOW_FLEXION);
  assert.ok(unchanged.distanceTo(valid) < 1e-6);
});

test('an isolated head flip is removed before temporal smoothing', () => {
  const deltas = Array.from({ length: 9 }, () => ({ chest: new Q(), head: new Q(), neck: new Q() }));
  deltas[4].head.setFromAxisAngle(Y, 1.2);
  stabilizeHeadTrack(deltas, { fps: 30, confidence: new Array(9).fill(1) });
  for (const [t, D] of deltas.entries()) {
    assert.ok(quaternionAngle(headRelative(D.chest, D.head), new Q()) < 0.08,
      `frame ${t} should stay straight`);
  }
});

test('short multi-frame head glitches are repaired', () => {
  const deltas = Array.from({ length: 10 }, () => ({ chest: new Q(), head: new Q(), neck: new Q() }));
  deltas[4].head.setFromAxisAngle(Y, 1.1);
  deltas[5].head.setFromAxisAngle(Y, 1.1);
  stabilizeHeadTrack(deltas, { fps: 30, confidence: new Array(10).fill(1) });
  for (const [t, D] of deltas.entries()) {
    assert.ok(quaternionAngle(headRelative(D.chest, D.head), new Q()) < 0.08,
      `frame ${t} should not inherit the glitch`);
  }
});

test('the live head filter rejects an isolated flip', () => {
  const filter = new HeadStabilizer(30);
  for (let i = 0; i < 4; i++) filter.update(new Q(), 1);
  const spike = new Q().setFromAxisAngle(Y, 1.2);
  const result = filter.update(spike, 1);
  assert.ok(quaternionAngle(result, new Q()) < 0.15, `live spike was ${quaternionAngle(result, new Q())}`);
  const next = filter.update(new Q(), 1);
  assert.ok(quaternionAngle(next, new Q()) < 0.15, 'the rejected spike returned on the next frame');
});

test('a sustained head turn is retained by the stabiliser', () => {
  const deltas = Array.from({ length: 9 }, () => ({ chest: new Q(), head: new Q(), neck: new Q() }));
  deltas.forEach((D, t) => D.head.setFromAxisAngle(Y, Math.min(0.6, Math.max(0, (t - 2) * 0.2))));
  stabilizeHeadTrack(deltas, { fps: 30, confidence: new Array(9).fill(1) });
  const last = quaternionAngle(headRelative(deltas.at(-1).chest, deltas.at(-1).head), new Q());
  assert.ok(last > 0.3, `sustained turn was flattened to ${last}`);
});

function foldedMotion(kind) {
  const source = rigFor();
  source.group.updateMatrixWorld(true);
  if (kind === 'arm') {
    rotateWorld(source.bones.LeftArm, Z, -90);
    rotateWorld(source.bones.LeftForeArm, Z, -90);
  } else rotateWorld(source.bones.LeftUpLeg, Z, -90);
  return motionFrom([landmarks(source.bones)]);
}

test('a hand crossing the torso is rotated back outside it', () => {
  const motion = foldedMotion('arm');
  const target = rigFor();
  const solver = createSolver(target.rig);
  const deltas = solveFrame(target.rig, motion, 0);
  const result = avoidBodyCollisions(target.rig, solver, deltas, null, { iterations: 8 });
  assert.ok(result.corrected > 0, 'the invalid pose should trigger a correction');
  const hand = solver.positionOf(target.rig.map.leftHand);
  assert.ok(hand.x > 0.2, `hand should return to the left side, got ${hand.toArray()}`);
  assert.ok(Number.isFinite(hand.length()), 'correction produced a non-finite joint');
});

test('a leg crossing the pelvis is rotated back outside it', () => {
  const motion = foldedMotion('leg');
  const target = rigFor();
  const solver = createSolver(target.rig);
  const deltas = solveFrame(target.rig, motion, 0);
  const result = avoidBodyCollisions(target.rig, solver, deltas, null, { iterations: 8 });
  assert.ok(result.corrected > 0, 'the invalid pose should trigger a correction');
  const knee = solver.positionOf(target.rig.map.leftLowerLeg);
  assert.ok(knee.x > 0.2, `knee should return to the left side, got ${knee.toArray()}`);
  assert.ok(Number.isFinite(knee.length()), 'correction produced a non-finite joint');
});
