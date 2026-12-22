// Retargeting result -> THREE.AnimationClip for the given model.
import * as THREE from '../../vendor/three/core/three.module.js';

export function buildClip(model, result, faces = new Map(), name = 'capture') {
  const times = result.times;
  const { nodes } = model.skeleton;
  const tracks = [];
  for (const [i, values] of result.rotations) {
    tracks.push(new THREE.QuaternionKeyframeTrack(`${nodes[i].object.uuid}.quaternion`, times, values));
  }
  for (const [i, values] of result.positions) {
    tracks.push(new THREE.VectorKeyframeTrack(`${nodes[i].object.uuid}.position`, times, values));
  }
  for (const [mesh, values] of faces) {
    tracks.push(new THREE.NumberKeyframeTrack(`${mesh.uuid}.morphTargetInfluences`, times, values));
  }
  return new THREE.AnimationClip(name, -1, tracks);
}
