// Keeps limb chains out of the character's torso and pelvis.
//
// This is a small, deterministic collision/rotation pass over the same
// world-space deltas used by retargeting. It does not move vertices or scale bones: if a
// noisy landmark puts a wrist inside the chest, the arm is rotated to a nearby
// reachable position on the outside of the body instead.
import * as THREE from '../../vendor/three/core/three.module.js';
import { unit } from './anatomy.js';

const V = THREE.Vector3;
const Q = THREE.Quaternion;
const mid = (a, b) => a.clone().add(b).multiplyScalar(0.5);
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

function position(rig, solver, bone) {
  const node = rig.map[bone];
  return node === undefined ? null : solver.positionOf(node);
}

function capsule(bottom, top, side, forward, radiusBottom, radiusTop, margin) {
  const axis = top.clone().sub(bottom);
  const length = axis.length();
  if (length < 1e-6) return null;
  axis.normalize();
  return {
    bottom, top, axis, length, side, forward, radiusBottom, radiusTop, margin,
    at(point) {
      const t = clamp(point.clone().sub(bottom).dot(axis) / length, 0, 1);
      const center = bottom.clone().addScaledVector(axis, t * length);
      return { t, center, radius: radiusBottom + (radiusTop - radiusBottom) * t + margin };
    },
  };
}

/** A torso capsule for arms, and a smaller pelvis capsule for legs. */
function bodyCapsules(rig, solver) {
  const hips = position(rig, solver, 'hips');
  const leftHip = position(rig, solver, 'leftUpperLeg');
  const rightHip = position(rig, solver, 'rightUpperLeg');
  const leftShoulder = position(rig, solver, 'leftUpperArm');
  const rightShoulder = position(rig, solver, 'rightUpperArm');
  const bottom = hips ?? (leftHip && rightHip ? mid(leftHip, rightHip) : null);
  if (!bottom) return { torso: null, pelvis: null };
  const top = leftShoulder && rightShoulder
    ? mid(leftShoulder, rightShoulder)
    : position(rig, solver, 'upperChest') ?? position(rig, solver, 'chest')
      ?? position(rig, solver, 'neck') ?? bottom.clone().addScaledVector(rig.up, rig.legLength * 0.45);
  const axis = top.clone().sub(bottom);
  if (axis.lengthSq() < 1e-8) axis.copy(rig.up);
  axis.normalize();
  let side = leftShoulder && rightShoulder
    ? leftShoulder.clone().sub(rightShoulder)
    : leftHip && rightHip ? leftHip.clone().sub(rightHip) : rig.side.clone();
  side = unit(side, rig.side);
  let forward = new V().crossVectors(side, axis);
  if (forward.lengthSq() < 1e-8) forward.copy(rig.forward);
  forward = unit(forward, rig.forward);
  const shoulderWidth = leftShoulder && rightShoulder ? leftShoulder.distanceTo(rightShoulder) : rig.legLength * 0.42;
  const hipWidth = leftHip && rightHip ? leftHip.distanceTo(rightHip) : rig.legLength * 0.23;
  const scale = rig.legLength || 0.84;
  const margin = scale * 0.022;
  const torso = capsule(
    bottom, top, side, forward,
    Math.max(scale * 0.065, hipWidth * 0.62),
    Math.max(scale * 0.07, shoulderWidth * 0.42),
    margin,
  );
  // Only the pelvis is relevant to legs. Excluding the hip roots themselves
  // is important: the upper-leg joints naturally sit just inside the hip width.
  const pelvisBottom = bottom.clone().addScaledVector(axis, -scale * 0.06);
  const pelvisTop = bottom.clone().addScaledVector(axis, scale * 0.1);
  const pelvis = capsule(
    pelvisBottom, pelvisTop, side, forward,
    Math.max(scale * 0.055, hipWidth * 0.52),
    Math.max(scale * 0.06, hipWidth * 0.56),
    margin,
  );
  return { torso, pelvis };
}

/** Push a point out of a capsule; null means it is already outside. */
function pushOut(point, shape, sideSign) {
  if (!shape) return null;
  const { center, radius } = shape.at(point);
  const delta = point.clone().sub(center);
  const distance = delta.length();
  if (distance >= radius) return null;
  const direction = distance > 1e-5
    ? delta.multiplyScalar(1 / distance)
    : shape.side.clone().multiplyScalar(sideSign);
  if (direction.lengthSq() < 1e-8) direction.copy(shape.forward);
  direction.normalize();
  // Never escape through the opposite side of the body. A wrist that has
  // crossed the centre line must come back to its own side (optionally via
  // the front), not oscillate from one intersection to the next.
  if (direction.dot(shape.side) * sideSign < 0.25) {
    const escape = shape.side.clone().multiplyScalar(sideSign);
    if (direction.dot(shape.forward) > -0.25) escape.addScaledVector(shape.forward, 0.65);
    direction.copy(escape).normalize();
  }
  const escape = center.clone().addScaledVector(direction, radius + shape.margin * 0.35);
  return { escape, depth: radius - distance, radius };
}

/**
 * Find the deepest collision along a two-bone chain. Sampling the segments,
 * rather than just their endpoints, catches an upper arm crossing the chest
 * even when the wrist has already emerged on the other side.
 */
function chainPush(root, middle, end, shape, sideSign) {
  let best = null;
  for (const [a, b, includeStart, segment] of [[root, middle, false, 'upper'], [middle, end, true, 'lower']]) {
    if (a.distanceToSquared(b) < 1e-10) continue;
    const samples = includeStart ? [0.25, 0.5, 0.75, 1] : [0.35, 0.65, 1];
    for (const t of samples) {
      const point = a.clone().lerp(b, t);
      const hit = pushOut(point, shape, sideSign);
      if (hit && (!best || hit.depth > best.depth)) best = { ...hit, point, segment };
    }
  }
  return best;
}

function correctLimb(rig, solver, deltas, side, kind, shape) {
  const arm = kind === 'arm';
  if (!arm && rig.legs.some((leg) => leg.side === side && leg.detached)) return false;
  const upperBone = `${side}${arm ? 'UpperArm' : 'UpperLeg'}`;
  const lowerBone = `${side}${arm ? 'LowerArm' : 'LowerLeg'}`;
  const endBone = arm
    ? (rig.map[`${side}Middle1`] !== undefined ? `${side}Middle1` : `${side}Hand`)
    : `${side}Foot`;
  const upperNode = rig.map[upperBone];
  const lowerNode = rig.map[lowerBone];
  const endNode = rig.map[endBone] ?? lowerNode;
  if (upperNode === undefined || lowerNode === undefined || endNode === undefined || endNode === lowerNode) return false;
  const root = solver.positionOf(upperNode);
  const middle = solver.positionOf(lowerNode);
  const end = solver.positionOf(endNode);
  const sign = side === 'left' ? 1 : -1;
  const hit = chainPush(root, middle, end, shape, sign);
  if (!hit) return false;
  // Rotate the segment that actually crosses the body. Moving the upper
  // segment moves the whole chain; subsequent passes can correct the lower
  // segment. This avoids the oscillation caused by translating only the
  // wrist/ankle when the other end is already on the wrong side of the torso.
  const upper = hit.segment === 'upper';
  const current = (upper ? middle.clone().sub(root) : end.clone().sub(middle)).normalize();
  const preferred = shape.side.clone().multiplyScalar(sign);
  if (hit.escape.clone().sub(hit.point).dot(shape.forward) > 0) preferred.addScaledVector(shape.forward, 0.3);
  preferred.normalize();
  const amount = current.dot(preferred) < 0
    ? 1 // already crossing to the wrong side: do not take a tiny step back
    : clamp(0.35 + hit.depth / Math.max(hit.radius, 1e-6), 0.35, 1);
  const direction = current.clone().multiplyScalar(1 - amount).addScaledVector(preferred, amount);
  if (direction.lengthSq() < 1e-10) direction.copy(preferred);
  direction.normalize();
  if (upper) {
    const desired = direction.multiplyScalar(root.distanceTo(middle)).add(root);
    const turn = new Q().setFromUnitVectors(
      middle.clone().sub(root).normalize(), desired.clone().sub(root).normalize(),
    );
    deltas[upperBone] = turn.multiply(deltas[upperBone] ?? new Q());
  } else {
    const desired = direction.multiplyScalar(middle.distanceTo(end)).add(middle);
    const turn = new Q().setFromUnitVectors(
      end.clone().sub(middle).normalize(), desired.clone().sub(middle).normalize(),
    );
    deltas[lowerBone] = turn.multiply(deltas[lowerBone] ?? new Q());
  }
  return true;
}

/**
 * Resolve body intersections in place. The solver is left holding the final
 * forward-kinematics result, ready for the caller to read local quaternions.
 *
 * @returns {{deltas: object, corrected: number}} the corrected deltas and the
 * number of limb corrections made (useful for diagnostics and tests).
 */
export function avoidBodyCollisions(rig, solver, deltas, translations = null, {
  iterations = 3, arms = true, legs = true,
} = {}) {
  if (rig.headOnly || (!arms && !legs)) return { deltas, corrected: 0 };
  solver.apply(deltas, translations);
  let corrected = 0;
  for (let iteration = 0; iteration < iterations; iteration++) {
    let changed = 0;
    const { torso, pelvis } = bodyCapsules(rig, solver);
    for (const side of ['left', 'right']) {
      if (arms && torso && correctLimb(rig, solver, deltas, side, 'arm', torso)) {
        changed++;
        solver.apply(deltas, translations);
      }
      if (legs && pelvis && correctLimb(rig, solver, deltas, side, 'leg', pelvis)) {
        changed++;
        solver.apply(deltas, translations);
      }
    }
    corrected += changed;
    if (!changed) break;
  }
  solver.apply(deltas, translations);
  return { deltas, corrected };
}
