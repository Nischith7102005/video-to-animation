// Canonical humanoid bone names used for retargeting (VRM-style camelCase).

export const SIDES = ['left', 'right'];
export const FINGERS = ['Thumb', 'Index', 'Middle', 'Ring', 'Little'];

const limb = (side) => [
  `${side}Shoulder`, `${side}UpperArm`, `${side}LowerArm`, `${side}Hand`,
  `${side}UpperLeg`, `${side}LowerLeg`, `${side}Foot`, `${side}Toes`,
];

export const BODY_BONES = ['hips', 'spine', 'chest', 'upperChest', 'neck', 'head', ...limb('left'), ...limb('right')];

export const FINGER_BONES = SIDES.flatMap((side) =>
  FINGERS.flatMap((finger) => [1, 2, 3].map((i) => `${side}${finger}${i}`)));

export const ALL_BONES = [...BODY_BONES, ...FINGER_BONES];

/** Bones a model needs before we consider it an animatable humanoid. */
export const REQUIRED_BONES = [
  'hips',
  'leftUpperArm', 'leftLowerArm', 'rightUpperArm', 'rightLowerArm',
  'leftUpperLeg', 'leftLowerLeg', 'rightUpperLeg', 'rightLowerLeg',
];

/** Canonical hierarchy, used for BVH export and topology checks. */
export const PARENT = (() => {
  const p = {
    hips: null, spine: 'hips', chest: 'spine', upperChest: 'chest', neck: 'upperChest', head: 'neck',
  };
  for (const s of SIDES) {
    Object.assign(p, {
      [`${s}Shoulder`]: 'upperChest', [`${s}UpperArm`]: `${s}Shoulder`,
      [`${s}LowerArm`]: `${s}UpperArm`, [`${s}Hand`]: `${s}LowerArm`,
      [`${s}UpperLeg`]: 'hips', [`${s}LowerLeg`]: `${s}UpperLeg`,
      [`${s}Foot`]: `${s}LowerLeg`, [`${s}Toes`]: `${s}Foot`,
    });
    for (const f of FINGERS) {
      p[`${s}${f}1`] = `${s}Hand`;
      p[`${s}${f}2`] = `${s}${f}1`;
      p[`${s}${f}3`] = `${s}${f}2`;
    }
  }
  return p;
})();

/** Human readable label, e.g. "leftUpperArm" -> "Left upper arm". */
export function boneLabel(bone) {
  const words = bone.replace(/([a-z])([A-Z0-9])/g, '$1 $2').toLowerCase();
  return words[0].toUpperCase() + words.slice(1);
}

/** Mixamo-compatible names, which most BVH retargeting tools recognise. */
export function bvhName(bone) {
  const special = {
    hips: 'Hips', spine: 'Spine', chest: 'Spine1', upperChest: 'Spine2', neck: 'Neck', head: 'Head',
  };
  if (special[bone]) return special[bone];
  const m = bone.match(/^(left|right)(.+?)(\d)?$/);
  const side = m[1] === 'left' ? 'Left' : 'Right';
  if (m[3]) return `${side}Hand${m[2] === 'Little' ? 'Pinky' : m[2]}${m[3]}`;
  const part = {
    Shoulder: 'Shoulder', UpperArm: 'Arm', LowerArm: 'ForeArm', Hand: 'Hand',
    UpperLeg: 'UpLeg', LowerLeg: 'Leg', Foot: 'Foot', Toes: 'ToeBase',
  }[m[2]];
  return side + part;
}
