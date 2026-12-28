// Main-thread side of video tracking: decodes frames by seeking a <video>
// element and hands them to the worker.
import { ActorTracker, boxOf } from './actor.js';

export class Tracker {
  constructor() {
    this.worker = null;
    this.pending = new Map();
    this.nextId = 1;
  }

  #start() {
    this.worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = ({ data }) => {
      const entry = this.pending.get(data.id);
      if (!entry) return;
      this.pending.delete(data.id);
      if (data.error) entry.reject(new Error(data.error));
      else entry.resolve(data.result);
    };
    this.worker.onerror = (event) => {
      const error = new Error(`Tracking worker failed: ${event.message || 'could not load'}`);
      for (const { reject } of this.pending.values()) reject(error);
      this.pending.clear();
      this.dispose();
    };
  }

  call(type, payload, transfer = []) {
    if (!this.worker) this.#start();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, type, payload }, transfer);
    });
  }

  init(options) {
    return this.call('init', options);
  }

  dispose() {
    this.worker?.terminate();
    this.worker = null;
    for (const { reject } of this.pending.values()) reject(new Error('cancelled'));
    this.pending.clear();
  }
}

/** Resolves once the video shows the frame at `time`. */
export function seek(video, time) {
  return new Promise((resolve, reject) => {
    if (Math.abs(video.currentTime - time) < 1e-4 && video.readyState >= 2 && !video.seeking) {
      resolve();
      return;
    }
    const finish = (error) => {
      clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
      if (error) reject(error);
      else resolve();
    };
    const onSeeked = () => finish();
    const onError = () => finish(new Error('The browser could not decode this video'));
    const timer = setTimeout(() => finish(), 8000);
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('error', onError);
    video.currentTime = time;
  });
}

/** Some recordings (e.g. browser-made WebM) don't know their duration. */
export async function videoDuration(video) {
  if (Number.isFinite(video.duration) && video.duration > 0) return video.duration;
  await seek(video, 1e7);
  const duration = Number.isFinite(video.duration) ? video.duration : video.currentTime;
  await seek(video, 0);
  return duration;
}

export function processingSize(video, longSide) {
  const scale = Math.min(1, longSide / Math.max(video.videoWidth, video.videoHeight));
  return { width: Math.round(video.videoWidth * scale), height: Math.round(video.videoHeight * scale) };
}

async function grab(video, size) {
  return createImageBitmap(video, { resizeWidth: size.width, resizeHeight: size.height, resizeQuality: 'medium' });
}

/** Tiny grayscale fingerprint used to spot repeated frames. */
function fingerprinter() {
  const canvas = document.createElement('canvas');
  canvas.width = 160;
  canvas.height = 90;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  let previous = null;
  return (video) => {
    context.drawImage(video, 0, 0, 160, 90);
    const { data } = context.getImageData(0, 0, 160, 90);
    let same = previous !== null;
    for (let i = 1; same && i < data.length; i += 4) if (Math.abs(data[i] - previous[i]) > 3) same = false;
    if (!same) previous = data;
    return same;
  };
}

/**
 * Looks at a few frames to find out how many people there are and how big the
 * actor appears, which decides the detection strategy.
 */
export async function surveyVideo(tracker, video, { start, end, longSide, hint }) {
  const size = processingSize(video, longSide);
  const samples = 8;
  const frames = [];
  const times = Array.from({ length: samples }, (_, i) => start + ((i + 0.5) / samples) * (end - start));
  if (hint?.time >= start && hint.time <= end) times.unshift(hint.time);
  for (const time of times) {
    await seek(video, time);
    const bitmap = await grab(video, size);
    const { people } = await tracker.call('scan', { bitmap }, [bitmap]);
    frames.push({ time, people });
  }
  const aspect = size.width / size.height;
  const follower = new ActorTracker(aspect, hint);
  const heights = [];
  for (const { people } of frames) {
    const index = follower.pick(people);
    if (index >= 0) heights.push(boxOf(people[index]).h);
    else if (follower.lost > 1) follower.box = null;
  }
  heights.sort((a, b) => a - b);
  return {
    maxPeople: Math.max(0, ...frames.map((f) => f.people.length)),
    actorHeight: heights.length ? heights[Math.floor(heights.length / 2)] : 0,
    found: heights.length,
    frames,
  };
}

/**
 * Tracks the actor over [start, end] at `fps`. When the user clicked on the
 * actor part-way through, tracking runs backwards from there first.
 * @returns raw observations, one entry per output frame.
 */
export async function trackVideo(tracker, video, options) {
  const { start, end, fps, longSide, hint = null, crop = false, numPoses = 1, signal, onProgress, onFrame } = options;
  const size = processingSize(video, longSide);
  const count = Math.max(2, Math.floor((end - start) * fps + 1e-6) + 1);
  const pivot = hint?.time === undefined ? 0 : Math.min(count - 1, Math.max(0, Math.round((hint.time - start) * fps)));
  const passes = [
    Array.from({ length: pivot + 1 }, (_, i) => pivot - i),
    Array.from({ length: count - pivot - 1 }, (_, i) => pivot + 1 + i),
  ].filter((pass) => pass.length);

  const frames = new Array(count);
  let blendNames = null;
  let done = 0;
  let clock = 0;
  const began = performance.now();
  for (const [n, pass] of passes.entries()) {
    await tracker.call('begin', { aspect: size.width / size.height, hint, crop, numPoses, resume: n > 0 });
    const isRepeat = fingerprinter();
    let processed = 0;
    for (const i of pass) {
      if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
      const time = Math.min(start + i / fps, end);
      const last = Math.max(0, (Number.isFinite(video.duration) ? video.duration : end) - 0.001);
      await seek(video, Math.min(time + 0.001, last));
      if (isRepeat(video) && processed) {
        frames[i] = { time: i / fps, duplicate: true, pose: null, hands: null, face: null, head: null };
      } else {
        const bitmap = await grab(video, size);
        // the tracker's clock only ever moves forward, also on the backward pass
        const result = await tracker.call('frame', { bitmap, time: clock / fps }, [bitmap]);
        if (result.face) {
          blendNames ??= result.face.names;
          delete result.face.names;
        }
        frames[i] = { ...result, time: i / fps, duplicate: false };
        onFrame?.(frames[i]);
      }
      processed++;
      clock++;
      done++;
      const elapsed = (performance.now() - began) / 1000;
      onProgress?.({ done, total: count, elapsed, remaining: (elapsed / done) * (count - done) });
    }
  }
  return { width: size.width, height: size.height, fps, start, frames, blendNames };
}
