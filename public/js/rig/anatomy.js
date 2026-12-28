// Anatomical and kinematic helpers shared by batch retargeting and live posing.
// Directions are world-space unit vectors unless a function says otherwise.
import * as THREE from '../../vendor/three/core/three.module.js';

const V = THREE.Vector3;
const Q = THREE.Quaternion;
const DEG = Math.PI / 180;

export const MAX_ELBOW_FLEXION = 155 * DEG;
export const MAX_KNEE_FLEXION = 150 * DEG;

export const unit = (v, fallback = new V(0, 1, 0)) =>
  v.lengthSq() > 1e-12 ? v.clone().normalize() : fallback.clone();

/**
 * Limit the angle between two segments of a two-bone chain. Straight is zero;
 * folding further than `maxAngle` is not anatomically possible. The lower
 * segment is moved towards the upper one, leaving the upper segment untouched.
 */
export function limitFlexion(upper, lower, maxAngle) {
  const u = unit(upper);
  const l = unit(lower, u);
  const angle = Math.acos(Math.max(-1, Math.min(1, u.dot(l))));
  if (angle <= maxAngle + 1e-6) return l;
  const turn = new Q().setFromUnitVectors(l, u);
  const fraction = (angle - maxAngle) / Math.max(angle, 1e-6);
  return l.applyQuaternion(new Q().slerp(turn, fraction)).normalize();
}

/**
 * Two-bone IK: rotations (world deltas) that move the end effector onto
 * `target` while keeping the chain's bend plane. The end effector distance is
 * clamped to the reachable range, so a bad landmark cannot stretch a limb.
 */
export function solveTwoBone(root, middle, end, target, fallbackAxis) {
  const a = root.distanceTo(middle);
  const b = middle.distanceTo(end);
  const d = Math.max(Math.abs(a - b) + 1e-5, Math.min((a + b) * 0.9995, root.distanceTo(target)));
  const cosine = (c) => Math.acos(Math.max(-1, Math.min(1, (a * a + b * b - c * c) / (2 * a * b))));
  const axis = new V().crossVectors(middle.clone().sub(root), end.clone().sub(middle));
  if (axis.lengthSq() < 1e-12) axis.copy(fallbackAxis);
  if (axis.lengthSq() < 1e-12) axis.crossVectors(end.clone().sub(root), new V(0, 1, 0));
  if (axis.lengthSq() < 1e-12) axis.set(1, 0, 0);
  axis.normalize();
  const bend = new Q().setFromAxisAngle(axis, cosine(root.distanceTo(end)) - cosine(d));
  const moved = end.clone().sub(middle).applyQuaternion(bend).add(middle);
  const from = moved.sub(root);
  const to = target.clone().sub(root);
  if (from.lengthSq() < 1e-12 || to.lengthSq() < 1e-12) return { upper: new Q(), lower: bend };
  const aim = new Q().setFromUnitVectors(from.normalize(), to.normalize());
  return { upper: aim, lower: aim.clone().multiply(bend) };
}

/** Shortest angular distance between two quaternions, in radians. */
export function quaternionAngle(a, b) {
  return 2 * Math.acos(Math.min(1, Math.abs(a.dot(b))));
}

/** Weighted quaternion average, with hemisphere alignment to avoid long spins. */
export function averageQuaternion(items) {
  if (!items.length) return new Q();
  const reference = items[0].q.lengthSq() > 1e-8 ? items[0].q : new Q();
  const out = new Q();
  let total = 0;
  for (const { q, weight = 1 } of items) {
    const sign = q.dot(reference) < 0 ? -1 : 1;
    const w = Math.max(0, weight);
    out.x += q.x * sign * w;
    out.y += q.y * sign * w;
    out.z += q.z * sign * w;
    out.w += q.w * sign * w;
    total += w;
  }
  if (total <= 1e-8 || out.lengthSq() < 1e-12) return reference.clone();
  out.normalize();
  return out;
}

/** Clamp a relative rotation without choosing the long way around. */
export function clampQuaternion(q, maxAngle) {
  if (q.lengthSq() < 1e-8) return new Q();
  const out = q.clone().normalize();
  if (out.w < 0) out.set(-out.x, -out.y, -out.z, -out.w);
  const angle = 2 * Math.acos(Math.min(1, Math.max(-1, out.w)));
  if (angle <= maxAngle) return out;
  return new Q().slerp(out, maxAngle / angle).normalize();
}

export function headRelative(chest, head) {
  if (chest.lengthSq() < 1e-8 || head.lengthSq() < 1e-8) return new Q();
  return chest.clone().invert().multiply(head).normalize();
}

export function setHeadRelative(deltas, relative, maxAngle = 70 * DEG) {
  const q = clampQuaternion(relative, maxAngle);
  deltas.head = deltas.chest.clone().multiply(q).normalize();
  deltas.neck = deltas.chest.clone().slerp(deltas.head, 0.45);
  return deltas;
}

/**
 * Smooth head motion relative to the chest. Both sides of a recorded clip are
 * used (offline look-ahead); isolated large flips are rejected before a short
 * Gaussian-weighted average. Low-confidence views relax towards the chest.
 */
export function stabilizeHeadTrack(deltas, { fps = 30, confidence = null } = {}) {
  const T = deltas.length;
  if (T < 2) return deltas;
  let relative = deltas.map((D) => headRelative(D.chest, D.head));
  // Repair short outlier runs before look-ahead smoothing. A run must start
  // and end near the same orientation; a genuine sustained turn never meets
  // that condition and is left alone. This also prevents a bad sample leaking
  // into its neighbours during the later Gaussian pass.
  const source = relative.map((q) => q.clone());
  const repaired = source.map((q) => q.clone());
  for (let start = 1; start < T - 1;) {
    const before = source[start - 1];
    if (quaternionAngle(source[start], before) <= 0.45) { start++; continue; }
    let end = start;
    while (end < T - 1 && quaternionAngle(source[end], before) > 0.45) end++;
    const runLength = end - start;
    if (end < T && runLength <= 3 && quaternionAngle(source[end], before) < 0.35) {
      const replacement = averageQuaternion([{ q: before }, { q: source[end] }]);
      for (let k = start; k < end; k++) repaired[k] = replacement.clone();
    }
    start = end > start ? end : start + 1;
  }
  relative = repaired;
  const sigma = Math.max(0.65, fps * 0.055);
  const radius = Math.max(1, Math.ceil(sigma * 2));
  const smoothed = new Array(T);
  for (let t = 0; t < T; t++) {
    const c = confidence ? Math.max(0, Math.min(1, confidence[t] ?? 0)) : 1;
    const neighbours = [];
    for (let k = Math.max(0, t - radius); k <= Math.min(T - 1, t + radius); k++) {
      if (k === t) continue;
      neighbours.push({ k, q: relative[k], weight: confidence ? (confidence[k] ?? 0) ** 2 + 0.03 : 1 });
    }
    let q = relative[t].clone();
    if (neighbours.length >= 2) {
      const nearby = neighbours.filter((n) => Math.abs(n.k - t) <= 2);
      const local = averageQuaternion(nearby.length ? nearby : neighbours);
      if (quaternionAngle(q, local) > 0.55) q = new Q().slerp(local, 0.8);
    }
    const items = [{ q, weight: 1.4 * (c * c + 0.03) }];
    for (const n of neighbours) {
      const distance = Math.abs(n.k - t);
      items.push({ q: n.q, weight: n.weight * Math.exp(-(distance * distance) / (2 * sigma * sigma)) });
    }
    let result = averageQuaternion(items);
    if (c < 0.35) result.slerp(new Q(), (0.35 - c) / 0.35 * 0.85);
    smoothed[t] = result.normalize();
  }
  // Keep neighbouring output keys on the same hemisphere.
  for (let t = 1; t < T; t++) {
    if (smoothed[t].dot(smoothed[t - 1]) < 0) {
      const q = smoothed[t];
      smoothed[t].set(-q.x, -q.y, -q.z, -q.w);
    }
  }
  for (let t = 0; t < T; t++) setHeadRelative(deltas[t], smoothed[t]);
  return deltas;
}

/** Incremental version used by the live camera, which cannot look ahead. */
export class HeadStabilizer {
  constructor(fps = 30) {
    this.fps = fps;
    this.history = [];
  }

  reset() {
    this.history = [];
  }

  update(relative, confidence = 1) {
    const c = Math.max(0, Math.min(1, Number.isFinite(confidence) ? confidence : 1));
    this.history.push(relative.clone());
    if (this.history.length > 7) this.history.shift();
    const items = this.history.map((q, i) => ({
      q,
      weight: (i === this.history.length - 1 ? 1.4 : 1) * (0.15 + c * c),
    }));
    let q = relative.clone();
    if (this.history.length >= 3) {
      const local = averageQuaternion(items.slice(-3, -1));
      if (quaternionAngle(q, local) > 0.55) {
        const before = this.history[this.history.length - 3];
        const previous = this.history[this.history.length - 2];
        if (quaternionAngle(before, previous) < 0.35
          && quaternionAngle(q, before) > 0.45 && quaternionAngle(q, previous) > 0.45) q = before.clone();
        else q = new Q().slerp(local, 0.8);
      }
    }
    items[items.length - 1].q = q;
    let result = averageQuaternion(items);
    if (c < 0.35) result.slerp(new Q(), (0.35 - c) / 0.35 * 0.85);
    result.normalize();
    this.history[this.history.length - 1] = result.clone();
    return result;
  }
}
