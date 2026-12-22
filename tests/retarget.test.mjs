import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from '../public/vendor/three/core/three.module.js';
import { retarget } from '../public/js/rig/retarget.js';
import { applyFrame, landmarks, motionFrom, rigFor, rotateWorld } from './helpers.mjs';

const V = THREE.Vector3;
const X = new V(1, 0, 0);
const Y = new V(0, 1, 0);
const Z = new V(0, 0, 1);

/** A demanding full body pose: bend, twist, look around, wave, reach, lunge. */
function pose(bones) {
  rotateWorld(bones.Spine, X, 20);
  rotateWorld(bones.Spine1, Y, 15);
  rotateWorld(bones.Head, Y, -30);
  rotateWorld(bones.Head, X, 10);
  // left arm: out to the side, forearm up (waving)
  rotateWorld(bones.LeftForeArm, Z, 85);
  rotateWorld(bones.LeftArm, Z, 10);
  // right arm: forward and bent
  rotateWorld(bones.RightArm, Y, 80);
  rotateWorld(bones.RightForeArm, X, -60);
  // left leg lifted with bent knee, right leg slightly bent
  rotateWorld(bones.LeftUpLeg, X, -60);
  rotateWorld(bones.LeftLeg, X, 75);
  rotateWorld(bones.RightUpLeg, X, -10);
  rotateWorld(bones.RightLeg, X, 15);
}

const CHECK = ['Spine2', 'Neck', 'Head', 'LeftArm', 'LeftForeArm', 'LeftHand', 'RightArm', 'RightForeArm',
  'RightHand', 'LeftLeg', 'LeftFoot', 'RightLeg', 'RightFoot', 'LeftToeBase', 'RightToeBase'];

function jointErrors(a, b, scaleB = 1) {
  const pa = a.Hips.getWorldPosition(new V());
  const pb = b.Hips.getWorldPosition(new V());
  return CHECK.map((name) => {
    const va = a[name].getWorldPosition(new V()).sub(pa);
    const vb = b[name].getWorldPosition(new V()).sub(pb).divideScalar(scaleB);
    return { name, error: va.distanceTo(vb) };
  });
}

function roundTrip(targetOptions, { transform, scale = 1, toWorld } = {}) {
  const source = rigFor();
  pose(source.bones);
  const motion = motionFrom([landmarks(source.bones)]);
  const target = rigFor(targetOptions, { group: transform });
  const result = retarget(target.rig, motion, { footLock: false, headPitch: 6 });
  applyFrame(target.skeleton, result, 0);
  const expected = source.bones;
  if (toWorld) toWorld(source.group);
  source.group.updateMatrixWorld(true);
  return { errors: jointErrors(expected, target.bones, scale), source, target, result };
}

function assertClose(errors, max, mean) {
  const worst = errors.reduce((a, b) => (b.error > a.error ? b : a));
  const avg = errors.reduce((s, e) => s + e.error, 0) / errors.length;
  assert.ok(worst.error < max, `worst joint ${worst.name} is off by ${worst.error.toFixed(3)} m`);
  assert.ok(avg < mean, `mean joint error ${avg.toFixed(3)} m`);
}

test('rest pose maps onto rest pose', () => {
  const source = rigFor();
  const motion = motionFrom([landmarks(source.bones)]);
  const target = rigFor();
  const result = retarget(target.rig, motion, { headPitch: 6 });
  applyFrame(target.skeleton, result, 0);
  assertClose(jointErrors(source.bones, target.bones), 0.02, 0.008);
});

test('retargets a full-body pose onto the same rig', () => {
  const { errors } = roundTrip({});
  assertClose(errors, 0.06, 0.02);
});

test('retargets onto an A-pose rig', () => {
  const { errors } = roundTrip({ armAngle: 40 });
  assertClose(errors, 0.08, 0.025);
});

test('retargets onto a centimetre rig inside a scaled root (FBX style)', () => {
  const { errors } = roundTrip({ units: 100 }, { transform: (g) => g.scale.setScalar(0.01) });
  assertClose(errors, 0.06, 0.02);
});

test('retargets onto a rig facing away (-Z), keeping the performance relative to it', () => {
  const { errors } = roundTrip({}, {
    transform: (g) => g.rotation.set(0, Math.PI, 0),
    toWorld: (g) => g.rotation.set(0, Math.PI, 0),
  });
  assertClose(errors, 0.06, 0.02);
});

test('mirroring swaps left and right', () => {
  const source = rigFor();
  rotateWorld(source.bones.LeftArm, Z, 70);
  const motion = motionFrom([landmarks(source.bones)]);
  const target = rigFor();
  applyFrame(target.skeleton, retarget(target.rig, motion, { mirror: true }), 0);
  const left = target.bones.LeftHand.getWorldPosition(new V());
  const right = target.bones.RightHand.getWorldPosition(new V());
  assert.ok(right.y > left.y + 0.4, 'the right arm should be raised');
});

test('out-of-view legs stand instead of following garbage', () => {
  const source = rigFor();
  pose(source.bones);
  const motion = motionFrom([landmarks(source.bones)]);
  motion.upperBodyOnly = true;
  const target = rigFor();
  applyFrame(target.skeleton, retarget(target.rig, motion), 0);
  const foot = target.bones.LeftFoot.getWorldPosition(new V());
  assert.ok(foot.y < 0.12, `foot should stay on the ground, y=${foot.y.toFixed(3)}`);
});

test('planted feet stay on the ground while the hips move (squat)', () => {
  const frames = [];
  const roots = [];
  const source = rigFor();
  const rest = new Map(Object.values(source.bones).map((b) => [b, b.quaternion.clone()]));
  for (let t = 0; t < 30; t++) {
    for (const [b, q] of rest) b.quaternion.copy(q);
    source.group.updateMatrixWorld(true);
    const a = Math.sin((t / 29) * Math.PI) * 70;
    for (const s of ['Left', 'Right']) {
      rotateWorld(source.bones[`${s}UpLeg`], X, -a);
      rotateWorld(source.bones[`${s}Leg`], X, a * 1.6);
      rotateWorld(source.bones[`${s}Foot`], X, -a * 0.6);
    }
    const lm = landmarks(source.bones);
    frames.push(lm);
    const hips = lm[23].clone().add(lm[24]).multiplyScalar(0.5);
    hips.y -= 0.3 * Math.sin((t / 29) * Math.PI);
    roots.push(hips);
  }
  const motion = motionFrom(frames, { root: roots });
  const target = rigFor();
  const result = retarget(target.rig, motion);
  let minFoot = Infinity;
  let maxFoot = -Infinity;
  let minHips = Infinity;
  for (let t = 0; t < 30; t++) {
    applyFrame(target.skeleton, result, t);
    for (const s of ['Left', 'Right']) {
      const y = target.bones[`${s}Foot`].getWorldPosition(new V()).y;
      minFoot = Math.min(minFoot, y);
      maxFoot = Math.max(maxFoot, y);
    }
    minHips = Math.min(minHips, target.bones.Hips.getWorldPosition(new V()).y);
  }
  assert.ok(minHips < 0.75, `hips should drop in the squat, lowest ${minHips.toFixed(2)}`);
  assert.ok(maxFoot - minFoot < 0.05, `ankles should stay level: ${minFoot.toFixed(3)}..${maxFoot.toFixed(3)}`);
});

test('finger tracking curls the matching fingers', () => {
  const source = rigFor();
  for (const k of [1, 2, 3]) rotateWorld(source.bones[`LeftHandIndex${k}`], Z, -50);
  const motion = motionFrom([landmarks(source.bones)]);
  const w = (n) => source.bones[n].getWorldPosition(new V());
  const hand = new Float32Array(21 * 3);
  const names = ['LeftHand',
    ...['Thumb', 'Index', 'Middle', 'Ring', 'Pinky'].flatMap((f) => [1, 2, 3, 4].map((k) => `LeftHand${f}${k}`))];
  names.forEach((n, i) => hand.set(w(n).toArray(), i * 3));
  motion.hands = { left: hand, right: null };
  motion.handWeight = { left: Float32Array.of(1), right: null };
  const target = rigFor();
  applyFrame(target.skeleton, retarget(target.rig, motion), 0);
  for (const name of ['LeftHandIndex4', 'LeftHandMiddle4', 'LeftHandThumb4']) {
    const a = source.bones[name].getWorldPosition(new V()).sub(w('LeftHand'));
    const b = target.bones[name].getWorldPosition(new V()).sub(target.bones.LeftHand.getWorldPosition(new V()));
    assert.ok(a.distanceTo(b) < 0.015, `${name} off by ${a.distanceTo(b).toFixed(3)}`);
  }
});
