// Live camera: turns a rolling window of raw detections into bone rotations on
// the model that is on screen, a few dozen times a second.
//
// The heavy lifting is the same code the batch mode uses (buildMotion ->
// solveFrame). What is different: there is no timeline, so only the newest
// frame is solved, and the result is written straight onto the model's nodes
// instead of being baked into an AnimationClip.
import * as THREE from '../../vendor/three/core/three.module.js';
import { faceTracks } from '../model/expressions.js';
import { createSolver, solveFrame } from '../rig/retarget.js';
import { HeadStabilizer, headRelative, setHeadRelative } from '../rig/anatomy.js';
import { avoidBodyCollisions } from '../rig/collision.js';
import { POSE_COUNT } from '../tracking/landmarks.js';
import { buildMotion } from './build.js';

/** How much history the smoothing looks at, in seconds. */
export const LIVE_WINDOW_SECONDS = 1;

/** A window shorter than this cannot be smoothed, so the model keeps its pose. */
const MIN_FRAMES = 4;

export class LivePose {
  constructor() {
    this.model = null;
    this.solver = null;
    this.head = new HeadStabilizer();
  }

  /** Drops the cached forward-kinematics solver (a new model, or a new rig). */
  reset() {
    this.model = null;
    this.solver = null;
    this.head.reset();
  }

  /**
   * @param model result of setupModel() – the model currently on screen
   * @param frames raw detections, oldest first and newest last, as produced by
   *   the tracking worker ({pose, hands, face, people})
   * @param options {fps, width, height, blendNames, mirror, yaw, fingers,
   *   smoothing, autoLevel, headPitch}
   * @returns {{applied: boolean, seen: number, people: number}} `seen` counts
   *   the frames in the window in which the actor was found, `people` is how
   *   many people the newest frame contained.
   */
  update(model, frames, options = {}) {
    const rig = model?.rig;
    if (!rig) return { applied: false, seen: 0, people: 0 };
    const seen = frames.reduce((count, frame) => count + (frame?.pose ? 1 : 0), 0);
    const people = frames.length ? (frames[frames.length - 1].people ?? 0) : 0;
    if (seen === 0) this.head.reset();
    if (frames.length < MIN_FRAMES || seen < 2) return { applied: false, seen, people };

    if (this.model !== model || this.solver === null) {
      this.solver = createSolver(rig);
      this.model = model;
      this.head.reset();
    }

    const fps = options.fps > 0 ? options.fps : 30;
    const raw = {
      width: options.width,
      height: options.height,
      fps,
      start: 0,
      blendNames: options.blendNames ?? null,
      frames: frames.map((frame, t) => ({ ...frame, time: t / fps, duplicate: false })),
    };
    let motion;
    try {
      motion = buildMotion(raw, {
        smoothing: options.smoothing ?? 0.35,
        autoLevel: options.autoLevel ?? true,
      });
    } catch {
      return { applied: false, seen, people }; // nobody was usable in this window
    }

    const last = frames.length - 1;
    const deltas = solveFrame(rig, motion, last, {
      mirror: !!options.mirror,
      yaw: options.yaw ?? 0,
      fingers: !!options.fingers,
      headPitch: options.headPitch ?? 10,
      anatomy: options.anatomy !== false,
    });
    if (rig.headOnly) {
      // a head without a body only turns: everything else stays at rest
      for (const bone of Object.keys(deltas)) if (bone !== 'head') deltas[bone] = new THREE.Quaternion();
    }
    if (options.headStabilize !== false) {
      const facial = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
      let sum = 0;
      for (const i of facial) sum += motion.vis[last * POSE_COUNT + i] ?? 0;
      const poseConfidence = Math.min(1, (sum / facial.length) * 1.5);
      const confidence = motion.headConfidence ? motion.headConfidence[last] : poseConfidence;
      const relative = headRelative(deltas.chest, deltas.head);
      setHeadRelative(deltas, this.head.update(relative, confidence));
    } else this.head.reset();
    if (options.collision !== false) {
      avoidBodyCollisions(rig, this.solver, deltas, null, {
        iterations: 3,
        legs: !motion.upperBodyOnly && !rig.headOnly,
      });
    }
    const { localQuats } = this.solver.apply(deltas);
    // The rig keeps a snapshot of the rest pose; the model on screen is driven
    // through the node objects inside it.
    rig.nodes.forEach((node, i) => node.object.quaternion.copy(localQuats[i]));

    this.#applyFace(model, motion, last, options);
    return { applied: true, seen, people };
  }

  /** Writes the facial blendshapes of the newest frame onto the model's morphs. */
  #applyFace(model, motion, last, options) {
    if (!model.faceChannels?.length || !motion.face) return;
    const tracks = faceTracks(model.faceChannels, motion.face, { mirror: !!options.mirror });
    for (const [mesh, values] of tracks) {
      const influences = mesh.morphTargetInfluences;
      if (!influences) continue;
      const base = last * influences.length;
      for (let i = 0; i < influences.length; i++) influences[i] = values[base + i] ?? 0;
    }
  }
}
