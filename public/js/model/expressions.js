// Maps the 52 facial blendshapes of the tracker onto a model's morph targets:
// ARKit-named targets directly, or VRM expression presets.
import { percentile } from '../motion/filters.js';

export const ARKIT = ['browDownLeft', 'browDownRight', 'browInnerUp', 'browOuterUpLeft', 'browOuterUpRight',
  'cheekPuff', 'cheekSquintLeft', 'cheekSquintRight', 'eyeBlinkLeft', 'eyeBlinkRight', 'eyeLookDownLeft',
  'eyeLookDownRight', 'eyeLookInLeft', 'eyeLookInRight', 'eyeLookOutLeft', 'eyeLookOutRight', 'eyeLookUpLeft',
  'eyeLookUpRight', 'eyeSquintLeft', 'eyeSquintRight', 'eyeWideLeft', 'eyeWideRight', 'jawForward', 'jawLeft',
  'jawOpen', 'jawRight', 'mouthClose', 'mouthDimpleLeft', 'mouthDimpleRight', 'mouthFrownLeft', 'mouthFrownRight',
  'mouthFunnel', 'mouthLeft', 'mouthLowerDownLeft', 'mouthLowerDownRight', 'mouthPressLeft', 'mouthPressRight',
  'mouthPucker', 'mouthRight', 'mouthRollLower', 'mouthRollUpper', 'mouthShrugLower', 'mouthShrugUpper',
  'mouthSmileLeft', 'mouthSmileRight', 'mouthStretchLeft', 'mouthStretchRight', 'mouthUpperUpLeft',
  'mouthUpperUpRight', 'noseSneerLeft', 'noseSneerRight'];

const VRM = {
  aa: (s) => s('jawOpen') * 1.6,
  ou: (s) => s('mouthPucker') * 1.1 - s('jawOpen') * 0.4,
  oh: (s) => s('mouthFunnel') * 1.6,
  blinkLeft: (s) => (s('eyeBlinkLeft') - 0.1) * 1.8,
  blinkRight: (s) => (s('eyeBlinkRight') - 0.1) * 1.8,
  blink: (s) => (Math.min(s('eyeBlinkLeft'), s('eyeBlinkRight')) - 0.1) * 1.8,
  happy: (s) => (s('mouthSmileLeft') + s('mouthSmileRight')) * 0.6 - 0.05,
  angry: (s) => (s('browDownLeft') + s('browDownRight')) * 0.6 - 0.2,
  sad: (s) => (s('mouthFrownLeft') + s('mouthFrownRight')) * 0.8 - 0.1,
  surprised: (s) => (s('browInnerUp') + s('eyeWideLeft') + s('eyeWideRight')) * 0.5 - 0.2,
};

const canonical = new Map(ARKIT.map((n) => [n.toLowerCase(), n]));

export function arkitName(target) {
  let key = target.slice(target.lastIndexOf('.') + 1).toLowerCase();
  key = key.replace(/_l$/, 'left').replace(/_r$/, 'right').replace(/[_\s-]/g, '');
  return canonical.get(key) ?? null;
}

/** Morph targets of `root` that facial capture can drive. */
export function faceChannels(root, vrm = null) {
  const channels = [];
  root.traverse((mesh) => {
    if (!mesh.isMesh || !mesh.morphTargetDictionary || !mesh.morphTargetInfluences) return;
    for (const [target, index] of Object.entries(mesh.morphTargetDictionary)) {
      const name = arkitName(target);
      if (name) channels.push({ mesh, index, name, value: (s) => s(name) });
    }
  });
  if (channels.length >= 8 || !vrm) return channels;

  const vrmChannels = [];
  const has = (name) => vrm.expressions[name]?.length;
  for (const [name, value] of Object.entries(VRM)) {
    if (!has(name) || (name === 'blink' && has('blinkLeft') && has('blinkRight'))) continue;
    for (const { object, index, weight } of vrm.expressions[name]) {
      object.traverse((mesh) => {
        if (mesh.morphTargetInfluences) vrmChannels.push({ mesh, index, name, value: (s) => value(s) * weight });
      });
    }
  }
  return vrmChannels;
}

/** @returns Map(mesh -> Float32Array(frames * targets)) of morph weights */
export function faceTracks(channels, face, { mirror = false } = {}) {
  const tracks = new Map();
  if (!face || !channels.length) return tracks;
  const n = face.names.length;
  const T = face.weight.length;
  const column = new Map(face.names.map((name, i) => [name, i]));
  // subtract each person's resting value so a neutral face stays neutral
  const base = face.names.map((_, i) => Math.min(0.5, percentile(Array.from({ length: T }, (_, t) => face.blendshapes[t * n + i]), 0.05)));
  const swap = (name) => (mirror ? name.replace(/Left$|Right$/, (s) => (s === 'Left' ? 'Right' : 'Left')) : name);

  for (const { mesh } of channels) {
    if (!tracks.has(mesh)) tracks.set(mesh, new Float32Array(T * mesh.morphTargetInfluences.length));
  }
  for (let t = 0; t < T; t++) {
    const score = (name) => {
      const i = column.get(swap(name));
      if (i === undefined) return 0;
      return Math.max(0, (face.blendshapes[t * n + i] - base[i]) / (1 - base[i]));
    };
    for (const { mesh, index, value } of channels) {
      const track = tracks.get(mesh);
      const o = t * mesh.morphTargetInfluences.length + index;
      const v = Math.min(1, Math.max(0, value(score))) * Math.min(1, face.weight[t]);
      if (v > track[o]) track[o] = v;
    }
  }
  return tracks;
}
