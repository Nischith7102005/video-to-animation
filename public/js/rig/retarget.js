// Turns captured actor motion into bone rotations for an arbitrary humanoid rig.
//
// Every canonical bone gets a world-space "delta" rotation: the rotation that
// takes its rest-pose frame (built from joint positions) onto the frame the
// actor shows in that video frame. Because only joint *positions* are used to
// define frames, this is independent of each rig's local bone axes, rest pose
// (T or A), facing direction and unit scale.
//
// Actor space: x = actor's left when facing the camera, y = up, z = towards camera.

import * as THREE from '../../vendor/three/core/three.module.js';
import { MIRROR_PAIRS, POSE, POSE_COUNT, HAND_COUNT } from '../tracking/landmarks.js';
import { FINGERS, SIDES } from './bones.js';
import {
  MAX_ELBOW_FLEXION, MAX_KNEE_FLEXION, limitFlexion, solveTwoBone,
  stabilizeHeadTrack,
} from './anatomy.js';
import { avoidBodyCollisions } from './collision.js';

export { solveTwoBone } from './anatomy.js';

const V = THREE.Vector3;
const Q = THREE.Quaternion;
const DEG = Math.PI / 180;

const smoothstep = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const perp = (v, axis) => v.clone().addScaledVector(axis, -v.dot(axis));
const norm = (v, fallback) => (v.lengthSq() > 1e-12 ? v.clone().normalize() : fallback.clone());
const swing = (from, to) => new Q().setFromUnitVectors(from.clone().normalize(), to.clone().normalize());
const mid = (a, b) => a.clone().add(b).multiplyScalar(0.5);

const basisMatrix = new THREE.Matrix4();
/** Orientation of the frame whose x axis is `primary` and y lies towards `secondary`. */
export function frameQuat(primary, secondary) {
  const x = norm(primary, new V(1, 0, 0));
  let y = perp(secondary, x);
  if (y.lengthSq() < 1e-10) y = perp(Math.abs(x.y) < 0.9 ? new V(0, 1, 0) : new V(0, 0, 1), x);
  y.normalize();
  basisMatrix.makeBasis(x, y, new V().crossVectors(x, y));
  return new Q().setFromRotationMatrix(basisMatrix);
}

/** Rotate `from` towards `to` around `axis` by weight w, limited to maxAngle. */
function turnAround(axis, from, to, w, maxAngle = Math.PI) {
  const a = perp(from, axis);
  const b = perp(to, axis);
  if (a.lengthSq() < 1e-10 || b.lengthSq() < 1e-10) return norm(a, b);
  let angle = Math.atan2(axis.dot(new V().crossVectors(a, b)), a.dot(b));
  angle = Math.max(-maxAngle, Math.min(maxAngle, angle));
  return a.normalize().applyAxisAngle(axis, angle * w);
}

/** Limit the rotation of `q` relative to `parent` to maxAngle. */
function limit(q, parent, maxAngle) {
  const rel = parent.clone().invert().multiply(q);
  const angle = 2 * Math.acos(Math.min(1, Math.abs(rel.w)));
  if (angle <= maxAngle) return q;
  return parent.clone().multiply(new Q().slerp(rel, maxAngle / angle));
}

/** Rotation component of q about the unit axis (swing-twist decomposition). */
function twist(q, axis) {
  const d = axis.x * q.x + axis.y * q.y + axis.z * q.z;
  const t = new Q(axis.x * d, axis.y * d, axis.z * d, q.w);
  return t.lengthSq() < 1e-10 ? new Q() : t.normalize();
}

// ---------------------------------------------------------------- rig setup

export function prepareRig(nodes, mapping) {
  const map = { ...mapping };
  const pos = (bone) => (map[bone] !== undefined ? nodes[map[bone]].worldPosition.clone() : null);
  for (const b of ['hips', 'leftUpperArm', 'rightUpperArm', 'leftUpperLeg', 'rightUpperLeg']) {
    if (map[b] === undefined) throw new Error(`The rig is missing a ${b} bone`);
  }
  const worldUp = new V(0, 1, 0);
  const midHip = mid(pos('leftUpperLeg'), pos('rightUpperLeg'));
  const midShoulder = mid(pos('leftUpperArm'), pos('rightUpperArm'));
  const torso = midShoulder.clone().sub(midHip);
  const up = torso.clone().normalize().dot(worldUp) > 0.8 ? worldUp.clone() : torso.clone().normalize();
  let side = perp(pos('leftUpperLeg').sub(pos('rightUpperLeg')), up);
  if (side.lengthSq() < 1e-10) side = perp(pos('leftUpperArm').sub(pos('rightUpperArm')), up);
  side.normalize();
  const forward = new V().crossVectors(side, up);

  // Some rigs name sides from the viewer's point of view: toes reveal that.
  let toeDir = 0;
  for (const s of SIDES) {
    if (map[`${s}Toes`] !== undefined && map[`${s}Foot`] !== undefined) {
      toeDir += perp(pos(`${s}Toes`).sub(pos(`${s}Foot`)), up).normalize().dot(forward);
    }
  }
  const warnings = [];
  if (toeDir < -0.8) {
    for (const key of Object.keys(map)) {
      if (!key.startsWith('left')) continue;
      const other = 'right' + key.slice(4);
      [map[key], map[other]] = [map[other], map[key]];
      if (map[key] === undefined) delete map[key];
      if (map[other] === undefined) delete map[other];
    }
    side.negate();
    forward.negate();
    warnings.push('Left/right bone names looked mirrored and were swapped.');
  }

  const isDescendant = (child, parent) => {
    for (let p = nodes[child].parent; p >= 0; p = nodes[p].parent) if (p === parent) return true;
    return false;
  };
  const isBone = (i) => nodes[i].isJoint || nodes[i].isBone || !nodes[i].isMesh;
  const pathBetween = (top, bottom) => {
    const path = [];
    for (let n = bottom; n >= 0 && n !== top; n = nodes[n].parent) if (isBone(n)) path.unshift(n);
    return path;
  };

  const spineTop = map.upperChest ?? map.chest ?? map.spine;
  const spineChain = spineTop !== undefined && isDescendant(spineTop, map.hips) ? pathBetween(map.hips, spineTop) : [];
  let neckChain = [];
  if (map.head !== undefined) {
    const from = spineChain.length && isDescendant(map.head, spineTop) ? spineTop : null;
    if (from !== null) neckChain = pathBetween(from, map.head).filter((n) => n !== map.head);
    else if (map.neck !== undefined) neckChain = [map.neck];
  }

  const rest = {};
  const define = (bone, primary, secondary) => {
    rest[bone] = { primary: primary.clone().normalize(), secondary: secondary.clone(), inv: frameQuat(primary, secondary).invert() };
  };
  const restTorso = torso.clone().normalize().dot(up) > 0.94 ? torso : up;
  define('hips', restTorso, side);
  define('chest', restTorso, side);
  define('head', side, up);

  const firstChild = (bone) => {
    const i = map[bone];
    const child = nodes.findIndex((n, k) => n.parent === i && isBone(k));
    return child >= 0 ? nodes[child].worldPosition.clone() : null;
  };

  const legs = [];
  for (const s of SIDES) {
    const sign = s === 'left' ? 1 : -1;
    const shoulder = pos(`${s}UpperArm`);
    const elbow = pos(`${s}LowerArm`) ?? shoulder.clone().addScaledVector(side, sign);
    const hand = pos(`${s}Hand`) ?? firstChild(`${s}LowerArm`) ?? elbow.clone().multiplyScalar(2).sub(shoulder);
    const upperDir = elbow.clone().sub(shoulder).normalize();
    const foreDir = hand.clone().sub(elbow).normalize();

    // elbow bend direction: from a pre-bent rest pose, else "forward"
    let bend = perp(foreDir, upperDir);
    if (bend.length() < 0.14 || bend.dot(forward) <= 0) bend = perp(forward, upperDir);
    define(`${s}UpperArm`, upperDir, bend);

    const index = pos(`${s}Index1`);
    const little = pos(`${s}Little1`);
    const middle = pos(`${s}Middle1`);
    let palm;
    if (index && little) {
      palm = new V().crossVectors(index.clone().sub(hand), little.clone().sub(hand)).multiplyScalar(-sign);
    }
    if (!palm || palm.lengthSq() < 1e-12) {
      palm = new V().crossVectors(hand.clone().sub(shoulder).normalize(), forward).multiplyScalar(sign);
    }
    palm.normalize();
    const handTip = middle ?? (index && little ? mid(index, little) : null)
      ?? firstChild(`${s}Hand`) ?? hand.clone().add(foreDir);
    define(`${s}LowerArm`, foreDir, palm);
    define(`${s}Hand`, handTip.clone().sub(hand), palm);

    // fingers: rest direction of each segment
    for (const finger of FINGERS) {
      for (let k = 1; k <= 3; k++) {
        const bone = `${s}${finger}${k}`;
        if (map[bone] === undefined) continue;
        const start = pos(bone);
        const next = pos(`${s}${finger}${k + 1}`) ?? firstChild(bone);
        const prev = k > 1 ? pos(`${s}${finger}${k - 1}`) : hand;
        const dir = next && next.distanceTo(start) > 1e-6 ? next.sub(start) : start.clone().sub(prev ?? hand);
        rest[bone] = { primary: dir.normalize() };
      }
    }

    const hip = pos(`${s}UpperLeg`);
    const knee = pos(`${s}LowerLeg`) ?? hip.clone().addScaledVector(up, -1);
    const foot = pos(`${s}Foot`) ?? firstChild(`${s}LowerLeg`) ?? knee.clone().multiplyScalar(2).sub(hip);
    const thighDir = knee.clone().sub(hip).normalize();
    const shinDir = foot.clone().sub(knee).normalize();
    let kneeFwd = perp(shinDir, thighDir).negate();
    if (kneeFwd.length() < 0.14 || kneeFwd.dot(forward) <= 0) kneeFwd = perp(forward, thighDir);
    define(`${s}UpperLeg`, thighDir, kneeFwd);
    define(`${s}LowerLeg`, shinDir, perp(forward, shinDir));
    const toes = pos(`${s}Toes`) ?? firstChild(`${s}Foot`);
    let sole = toes ? perp(toes.clone().sub(foot), up) : new V();
    if (sole.lengthSq() < 1e-8 || sole.dot(forward) < 0) sole = forward.clone();
    define(`${s}Foot`, sole, up);
    legs.push({
      side: s,
      upper: map[`${s}UpperLeg`],
      lower: map[`${s}LowerLeg`],
      foot: map[`${s}Foot`],
      toes: map[`${s}Toes`],
      detached: map[`${s}Foot`] !== undefined && map[`${s}LowerLeg`] !== undefined
        && !isDescendant(map[`${s}Foot`], map[`${s}LowerLeg`]),
      length: hip.distanceTo(knee) + knee.distanceTo(foot),
    });
  }

  return {
    nodes,
    map,
    up,
    side,
    forward,
    spineChain,
    neckChain,
    rest,
    legs,
    legLength: (legs[0].length + legs[1].length) / 2,
    warnings,
  };
}

// ---------------------------------------------------------------- actor data

/** Landmarks of one frame in model space (with mirroring and turning). */
function actorFrame(rig, motion, t, opts) {
  const toModel = (x, y, z) => {
    if (opts.mirror) x = -x;
    if (opts.yaw) {
      const c = Math.cos(opts.yaw * DEG);
      const s = Math.sin(opts.yaw * DEG);
      [x, z] = [c * x + s * z, -s * x + c * z];
    }
    return new V().addScaledVector(rig.side, x).addScaledVector(rig.up, y).addScaledVector(rig.forward, z);
  };
  const source = new Int8Array(POSE_COUNT).map((_, i) => i);
  if (opts.mirror) for (const [a, b] of MIRROR_PAIRS) { source[a] = b; source[b] = a; }
  const P = [];
  const vis = new Float32Array(POSE_COUNT);
  for (let i = 0; i < POSE_COUNT; i++) {
    const j = source[i];
    const o = (t * POSE_COUNT + j) * 3;
    P.push(toModel(motion.pose[o], motion.pose[o + 1], motion.pose[o + 2]));
    vis[i] = motion.vis[t * POSE_COUNT + j];
  }
  const hands = {};
  for (const s of SIDES) {
    const src = opts.mirror ? (s === 'left' ? 'right' : 'left') : s;
    const data = motion.hands?.[src];
    const weight = motion.handWeight?.[src]?.[t] ?? 0;
    if (!data || !(weight > 0.01)) continue;
    const H = [];
    for (let i = 0; i < HAND_COUNT; i++) {
      const o = (t * HAND_COUNT + i) * 3;
      H.push(toModel(data[o], data[o + 1], data[o + 2]));
    }
    hands[s] = { H, weight };
  }
  let headRotation = null;
  const head = motion.head ?? motion.face;
  if (head?.rotation && head.weight[t] > 0.01) {
    const q = new Q().fromArray(head.rotation, t * 4);
    if (q.lengthSq() < 1e-8) q.identity(); else q.normalize();
    if (opts.mirror) q.set(q.x, -q.y, -q.z, q.w);
    if (opts.yaw) q.premultiply(new Q().setFromAxisAngle(new V(0, 1, 0), opts.yaw * DEG));
    const m = new Q().setFromRotationMatrix(new THREE.Matrix4().makeBasis(rig.side, rig.up, rig.forward));
    headRotation = { q: m.clone().multiply(q).multiply(m.clone().invert()), weight: head.weight[t] };
  }
  return { P, vis, hands, headRotation };
}

// ---------------------------------------------------------------- per frame

// MediaPipe hand landmarks along each finger, starting at the knuckle's base joint.
const HAND_CHAIN = { Thumb: [1, 2, 3, 4], Index: [5, 6, 7, 8], Middle: [9, 10, 11, 12], Ring: [13, 14, 15, 16], Little: [17, 18, 19, 20] };
// Maximum bend per finger joint in degrees: [thumb, knuckle, middle, tip].
const JOINT_LIMIT = [70, 100, 120, 95];

/** World-space delta rotation for every canonical bone in frame t. */
export function solveFrame(rig, motion, t, opts = {}) {
  const { P, vis, hands, headRotation } = actorFrame(rig, motion, t, opts);
  const { up, side, rest } = rig;
  const D = {};
  const delta = (bone, primary, secondary) => frameQuat(primary, secondary).multiply(rest[bone].inv);

  // torso
  const midHip = mid(P[POSE.leftHip], P[POSE.rightHip]);
  const midShoulder = mid(P[POSE.leftShoulder], P[POSE.rightShoulder]);
  // an actor who has been out of sight for a while straightens up
  const torsoSeen = smoothstep(0, 0.4, Math.max(vis[POSE.leftShoulder], vis[POSE.rightShoulder], vis[POSE.leftHip], vis[POSE.rightHip]));
  const torsoUp = norm(up.clone().lerp(norm(midShoulder.sub(midHip), up), torsoSeen), up);
  D.hips = delta('hips', torsoUp, P[POSE.leftHip].clone().sub(P[POSE.rightHip]));
  D.chest = delta('chest', torsoUp, P[POSE.leftShoulder].clone().sub(P[POSE.rightShoulder]));

  // head, from ears, eyes and mouth
  const faceSide = P[POSE.leftEar].clone().sub(P[POSE.rightEar])
    .add(P[POSE.leftEye]).sub(P[POSE.rightEye]);
  let faceUp = mid(P[POSE.leftEye], P[POSE.rightEye]).sub(mid(P[POSE.mouthLeft], P[POSE.mouthRight]));
  const headW = smoothstep(0.2, 0.7, Math.min(vis[POSE.nose], Math.max(vis[POSE.leftEar], vis[POSE.rightEar])));
  D.head = D.chest.clone();
  if (headW > 0 && faceSide.lengthSq() > 1e-10) {
    // eyes sit a little behind the mouth: tilt the up axis forwards
    faceUp = faceUp.applyAxisAngle(norm(faceSide, side), (opts.headPitch ?? 10) * DEG);
    D.head.slerp(delta('head', faceSide, faceUp), headW);
  }
  if (headRotation) D.head.slerp(headRotation.q, headRotation.weight);
  D.head = limit(D.head, D.chest, 70 * DEG);
  D.neck = D.chest.clone().slerp(D.head, 0.45);

  for (const s of SIDES) {
    const L = s === 'left';
    const sign = L ? 1 : -1;
    const shoulder = P[L ? POSE.leftShoulder : POSE.rightShoulder];
    const elbow = P[L ? POSE.leftElbow : POSE.rightElbow];
    const wrist = P[L ? POSE.leftWrist : POSE.rightWrist];
    const index = P[L ? POSE.leftIndex : POSE.rightIndex];
    const pinky = P[L ? POSE.leftPinky : POSE.rightPinky];
    const wE = smoothstep(0.1, 0.5, vis[L ? POSE.leftElbow : POSE.rightElbow]);
    const wW = smoothstep(0.1, 0.5, vis[L ? POSE.leftWrist : POSE.rightWrist]);

    // Upper arm. Out-of-view arms hang relaxed instead of snapping to T-pose.
    const relaxed = up.clone().negate().addScaledVector(side, 0.18 * sign).normalize().applyQuaternion(D.chest);
    const p = norm(relaxed.clone().lerp(norm(elbow.clone().sub(shoulder), relaxed), wE), relaxed);
    let fore = norm(p.clone().lerp(norm(wrist.clone().sub(elbow), p), wW), p);
    if (opts.anatomy !== false) fore = limitFlexion(p, fore, MAX_ELBOW_FLEXION);
    const bend = perp(fore, p);
    const sinBend = bend.length();
    const ua = `${s}UpperArm`;
    const fallbackBend = rest[ua].secondary.clone().applyQuaternion(D.chest)
      .applyQuaternion(swing(rest[ua].primary.clone().applyQuaternion(D.chest), p));
    const bendRef = sinBend > 1e-4
      ? turnAround(p, fallbackBend, bend, smoothstep(0.15, 0.45, sinBend) * wW)
      : fallbackBend;
    D[ua] = delta(ua, p, bendRef);

    // Clavicle lifts with the arm (scapulohumeral rhythm).
    const elevation = Math.asin(Math.max(-1, Math.min(1, p.clone().applyQuaternion(D.chest.clone().invert()).dot(up))));
    const raise = Math.max(0, Math.min(30 * DEG, (elevation - 5 * DEG) * 0.35)) * wE;
    D[`${s}Shoulder`] = D.chest.clone().multiply(new Q().setFromAxisAngle(rig.forward, raise * sign));

    // Forearm: direction plus pronation taken from the hand.
    const hand = hands[s];
    let palm;
    let handDir;
    let handW;
    if (hand) {
      const { H } = hand;
      palm = new V().crossVectors(H[5].clone().sub(H[0]), H[17].clone().sub(H[0])).multiplyScalar(-sign);
      handDir = H[9].clone().sub(H[0]);
      handW = hand.weight * wW;
    } else {
      palm = new V().crossVectors(index.clone().sub(wrist), pinky.clone().sub(wrist)).multiplyScalar(-sign);
      handDir = mid(index, pinky).sub(wrist);
      handW = smoothstep(0.3, 0.75, Math.min(vis[L ? POSE.leftIndex : POSE.rightIndex], vis[L ? POSE.leftPinky : POSE.rightPinky])) * wW;
    }
    const la = `${s}LowerArm`;
    const upperApplied = rest[la].primary.clone().applyQuaternion(D[ua]);
    const palmFallback = rest[la].secondary.clone().applyQuaternion(D[ua]).applyQuaternion(swing(upperApplied, fore));
    const palmRef = palm.lengthSq() > 1e-12
      ? turnAround(fore, palmFallback, palm, handW * (hand ? 1 : 0.6), 100 * DEG)
      : palmFallback;
    D[la] = delta(la, fore, palmRef);

    const hb = `${s}Hand`;
    D[hb] = D[la].clone();
    if (handW > 0 && handDir.lengthSq() > 1e-12) {
      D[hb].slerp(delta(hb, handDir, palm.lengthSq() > 1e-12 ? palm : palmRef), handW);
      D[hb] = limit(D[hb], D[la], 85 * DEG);
    }

    // Fingers, expressed relative to the palm.
    if (hand && opts.fingers !== false) {
      const { H } = hand;
      const actorPalm = frameQuat(H[9].clone().sub(H[0]), palm).invert();
      const modelPalm = frameQuat(rest[hb].primary, rest[hb].secondary);
      const toModelPalm = modelPalm.multiply(actorPalm);
      for (const finger of FINGERS) {
        const chain = HAND_CHAIN[finger];
        let flex = new Q(); // accumulated bend of this finger, relative to the palm
        for (let k = 1; k <= 3; k++) {
          const bone = `${s}${finger}${k}`;
          if (!rest[bone]) continue;
          const dir = H[chain[k]].clone().sub(H[chain[k - 1]]);
          if (dir.lengthSq() < 1e-12) continue;
          const want = dir.normalize().applyQuaternion(toModelPalm);
          const step = swing(rest[bone].primary.clone().applyQuaternion(flex), want);
          flex = limit(step, new Q(), JOINT_LIMIT[finger === 'Thumb' ? 0 : k] * DEG).multiply(flex);
          D[bone] = D[hb].clone().multiply(new Q().slerp(flex, hand.weight));
        }
      }
    }

    // Legs
    const hipP = P[L ? POSE.leftHip : POSE.rightHip];
    const knee = P[L ? POSE.leftKnee : POSE.rightKnee];
    const ankle = P[L ? POSE.leftAnkle : POSE.rightAnkle];
    const heel = P[L ? POSE.leftHeel : POSE.rightHeel];
    const toe = P[L ? POSE.leftFootIndex : POSE.rightFootIndex];
    const legsOn = motion.upperBodyOnly ? 0 : 1;
    const wK = smoothstep(0.15, 0.6, vis[L ? POSE.leftKnee : POSE.rightKnee]) * legsOn;
    const wA = smoothstep(0.15, 0.6, vis[L ? POSE.leftAnkle : POSE.rightAnkle]) * legsOn;
    const wF = smoothstep(0.15, 0.6, Math.min(vis[L ? POSE.leftHeel : POSE.rightHeel], vis[L ? POSE.leftFootIndex : POSE.rightFootIndex])) * legsOn;

    const hipsYaw = twist(D.hips, up);
    const standing = up.clone().negate();
    const thigh = norm(standing.clone().lerp(norm(knee.clone().sub(hipP), standing), wK), standing);
    let shin = norm(thigh.clone().lerp(norm(ankle.clone().sub(knee), thigh), wA), thigh);
    if (opts.anatomy !== false) shin = limitFlexion(thigh, shin, MAX_KNEE_FLEXION);
    const footDir = toe.clone().sub(heel);
    const ul = `${s}UpperLeg`;
    let kneeRef = rest[ul].secondary.clone().applyQuaternion(hipsYaw)
      .applyQuaternion(swing(rest[ul].primary.clone().applyQuaternion(hipsYaw), thigh));
    if (wF > 0) kneeRef = turnAround(thigh, kneeRef, footDir, wF * 0.7, 60 * DEG);
    const kneeBend = perp(shin, thigh).negate();
    if (kneeBend.length() > 1e-4) {
      kneeRef = turnAround(thigh, kneeRef, kneeBend, smoothstep(0.12, 0.4, kneeBend.length()) * wA);
    }
    D[ul] = delta(ul, thigh, kneeRef);

    const ll = `${s}LowerLeg`;
    const thighApplied = rest[ll].primary.clone().applyQuaternion(D[ul]);
    let shinFwd = rest[ll].secondary.clone().applyQuaternion(D[ul]).applyQuaternion(swing(thighApplied, shin));
    if (wF > 0) shinFwd = turnAround(shin, shinFwd, footDir, wF, 50 * DEG);
    D[ll] = delta(ll, shin, shinFwd);

    const fb = `${s}Foot`;
    D[fb] = D[ll].clone();
    if (wF > 0 && footDir.lengthSq() > 1e-12) {
      D[fb].slerp(delta(fb, footDir, ankle.clone().sub(heel)), wF);
      D[fb] = limit(D[fb], D[ll], 60 * DEG);
    }
    D[`${s}Toes`] = D[fb].clone();
  }
  return D;
}

// ---------------------------------------------------------------- hierarchy

/** Which canonical delta drives each node (spine/neck chains are blended). */
function nodeDrivers(rig) {
  const drivers = new Map();
  for (const [bone, node] of Object.entries(rig.map)) {
    if (bone !== 'spine' && bone !== 'chest' && bone !== 'upperChest' && bone !== 'neck') {
      drivers.set(node, (D) => D[bone]);
    }
  }
  const n = rig.spineChain.length;
  rig.spineChain.forEach((node, i) => {
    const w = (i + 1) / n;
    drivers.set(node, (D) => D.hips.clone().slerp(D.chest, w));
  });
  const m = rig.neckChain.length;
  rig.neckChain.forEach((node, i) => {
    const w = (i + 1) / (m + 1);
    drivers.set(node, (D) => D.chest.clone().slerp(D.head, w));
  });
  return drivers;
}

/**
 * Forward kinematics: given per-node world deltas, computes local rotations and
 * world matrices for the whole hierarchy.
 */
export function createSolver(rig) {
  const { nodes } = rig;
  const drivers = nodeDrivers(rig);
  const world = nodes.map(() => new THREE.Matrix4());
  const localQuats = nodes.map((n) => n.quaternion.clone());
  const restLinear = nodes.map((n) => new THREE.Matrix3().setFromMatrix4(n.world));
  const tmp = new THREE.Matrix4();
  const inv = new THREE.Matrix3();
  const linear = new THREE.Matrix3();
  const rot = new THREE.Matrix3();
  const col = [new V(), new V(), new V()];

  // Extract a pure rotation from a 3x3 that is (close to) rotation * scale.
  const rotationOf = (m3, scale, out) => {
    col[0].setFromMatrix3Column(m3, 0).divideScalar(scale.x);
    col[1].setFromMatrix3Column(m3, 1).divideScalar(scale.y);
    col[2].setFromMatrix3Column(m3, 2).divideScalar(scale.z);
    col[0].normalize();
    col[1].addScaledVector(col[0], -col[1].dot(col[0])).normalize();
    col[2].crossVectors(col[0], col[1]);
    tmp.makeBasis(col[0], col[1], col[2]);
    return out.setFromRotationMatrix(tmp);
  };

  const apply = (D, translations = null) => {
    const deltas = new Map();
    for (const [node, driver] of drivers) {
      const d = driver(D);
      if (d) deltas.set(node, d);
    }
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const parent = node.parent >= 0 ? world[node.parent] : null;
      const d = deltas.get(i);
      let position = node.position;
      const target = translations?.get(i);
      if (target) {
        position = target.clone();
        if (parent) position.applyMatrix4(tmp.copy(parent).invert());
      }
      if (d) {
        rot.setFromMatrix4(tmp.makeRotationFromQuaternion(d));
        linear.multiplyMatrices(rot, restLinear[i]);
        if (parent) linear.premultiply(inv.setFromMatrix4(parent).invert());
        rotationOf(linear, node.scale, localQuats[i]);
      } else {
        localQuats[i].copy(node.quaternion);
      }
      world[i].compose(position, localQuats[i], node.scale);
      if (parent) world[i].premultiply(parent);
    }
    return { world, localQuats };
  };

  return { apply, drivers, world, positionOf: (i, out = new V()) => out.setFromMatrixPosition(world[i]) };
}

// ---------------------------------------------------------------- full clip

function smoothSeries(values, stride, sigma) {
  if (sigma < 0.35) return values;
  const n = values.length / stride;
  const radius = Math.ceil(sigma * 2.5);
  const out = new Float32Array(values.length);
  for (let t = 0; t < n; t++) {
    let total = 0;
    const acc = new Array(stride).fill(0);
    for (let k = Math.max(0, t - radius); k <= Math.min(n - 1, t + radius); k++) {
      const g = Math.exp(-((k - t) ** 2) / (2 * sigma * sigma));
      total += g;
      for (let c = 0; c < stride; c++) acc[c] += g * values[k * stride + c];
    }
    for (let c = 0; c < stride; c++) out[t * stride + c] = acc[c] / total;
  }
  return out;
}

/** Contact runs -> blend weights (1 inside, ramping outside). */
export function contactWeights(contact, ramp) {
  const n = contact.length;
  const w = new Float32Array(n);
  for (let t = 0; t < n; t++) {
    if (contact[t]) { w[t] = 1; continue; }
    for (let k = 1; k <= ramp; k++) {
      if (contact[t - k] || contact[t + k]) { w[t] = 1 - k / (ramp + 1); break; }
    }
  }
  return w;
}

export const DEFAULT_OPTIONS = {
  mirror: false,
  yaw: 0,
  rootMotion: true,
  groundFeet: true,
  footLock: true,
  fingers: true,
  headPitch: 10,
  anatomy: true,
  collision: true,
  collisionIterations: 8,
  headStabilize: true,
};

/**
 * @returns local rotation tracks per node, translation tracks (hips and
 * detached feet) and the canonical world deltas used for BVH export.
 */
export function retarget(rig, motion, options = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const T = motion.count;
  const fps = motion.fps;
  const solver = createSolver(rig);
  const { nodes, map, up, legLength } = rig;
  const hipsNode = map.hips;
  const restHips = nodes[hipsNode].worldPosition.clone();
  const footNodes = rig.legs.flatMap((l) => [l.foot ?? l.lower, l.toes]).filter((n) => n !== undefined);
  const restLowest = Math.min(...footNodes.map((n) => nodes[n].worldPosition.clone().sub(restHips).dot(up)));

  // pass 1: rotations, and feet relative to the hips
  const deltas = [];
  const rel = []; // per frame: {lowest, feet:[...]}
  for (let t = 0; t < T; t++) {
    const D = solveFrame(rig, motion, t, opts);
    // a head without a body only turns: everything else stays at rest
    if (rig.headOnly) {
      for (const bone of Object.keys(D)) if (bone !== 'head') D[bone] = new Q();
      D.neck.slerp(D.head, 0.45);
    }
    deltas.push(D);
    solver.apply(D);
    const hips = solver.positionOf(hipsNode);
    const legPoint = (leg) => {
      if (leg.detached) return attachedFootPosition(rig, solver, leg).sub(hips);
      return solver.positionOf(leg.foot ?? leg.lower).sub(hips);
    };
    let lowest = Infinity;
    for (const n of footNodes) {
      const leg = rig.legs.find((l) => l.foot === n && l.detached);
      const p = leg ? legPoint(leg) : solver.positionOf(n).sub(hips);
      lowest = Math.min(lowest, p.dot(up));
    }
    rel.push({ lowest, feet: rig.legs.map(legPoint) });
  }

  // Head landmarks are much noisier than the torso, especially in profile.
  // Filter the relative head rotation, not the whole body, so turns remain
  // responsive while single-frame neck flips disappear.
  if (opts.headStabilize) {
    const confidence = new Float32Array(T);
    const facial = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    for (let t = 0; t < T; t++) {
      let sum = 0;
      for (const i of facial) sum += motion.vis[t * POSE_COUNT + i] ?? 0;
      confidence[t] = Math.min(1, (sum / facial.length) * 1.5);
    }
    if (motion.headConfidence) confidence.set(motion.headConfidence);
    stabilizeHeadTrack(deltas, { fps, confidence });
  }

  // pass 2: root trajectory
  const scale = legLength / Math.max(motion.legLength || 0, 0.3);
  const rootX = new Float32Array(T * 3);
  const vertical = new Float32Array(T);
  const still = motion.upperBodyOnly || rig.headOnly;
  for (let t = 0; t < T; t++) {
    let x = motion.root[t * 3] - motion.root[0];
    let z = motion.root[t * 3 + 2] - motion.root[2];
    const y = motion.root[t * 3 + 1] - motion.root[1];
    if (opts.mirror) x = -x;
    if (opts.yaw) {
      const c = Math.cos(opts.yaw * DEG);
      const s = Math.sin(opts.yaw * DEG);
      [x, z] = [c * x + s * z, -s * x + c * z];
    }
    if (opts.rootMotion && !still) {
      const move = new V().addScaledVector(rig.side, x * scale).addScaledVector(rig.forward, z * scale);
      move.toArray(rootX, t * 3);
    }
    if (still) vertical[t] = 0;
    else if (opts.groundFeet) vertical[t] = restLowest - rel[t].lowest + (motion.air?.[t] ?? 0) * scale;
    else vertical[t] = y * scale;
  }
  const smoothVertical = smoothSeries(vertical, 1, fps * 0.04);
  const hipsPos = [];
  for (let t = 0; t < T; t++) {
    hipsPos.push(restHips.clone()
      .add(new V().fromArray(rootX, t * 3))
      .addScaledVector(up, smoothVertical[t]));
  }

  // pass 3: pin planted feet so they don't slide
  if (opts.footLock && opts.rootMotion && !still && T > 3) {
    rig.legs.forEach((leg, li) => {
      if (leg.foot === undefined || leg.lower === undefined || leg.detached) return;
      const restFootHeight = nodes[leg.foot].worldPosition.clone().sub(restHips).dot(up) + restHips.dot(up);
      const track = hipsPos.map((h, t) => h.clone().add(rel[t].feet[li]));
      const contact = track.map((p, t) => {
        const a = track[Math.max(0, t - 1)];
        const b = track[Math.min(T - 1, t + 1)];
        const speed = a.distanceTo(b) * fps / (Math.min(T - 1, t + 1) - Math.max(0, t - 1));
        return p.dot(up) - restFootHeight < 0.08 * legLength && speed < 0.3 * legLength;
      });
      const minRun = Math.max(3, Math.round(fps * 0.12));
      for (let t = 0; t < T;) {
        if (!contact[t]) { t++; continue; }
        let end = t;
        while (end < T && contact[end]) end++;
        if (end - t < minRun) contact.fill(false, t, end);
        t = end;
      }
      const weights = contactWeights(contact, Math.max(2, Math.round(fps * 0.1)));
      const anchors = new Array(T);
      for (let t = 0; t < T;) {
        if (!contact[t]) { t++; continue; }
        let end = t;
        const sum = new V();
        while (end < T && contact[end]) sum.add(track[end++]);
        sum.divideScalar(end - t);
        for (let k = t; k < end; k++) anchors[k] = sum;
        t = end;
      }
      for (let t = 0; t < T; t++) {
        const w = weights[t];
        if (w <= 0) continue;
        let anchor = anchors[t];
        for (let k = 1; !anchor && k < T; k++) anchor = anchors[t - k] ?? anchors[t + k];
        if (!anchor) continue;
        solver.apply(deltas[t], new Map([[hipsNode, hipsPos[t]]]));
        const hip = solver.positionOf(leg.upper);
        const knee = solver.positionOf(leg.lower);
        const ankle = solver.positionOf(leg.foot);
        const target = ankle.clone().lerp(anchor, w);
        const fix = solveTwoBone(hip, knee, ankle, target, rig.side);
        const s = leg.side;
        deltas[t][`${s}UpperLeg`] = fix.upper.clone().multiply(deltas[t][`${s}UpperLeg`]);
        deltas[t][`${s}LowerLeg`] = fix.lower.clone().multiply(deltas[t][`${s}LowerLeg`]);
      }
    });
  }

  // Keep noisy hand/foot landmarks from pulling limbs through the body. This
  // runs after root/foot placement so the correction uses the actual model
  // proportions, including wider torsos and different limb lengths.
  if (opts.collision) {
    for (let t = 0; t < T; t++) {
      avoidBodyCollisions(rig, solver, deltas[t], new Map([[hipsNode, hipsPos[t]]]), {
        iterations: opts.collisionIterations,
        legs: !motion.upperBodyOnly && !rig.headOnly,
      });
    }
  }

  // final pass: collect local rotations, translations and world deltas
  const rotations = new Map();
  const animated = new Set([...solver.drivers.keys()]);
  nodes.forEach((n, i) => { if (n.isJoint) animated.add(i); });
  for (const i of animated) rotations.set(i, new Float32Array(T * 4));
  const positions = new Map([[hipsNode, new Float32Array(T * 3)]]);
  for (const leg of rig.legs) if (leg.detached) positions.set(leg.foot, new Float32Array(T * 3));
  const worldDeltas = new Map(Object.keys(map).map((bone) => [bone, new Float32Array(T * 4)]));
  const hipsWorld = new Float32Array(T * 3);
  const parentInverse = new THREE.Matrix4();
  const restQuats = nodes.map((n) => new Q().setFromRotationMatrix(new THREE.Matrix4().extractRotation(n.world)));

  for (let t = 0; t < T; t++) {
    const translations = new Map([[hipsNode, hipsPos[t]]]);
    let { world, localQuats } = solver.apply(deltas[t], translations);
    const detached = rig.legs.filter((l) => l.detached);
    if (detached.length) {
      for (const leg of detached) translations.set(leg.foot, attachedFootPosition(rig, solver, leg));
      ({ world, localQuats } = solver.apply(deltas[t], translations));
    }
    for (const [i, track] of rotations) localQuats[i].toArray(track, t * 4);
    for (const [i, track] of positions) {
      const p = translations.get(i).clone();
      const parent = nodes[i].parent;
      if (parent >= 0) p.applyMatrix4(parentInverse.copy(world[parent]).invert());
      p.toArray(track, t * 3);
    }
    hipsPos[t].toArray(hipsWorld, t * 3);
    for (const [bone, track] of worldDeltas) {
      const i = map[bone];
      const now = new Q().setFromRotationMatrix(new THREE.Matrix4().extractRotation(world[i]));
      now.multiply(restQuats[i].clone().invert()).toArray(track, t * 4);
    }
  }
  for (const track of rotations.values()) keepContinuous(track);
  for (const track of worldDeltas.values()) keepContinuous(track);

  return { times: Float32Array.from({ length: T }, (_, t) => motion.times[t]), rotations, positions, worldDeltas, hipsWorld };
}

/** Where a detached (IK) foot belongs: rigidly on the end of the lower leg. */
function attachedFootPosition(rig, solver, leg) {
  const { nodes } = rig;
  return nodes[leg.foot].worldPosition.clone()
    .applyMatrix4(nodes[leg.lower].world.clone().invert())
    .applyMatrix4(solver.world[leg.lower]);
}

/** Avoid sign flips that would make interpolation spin the long way. */
function keepContinuous(q) {
  for (let i = 4; i < q.length; i += 4) {
    const dot = q[i] * q[i - 4] + q[i + 1] * q[i - 3] + q[i + 2] * q[i - 2] + q[i + 3] * q[i - 1];
    if (dot < 0) for (let k = 0; k < 4; k++) q[i + k] = -q[i + k];
  }
}
