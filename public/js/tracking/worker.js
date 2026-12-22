// Runs the MediaPipe models off the main thread. All files come from /vendor,
// so nothing is ever fetched from the internet.
import createModule from '../../vendor/mediapipe/wasm/vision_wasm_module_internal.js';
import { FaceLandmarker, HandLandmarker, PoseLandmarker } from '../../vendor/mediapipe/vision_bundle.mjs';
import { ActorTracker, boxOf, cropAround, isDoubtful, isHandIllusion, lookOf, withoutDuplicates } from './actor.js';
import { POSE } from './landmarks.js';

const url = (path) => new URL(`../../vendor/${path}`, import.meta.url).href;
const WASM = { wasmLoaderPath: '', wasmBinaryPath: url('mediapipe/wasm/vision_wasm_module_internal.wasm') };

let pose = null;
let hands = null;
let face = null;
let trackHands = false; // `hands` may also be loaded just to reject illusions
let delegate = 'CPU';
let tracker = null;
let settings = {};
let clock = 0;
let base = 0;

async function createTask(Task, model, options) {
  self.ModuleFactory = createModule; // consumed by every createFromOptions call
  let canvas;
  if (delegate === 'GPU') {
    // Ask for the fast GPU on dual-GPU laptops before MediaPipe uses the canvas.
    canvas = new OffscreenCanvas(1, 1);
    canvas.getContext('webgl2', { powerPreference: 'high-performance' });
  }
  return Task.createFromOptions(WASM, {
    ...options,
    ...(canvas && { canvas }),
    baseOptions: { modelAssetPath: url(`models/${model}.task`), delegate },
  });
}

async function createAll({ poseModel, useHands, useFace }) {
  pose = await createTask(PoseLandmarker, poseModel, {
    runningMode: 'IMAGE', numPoses: 4,
    minPoseDetectionConfidence: 0.4, minPosePresenceConfidence: 0.4, minTrackingConfidence: 0.4,
  });
  // A first inference catches GPU back-ends that only fail when used.
  const canvas = new OffscreenCanvas(256, 256);
  canvas.getContext('2d').fillRect(0, 0, 256, 256);
  pose.detect(canvas);
  trackHands = useHands;
  if (useHands) {
    await createHands();
    hands.detect(canvas);
  }
  if (useFace) {
    face = await createTask(FaceLandmarker, 'face_landmarker', {
      runningMode: 'IMAGE', numFaces: 1, minFaceDetectionConfidence: 0.35, minFacePresenceConfidence: 0.35,
      outputFaceBlendshapes: true, outputFacialTransformationMatrixes: true,
    });
    face.detect(canvas);
  }
}

async function createHands() {
  hands = await createTask(HandLandmarker, 'hand_landmarker', {
    runningMode: 'IMAGE', numHands: 2, minHandDetectionConfidence: 0.35, minHandPresenceConfidence: 0.35,
  });
}

/** Drops "people" who are really a close-up of somebody's hand. */
async function withoutIllusions(bitmap, people) {
  if (!people.some((person) => isDoubtful(person.norm))) return people;
  if (!hands) await createHands();
  const found = (hands.detect(bitmap).landmarks ?? []).map((points) => {
    const xs = points.map((p) => p.x);
    const ys = points.map((p) => p.y);
    return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
  });
  return people.filter((person) => !isHandIllusion(person.norm, found));
}

function close() {
  for (const task of [pose, hands, face]) {
    try { task?.close(); } catch { /* already gone */ }
  }
  pose = hands = face = null;
}

function flatten(landmarks, world) {
  const norm = new Float32Array(landmarks.length * 4);
  landmarks.forEach((p, i) => norm.set([p.x, p.y, p.z, p.visibility ?? 1], i * 4));
  const out = { norm, world: null };
  if (world) {
    out.world = new Float32Array(world.length * 3);
    world.forEach((p, i) => out.world.set([p.x, p.y, p.z], i * 3));
  }
  return out;
}

const peopleOf = (result) => (result.landmarks ?? []).map((l, i) => flatten(l, result.worldLandmarks?.[i]));

async function cropBitmap(bitmap, region, target) {
  const scale = target / Math.max(region.w, region.h);
  return createImageBitmap(bitmap, region.x, region.y, region.w, region.h, {
    resizeWidth: Math.max(1, Math.round(region.w * scale)),
    resizeHeight: Math.max(1, Math.round(region.h * scale)),
    resizeQuality: 'medium',
  });
}

const patch = new OffscreenCanvas(96, 96);
const patchContext = patch.getContext('2d', { willReadFrequently: true });

/** Colouring of each person, used to tell them apart. */
function looksOf(bitmap, people) {
  if (!tracker.several && people.length < 2) return null;
  const { width, height } = bitmap;
  return people.map(({ norm }) => {
    const box = boxOf(norm);
    const x = Math.max(0, box.x0);
    const y = Math.max(0, box.y0);
    const region = { x, y, w: Math.min(1, box.x1) - x, h: Math.min(1, box.y1) - y };
    if (!(region.w > 0.005 && region.h > 0.005)) return null;
    patchContext.drawImage(bitmap, region.x * width, region.y * height, region.w * width, region.h * height, 0, 0, 96, 96);
    return lookOf(patchContext.getImageData(0, 0, 96, 96), norm, region);
  });
}

/** Detects in part of the frame, reporting positions relative to the whole. */
async function detectIn(bitmap, region) {
  const { width, height } = bitmap;
  const image = await cropBitmap(bitmap, region, 640);
  const people = peopleOf(pose.detect(image));
  image.close();
  for (const person of people) {
    for (let i = 0; i < person.norm.length; i += 4) {
      person.norm[i] = (region.x + person.norm[i] * region.w) / width;
      person.norm[i + 1] = (region.y + person.norm[i + 1] * region.h) / height;
      person.norm[i + 2] *= region.w / width;
    }
  }
  return people;
}

/** Overlapping quarters of the frame, to find a small actor who went missing. */
function tiles({ width, height }) {
  const w = Math.round(width * 0.6);
  const h = Math.round(height * 0.6);
  return [0, width - w].flatMap((x) => [0, height - h].map((y) => ({ x, y, w, h })));
}

/**
 * Everyone in the frame. A small actor is also searched for in a zoomed region,
 * which is more precise. The whole frame is still searched, because anyone who
 * walks past must be recognised before they get close.
 */
async function detectPeople(bitmap, time) {
  if (!settings.crop) {
    clock = Math.max(clock + 1, base + Math.round(time * 1000));
    return withoutDuplicates(peopleOf(pose.detectForVideo(bitmap, clock)));
  }
  const regions = [];
  // look further afield the longer the actor has been missing
  if (tracker.box) {
    regions.push(cropAround(tracker.predicted(), bitmap.width, bitmap.height, 1.6 + Math.min(tracker.lost, 20) * 0.08));
  }
  if (tracker.lost % 6 === 5) regions.push(...tiles(bitmap));
  const people = [];
  for (const region of regions) people.push(...await detectIn(bitmap, region));
  return withoutDuplicates([...people, ...peopleOf(pose.detect(bitmap))]);
}

/** Hand landmarks from a zoomed crop around each wrist found by the pose model. */
async function detectHands(bitmap, norm) {
  const { width, height } = bitmap;
  const at = (i) => ({ x: norm[i * 4] * width, y: norm[i * 4 + 1] * height, v: norm[i * 4 + 3] });
  const person = boxOf(norm);
  const out = { left: null, right: null };
  const image2d = { left: null, right: null }; // for drawing over the video
  for (const side of ['left', 'right']) {
    const wrist = at(POSE[`${side}Wrist`]);
    if (wrist.v < 0.4 || wrist.x < 0 || wrist.x > width || wrist.y < 0 || wrist.y > height) continue;
    const elbow = at(POSE[`${side}Elbow`]);
    const index = at(POSE[`${side}Index`]);
    const pinky = at(POSE[`${side}Pinky`]);
    const forearm = Math.hypot(wrist.x - elbow.x, wrist.y - elbow.y);
    const size = Math.max(forearm * 1.5, person.h * height * 0.16);
    if (size < 40) continue; // too few pixels to see fingers
    const center = { x: (wrist.x + index.x + pinky.x) / 3, y: (wrist.y + index.y + pinky.y) / 3 };
    const x = Math.round(Math.min(Math.max(center.x - size / 2, 0), Math.max(width - size, 0)));
    const y = Math.round(Math.min(Math.max(center.y - size / 2, 0), Math.max(height - size, 0)));
    const region = { x, y, w: Math.floor(Math.min(size, width - x)), h: Math.floor(Math.min(size, height - y)) };
    const image = await cropBitmap(bitmap, region, 256);
    const result = hands.detect(image);
    image.close();
    let best = -1;
    let bestDistance = size * 0.45;
    (result.landmarks ?? []).forEach((l, i) => {
      const d = Math.hypot(region.x + l[0].x * region.w - wrist.x, region.y + l[0].y * region.h - wrist.y);
      if (d < bestDistance) { bestDistance = d; best = i; }
    });
    if (best < 0) continue;
    out[side] = flatten(result.landmarks[best], result.worldLandmarks[best]).world;
    image2d[side] = Float32Array.from(result.landmarks[best].flatMap((p) =>
      [(region.x + p.x * region.w) / width, (region.y + p.y * region.h) / height]));
  }
  return { world: out, image: image2d };
}

async function detectFace(bitmap, norm) {
  const { width, height } = bitmap;
  const at = (i) => ({ x: norm[i * 4] * width, y: norm[i * 4 + 1] * height, v: norm[i * 4 + 3] });
  const nose = at(POSE.nose);
  if (nose.v < 0.5) return null;
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const size = Math.max(dist(at(POSE.leftEar), at(POSE.rightEar)) * 2.6,
    dist(at(POSE.leftShoulder), at(POSE.rightShoulder)) * 0.9);
  if (size < 48) return null;
  const x = Math.round(Math.min(Math.max(nose.x - size / 2, 0), Math.max(width - size, 0)));
  const y = Math.round(Math.min(Math.max(nose.y - size / 2, 0), Math.max(height - size, 0)));
  const region = { x, y, w: Math.floor(Math.min(size, width - x)), h: Math.floor(Math.min(size, height - y)) };
  const image = await cropBitmap(bitmap, region, 384);
  const result = face.detect(image);
  image.close();
  const matrix = result.facialTransformationMatrixes?.[0]?.data;
  if (!matrix) return null;
  const categories = result.faceBlendshapes?.[0]?.categories ?? [];
  return {
    matrix: Float32Array.from(matrix),
    blend: Float32Array.from(categories, (c) => c.score),
    names: categories.map((c) => c.categoryName),
  };
}

const handlers = {
  async init(options) {
    close();
    delegate = options.delegate;
    let warning = null;
    try {
      await createAll(options);
    } catch (error) {
      if (delegate !== 'GPU') throw error;
      close();
      delegate = 'CPU';
      warning = `GPU acceleration is unavailable, using the CPU instead (${error.message ?? error}).`;
      await createAll(options);
    }
    return { delegate, warning };
  },

  /** All people in one still frame (used to let the user pick the actor). */
  async scan({ bitmap }) {
    await pose.setOptions({ runningMode: 'IMAGE', numPoses: 4 });
    const people = await withoutIllusions(bitmap, withoutDuplicates(peopleOf(pose.detect(bitmap))));
    bitmap.close();
    return { people: people.map((p) => p.norm) };
  },

  async begin({ aspect, hint, crop, numPoses, resume = false }) {
    settings = { crop };
    // A small figure is easily missed when counting people, so allow several.
    if (crop) numPoses = 4;
    // a second pass (the other direction in time) looks for the same person
    tracker = new ActorTracker(aspect, hint, { several: numPoses > 1, look: resume ? tracker?.look : null });
    base = clock + 1000;
    // Changing the running mode also resets the model's temporal state.
    await pose.setOptions({ runningMode: 'IMAGE', numPoses });
    if (!crop) await pose.setOptions({ runningMode: 'VIDEO', numPoses });
    return {};
  },

  async frame({ bitmap, time }) {
    const people = await withoutIllusions(bitmap, await detectPeople(bitmap, time));
    const index = tracker.pick(people.map((p) => p.norm), looksOf(bitmap, people));
    const out = { time, people: people.length, pose: null, hands: null, face: null };
    if (index >= 0) {
      out.pose = people[index];
      if (trackHands) {
        const found = await detectHands(bitmap, out.pose.norm);
        out.hands = found.world;
        out.handsImage = found.image;
      }
      if (face) out.face = await detectFace(bitmap, out.pose.norm);
    }
    bitmap.close();
    return out;
  },

  async dispose() {
    close();
    return {};
  },
};

self.onmessage = async ({ data }) => {
  const { id, type, payload } = data;
  try {
    const result = await handlers[type](payload ?? {});
    self.postMessage({ id, result });
  } catch (error) {
    self.postMessage({ id, error: String(error?.message || error) });
  }
};
