// Synthesises "captured" actor motion from a posed mannequin, so retargeting can
// be checked against ground truth without a camera or ML model.
import * as THREE from '../public/vendor/three/core/three.module.js';
import { createMannequin } from '../public/js/model/mannequin.js';
import { describeSkeleton } from '../public/js/rig/skeleton.js';
import { mapSkeleton } from '../public/js/rig/mapping.js';
import { prepareRig } from '../public/js/rig/retarget.js';
import { POSE_COUNT } from '../public/js/tracking/landmarks.js';

const V = THREE.Vector3;
const DEG = Math.PI / 180;

export function rigFor(options = {}, { group: transform } = {}) {
  const m = createMannequin(options);
  if (transform) {
    const wrapper = new THREE.Group();
    wrapper.add(m.group);
    transform(m.group);
    wrapper.updateMatrixWorld(true);
  }
  const root = m.group.parent ?? m.group;
  const skeleton = describeSkeleton(root);
  const mapping = mapSkeleton(skeleton.nodes);
  return { ...m, root, skeleton, mapping, rig: prepareRig(skeleton.nodes, mapping.map) };
}

/** Rotate a bone by world-space axis-angle (degrees), on top of its current pose. */
export function rotateWorld(bone, axis, degrees) {
  bone.updateWorldMatrix(true, false);
  const world = bone.getWorldQuaternion(new THREE.Quaternion());
  const parent = bone.parent.getWorldQuaternion(new THREE.Quaternion());
  const delta = new THREE.Quaternion().setFromAxisAngle(axis.clone().normalize(), degrees * DEG);
  bone.quaternion.copy(parent.invert().multiply(delta).multiply(world));
  bone.updateMatrixWorld(true);
}

export function landmarks(bones) {
  const w = (name) => bones[name].getWorldPosition(new V());
  const head = (x, y, z) => bones.Head.localToWorld(new V(x, y, z));
  const lm = [];
  lm[0] = head(0, 0.065, 0.12);
  for (const i of [1, 2, 3]) lm[i] = head(0.03, 0.095, 0.09);
  for (const i of [4, 5, 6]) lm[i] = head(-0.03, 0.095, 0.09);
  lm[7] = head(0.078, 0.08, 0.0);
  lm[8] = head(-0.078, 0.08, 0.0);
  lm[9] = head(0.025, 0.025, 0.102);
  lm[10] = head(-0.025, 0.025, 0.102);
  for (const [s, o] of [['Left', 0], ['Right', 1]]) {
    lm[11 + o] = w(`${s}Arm`);
    lm[13 + o] = w(`${s}ForeArm`);
    lm[15 + o] = w(`${s}Hand`);
    lm[17 + o] = w(`${s}HandPinky1`);
    lm[19 + o] = w(`${s}HandIndex1`);
    lm[21 + o] = w(`${s}HandThumb2`);
    lm[23 + o] = w(`${s}UpLeg`);
    lm[25 + o] = w(`${s}Leg`);
    lm[27 + o] = w(`${s}Foot`);
    lm[29 + o] = bones[`${s}Foot`].localToWorld(new V(0, -0.06, -0.04));
    lm[31 + o] = bones[`${s}ToeBase`].localToWorld(new V(0, 0, 0.04));
  }
  return lm;
}

/** Build an ActorMotion from a list of landmark sets (mannequin units = metres). */
export function motionFrom(frames, { fps = 30, root = null } = {}) {
  const T = frames.length;
  const motion = {
    fps,
    count: T,
    times: Float32Array.from({ length: T }, (_, i) => i / fps),
    pose: new Float32Array(T * POSE_COUNT * 3),
    vis: new Float32Array(T * POSE_COUNT).fill(1),
    root: new Float32Array(T * 3),
    air: new Float32Array(T),
    legLength: 0.838,
    upperBodyOnly: false,
  };
  frames.forEach((lm, t) => {
    const hips = lm[23].clone().add(lm[24]).multiplyScalar(0.5);
    lm.forEach((p, i) => {
      const q = p.clone().sub(hips);
      motion.pose.set([q.x, q.y, q.z], (t * POSE_COUNT + i) * 3);
    });
    motion.root.set((root?.[t] ?? hips).toArray(), t * 3);
  });
  return motion;
}

/** Apply retargeting output (frame t) to the live objects of a model. */
export function applyFrame(skeleton, result, t) {
  for (const [i, track] of result.rotations) skeleton.nodes[i].object.quaternion.fromArray(track, t * 4);
  for (const [i, track] of result.positions) skeleton.nodes[i].object.position.fromArray(track, t * 3);
  skeleton.root.updateMatrixWorld(true);
}
