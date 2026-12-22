// Gives a static humanoid mesh (T- or A-pose) a skeleton and skin weights.
// It is a heuristic: proportions are read from horizontal cross-sections and
// weights from distance to bones, smoothed over the surface.

import * as THREE from '../../vendor/three/core/three.module.js';
import { arkitName } from './expressions.js';

const V = THREE.Vector3;

/** A plain float copy: quantized (integer) vertex data can't hold world positions. */
function toFloat(attribute) {
  const { count, itemSize } = attribute;
  const out = new THREE.BufferAttribute(new Float32Array(count * itemSize), itemSize);
  for (let i = 0; i < count; i++) {
    for (let c = 0; c < itemSize; c++) out.setComponent(i, c, attribute.getComponent(i, c));
  }
  return out;
}

/** applyMatrix4 that takes the morph targets (e.g. facial expressions) along. */
function transform(geometry, matrix) {
  geometry.applyMatrix4(matrix);
  const linear = new THREE.Matrix3().setFromMatrix4(matrix);
  for (const target of geometry.morphAttributes.position ?? []) {
    if (geometry.morphTargetsRelative) target.applyMatrix3(linear);
    else target.applyMatrix4(matrix);
  }
}

/** All triangle meshes under root, baked into world space. */
export function collectMeshes(root) {
  root.updateMatrixWorld(true);
  const meshes = [];
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry.attributes.position) return;
    const geometry = o.geometry.clone();
    for (const name of ['position', 'normal', 'tangent']) {
      if (geometry.attributes[name]) geometry.setAttribute(name, toFloat(geometry.attributes[name]));
    }
    // lighting uses the base normals; only the shape changes are kept
    const targets = geometry.morphAttributes.position;
    geometry.morphAttributes = targets ? { position: targets.map(toFloat) } : {};
    transform(geometry, o.matrixWorld);
    if (!geometry.attributes.normal) geometry.computeVertexNormals();
    meshes.push({ geometry, material: o.material, name: o.name || `mesh${meshes.length}`, source: o });
  });
  return meshes;
}

/** Evenly spread points over the surface (so low-poly models work too). */
export function samplePoints(meshes, count = 40000) {
  const triangles = [];
  let area = 0;
  const a = new V(), b = new V(), c = new V(), ab = new V(), ac = new V();
  for (const { geometry } of meshes) {
    const position = geometry.attributes.position;
    const index = geometry.index;
    const n = index ? index.count : position.count;
    for (let i = 0; i + 2 < n; i += 3) {
      a.fromBufferAttribute(position, index ? index.getX(i) : i);
      b.fromBufferAttribute(position, index ? index.getX(i + 1) : i + 1);
      c.fromBufferAttribute(position, index ? index.getX(i + 2) : i + 2);
      const size = ab.subVectors(b, a).cross(ac.subVectors(c, a)).length() / 2;
      if (size > 0) { triangles.push([a.clone(), b.clone(), c.clone(), size]); area += size; }
    }
  }
  const points = [];
  let seed = 1;
  const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
  let carry = 0;
  for (const [p, q, r, size] of triangles) {
    carry += (size / area) * count;
    for (; carry >= 1; carry--) {
      let u = random();
      let v = random();
      if (u + v > 1) { u = 1 - u; v = 1 - v; }
      points.push(new V(p.x + (q.x - p.x) * u + (r.x - p.x) * v, p.y + (q.y - p.y) * u + (r.y - p.y) * v,
        p.z + (q.z - p.z) * u + (r.z - p.z) * v));
    }
  }
  return points;
}

/** Guess the rotation that makes the model Y-up and facing +Z. */
export function guessOrientation(points) {
  const q = new THREE.Quaternion();
  const size = new THREE.Box3().setFromPoints(points).getSize(new V());
  // A standing T/A-pose is thinnest front-to-back.
  if (size.y < size.x * 0.6 && size.y < size.z * 0.6) q.setFromAxisAngle(new V(1, 0, 0), -Math.PI / 2);
  else if (size.x < size.z * 0.6 && size.x < size.y * 0.6) q.setFromAxisAngle(new V(0, 1, 0), Math.PI / 2);
  const turned = points.map((p) => p.clone().applyQuaternion(q));
  const box = new THREE.Box3().setFromPoints(turned);
  const height = box.max.y - box.min.y;
  const meanZ = (lo, hi) => {
    let sum = 0, n = 0;
    for (const p of turned) {
      const h = (p.y - box.min.y) / height;
      if (h >= lo && h < hi) { sum += p.z; n++; }
    }
    return n ? sum / n : 0;
  };
  // feet stick out in front of the shins
  if (meanZ(0, 0.035) < meanZ(0.1, 0.2) - height * 0.008) {
    q.premultiply(new THREE.Quaternion().setFromAxisAngle(new V(0, 1, 0), Math.PI));
  }
  return q;
}

function intervals(values, gap) {
  values.sort((a, b) => a - b);
  const out = [];
  for (const v of values) {
    const last = out[out.length - 1];
    if (last && v - last[1] <= gap) last[1] = v;
    else out.push([v, v]);
  }
  return out;
}

const median = (list) => (list.length ? [...list].sort((a, b) => a - b)[list.length >> 1] : 0);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Joint positions (keys match the node names autoRig creates). */
export function estimateJoints(points) {
  const box = new THREE.Box3().setFromPoints(points);
  const floor = box.min.y;
  const H = box.max.y - floor;
  const at = (f) => floor + f * H;
  const slice = (y, thickness = 0.012) => points.filter((p) => Math.abs(p.y - y) < thickness * H);
  const cx = median(points.filter((p) => p.y > at(0.55) && p.y < at(0.75)).map((p) => p.x));
  const central = (f) => {
    const list = intervals(slice(at(f), 0.008).map((p) => p.x), 0.018 * H);
    return list.find(([a, b]) => a <= cx && b >= cx) ?? null;
  };

  let crotch = 0.47;
  for (let f = 0.25; f <= 0.6; f += 0.01) {
    const c = central(f);
    if (c && cx - c[0] > 0.012 * H && c[1] - cx > 0.012 * H) { crotch = f; break; }
  }
  crotch = clamp(crotch, 0.38, 0.52);

  const chestSpan = central(0.68);
  const torso = clamp(chestSpan ? (chestSpan[1] - chestSpan[0]) / 2 : 0.1 * H, 0.055 * H, 0.17 * H);
  let neckF = 0.85;
  let narrowest = Infinity;
  for (let f = 0.79; f <= 0.9; f += 0.01) {
    const c = central(f);
    if (c && c[1] - c[0] < narrowest) { narrowest = c[1] - c[0]; neckF = f; }
  }
  const shoulderF = clamp(neckF - 0.045, 0.75, 0.83);
  const zAt = (y, half = torso) => {
    const zs = slice(y).filter((p) => Math.abs(p.x - cx) < half).map((p) => p.z);
    return zs.length ? (Math.min(...zs) + Math.max(...zs)) / 2 : 0;
  };
  const centroid = (list, fallback) => {
    if (list.length < 3) return fallback.clone();
    // middle of the extents is less biased by uneven tessellation than the mean
    return new THREE.Box3().setFromPoints(list).getCenter(new V());
  };

  const J = {};
  const hipY = at(crotch + 0.045);
  const shoulderY = at(shoulderF);
  const chestY = (f) => hipY + (shoulderY - hipY) * f;
  J.Hips = new V(cx, hipY + 0.012 * H, zAt(hipY));
  J.Spine = new V(cx, chestY(0.25), zAt(chestY(0.25)));
  J.Spine1 = new V(cx, chestY(0.5), zAt(chestY(0.5)));
  J.Spine2 = new V(cx, chestY(0.75), zAt(chestY(0.75)));
  J.Neck = new V(cx, at(shoulderF + 0.03), zAt(at(shoulderF + 0.03), 0.05 * H));
  J.Head = new V(cx, at(neckF + 0.025), zAt(at(neckF), 0.05 * H));
  J.HeadTop_End = new V(cx, box.max.y, J.Head.z);

  for (const [side, s] of [['Left', 1], ['Right', -1]]) {
    const shoulder = new V(cx + s * Math.max(torso * 0.95, 0.09 * H), shoulderY, J.Spine2.z);
    let tip = null;
    let far = 0.22 * H;
    for (const p of points) {
      if (s * (p.x - cx) < torso + 0.03 * H || p.y < at(0.2)) continue;
      const d = p.distanceTo(shoulder);
      if (d > far) { far = d; tip = p; }
    }
    tip ??= shoulder.clone().add(new V(s * 0.4 * H, 0, 0));
    const axis = tip.clone().sub(shoulder);
    const length = axis.length();
    axis.normalize();
    const along = (t) => {
      const ring = points.filter((p) => {
        const d = p.clone().sub(shoulder);
        const u = d.dot(axis);
        return Math.abs(u - t * length) < 0.018 * H && d.addScaledVector(axis, -u).length() < 0.07 * H && s * (p.x - cx) > torso * 0.8;
      });
      return centroid(ring, shoulder.clone().addScaledVector(axis, t * length));
    };
    J[`${side}Shoulder`] = new V(cx + s * 0.022 * H, shoulderY - 0.008 * H, J.Spine2.z);
    J[`${side}Arm`] = shoulder;
    J[`${side}ForeArm`] = along(0.43);
    J[`${side}Hand`] = along(0.755);
    J[`${side}HandEnd`] = along(0.93);

    const leg = (y) => slice(y).filter((p) => s * (p.x - cx) > 0 && Math.abs(p.x - cx) < 0.2 * H);
    const ankleY = at(0.048);
    const upper = centroid(leg(at(crotch - 0.035)), new V(cx + s * 0.055 * H, at(crotch), J.Hips.z));
    J[`${side}UpLeg`] = new V(upper.x, hipY, upper.z);
    const shin = centroid(leg(at(0.085)), new V(upper.x, ankleY, upper.z));
    J[`${side}Foot`] = new V(shin.x, ankleY, shin.z);
    const kneeY = ankleY + (hipY - ankleY) * 0.52;
    const knee = centroid(leg(kneeY), upper.clone().lerp(J[`${side}Foot`], 0.5));
    J[`${side}Leg`] = new V(knee.x, kneeY, knee.z);
    const feet = points.filter((p) => p.y < at(0.035) && s * (p.x - cx) > 0 && Math.abs(p.x - cx) < 0.25 * H);
    const toeZ = feet.reduce((m, p) => Math.max(m, p.z), shin.z + 0.09 * H);
    J[`${side}ToeBase`] = new V(shin.x, at(0.012), shin.z + (toeZ - shin.z) * 0.65);
    J[`${side}Toe_End`] = new V(shin.x, at(0.012), toeZ);
  }
  // two legs: somewhere down there is air between them
  const apart = [0.08, 0.13, 0.18, 0.23, 0.28, 0.33].filter((f) => {
    const row = slice(at(f), 0.02);
    return row.every((p) => Math.abs(p.x - cx) > 0.006 * H) && row.some((p) => p.x < cx) && row.some((p) => p.x > cx);
  });
  return { joints: J, height: H, floor, cx, torso, crotch: at(crotch), shoulder: shoulderY, legs: apart.length >= 2 };
}

const PARENTS = {
  Hips: null, Spine: 'Hips', Spine1: 'Spine', Spine2: 'Spine1', Neck: 'Spine2', Head: 'Neck', HeadTop_End: 'Head',
};
for (const s of ['Left', 'Right']) {
  Object.assign(PARENTS, {
    [`${s}Shoulder`]: 'Spine2', [`${s}Arm`]: `${s}Shoulder`, [`${s}ForeArm`]: `${s}Arm`, [`${s}Hand`]: `${s}ForeArm`,
    [`${s}HandEnd`]: `${s}Hand`, [`${s}UpLeg`]: 'Hips', [`${s}Leg`]: `${s}UpLeg`, [`${s}Foot`]: `${s}Leg`,
    [`${s}ToeBase`]: `${s}Foot`, [`${s}Toe_End`]: `${s}ToeBase`,
  });
}

/** Deforming bones: segment, typical radius (fraction of height) and region. */
function boneList(body) {
  const { height: H, cx, torso, crotch, shoulder } = body;
  const inTorso = (p) => p.y > crotch - 0.07 * H && Math.abs(p.x - cx) < torso + 0.07 * H;
  const bones = [
    ['Hips', 'Spine', 0.085, inTorso], ['Spine', 'Spine1', 0.085, inTorso], ['Spine1', 'Spine2', 0.09, inTorso],
    ['Spine2', 'Neck', 0.095, inTorso],
    ['Neck', 'Head', 0.035, (p) => p.y > shoulder - 0.01 * H],
    ['Head', 'HeadTop_End', 0.075, (p) => p.y > shoulder + 0.02 * H],
  ];
  for (const [side, s] of [['Left', 1], ['Right', -1]]) {
    const arm = (p) => s * (p.x - cx) > torso * 0.8;
    const leg = (p) => p.y < crotch + 0.08 * H && s * (p.x - cx) > -0.004 * H && Math.abs(p.x - cx) < 0.24 * H;
    bones.push(
      [`${side}Shoulder`, `${side}Arm`, 0.055, (p) => s * (p.x - cx) > 0.025 * H && p.y > shoulder - 0.09 * H],
      [`${side}Arm`, `${side}ForeArm`, 0.035, arm], [`${side}ForeArm`, `${side}Hand`, 0.028, arm],
      [`${side}Hand`, `${side}HandEnd`, 0.035, arm],
      [`${side}UpLeg`, `${side}Leg`, 0.058, leg], [`${side}Leg`, `${side}Foot`, 0.038, leg],
      [`${side}Foot`, `${side}ToeBase`, 0.035, leg], [`${side}ToeBase`, `${side}Toe_End`, 0.03, leg],
    );
  }
  return bones;
}

/** Skin weights (top 4) for every vertex of every mesh. */
function computeSkin(meshes, body, names) {
  const { joints: J, height: H } = body;
  const bones = boneList(body);
  const count = bones.length;

  // weld vertices that share a position so smoothing crosses UV seams
  const keys = new Map();
  const welded = [];
  const points = [];
  const quantum = H * 2e-4;
  for (const { geometry } of meshes) {
    const position = geometry.attributes.position;
    const ids = new Int32Array(position.count);
    for (let i = 0; i < position.count; i++) {
      const p = new V().fromBufferAttribute(position, i);
      const key = `${Math.round(p.x / quantum)},${Math.round(p.y / quantum)},${Math.round(p.z / quantum)}`;
      let id = keys.get(key);
      if (id === undefined) { id = points.length; keys.set(key, id); points.push(p); }
      ids[i] = id;
    }
    welded.push(ids);
  }
  const n = points.length;
  const neighbors = Array.from({ length: n }, () => new Set());
  meshes.forEach(({ geometry }, m) => {
    const index = geometry.index;
    const total = index ? index.count : geometry.attributes.position.count;
    for (let i = 0; i + 2 < total; i += 3) {
      const tri = [0, 1, 2].map((k) => welded[m][index ? index.getX(i + k) : i + k]);
      for (let k = 0; k < 3; k++) {
        neighbors[tri[k]].add(tri[(k + 1) % 3]);
        neighbors[tri[(k + 1) % 3]].add(tri[k]);
      }
    }
  });

  let weights = new Float32Array(n * count);
  const segment = new THREE.Line3();
  const closest = new V();
  points.forEach((p, v) => {
    let allowed = 0;
    for (const pass of [true, false]) {
      bones.forEach(([a, b, radius, region], k) => {
        if (pass && !region(p)) return;
        segment.set(J[a], J[b]);
        segment.closestPointToPoint(p, true, closest);
        const d = closest.distanceTo(p) / (radius * H);
        weights[v * count + k] = 1 / (d ** 6 + 1e-3);
        allowed++;
      });
      if (allowed) break;
    }
    let sum = 0;
    for (let k = 0; k < count; k++) sum += weights[v * count + k];
    for (let k = 0; k < count; k++) weights[v * count + k] /= sum;
  });

  for (let iteration = 0; iteration < 6; iteration++) {
    const next = new Float32Array(weights);
    for (let v = 0; v < n; v++) {
      if (!neighbors[v].size) continue;
      for (let k = 0; k < count; k++) {
        let sum = 0;
        for (const u of neighbors[v]) sum += weights[u * count + k];
        next[v * count + k] = 0.5 * weights[v * count + k] + (0.5 * sum) / neighbors[v].size;
      }
    }
    weights = next;
  }

  // Detached pieces (eyes, buttons, armour plates, segments of a jointed
  // figure) must not stretch. One that clearly belongs to a bone follows that
  // bone entirely; a tiny one straddling a joint takes the average.
  const seen = new Uint8Array(n);
  for (let start = 0; start < n; start++) {
    if (seen[start]) continue;
    const island = [start];
    seen[start] = 1;
    for (let i = 0; i < island.length; i++) {
      for (const u of neighbors[island[i]]) if (!seen[u]) { seen[u] = 1; island.push(u); }
    }
    if (island.length > n * 0.08) continue;
    const average = new Float32Array(count);
    for (const v of island) for (let k = 0; k < count; k++) average[k] += weights[v * count + k] / island.length;
    const best = average.indexOf(Math.max(...average));
    if (average[best] >= 0.6) {
      average.fill(0);
      average[best] = 1;
    } else {
      const extent = new THREE.Box3().setFromPoints(island.map((v) => points[v])).getSize(new V());
      if (extent.length() > 0.08 * H) continue;
    }
    for (const v of island) weights.set(average, v * count);
  }

  const boneIndex = bones.map(([a]) => names.indexOf(a));
  return welded.map((ids) => {
    const index = new Uint16Array(ids.length * 4);
    const weight = new Float32Array(ids.length * 4);
    ids.forEach((id, i) => {
      const top = [];
      for (let k = 0; k < count; k++) {
        const w = weights[id * count + k];
        if (top.length < 4) top.push([w, k]);
        else if (w > top[3][0]) top[3] = [w, k];
        else continue;
        top.sort((x, y) => y[0] - x[0]);
      }
      const sum = top.reduce((t, [w]) => t + w, 0) || 1;
      top.forEach(([w, k], j) => {
        index[i * 4 + j] = boneIndex[k];
        weight[i * 4 + j] = w / sum;
      });
    });
    return { index, weight };
  });
}

/**
 * A face-capture head: it has facial expressions, and they move a large part
 * of the whole model (on a person with a body, only a small part at the top).
 */
function isHeadOnly(meshes) {
  const model = new THREE.Box3();
  for (const { geometry } of meshes) model.union(new THREE.Box3().setFromBufferAttribute(geometry.attributes.position));
  const threshold = model.getSize(new V()).y * 0.002;
  const moved = new THREE.Box3();
  const expressions = new Set();
  const point = new V();
  for (const { geometry, source } of meshes) {
    const position = geometry.attributes.position;
    for (const [name, index] of Object.entries(source.morphTargetDictionary ?? {})) {
      const target = geometry.morphAttributes.position?.[index];
      if (!target || !arkitName(name)) continue;
      expressions.add(arkitName(name));
      for (let i = 0; i < position.count; i++) {
        point.fromBufferAttribute(target, i);
        if (!geometry.morphTargetsRelative) point.sub(new V().fromBufferAttribute(position, i));
        if (point.length() > threshold) moved.expandByPoint(point.fromBufferAttribute(position, i));
      }
    }
  }
  return expressions.size >= 10 && moved.getSize(new V()).y > 0.3 * model.getSize(new V()).y;
}

/**
 * A head still needs a complete skeleton to be retargeted onto, so an
 * imaginary body is hung below it.
 */
function bodyBelow(meshes) {
  const box = new THREE.Box3();
  for (const { geometry } of meshes) box.union(new THREE.Box3().setFromBufferAttribute(geometry.attributes.position));
  const { x, z } = box.getCenter(new V());
  const h = box.max.y - box.min.y;
  const H = h / 0.17; // how tall the whole person would be
  const at = (dx, dy, dz = 0) => new V(x + dx * H, box.min.y + dy * H, z + dz * H);
  const joints = {
    Hips: at(0, -0.24), Spine: at(0, -0.18), Spine1: at(0, -0.12), Spine2: at(0, -0.06), Neck: at(0, 0),
    Head: at(0, 0.06), HeadTop_End: at(0, 0.17),
  };
  for (const [side, s] of [['Left', 1], ['Right', -1]]) {
    Object.entries({
      Shoulder: at(0.03 * s, -0.04), Arm: at(0.1 * s, -0.05), ForeArm: at(0.27 * s, -0.05), Hand: at(0.41 * s, -0.05),
      HandEnd: at(0.48 * s, -0.05), UpLeg: at(0.05 * s, -0.25), Leg: at(0.05 * s, -0.49), Foot: at(0.05 * s, -0.72),
      ToeBase: at(0.05 * s, -0.75, 0.08), Toe_End: at(0.05 * s, -0.75, 0.12),
    }).forEach(([name, position]) => { joints[side + name] = position; });
  }
  return { joints, height: H };
}

/** Binds every vertex firmly to one bone. */
function rigidSkin(meshes, bone) {
  return meshes.map(({ geometry }) => {
    const { count } = geometry.attributes.position;
    const index = new Uint16Array(count * 4);
    const weight = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
      index[i * 4] = bone;
      weight[i * 4] = 1;
    }
    return { index, weight };
  });
}

/**
 * @param root static model
 * @param options.rotation extra rotation chosen by the user (Quaternion)
 */
export function autoRig(root, { rotation = null } = {}) {
  const meshes = collectMeshes(root);
  if (!meshes.length) throw new Error('The model contains no triangle meshes.');
  // Expressions only come with glTF and FBX files, which are already upright,
  // and the orientation guess looks for feet that a bare head doesn't have.
  const headOnly = isHeadOnly(meshes);
  const orientation = headOnly ? new THREE.Quaternion() : guessOrientation(samplePoints(meshes, 8000));
  if (rotation) orientation.premultiply(rotation);
  const matrix = new THREE.Matrix4().makeRotationFromQuaternion(orientation);
  for (const { geometry } of meshes) transform(geometry, matrix);
  const points = headOnly ? null : samplePoints(meshes);
  const body = headOnly ? bodyBelow(meshes) : estimateJoints(points);
  if (!(body.height > 0)) throw new Error('The model has no height.');
  // A standing person is taller than they are deep, about as tall as wide even
  // with the arms out, and has two legs. A car or a table fails one of these.
  const size = points && new THREE.Box3().setFromPoints(points).getSize(new V());
  const unlikely = !!size && (size.y < 0.6 * Math.max(size.x, size.z) || !body.legs);

  const names = Object.keys(PARENTS);
  const bones = {};
  for (const name of names) {
    const bone = new THREE.Bone();
    bone.name = name;
    const parent = PARENTS[name];
    bone.position.copy(body.joints[name]);
    if (parent) {
      bone.position.sub(body.joints[parent]);
      bones[parent].add(bone);
    }
    bones[name] = bone;
  }
  const group = new THREE.Group();
  group.name = 'AutoRigged';
  group.add(bones.Hips);
  group.updateMatrixWorld(true);
  const skeleton = new THREE.Skeleton(names.map((n) => bones[n]));
  const skin = headOnly ? rigidSkin(meshes, names.indexOf('Head')) : computeSkin(meshes, body, names);
  meshes.forEach(({ geometry, material, name, source }, m) => {
    geometry.setAttribute('skinIndex', new THREE.BufferAttribute(skin[m].index, 4));
    geometry.setAttribute('skinWeight', new THREE.BufferAttribute(skin[m].weight, 4));
    const mesh = new THREE.SkinnedMesh(geometry, material);
    mesh.name = name;
    if (source.morphTargetDictionary) {
      mesh.morphTargetDictionary = { ...source.morphTargetDictionary };
      mesh.morphTargetInfluences = [...source.morphTargetInfluences];
    }
    mesh.frustumCulled = false;
    group.add(mesh);
    mesh.updateMatrixWorld(true);
    mesh.bind(skeleton, mesh.matrixWorld);
  });
  return { group, joints: body.joints, body, headOnly, unlikely };
}
