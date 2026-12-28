// Turns raw per-frame detections into clean actor motion:
//   pose   landmarks relative to the mid-hips, metres
//   root   where the hips are, metres
// in actor space (x = actor's left when facing the camera, y up, z to camera).

import * as THREE from '../../vendor/three/core/three.module.js';
import { HAND_COUNT, MIRROR_PAIRS, POSE, POSE_COUNT } from '../tracking/landmarks.js';
import { gaussian, interpolate, median3, percentile, presence, smoothPoints } from './filters.js';

const FOCAL = 0.8; // focal length / longest image side (typical phone camera)

/** Undo short glitches where the model confuses left and right limbs. */
function fixSwaps(world, norm, vis, valid, fps) {
  const groups = [
    MIRROR_PAIRS.filter(([a]) => a >= 11 && a <= 22),
    MIRROR_PAIRS.filter(([a]) => a >= 23),
  ];
  const frames = [...valid.keys()].filter((t) => valid[t]);
  const dist = (t, i, u, j) => Math.hypot(world[(t * 33 + i) * 3] - world[(u * 33 + j) * 3],
    world[(t * 33 + i) * 3 + 1] - world[(u * 33 + j) * 3 + 1], world[(t * 33 + i) * 3 + 2] - world[(u * 33 + j) * 3 + 2]);
  const swapValues = (array, t, stride, a, b) => {
    for (let c = 0; c < stride; c++) {
      const i = (t * POSE_COUNT + a) * stride + c;
      const j = (t * POSE_COUNT + b) * stride + c;
      [array[i], array[j]] = [array[j], array[i]];
    }
  };
  let repaired = 0;
  for (const pairs of groups) {
    const flips = [];
    for (let k = 1; k < frames.length; k++) {
      const t = frames[k];
      const u = frames[k - 1];
      let keep = 0;
      let swap = 0;
      for (const [a, b] of pairs) {
        keep += dist(t, a, u, a) + dist(t, b, u, b);
        swap += dist(t, b, u, a) + dist(t, a, u, b);
      }
      if (keep / (pairs.length * 2) > 0.1 && swap < keep * 0.5) flips.push(k);
    }
    for (let f = 0; f + 1 < flips.length; f++) {
      if (flips[f + 1] - flips[f] > fps * 0.4) continue;
      for (let k = flips[f]; k < flips[f + 1]; k++) {
        const t = frames[k];
        for (const [a, b] of pairs) {
          swapValues(world, t, 3, a, b);
          swapValues(norm, t, 3, a, b);
          swapValues(vis, t, 1, a, b);
        }
        repaired++;
      }
      f++;
    }
  }
  return repaired;
}

/**
 * Least-squares translation of the hip-relative 3D landmarks such that they
 * project onto the 2D landmarks of a pinhole camera.
 */
export function solveTranslation(world, image, weights, f, forcedDepth = null) {
  let n = 0, sa = 0, sb = 0, saa = 0, r1 = 0, r2 = 0, r3 = 0;
  for (let i = 0; i < weights.length; i++) {
    const w = weights[i];
    if (!(w > 0)) continue;
    const a = image[i * 2] / f;
    const b = image[i * 2 + 1] / f;
    const e1 = a * world[i * 3 + 2] - world[i * 3];
    const e2 = b * world[i * 3 + 2] - world[i * 3 + 1];
    n += w;
    sa += w * a;
    sb += w * b;
    saa += w * (a * a + b * b);
    r1 += w * e1;
    r2 += w * e2;
    r3 -= w * (a * e1 + b * e2);
  }
  if (n === 0) return null;
  const det = saa - (sa * sa + sb * sb) / n;
  let z = forcedDepth;
  if (z === null) {
    if (det < 1e-9) return null;
    z = (r3 + (sa * r1 + sb * r2) / n) / det;
  }
  return [(r1 + sa * z) / n, (r2 + sb * z) / n, z];
}

function rootTrajectory(pose, norm, vis, width, height, fps) {
  const T = vis.length / POSE_COUNT;
  const f = FOCAL * Math.max(width, height);
  const image = new Float32Array(POSE_COUNT * 2);
  const weights = new Float32Array(POSE_COUNT);
  const used = [0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28, 29, 30];
  const load = (t) => {
    weights.fill(0);
    for (const i of used) {
      const k = (t * POSE_COUNT + i) * 3;
      image[i * 2] = (norm[k] - 0.5) * width;
      image[i * 2 + 1] = (norm[k + 1] - 0.5) * height;
      weights[i] = vis[t * POSE_COUNT + i] ** 2;
    }
    return pose.subarray(t * POSE_COUNT * 3, (t + 1) * POSE_COUNT * 3);
  };
  // Depth is the noisiest estimate: solve it first, smooth it, then re-solve x/y.
  const depth = new Float32Array(T);
  const ok = new Array(T).fill(false);
  for (let t = 0; t < T; t++) {
    const s = solveTranslation(load(t), image, weights, f);
    if (s && s[2] > 0.3 && s[2] < 60) { depth[t] = s[2]; ok[t] = true; }
  }
  if (!ok.some(Boolean)) return new Float32Array(T * 3);
  const smoothDepth = gaussian(median3(interpolate(depth, 1, ok), 1, ok), 1, fps * 0.25);
  const root = new Float32Array(T * 3);
  const placed = new Array(T).fill(false);
  for (let t = 0; t < T; t++) {
    const s = solveTranslation(load(t), image, weights, f, smoothDepth[t]);
    if (!s) continue;
    root.set(s, t * 3); // camera space: x right, y down, z away
    placed[t] = true;
  }
  // while the actor is out of sight they stay where they were last seen
  const smooth = gaussian(interpolate(root, 3, placed), 3, fps * 0.07);
  for (let t = 0; t < T; t++) {
    smooth[t * 3 + 1] *= -1;
    smooth[t * 3 + 2] *= -1;
  }
  return smooth;
}

/** Rotation that makes a tilted camera's "up" vertical again. */
function levelRotation(pose, vis) {
  const T = vis.length / POSE_COUNT;
  const p = (t, i) => new THREE.Vector3().fromArray(pose, (t * POSE_COUNT + i) * 3);
  const sum = new THREE.Vector3();
  let used = 0;
  for (let t = 0; t < T; t++) {
    const seen = [11, 12, 23, 24, 25, 26, 27, 28].every((i) => vis[t * POSE_COUNT + i] > 0.5);
    if (!seen) continue;
    const straight = [[23, 25, 27], [24, 26, 28]].every(([h, k, a]) =>
      p(t, k).sub(p(t, h)).angleTo(p(t, a).sub(p(t, k))) < 0.4);
    if (!straight) continue;
    const up = p(t, 11).add(p(t, 12)).sub(p(t, 27)).sub(p(t, 28)).normalize();
    if (up.y < 0.75) continue;
    sum.add(up);
    used++;
  }
  if (used < Math.max(5, T * 0.15)) return null;
  sum.normalize();
  const angle = Math.acos(Math.min(1, sum.y));
  if (angle < 0.035 || angle > 0.52) return null; // 2..30 degrees
  return new THREE.Quaternion().setFromUnitVectors(sum, new THREE.Vector3(0, 1, 0));
}

function rotateAll(array, q) {
  const v = new THREE.Vector3();
  for (let i = 0; i < array.length; i += 3) v.fromArray(array, i).applyQuaternion(q).toArray(array, i);
}

/** Height of the lowest foot above the floor, so jumps survive grounding. */
function airTime(pose, vis, root, fps) {
  const T = vis.length / POSE_COUNT;
  const feet = [27, 28, 29, 30, 31, 32];
  const heights = Array.from({ length: T }, (_, t) => {
    let low = null; // unknown when no foot is in sight
    for (const i of feet) if (vis[t * POSE_COUNT + i] > 0.3) low = Math.min(low ?? 0, pose[(t * POSE_COUNT + i) * 3 + 1]);
    return low === null ? null : root[t * 3 + 1] + low;
  });
  const window = Math.round(fps * 1.5);
  const around = (values, t) => values.slice(Math.max(0, t - window), t + window + 1).filter((h) => h !== null);
  // The floor is wherever the actor has been standing. Taking the highest of the
  // nearby estimates keeps it where it was until they have actually landed
  // elsewhere, so dropping off something doesn't first lift them into the air.
  const low = heights.map((_, t) => {
    const near = around(heights, t);
    return near.length ? percentile(near, 0.2) : null;
  });
  const air = new Float32Array(T);
  for (let t = 0; t < T; t++) {
    if (heights[t] === null) continue;
    air[t] = Math.max(0, heights[t] - Math.max(...around(low, t)) - 0.09);
  }
  // ignore flickers
  const minRun = Math.max(2, Math.round(fps * 0.12));
  for (let t = 0; t < T;) {
    if (!(air[t] > 0)) { t++; continue; }
    let end = t;
    while (end < T && air[end] > 0) end++;
    if (end - t < minRun) air.fill(0, t, end);
    t = end;
  }
  return air;
}

function buildHands(frames, fps) {
  const T = frames.length;
  const hands = { left: null, right: null };
  const handWeight = { left: null, right: null };
  for (const side of ['left', 'right']) {
    const data = new Float32Array(T * HAND_COUNT * 3);
    const valid = frames.map((f) => !!f.hands?.[side]);
    if (!valid.some(Boolean)) continue;
    valid.forEach((ok, t) => {
      if (!ok) return;
      const src = frames[t].hands[side];
      for (let i = 0; i < HAND_COUNT; i++) {
        const o = (t * HAND_COUNT + i) * 3;
        data[o] = src[i * 3] - src[0];
        data[o + 1] = -(src[i * 3 + 1] - src[1]);
        data[o + 2] = -(src[i * 3 + 2] - src[2]);
      }
    });
    // repeated video frames carry no new information: don't treat them as gaps
    frames.forEach((f, t) => {
      if (f.duplicate && t > 0 && valid[t - 1]) {
        valid[t] = true;
        data.copyWithin(t * HAND_COUNT * 3, (t - 1) * HAND_COUNT * 3, t * HAND_COUNT * 3);
      }
    });
    const filled = interpolate(data, HAND_COUNT * 3, valid);
    hands[side] = gaussian(median3(filled, HAND_COUNT * 3, valid), HAND_COUNT * 3, fps * 0.045);
    handWeight[side] = gaussian(presence(valid, Math.round(fps * 0.35), Math.round(fps * 0.2)), 1, fps * 0.06);
  }
  return { hands, handWeight };
}

function faceQuaternion(data) {
  const m = new THREE.Matrix4().fromArray(data);
  // the translation (tens of centimetres) reveals whether the data is row-major
  if (Math.abs(data[11]) > Math.abs(data[14])) m.transpose();
  const x = new THREE.Vector3().setFromMatrixColumn(m, 0).normalize();
  const y = new THREE.Vector3().setFromMatrixColumn(m, 1).normalize();
  const z = new THREE.Vector3().crossVectors(x, y).normalize();
  y.crossVectors(z, x);
  return new THREE.Quaternion().setFromRotationMatrix(m.makeBasis(x, y, z));
}

/** Head orientation from the face landmarker, independent of expressions. */
function buildHead(frames, fps) {
  const T = frames.length;
  const source = frames.map((f) => f.head?.matrix ? f.head : f.face?.matrix ? f.face : null);
  const valid = source.map((f) => !!f);
  frames.forEach((f, t) => {
    if (f.duplicate && t > 0 && valid[t - 1]) valid[t] = true;
  });
  if (!valid.some(Boolean)) return null;
  const rotation = new Float32Array(T * 4);
  let last = null;
  const previous = new THREE.Quaternion();
  frames.forEach((f, t) => {
    if (!valid[t]) return;
    last = source[t] ?? last;
    if (!last) return;
    const q = faceQuaternion(last.matrix);
    if (q.dot(previous) < 0) q.set(-q.x, -q.y, -q.z, -q.w);
    previous.copy(q);
    q.toArray(rotation, t * 4);
  });
  const smoothed = gaussian(interpolate(rotation, 4, valid), 4, fps * 0.055);
  const continuous = new THREE.Quaternion();
  for (let t = 0; t < T; t++) {
    continuous.fromArray(smoothed, t * 4);
    if (continuous.lengthSq() < 1e-8) continuous.identity();
    else continuous.normalize();
    if (t > 0) {
      const prior = new THREE.Quaternion().fromArray(smoothed, (t - 1) * 4);
      if (continuous.dot(prior) < 0) continuous.set(-continuous.x, -continuous.y, -continuous.z, -continuous.w);
    }
    continuous.toArray(smoothed, t * 4);
  }
  return {
    rotation: smoothed,
    weight: gaussian(presence(valid, Math.round(fps * 0.35), Math.round(fps * 0.2)), 1, fps * 0.06),
  };
}

function buildFace(frames, names, fps) {
  const T = frames.length;
  const valid = frames.map((f) => !!f.face);
  frames.forEach((f, t) => { if (f.duplicate && t > 0 && valid[t - 1]) valid[t] = true; });
  if (!valid.some(Boolean)) return null;
  const n = names?.length ?? 0;
  const rotation = new Float32Array(T * 4);
  const blend = new Float32Array(T * n);
  let last = null;
  const previous = new THREE.Quaternion();
  frames.forEach((f, t) => {
    if (!valid[t]) return;
    last = f.face ?? last;
    const q = faceQuaternion(last.matrix);
    if (q.dot(previous) < 0) q.set(-q.x, -q.y, -q.z, -q.w);
    previous.copy(q);
    q.toArray(rotation, t * 4);
    if (n) blend.set(last.blend.subarray(0, n), t * n);
  });
  const smoothed = gaussian(interpolate(rotation, 4, valid), 4, fps * 0.07);
  for (let t = 0; t < T; t++) previous.fromArray(smoothed, t * 4).normalize().toArray(smoothed, t * 4);
  return {
    rotation: smoothed,
    weight: gaussian(presence(valid, Math.round(fps * 0.4), Math.round(fps * 0.3)), 1, fps * 0.1),
    names: names ?? [],
    blendshapes: n ? gaussian(interpolate(blend, n, valid), n, fps * 0.03) : blend,
  };
}

/**
 * @param raw output of trackVideo()
 * @param options.smoothing 0 (raw) .. 1 (very smooth)
 */
export function buildMotion(raw, { smoothing = 0.35, autoLevel = true } = {}) {
  const { frames, fps, width, height } = raw;
  const T = frames.length;
  const valid = frames.map((f) => !!f.pose && !f.duplicate);
  if (!valid.some(Boolean)) throw new Error('No person was detected in the selected part of the video.');

  const world = new Float32Array(T * POSE_COUNT * 3);
  const norm = new Float32Array(T * POSE_COUNT * 3); // x, y, z in image units
  const vis = new Float32Array(T * POSE_COUNT);
  frames.forEach((frame, t) => {
    if (!valid[t]) return;
    for (let i = 0; i < POSE_COUNT; i++) {
      const o = (t * POSE_COUNT + i) * 3;
      const [x, y, z, v] = frame.pose.norm.subarray(i * 4, i * 4 + 4);
      norm.set([x, y, z], o);
      world.set(frame.pose.world.subarray(i * 3, i * 3 + 3), o);
      const inside = x > -0.03 && x < 1.03 && y > -0.03 && y < 1.03;
      vis[t * POSE_COUNT + i] = inside ? v : v * 0.15;
    }
  });
  const repaired = fixSwaps(world, norm, vis, valid, fps);

  // A repeated video frame carries no information; treat it like a gap.
  const stride = POSE_COUNT * 3;
  const sigma = (0.008 + smoothing * 0.14) * fps;
  const filled = interpolate(median3(world, stride, valid), stride, valid);
  const visFilled = interpolate(vis, POSE_COUNT, valid);
  const norm2d = smoothPoints(interpolate(median3(norm, stride, valid), stride, valid), POSE_COUNT,
    { sigma: sigma * 0.8, fps, confidence: visFilled, fastSpeed: 0.4 });
  const smooth = smoothPoints(filled, POSE_COUNT, { sigma, fps, confidence: visFilled });

  // gaps longer than half a second relax instead of freezing mid-gesture
  // a repeated video frame shows whatever the frame before it showed
  const shown = [];
  frames.forEach((f, t) => shown.push(f.duplicate ? t > 0 && shown[t - 1] : !!f.pose));
  const seen = presence(shown, Math.round(fps * 0.6), Math.round(fps * 0.5));
  for (let t = 0; t < T; t++) for (let i = 0; i < POSE_COUNT; i++) visFilled[t * POSE_COUNT + i] *= seen[t];

  const root = rootTrajectory(smooth, norm2d, visFilled, width, height, fps);

  // actor space, hips at the origin
  const pose = new Float32Array(T * stride);
  for (let t = 0; t < T; t++) {
    const hip = (c) => (smooth[(t * POSE_COUNT + POSE.leftHip) * 3 + c] + smooth[(t * POSE_COUNT + POSE.rightHip) * 3 + c]) / 2;
    const h = [hip(0), hip(1), hip(2)];
    for (let i = 0; i < POSE_COUNT; i++) {
      const o = (t * POSE_COUNT + i) * 3;
      pose[o] = smooth[o] - h[0];
      pose[o + 1] = -(smooth[o + 1] - h[1]);
      pose[o + 2] = -(smooth[o + 2] - h[2]);
    }
  }
  const level = autoLevel ? levelRotation(pose, visFilled) : null;
  if (level) {
    rotateAll(pose, level);
    rotateAll(root, level);
  }

  const lengths = [];
  const kneeHidden = [];
  for (let t = 0; t < T; t++) {
    if (!valid[t]) continue;
    for (const [h, k, a] of [[23, 25, 27], [24, 26, 28]]) {
      if (Math.min(vis[t * POSE_COUNT + k], vis[t * POSE_COUNT + a]) < 0.5) continue;
      const d = (i, j) => Math.hypot(world[(t * POSE_COUNT + i) * 3] - world[(t * POSE_COUNT + j) * 3],
        world[(t * POSE_COUNT + i) * 3 + 1] - world[(t * POSE_COUNT + j) * 3 + 1],
        world[(t * POSE_COUNT + i) * 3 + 2] - world[(t * POSE_COUNT + j) * 3 + 2]);
      lengths.push(d(h, k) + d(k, a));
    }
    kneeHidden.push(Math.max(vis[t * POSE_COUNT + 25], vis[t * POSE_COUNT + 26]) < 0.45);
  }
  const upperBodyOnly = kneeHidden.filter(Boolean).length > kneeHidden.length * 0.6;

  const { hands, handWeight } = buildHands(frames, fps);
  const head = buildHead(frames, fps);
  const face = buildFace(frames, raw.blendNames, fps);
  if (level) {
    const q = new THREE.Quaternion();
    for (const track of [head, face]) {
      if (!track) continue;
      for (let t = 0; t < T; t++) q.fromArray(track.rotation, t * 4).premultiply(level).toArray(track.rotation, t * 4);
    }
  }
  const headConfidence = new Float32Array(T);
  const facial = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  for (let t = 0; t < T; t++) {
    let sum = 0;
    for (const i of facial) sum += visFilled[t * POSE_COUNT + i] ?? 0;
    headConfidence[t] = Math.max(Math.min(1, (sum / facial.length) * 1.5), head?.weight[t] ?? 0);
  }

  return {
    fps,
    count: T,
    times: Float32Array.from(frames, (f) => f.time),
    pose,
    vis: visFilled,
    root,
    air: upperBodyOnly ? new Float32Array(T) : airTime(pose, visFilled, root, fps),
    legLength: lengths.length ? percentile(lengths, 0.6) : 0.84,
    upperBodyOnly,
    hands,
    handWeight,
    head,
    headConfidence,
    face,
    stats: {
      frames: T,
      detected: frames.filter((f) => f.pose).length,
      repeated: frames.filter((f) => f.duplicate).length,
      swapsRepaired: repaired,
      levelledDegrees: level ? (2 * Math.acos(Math.min(1, Math.abs(level.w))) * 180) / Math.PI : 0,
    },
  };
}
