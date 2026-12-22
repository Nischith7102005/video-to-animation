import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from '../public/vendor/three/core/three.module.js';
import { exportBvh } from '../public/js/export/bvh.js';
import { buildClip } from '../public/js/export/clip.js';
import { retarget } from '../public/js/rig/retarget.js';
import { setupModel } from '../public/js/model/setup.js';
import { createMannequin } from '../public/js/model/mannequin.js';
import { applyFrame, landmarks, motionFrom, rigFor, rotateWorld } from './helpers.mjs';

const V = THREE.Vector3;

function performance() {
  const source = rigFor();
  const frames = [];
  for (let t = 0; t < 12; t++) {
    rotateWorld(source.bones.LeftArm, new V(0, 0, 1), 6);
    rotateWorld(source.bones.RightForeArm, new V(0, 1, 0), 7);
    rotateWorld(source.bones.LeftUpLeg, new V(1, 0, 0), -4);
    rotateWorld(source.bones.Spine, new V(0, 1, 0), 3);
    frames.push(landmarks(source.bones));
  }
  return motionFrom(frames);
}

/** Minimal BVH reader with forward kinematics. */
function readBvh(text) {
  const tokens = text.split(/\s+/).filter(Boolean);
  let i = 0;
  const next = () => tokens[i++];
  const joints = [];
  const parse = (parent) => {
    const joint = { name: next(), parent, channels: [] };
    joints.push(joint);
    next(); // {
    for (;;) {
      const token = next();
      if (token === '}') break;
      if (token === 'OFFSET') joint.offset = new V(+next(), +next(), +next());
      else if (token === 'CHANNELS') joint.channels = Array.from({ length: +next() }, next);
      else if (token === 'JOINT') parse(joint);
      else if (token === 'End') { next(); next(); while (next() !== '}'); }
    }
    return joint;
  };
  next(); next(); // HIERARCHY ROOT
  parse(null);
  assert.equal(next(), 'MOTION');
  next();
  const count = +next();
  next(); next();
  const frameTime = +next();
  const frames = Array.from({ length: count }, () => joints.flatMap((j) => j.channels).map(() => +next()));
  assert.equal(i, tokens.length, 'no stray tokens');
  const pose = (t) => {
    let c = 0;
    const out = {};
    for (const joint of joints) {
      const position = joint.offset.clone();
      const q = new THREE.Quaternion();
      for (const channel of joint.channels) {
        const value = frames[t][c++];
        if (channel.endsWith('position')) position['xyz'.indexOf(channel[0].toLowerCase())] === undefined;
        if (channel === 'Xposition') position.x = value;
        else if (channel === 'Yposition') position.y = value;
        else if (channel === 'Zposition') position.z = value;
        else {
          const axis = new V(+(channel[0] === 'X'), +(channel[0] === 'Y'), +(channel[0] === 'Z'));
          q.multiply(new THREE.Quaternion().setFromAxisAngle(axis, (value * Math.PI) / 180));
        }
      }
      const parent = joint.parent && out[joint.parent.name];
      const world = parent ? position.applyQuaternion(parent.q).add(parent.p) : position;
      out[joint.name] = { p: world, q: parent ? parent.q.clone().multiply(q) : q };
    }
    return out;
  };
  return { joints, frames, frameTime, pose };
}

test('BVH forward kinematics reproduces the retargeted skeleton', () => {
  const motion = performance();
  const model = setupModel({ root: createMannequin().group, name: 'm' });
  const result = retarget(model.rig, motion);
  const bvh = readBvh(exportBvh(model, result, 30));
  assert.equal(bvh.frames.length, 12);
  assert.ok(Math.abs(bvh.frameTime - 1 / 30) < 1e-6);
  assert.ok(bvh.joints.length > 45, 'body and fingers');

  const scale = 90 / model.rig.legLength;
  applyFrame(model.skeleton, result, 11);
  const posed = bvh.pose(11);
  const bone = (name) => model.root.getObjectByName(name).getWorldPosition(new V()).multiplyScalar(scale);
  const floorShift = bone('Hips').y - posed.Hips.p.y;
  for (const name of ['Hips', 'Head', 'LeftHand', 'RightHand', 'LeftFoot', 'RightFoot', 'LeftHandIndex3']) {
    const expected = bone(name);
    expected.y -= floorShift;
    assert.ok(posed[name].p.distanceTo(expected) < 0.5, `${name}: ${posed[name].p.distanceTo(expected).toFixed(2)} cm`);
  }
  assert.ok(posed.LeftFoot.p.y < 40 && posed.Head.p.y > 130, 'feet on the floor, upright');
});

test('the animation clip drives the model it was built for', () => {
  const motion = performance();
  const model = setupModel({ root: createMannequin().group, name: 'm' });
  const result = retarget(model.rig, motion);
  const clip = buildClip(model, result);
  const mixer = new THREE.AnimationMixer(model.root);
  const action = mixer.clipAction(clip);
  action.setLoop(THREE.LoopOnce);
  action.clampWhenFinished = true;
  action.play();
  mixer.setTime(result.times[11]);
  model.root.updateMatrixWorld(true);
  const fromMixer = model.root.getObjectByName('LeftHand').getWorldPosition(new V());
  applyFrame(model.skeleton, result, 11);
  assert.ok(fromMixer.distanceTo(model.root.getObjectByName('LeftHand').getWorldPosition(new V())) < 1e-4);
});

test('setup can run again with manual overrides', () => {
  const loaded = { root: createMannequin().group, name: 'm' };
  const first = setupModel(loaded);
  assert.equal(first.error, null);
  const without = setupModel(loaded, { overrides: { leftUpperArm: -1 } });
  assert.match(without.error, /leftUpperArm/);
  const again = setupModel(loaded);
  assert.equal(again.error, null);
});
