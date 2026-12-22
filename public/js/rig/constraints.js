// VRM 1.0 node constraints (VRMC_node_constraint): helper bones for sleeves and
// limb twist that follow the humanoid bones. Viewers that don't know VRM would
// leave them frozen, so they are baked into the animation as ordinary tracks.
// The maths follows pixiv/three-vrm (MIT), which implements the specification.

import * as THREE from '../../vendor/three/core/three.module.js';
import { applyRestPose } from './skeleton.js';

const AXES = {
  X: [1, 0, 0], Y: [0, 1, 0], Z: [0, 0, 1],
  PositiveX: [1, 0, 0], PositiveY: [0, 1, 0], PositiveZ: [0, 0, 1],
  NegativeX: [-1, 0, 0], NegativeY: [0, -1, 0], NegativeZ: [0, 0, -1],
};

/** Reads the constraints of a glTF JSON document: [{node, source, type, axis, weight}]. */
export function readConstraints(json) {
  const found = [];
  (json.nodes ?? []).forEach((node, index) => {
    const constraint = node.extensions?.VRMC_node_constraint?.constraint;
    for (const type of ['roll', 'aim', 'rotation']) {
      const c = constraint?.[type];
      if (!c) continue;
      const axis = type === 'roll' ? c.rollAxis ?? 'X' : type === 'aim' ? c.aimAxis ?? 'PositiveX' : null;
      found.push({ node: index, source: c.source, type, axis, weight: c.weight ?? 1 });
    }
  });
  return found;
}

/** Orders constraints so that each one runs after the ones it depends on. */
function sortByDependency(nodes, constraints) {
  const isUnder = (node, ancestor) => {
    for (let i = node; i >= 0; i = nodes[i].parent) if (i === ancestor) return true;
    return false;
  };
  const ordered = [];
  const seen = new Set();
  const visit = (c) => {
    if (seen.has(c)) return;
    seen.add(c);
    for (const other of constraints) {
      if (other !== c && (isUnder(c.source, other.node) || isUnder(nodes[c.node].parent, other.node))) visit(other);
    }
    ordered.push(c);
  };
  constraints.forEach(visit);
  return ordered;
}

function solver(nodes, { node, source, type, axis, weight }) {
  const target = nodes[node].object;
  const driver = nodes[source].object;
  const rest = nodes[node].quaternion;
  const sourceRest = nodes[source].quaternion;
  const direction = axis ? new THREE.Vector3(...AXES[axis]) : null;
  const q = new THREE.Quaternion();
  const delta = new THREE.Quaternion();
  const parent = new THREE.Quaternion();
  const from = new THREE.Vector3();
  const to = new THREE.Vector3();
  const here = new THREE.Vector3();
  const unused = new THREE.Vector3();
  const scale = new THREE.Vector3();

  if (type === 'rotation') {
    delta.copy(sourceRest).invert();
    return () => {
      q.copy(rest).multiply(delta).multiply(driver.quaternion);
      target.quaternion.copy(rest).slerp(q, weight);
    };
  }
  if (type === 'roll') {
    const restInverse = rest.clone().invert();
    const sourceToRest = sourceRest.clone().invert().multiply(rest);
    return () => {
      delta.copy(restInverse).multiply(driver.quaternion).multiply(sourceToRest);
      from.copy(direction).applyQuaternion(delta);
      q.setFromUnitVectors(from, direction).premultiply(rest).multiply(delta);
      target.quaternion.copy(rest).slerp(q, weight);
    };
  }
  return () => { // aim
    if (target.parent) target.parent.matrixWorld.decompose(unused, parent, scale);
    else parent.identity();
    from.copy(direction).applyQuaternion(rest).applyQuaternion(parent);
    to.setFromMatrixPosition(driver.matrixWorld).sub(here.setFromMatrixPosition(target.matrixWorld)).normalize();
    q.setFromUnitVectors(from, to).premultiply(delta.copy(parent).invert()).multiply(parent).multiply(rest);
    target.quaternion.copy(rest).slerp(q, weight);
  };
}

/**
 * Adds rotation tracks for every constrained node to a retargeting result.
 * @param model from setupModel(), with `constraints` [{node, source, ...}] by node index
 */
export function bakeConstraints(model, result) {
  if (!model.constraints?.length) return result;
  const { nodes } = model.skeleton;
  const ordered = sortByDependency(nodes, model.constraints);
  const solvers = ordered.map((c) => solver(nodes, c));
  const frames = result.times.length;
  const tracks = ordered.map(() => new Float32Array(frames * 4));
  applyRestPose(nodes);
  for (let t = 0; t < frames; t++) {
    for (const [i, values] of result.rotations) nodes[i].object.quaternion.fromArray(values, t * 4);
    for (const [i, values] of result.positions) nodes[i].object.position.fromArray(values, t * 3);
    model.root.updateMatrixWorld(true);
    ordered.forEach((c, k) => {
      solvers[k]();
      nodes[c.node].object.updateMatrixWorld(true);
      nodes[c.node].object.quaternion.toArray(tracks[k], t * 4);
    });
  }
  applyRestPose(nodes);
  model.root.updateMatrixWorld(true);
  ordered.forEach((c, k) => {
    const track = tracks[k];
    // keep neighbouring keys on the same hemisphere so interpolation is short
    for (let i = 4; i < track.length; i += 4) {
      const dot = track[i] * track[i - 4] + track[i + 1] * track[i - 3] + track[i + 2] * track[i - 2] + track[i + 3] * track[i - 1];
      if (dot < 0) for (let j = i; j < i + 4; j++) track[j] = -track[j];
    }
    result.rotations.set(c.node, track);
  });
  return result;
}
