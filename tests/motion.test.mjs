import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from '../public/vendor/three/core/three.module.js';
import { ActorTracker, boxOf, isHandIllusion, lookDistance, withoutDuplicates } from '../public/js/tracking/actor.js';
import { buildMotion, solveTranslation } from '../public/js/motion/build.js';
import { interpolate, presence } from '../public/js/motion/filters.js';
import { landmarks, rigFor, rotateWorld } from './helpers.mjs';

const V = THREE.Vector3;

/** What MediaPipe would report for a mannequin seen by a pinhole camera. */
function observe(lm, position, width = 1280, height = 720) {
  const hips = lm[23].clone().add(lm[24]).multiplyScalar(0.5);
  const world = new Float32Array(33 * 3);
  const norm = new Float32Array(33 * 4);
  const f = 0.8 * Math.max(width, height);
  lm.forEach((p, i) => {
    const c = [p.x - hips.x, -(p.y - hips.y), -(p.z - hips.z)]; // camera axes
    world.set(c, i * 3);
    const [x, y, z] = [c[0] + position[0], c[1] + position[1], c[2] + position[2]];
    norm.set([(f * x) / z / width + 0.5, (f * y) / z / height + 0.5, c[2] / position[2], 0.99], i * 4);
  });
  return { norm, world };
}

const rawFrom = (poses, fps = 30) => ({
  width: 1280,
  height: 720,
  fps,
  blendNames: null,
  frames: poses.map((pose, i) => ({ time: i / fps, pose, duplicate: false, hands: null, face: null, head: null })),
});

test('camera translation is recovered from 2D + 3D landmarks', () => {
  const lm = landmarks(rigFor().bones);
  const truth = [0.4, -0.1, 3.2];
  const { norm, world } = observe(lm, truth);
  const image = new Float32Array(66);
  for (let i = 0; i < 33; i++) image.set([(norm[i * 4] - 0.5) * 1280, (norm[i * 4 + 1] - 0.5) * 720], i * 2);
  const solved = solveTranslation(world, image, new Float32Array(33).fill(1), 0.8 * 1280);
  solved.forEach((v, i) => assert.ok(Math.abs(v - truth[i]) < 0.01, `${solved} vs ${truth}`));
});

test('walking across and away from the camera produces that trajectory', () => {
  const lm = landmarks(rigFor().bones);
  const poses = Array.from({ length: 60 }, (_, t) => observe(lm, [-0.8 + (t / 59) * 1.6, 0.1, 3 + (t / 59) * 1]));
  const motion = buildMotion(rawFrom(poses), { autoLevel: false });
  const at = (t) => new V().fromArray(motion.root, t * 3);
  const travel = at(54).sub(at(5));
  assert.ok(Math.abs(travel.x - 1.6 * (49 / 59)) < 0.08, `sideways ${travel.x.toFixed(2)}`);
  assert.ok(Math.abs(travel.y) < 0.05, `vertical ${travel.y.toFixed(2)}`);
  assert.ok(Math.abs(travel.z + 49 / 59) < 0.12, `depth ${travel.z.toFixed(2)}`);
  assert.ok(Math.abs(motion.legLength - 0.836) < 0.05);
  assert.equal(motion.upperBodyOnly, false);
});

test('a jump is kept as air time, a squat is not', () => {
  const stand = landmarks(rigFor().bones);
  const jump = Array.from({ length: 90 }, (_, t) => {
    const up = t > 40 && t < 56 ? Math.sin(((t - 40) / 16) * Math.PI) * 0.45 : 0;
    return observe(stand, [0, 0.1 - up, 3]);
  });
  const motion = buildMotion(rawFrom(jump), { autoLevel: false, smoothing: 0.1 });
  assert.ok(Math.max(...motion.air) > 0.2, `peak ${Math.max(...motion.air)}`);
  assert.ok(motion.air[10] === 0 && motion.air[80] === 0);
});

test('dropping off something does not first lift the actor into the air', () => {
  const stand = landmarks(rigFor().bones);
  // on a box 0.8 m up, a hop, down to the floor
  const height = (t) => {
    if (t < 90) return 0;
    if (t >= 108) return -0.8;
    const s = (t - 90) / 18;
    return s < 0.5 ? 0.4 * Math.sin(s * Math.PI) : 0.4 - 1.2 * ((s - 0.5) * 2) ** 2;
  };
  const poses = Array.from({ length: 150 }, (_, t) => observe(stand, [0, -0.5 - height(t), 6]));
  const { air } = buildMotion(rawFrom(poses), { autoLevel: false, smoothing: 0.1 });
  assert.ok([...air].slice(0, 88).every((a) => a === 0), `before the hop: ${Math.max(...air.slice(0, 88))}`);
  assert.ok([...air].slice(112).every((a) => a === 0));
  assert.ok(Math.max(...air) > 0.2, `peak ${Math.max(...air)}`);
});

test('missing and repeated frames are filled in', () => {
  const source = rigFor();
  const poses = [];
  for (let t = 0; t < 40; t++) {
    poses.push(observe(landmarks(source.bones), [0, 0.1, 3]));
    rotateWorld(source.bones.LeftArm, new V(0, 0, 1), 1.5);
  }
  const raw = rawFrom(poses);
  for (const t of [10, 11, 12]) raw.frames[t].pose = null;
  for (let t = 20; t < 40; t += 2) Object.assign(raw.frames[t], { pose: null, duplicate: true });
  const motion = buildMotion(raw, { autoLevel: false, smoothing: 0 });
  const wristY = (t) => motion.pose[(t * 33 + 15) * 3 + 1];
  for (let t = 1; t < 39; t++) {
    assert.ok(wristY(t) >= wristY(t - 1) - 0.01, `wrist should rise steadily at frame ${t}`);
    assert.ok(motion.vis[t * 33 + 15] > 0.9);
  }
});

test('while the actor is away the limbs stop counting, also when video frames repeat', () => {
  const lm = landmarks(rigFor().bones);
  const raw = rawFrom(Array.from({ length: 120 }, () => observe(lm, [0, 0.1, 3])));
  for (const [t, frame] of raw.frames.entries()) {
    if (t % 2) Object.assign(frame, { pose: null, duplicate: true }); // e.g. a 15 fps video
    else if (t >= 30 && t < 90) frame.pose = null;
  }
  const { vis } = buildMotion(raw, { autoLevel: false });
  assert.ok(vis[10 * 33 + 15] > 0.9 && vis[110 * 33 + 15] > 0.9);
  assert.equal(vis[60 * 33 + 15], 0);
});

test('left/right glitches are repaired', () => {
  const source = rigFor();
  const lm = landmarks(source.bones);
  const poses = Array.from({ length: 30 }, () => observe(lm, [0, 0.1, 3]));
  for (const t of [12, 13, 14]) {
    const { world, norm } = poses[t];
    for (let i = 11; i <= 21; i += 2) {
      for (const [array, n] of [[world, 3], [norm, 4]]) {
        const a = array.slice(i * n, i * n + n);
        array.copyWithin(i * n, (i + 1) * n, (i + 2) * n);
        array.set(a, (i + 1) * n);
      }
    }
  }
  const motion = buildMotion(rawFrom(poses), { autoLevel: false });
  assert.equal(motion.stats.swapsRepaired, 3);
  assert.ok(motion.pose[(13 * 33 + 15) * 3] > 0.5, 'left wrist stays on the left');
});

test('no detections is reported clearly', () => {
  assert.throws(() => buildMotion(rawFrom([null, null])), /No person/);
});

const person = (cx, cy, h, visibility = 0.9) => {
  const out = new Float32Array(33 * 4);
  for (let i = 0; i < 33; i++) out.set([cx + ((i % 3) - 1) * h * 0.1, cy + (i / 32 - 0.5) * h, 0, visibility], i * 4);
  return out;
};

test('the actor is followed through a crowd', () => {
  const tracker = new ActorTracker(16 / 9, { x: 0.25, y: 0.5 });
  const picks = [];
  for (let t = 0; t < 20; t++) {
    const actor = person(0.25 + t * 0.02, 0.5, 0.5); // walks to the right
    const other = person(0.75 - t * 0.02, 0.5, 0.8); // bigger person walks left
    const people = t % 2 ? [actor, other] : [other, actor];
    picks.push(people[tracker.pick(people)] === actor);
  }
  assert.ok(picks.every(Boolean), picks.join());
  assert.equal(tracker.pick([]), -1);
  assert.ok(boxOf(person(0.5, 0.5, 0.4)).h > 0.39);
});

test('a passer-by is not mistaken for an actor who goes undetected', () => {
  const dressed = [{ torso: [40, 8, -3], legs: [20, 0, 0] }, { torso: [40, -2, -8], legs: [45, 0, -12] }];
  assert.ok(lookDistance(dressed[0], dressed[0]) === 0 && lookDistance(dressed[0], dressed[1]) > 0.3);
  for (const looks of [dressed, [null, null]]) {
    const tracker = new ActorTracker(16 / 9, { x: 0.3, y: 0.5 });
    for (let t = 0; t < 40; t++) {
      const passer = person(0.9 - t * 0.02, 0.5, 0.4); // walks past the actor's place
      const seen = t < 10 || t >= 32;
      const people = seen ? [passer, person(0.3, 0.5, 0.4)] : [passer];
      const pick = tracker.pick(people, seen ? [looks[1], looks[0]] : [looks[1]]);
      assert.equal(pick, seen ? 1 : -1, `frame ${t}`);
    }
  }
});

test('a box spanning two people is not taken for the actor, standing up from a crouch is', () => {
  const tracker = new ActorTracker(16 / 9, { x: 0.3, y: 0.6 });
  const other = person(0.8, 0.5, 0.4);
  for (let t = 0; t < 15; t++) {
    const h = 0.22 + Math.min(t, 10) * 0.022; // crouched, then up to full height
    assert.equal(tracker.pick([person(0.3, 0.8 - h / 2, h), other]), 0, `frame ${t}`);
  }
  assert.equal(tracker.pick([person(0.35, 0.5, 0.9), other]), -1);
});

test('duplicate, partial and merged detections are dropped', () => {
  const left = { norm: person(0.3, 0.5, 0.4) };
  const right = { norm: person(0.36, 0.5, 0.4) };
  const far = { norm: person(0.8, 0.5, 0.4) };
  const again = { norm: person(0.301, 0.5, 0.39, 0.6) };
  const legs = { norm: person(0.3, 0.62, 0.15, 0.6) };
  assert.deepEqual(withoutDuplicates([again, left, legs, far]), [left, far]);
  assert.equal(withoutDuplicates([left, right]).length, 2, 'two people close together');
  const merged = { norm: person(0.33, 0.45, 0.75, 0.4) };
  assert.ok(withoutDuplicates([merged, left]).includes(left));
});

test('a hand mistaken for a person is recognised', () => {
  const tiny = person(0.5, 0.5, 0.2, 0.6);
  const hand = { x0: 0.4, y0: 0.38, x1: 0.6, y1: 0.62 };
  assert.ok(isHandIllusion(tiny, [hand]));
  assert.ok(!isHandIllusion(tiny, []), 'no hand in sight');
  assert.ok(!isHandIllusion(person(0.5, 0.5, 0.2, 0.95), [hand]), 'a confident detection is believed');
  assert.ok(!isHandIllusion(person(0.5, 0.5, 0.6, 0.6), [hand]), 'somebody much bigger than the hand');
  assert.ok(!isHandIllusion(person(0.8, 0.5, 0.2, 0.6), [hand]), 'somebody next to the hand');
});

test('gap helpers', () => {
  assert.deepEqual([...interpolate(Float32Array.of(0, 9, 9, 3, 9), 1, [true, false, false, true, false])], [0, 1, 2, 3, 3]);
  const p = presence([true, false, false, true, false, false, false, false, false], 3, 2);
  assert.deepEqual([...p].slice(0, 4), [1, 1, 1, 1]);
  assert.equal(p[8], 0);
});

test('head orientation is captured without enabling facial expressions', () => {
  const lm = landmarks(rigFor().bones);
  const raw = rawFrom(Array.from({ length: 4 }, () => observe(lm, [0, 0.1, 3])));
  const q = new THREE.Quaternion().setFromAxisAngle(new V(0, 1, 0), 0.4);
  const matrix = new THREE.Matrix4().makeRotationFromQuaternion(q).elements;
  raw.frames.forEach((frame) => { frame.head = { matrix }; frame.face = null; });
  const motion = buildMotion(raw, { autoLevel: false });
  assert.ok(motion.head, 'head track should exist when Face is off');
  assert.equal(motion.face, null, 'expression track should remain off');
  assert.ok(motion.head.weight[3] > 0.9);
  assert.ok(motion.headConfidence[3] > 0.9);
});
