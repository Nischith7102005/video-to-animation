// Snapshot of a model's node hierarchy in its rest pose, independent of the
// live scene graph. Retargeting works purely on this data.

import * as THREE from '../../vendor/three/core/three.module.js';

export function describeSkeleton(root) {
  root.updateMatrixWorld(true);
  const nodes = [];
  const indexOf = new Map();
  root.traverse((object) => {
    const parent = object === root ? -1 : indexOf.get(object.parent) ?? -1;
    indexOf.set(object, nodes.length);
    nodes.push({
      object,
      name: object.name,
      parent,
      isBone: !!object.isBone,
      isMesh: !!object.isMesh,
      isJoint: false,
      weight: 0,
      position: object.position.clone(),
      quaternion: object.quaternion.clone(),
      scale: object.scale.clone(),
    });
  });

  // Skin joints, their total skin weight and their bind matrices.
  const meshes = [];
  root.traverse((o) => { if (o.isSkinnedMesh && o.skeleton) meshes.push(o); });
  meshes.sort((a, b) => b.geometry.attributes.position.count - a.geometry.attributes.position.count);
  const binds = new Map(); // node -> world matrix at bind time, in today's space
  computeWorld(nodes);
  for (const mesh of meshes) {
    const { bones, boneInverses } = mesh.skeleton;
    const { skinIndex, skinWeight } = mesh.geometry.attributes;
    const totals = new Float64Array(bones.length);
    if (skinIndex && skinWeight) {
      for (let v = 0; v < skinIndex.count; v++) {
        for (let k = 0; k < 4; k++) totals[skinIndex.getComponent(v, k)] += skinWeight.getComponent(v, k);
      }
    }
    const space = bindSpace(nodes, indexOf, mesh);
    bones.forEach((bone, i) => {
      const n = indexOf.get(bone);
      if (n === undefined) return;
      nodes[n].isJoint = true;
      nodes[n].weight += totals[i] || 0;
      if (!binds.has(n)) binds.set(n, space.clone().multiply(boneInverses[i].clone().invert()));
    });
  }

  if (binds.size && bindPoseIsConsistent(nodes, binds)) applyBindPose(nodes, binds);
  return { nodes, indexOf, root };
}

const local = new THREE.Matrix4();

export function computeWorld(nodes) {
  for (const node of nodes) {
    local.compose(node.position, node.quaternion, node.scale);
    node.world = node.world ?? new THREE.Matrix4();
    if (node.parent < 0) node.world.copy(local);
    else node.world.multiplyMatrices(nodes[node.parent].world, local);
    node.worldPosition = node.worldPosition ?? new THREE.Vector3();
    node.worldPosition.setFromMatrixPosition(node.world);
  }
}

/**
 * Bind matrices are expressed in the space the mesh was bound in. If the model
 * was transformed since, they must be moved along: pick whichever of "as is" or
 * "moved with the mesh" agrees better with where the joints are now.
 */
function bindSpace(nodes, indexOf, mesh) {
  const identity = new THREE.Matrix4();
  const moved = new THREE.Matrix4().copy(mesh.matrixWorld)
    .multiply(new THREE.Matrix4().copy(mesh.bindMatrix).invert());
  const { bones, boneInverses } = mesh.skeleton;
  const error = (space) => {
    let sum = 0;
    const p = new THREE.Vector3();
    bones.forEach((bone, i) => {
      const n = indexOf.get(bone);
      if (n === undefined) return;
      p.setFromMatrixPosition(space.clone().multiply(boneInverses[i].clone().invert()));
      sum += p.distanceTo(nodes[n].worldPosition);
    });
    return sum;
  };
  return error(moved) < error(identity) * 0.999 ? moved : identity;
}

function jointAncestor(nodes, i) {
  for (let p = nodes[i].parent; p >= 0; p = nodes[p].parent) if (nodes[p].isJoint) return p;
  return -1;
}

/**
 * Bind matrices are only usable if they live in the same space as the node
 * hierarchy (some exporters bake unit or axis conversions elsewhere).
 */
function bindPoseIsConsistent(nodes, binds) {
  let total = 0;
  let bad = 0;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  for (const [i, m] of binds) {
    const p = jointAncestor(nodes, i);
    if (p < 0 || !binds.has(p)) continue;
    const nodeLength = nodes[i].worldPosition.distanceTo(nodes[p].worldPosition);
    const bindLength = a.setFromMatrixPosition(m).distanceTo(b.setFromMatrixPosition(binds.get(p)));
    if (nodeLength < 1e-6 && bindLength < 1e-6) continue;
    total++;
    const ratio = bindLength / Math.max(nodeLength, 1e-9);
    if (!(ratio > 0.8 && ratio < 1.25)) bad++;
  }
  return total === 0 || bad / total < 0.2;
}

function applyBindPose(nodes, binds) {
  const parentInverse = new THREE.Matrix4();
  const world = new THREE.Matrix4();
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const bind = binds.get(i);
    const parentWorld = node.parent < 0 ? new THREE.Matrix4() : nodes[node.parent].world;
    if (bind) {
      local.copy(parentInverse.copy(parentWorld).invert()).multiply(bind);
      local.decompose(node.position, node.quaternion, node.scale);
    } else {
      local.compose(node.position, node.quaternion, node.scale);
    }
    node.world.copy(world.multiplyMatrices(parentWorld, local));
    node.worldPosition.setFromMatrixPosition(node.world);
  }
}

/** Puts the live objects into the rest pose described by `nodes`. */
export function applyRestPose(nodes) {
  for (const node of nodes) {
    node.object.position.copy(node.position);
    node.object.quaternion.copy(node.quaternion);
    node.object.scale.copy(node.scale);
  }
}
