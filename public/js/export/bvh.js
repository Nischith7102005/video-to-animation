// Biovision Hierarchy (BVH) export of the retargeted motion: a clean humanoid
// skeleton with the model's proportions, Y-up, facing +Z, in centimetres.
import * as THREE from '../../vendor/three/core/three.module.js';
import { ALL_BONES, PARENT, bvhName } from '../rig/bones.js';

const DEG = 180 / Math.PI;

export function exportBvh(model, result, fps) {
  const { rig } = model;
  const { nodes, map, side, up, forward } = rig;
  const scale = 90 / Math.max(rig.legLength, 1e-6); // average leg = 90 cm
  const world = (bone) => nodes[map[bone]].worldPosition;
  const convert = (v) => [v.dot(side) * scale, v.dot(up) * scale, v.dot(forward) * scale];
  const floor = Math.min(...rig.legs.flatMap((l) => [l.foot, l.toes])
    .filter((n) => n !== undefined).map((n) => nodes[n].worldPosition.dot(up)));

  const bones = ALL_BONES.filter((b) => map[b] !== undefined && result.worldDeltas.has(b));
  const present = new Set(bones);
  const parentOf = (bone) => {
    let p = PARENT[bone];
    while (p && !present.has(p)) p = PARENT[p];
    return p ?? null;
  };
  const children = new Map(bones.map((b) => [b, []]));
  for (const bone of bones) {
    const parent = parentOf(bone);
    if (parent) children.get(parent).push(bone);
  }

  const basis = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(side, up, forward));
  const inverseBasis = basis.clone().invert();

  const endOffset = (bone) => {
    const L = rig.legLength;
    const here = world(bone);
    const parent = parentOf(bone);
    let dir;
    let length = 0.04 * L;
    if (bone === 'head') { dir = up.clone(); length = 0.2 * L; }
    else if (/Toes$|Foot$/.test(bone)) { dir = forward.clone(); length = 0.1 * L; }
    else {
      dir = parent ? here.clone().sub(world(parent)).normalize() : up.clone();
      if (/Hand$/.test(bone)) length = 0.18 * L;
    }
    return convert(dir.multiplyScalar(length));
  };

  const order = [];
  const lines = ['HIERARCHY'];
  const number = (v) => (Math.abs(v) < 5e-5 ? '0' : v.toFixed(4));
  const write = (bone, depth) => {
    const pad = '\t'.repeat(depth);
    const parent = parentOf(bone);
    order.push(bone);
    lines.push(`${pad}${parent ? 'JOINT' : 'ROOT'} ${bvhName(bone)}`, `${pad}{`);
    const offset = parent ? convert(world(bone).clone().sub(world(parent))) : [0, 0, 0];
    lines.push(`${pad}\tOFFSET ${offset.map(number).join(' ')}`);
    lines.push(`${pad}\tCHANNELS ${parent ? '3' : '6 Xposition Yposition Zposition'} Zrotation Xrotation Yrotation`);
    const kids = children.get(bone);
    if (kids.length) for (const kid of kids) write(kid, depth + 1);
    else lines.push(`${pad}\tEnd Site`, `${pad}\t{`, `${pad}\t\tOFFSET ${endOffset(bone).map(number).join(' ')}`, `${pad}\t}`);
    lines.push(`${pad}}`);
  };
  write('hips', 0);

  const T = result.times.length;
  lines.push('MOTION', `Frames: ${T}`, `Frame Time: ${(1 / fps).toFixed(7)}`);
  const q = new THREE.Quaternion();
  const parentQ = new THREE.Quaternion();
  const euler = new THREE.Euler();
  const hips = new THREE.Vector3();
  for (let t = 0; t < T; t++) {
    const row = [];
    for (const bone of order) {
      const parent = parentOf(bone);
      q.fromArray(result.worldDeltas.get(bone), t * 4);
      if (parent) q.premultiply(parentQ.fromArray(result.worldDeltas.get(parent), t * 4).invert());
      else {
        const [x, y, z] = convert(hips.fromArray(result.hipsWorld, t * 3));
        row.push(number(x), number(y - floor * scale), number(z));
      }
      q.premultiply(inverseBasis).multiply(basis);
      euler.setFromQuaternion(q, 'ZXY');
      row.push(number(euler.z * DEG), number(euler.x * DEG), number(euler.y * DEG));
    }
    lines.push(row.join(' '));
  }
  return lines.join('\n') + '\n';
}
