// A procedurally built, rigged mannequin (with fingers) so the app can be tried
// without any model file. Bone names follow the Mixamo convention.

import * as THREE from '../../vendor/three/core/three.module.js';

const L = (x, y, z) => new THREE.Vector3(x, y, z);

/** Rest joint positions in metres, T-pose, facing +Z, character's left is +X. */
function joints() {
  const j = {
    Hips: L(0, 0.96, 0), Spine: L(0, 1.06, -0.005), Spine1: L(0, 1.18, -0.008), Spine2: L(0, 1.30, -0.008),
    Neck: L(0, 1.48, -0.005), Head: L(0, 1.56, 0.0), HeadTop_End: L(0, 1.76, 0),
    LeftShoulder: L(0.035, 1.43, -0.01), LeftArm: L(0.175, 1.435, -0.012), LeftForeArm: L(0.45, 1.435, -0.015),
    LeftHand: L(0.705, 1.435, -0.008),
    LeftHandThumb1: L(0.728, 1.425, 0.018), LeftHandThumb2: L(0.757, 1.416, 0.045), LeftHandThumb3: L(0.783, 1.41, 0.062), LeftHandThumb4: L(0.806, 1.405, 0.077),
    LeftHandIndex1: L(0.795, 1.435, 0.022), LeftHandIndex2: L(0.833, 1.435, 0.024), LeftHandIndex3: L(0.859, 1.435, 0.025), LeftHandIndex4: L(0.882, 1.435, 0.026),
    LeftHandMiddle1: L(0.8, 1.437, 0.0), LeftHandMiddle2: L(0.842, 1.437, 0.0), LeftHandMiddle3: L(0.871, 1.437, 0.0), LeftHandMiddle4: L(0.895, 1.437, 0.0),
    LeftHandRing1: L(0.794, 1.435, -0.021), LeftHandRing2: L(0.832, 1.435, -0.023), LeftHandRing3: L(0.859, 1.435, -0.024), LeftHandRing4: L(0.882, 1.435, -0.025),
    LeftHandPinky1: L(0.783, 1.433, -0.039), LeftHandPinky2: L(0.813, 1.433, -0.043), LeftHandPinky3: L(0.833, 1.433, -0.045), LeftHandPinky4: L(0.853, 1.433, -0.047),
    LeftUpLeg: L(0.095, 0.92, 0), LeftLeg: L(0.1, 0.51, 0.006), LeftFoot: L(0.105, 0.085, -0.012),
    LeftToeBase: L(0.11, 0.025, 0.11), LeftToe_End: L(0.11, 0.025, 0.18),
  };
  for (const [name, p] of Object.entries(j)) {
    if (name.startsWith('Left')) j['Right' + name.slice(4)] = L(-p.x, p.y, p.z);
  }
  return j;
}

export const HIERARCHY = (() => {
  const parent = { Hips: null, Spine: 'Hips', Spine1: 'Spine', Spine2: 'Spine1', Neck: 'Spine2', Head: 'Neck', HeadTop_End: 'Head' };
  for (const s of ['Left', 'Right']) {
    Object.assign(parent, {
      [`${s}Shoulder`]: 'Spine2', [`${s}Arm`]: `${s}Shoulder`, [`${s}ForeArm`]: `${s}Arm`, [`${s}Hand`]: `${s}ForeArm`,
      [`${s}UpLeg`]: 'Hips', [`${s}Leg`]: `${s}UpLeg`, [`${s}Foot`]: `${s}Leg`, [`${s}ToeBase`]: `${s}Foot`, [`${s}Toe_End`]: `${s}ToeBase`,
    });
    for (const f of ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky']) {
      for (let k = 1; k <= 4; k++) parent[`${s}Hand${f}${k}`] = k === 1 ? `${s}Hand` : `${s}Hand${f}${k - 1}`;
    }
  }
  return parent;
})();

const BODY = new THREE.Color(0xe7ddd0);
const JOINT = new THREE.Color(0x5b6cf0);
const DARK = new THREE.Color(0x2b2f3a);

/**
 * @param options.armAngle  arms lowered below horizontal (degrees), e.g. 40 for an A-pose
 * @param options.units     multiply all bone positions (100 = centimetres)
 * @param options.fingers   include finger bones
 */
export function createMannequin({ armAngle = 0, units = 1, fingers = true } = {}) {
  const P = joints();
  if (!fingers) for (const name of Object.keys(P)) if (/Hand\w+\d$/.test(name)) delete P[name];
  if (armAngle) {
    for (const [s, sign] of [['Left', 1], ['Right', -1]]) {
      const pivot = P[`${s}Arm`].clone();
      const rotation = new THREE.Quaternion().setFromAxisAngle(L(0, 0, 1), -sign * armAngle * Math.PI / 180);
      for (const [name, p] of Object.entries(P)) {
        if (name.startsWith(s) && /ForeArm|Hand/.test(name)) p.sub(pivot).applyQuaternion(rotation).add(pivot);
      }
    }
  }
  for (const p of Object.values(P)) p.multiplyScalar(units);

  const names = Object.keys(P).sort((a, b) => depth(a) - depth(b));
  const bones = {};
  for (const name of names) {
    const bone = new THREE.Bone();
    bone.name = name;
    const parent = HIERARCHY[name];
    bone.position.copy(P[name]);
    if (parent) { bone.position.sub(P[parent]); bones[parent].add(bone); }
    bones[name] = bone;
  }

  const parts = [];
  const u = units;
  const boneIndex = new Map(names.map((n, i) => [n, i]));
  const add = (geometry, bone, color) => parts.push({ geometry, bone: boneIndex.get(bone), color });

  const sphere = (at, r, bone, color = JOINT) => {
    const g = new THREE.SphereGeometry(r * u, 16, 12);
    g.translate(at.x, at.y, at.z);
    add(g, bone, color);
  };
  const ellipsoid = (at, rx, ry, rz, bone, color = BODY) => {
    const g = new THREE.SphereGeometry(1, 24, 16);
    g.scale(rx * u, ry * u, rz * u);
    g.translate(at.x, at.y, at.z);
    add(g, bone, color);
  };
  const limb = (a, b, r1, r2, bone, color = BODY, segments = 14) => {
    const dir = P[b] ? P[b].clone().sub(P[a]) : L(0, 0, 0);
    const length = dir.length();
    if (length < 1e-6) return;
    const g = new THREE.CylinderGeometry(r2 * u, r1 * u, length, segments, 1, false);
    g.translate(0, length / 2, 0);
    g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(L(0, 1, 0), dir.normalize()));
    g.translate(P[a].x, P[a].y, P[a].z);
    add(g, bone, color);
  };
  const off = (name, x, y, z) => P[name].clone().add(L(x * u, y * u, z * u));

  ellipsoid(off('Hips', 0, -0.01, 0), 0.15, 0.11, 0.108, 'Hips');
  ellipsoid(off('Spine', 0, 0.05, 0), 0.112, 0.13, 0.082, 'Spine');
  ellipsoid(off('Spine1', 0, 0.055, 0.004), 0.132, 0.14, 0.096, 'Spine1');
  ellipsoid(off('Spine2', 0, 0.045, 0.006), 0.162, 0.135, 0.108, 'Spine2');
  limb('Neck', 'Head', 0.048, 0.045, 'Neck');
  sphere(P.Neck, 0.05, 'Neck');
  ellipsoid(off('Head', 0, 0.09, 0.012), 0.082, 0.11, 0.097, 'Head');
  const nose = new THREE.ConeGeometry(0.016 * u, 0.045 * u, 10);
  nose.rotateX(Math.PI / 2);
  const np = off('Head', 0, 0.07, 0.115);
  nose.translate(np.x, np.y, np.z);
  add(nose, 'Head', JOINT);
  for (const x of [0.03, -0.03]) sphere(off('Head', x, 0.1, 0.1), 0.012, 'Head', DARK);

  for (const s of ['Left', 'Right']) {
    const sign = s === 'Left' ? 1 : -1;
    limb(`${s}Shoulder`, `${s}Arm`, 0.035, 0.045, `${s}Shoulder`);
    sphere(P[`${s}Arm`], 0.055, `${s}Arm`);
    limb(`${s}Arm`, `${s}ForeArm`, 0.047, 0.035, `${s}Arm`);
    sphere(P[`${s}ForeArm`], 0.037, `${s}ForeArm`);
    limb(`${s}ForeArm`, `${s}Hand`, 0.037, 0.024, `${s}ForeArm`);
    sphere(P[`${s}Hand`], 0.027, `${s}Hand`);
    const palmEnd = P[`${s}HandMiddle1`] ?? off(`${s}Hand`, 0.09 * sign, 0, 0);
    const palm = new THREE.BoxGeometry(P[`${s}Hand`].distanceTo(palmEnd) * 0.95, 0.024 * u, 0.072 * u);
    const dir = palmEnd.clone().sub(P[`${s}Hand`]).normalize();
    palm.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(L(sign, 0, 0), dir));
    const c = P[`${s}Hand`].clone().lerp(palmEnd, 0.52);
    palm.translate(c.x, c.y, c.z);
    add(palm, `${s}Hand`, BODY);
    for (const f of ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky']) {
      for (let k = 1; k <= 3; k++) {
        const a = `${s}Hand${f}${k}`;
        if (!P[a]) continue;
        const r = (f === 'Thumb' ? 0.013 : 0.0098) * (1 - (k - 1) * 0.1);
        limb(a, `${s}Hand${f}${k + 1}`, r, r * 0.85, a, BODY, 8);
        sphere(P[a], r * 1.05, a, k === 1 ? BODY : JOINT);
      }
    }

    sphere(P[`${s}UpLeg`], 0.068, `${s}UpLeg`);
    limb(`${s}UpLeg`, `${s}Leg`, 0.075, 0.048, `${s}UpLeg`);
    sphere(P[`${s}Leg`], 0.05, `${s}Leg`);
    limb(`${s}Leg`, `${s}Foot`, 0.05, 0.03, `${s}Leg`);
    sphere(P[`${s}Foot`], 0.036, `${s}Foot`);
    const foot = new THREE.BoxGeometry(0.085 * u, 0.055 * u, 0.16 * u);
    const fc = off(`${s}Foot`, 0.002 * sign, -0.052, 0.04);
    foot.translate(fc.x, fc.y, fc.z);
    add(foot, `${s}Foot`, DARK);
    const toe = new THREE.BoxGeometry(0.085 * u, 0.04 * u, 0.075 * u);
    const tc = off(`${s}ToeBase`, 0, -0.004, 0.035);
    toe.translate(tc.x, tc.y, tc.z);
    add(toe, `${s}ToeBase`, DARK);
  }

  const geometry = mergeSkinned(parts);
  const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.05, name: 'mannequin' });
  const mesh = new THREE.SkinnedMesh(geometry, material);
  mesh.name = 'MannequinMesh';
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.frustumCulled = false;

  const group = new THREE.Group();
  group.name = 'Mannequin';
  group.add(bones.Hips);
  group.add(mesh);
  group.updateMatrixWorld(true);
  mesh.bind(new THREE.Skeleton(names.map((n) => bones[n])), mesh.matrixWorld);
  return { group, bones, mesh };
}

function depth(name) {
  let d = 0;
  for (let p = HIERARCHY[name]; p; p = HIERARCHY[p]) d++;
  return d;
}

/** Merge parts into one geometry, each rigidly skinned to its bone. */
function mergeSkinned(parts) {
  const positions = [];
  const normals = [];
  const colors = [];
  const skinIndices = [];
  const skinWeights = [];
  const indices = [];
  let offset = 0;
  for (const { geometry, bone, color } of parts) {
    const pos = geometry.attributes.position;
    const nor = geometry.attributes.normal;
    for (let i = 0; i < pos.count; i++) {
      positions.push(pos.getX(i), pos.getY(i), pos.getZ(i));
      normals.push(nor.getX(i), nor.getY(i), nor.getZ(i));
      colors.push(color.r, color.g, color.b);
      skinIndices.push(bone, 0, 0, 0);
      skinWeights.push(1, 0, 0, 0);
    }
    const idx = geometry.index;
    if (idx) for (let i = 0; i < idx.count; i++) indices.push(idx.getX(i) + offset);
    else for (let i = 0; i < pos.count; i++) indices.push(i + offset);
    offset += pos.count;
    geometry.dispose();
  }
  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  merged.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  merged.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIndices, 4));
  merged.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skinWeights, 4));
  merged.setIndex(indices);
  return merged;
}
