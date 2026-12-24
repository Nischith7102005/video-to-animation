// UI controller: ties model loading, video tracking, retargeting and export together.
import * as THREE from '../vendor/three/core/three.module.js';
import { exportBvh } from './export/bvh.js';
import { buildClip } from './export/clip.js';
import { exportGlb } from './export/gltf.js';
import { recordVideo } from './export/video.js';
import { detectHardware, settingsFor, TIERS } from './hardware.js';
import { faceTracks } from './model/expressions.js';
import { loadModelFiles } from './model/loader.js';
import { createMannequin } from './model/mannequin.js';
import { setupModel } from './model/setup.js';
import { buildMotion } from './motion/build.js';
import { BODY_BONES, boneLabel } from './rig/bones.js';
import { bakeConstraints } from './rig/constraints.js';
import { createSolver, solveFrame, retarget } from './rig/retarget.js';
import { processingSize, seek, surveyVideo, Tracker, trackVideo, videoDuration } from './tracking/tracker.js';
import { Overlay } from './view/overlay.js';
import { Viewer } from './view/viewer.js';

const $ = (id) => document.getElementById(id);
const video = $('video');
const overlay = new Overlay(video, $('overlay'));
const VIDEO_TYPES = /\.(mp4|webm|mov|m4v|mkv|ogv|avi)$/i;

const state = {
  hw: null,
  viewer: null,
  loaded: null,
  model: null,
  overrides: {},
  turn: new THREE.Quaternion(),
  videoName: '',
  videoReady: false,
  duration: 0,
  trim: { start: 0, end: 0 },
  hint: null,
  tracker: null,
  trackerKey: '',
  raw: null,
  motion: null,
  result: null,
  clip: null,
  liveFrame: null,
  playing: false,
  busy: false,
  capturing: false,
  abort: null,
  mode: 'batch',
};
window.app = state; // handy for debugging from the browser console

// Live camera feed: a rolling window of detections turned into motion every frame.
const LIVE_WINDOW_SECONDS = 1.0; // how much history the smoothing looks at
const live = {
  active: false,
  restarting: false,
  stream: null,
  window: [], // raw per-frame detections (same shape trackVideo produces)
  blendNames: null,
  solver: null,
  solverModel: null,
  busy: false,
  size: null,
  fps: 30,
  clock: 0,
  lastTick: 0,
  hadVideo: false,
};

function status(message, isError = false) {
  $('status').textContent = message;
  $('status').classList.toggle('error', isError);
}

function fail(error, context) {
  console.error(error);
  status(`${context}: ${error?.message ?? error}`, true);
}

function updateButtons() {
  const isLive = state.mode === 'live';
  const ready = !state.busy && !isLive && state.videoReady && state.model?.rig;
  $('animate').disabled = !ready;
  const done = !state.busy && !isLive && !!state.result;
  for (const id of ['save-glb', 'save-bvh', 'save-video']) $(id).disabled = !done;
  for (const id of ['model-input', 'video-input', 'mannequin', 'set-start', 'set-end', 'reset-trim', 'quality',
    'use-hands', 'use-face']) $(id).disabled = state.busy || isLive;
  $('play').disabled = $('scrub').disabled = state.busy || !state.videoReady || isLive;
  $('mapping-list').querySelectorAll('select').forEach((s) => { s.disabled = state.busy; });
}

// ------------------------------------------------------------------ model

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function renderModelInfo(model, extraWarnings = []) {
  const info = $('model-info');
  info.replaceChildren();
  const { stats, mapping } = model;
  info.append(element('strong', model.name));
  info.append(element('div', `${stats.triangles.toLocaleString()} triangles · ${stats.bones} bones · matched by ${mapping.source}`));
  const extras = [stats.fingers ? 'fingers' : 'no finger bones', stats.faceTargets ? `${stats.faceTargets} facial expressions` : 'no facial expressions'];
  info.append(element('div', `This model has ${extras.join(' and ')}.`));
  if (model.headOnly) info.append(element('div', 'A head without a body: only its turning and facial expressions are animated.', 'warn'));
  if (model.unlikely) info.append(element('div', 'No standing figure with two legs was found, so expect a poor result. If the model is just lying down, use the Turn buttons; long skirts and robes also cause this.', 'warn'));
  for (const warning of [...extraWarnings, ...(model.rig?.warnings ?? [])]) info.append(element('div', warning, 'warn'));
  if (model.error) {
    info.append(element('div', `${model.error}. Choose the right bones under "Bone mapping".`, 'error'));
    $('mapping').open = true;
  }
  $('autorig').hidden = !model.autoRigged;
  suitModel();
}

/** A bare head is only worth animating with face capture. */
function suitModel() {
  if (!state.model?.headOnly) return;
  $('use-face').checked = true;
  $('use-hands').checked = false;
}

function renderMapping(model) {
  const list = $('mapping-list');
  list.replaceChildren();
  const candidates = model.skeleton.nodes
    .map((n, i) => ({ n, i }))
    .filter(({ n }) => n.isJoint || n.isBone || (!n.isMesh && n.name));
  for (const bone of BODY_BONES) {
    const label = element('label', boneLabel(bone));
    const select = element('select');
    select.id = `map-${bone}`;
    label.htmlFor = select.id;
    select.append(new Option('— none —', '-1'));
    for (const { n, i } of candidates) select.append(new Option(n.name || `node ${i}`, String(i)));
    select.value = String(model.mapping.map[bone] ?? -1);
    select.addEventListener('change', () => {
      state.overrides[bone] = Number(select.value);
      rebuildModel();
    });
    list.append(label, select);
  }
}

function rebuildModel(warnings = state.loaded.warnings) {
  try {
    state.viewer?.clearAnimation();
    const turned = state.turn.angleTo(new THREE.Quaternion()) > 1e-3;
    state.model = setupModel(state.loaded, { overrides: state.overrides, rotation: turned ? state.turn : null });
  } catch (error) {
    fail(error, 'This model cannot be used');
    return;
  }
  state.viewer?.setModel(state.model);
  renderModelInfo(state.model, warnings);
  renderMapping(state.model);
  state.result = null;
  applyMotion();
}

function setLoaded(loaded) {
  state.loaded = loaded;
  state.overrides = {};
  state.turn.identity();
  rebuildModel();
}

async function loadModel(files) {
  if (state.busy || !files.length) return;
  state.busy = true;
  updateButtons();
  status('Loading the model…');
  try {
    setLoaded(await loadModelFiles(files, { renderer: state.viewer?.renderer }));
    status('');
  } catch (error) {
    fail(error, 'Could not load the model');
  } finally {
    state.busy = false;
    updateButtons();
  }
}

function useMannequin() {
  setLoaded({ root: createMannequin().group, name: 'mannequin' });
}

// ------------------------------------------------------------------ video

function once(target, event) {
  return new Promise((resolve, reject) => {
    const ok = () => { done(); resolve(); };
    const bad = () => { done(); reject(new Error('unsupported or damaged video')); };
    const done = () => {
      target.removeEventListener(event, ok);
      target.removeEventListener('error', bad);
    };
    target.addEventListener(event, ok);
    target.addEventListener('error', bad);
  });
}

function describeVideo() {
  const { start, end } = state.trim;
  const info = $('video-info');
  info.replaceChildren(element('strong', state.videoName),
    element('div', `${video.videoWidth}×${video.videoHeight} · ${state.duration.toFixed(1)} s · using ${start.toFixed(1)}–${end.toFixed(1)} s`));
}

async function loadVideo(file) {
  if (state.busy || !file) return;
  state.busy = true;
  state.videoReady = false;
  updateButtons();
  status('Opening the video…');
  try {
    if (video.src) URL.revokeObjectURL(video.src);
    state.raw = state.motion = state.result = null;
    state.liveFrame = state.hint = null;
    state.viewer?.clearAnimation();
    const loaded = once(video, 'loadeddata');
    video.src = URL.createObjectURL(file);
    video.load();
    await loaded;
    if (!video.videoWidth) throw new Error('this file has no picture the browser can decode');
    state.duration = await videoDuration(video);
    await seek(video, 0);
    state.videoName = file.name;
    state.trim = { start: 0, end: state.duration };
    state.videoReady = true;
    $('video-empty').hidden = true;
    $('trim').hidden = false;
    describeVideo();
    status(state.model?.rig ? 'Ready. Press Animate.' : '');
  } catch (error) {
    $('video-empty').hidden = false;
    $('trim').hidden = true;
    $('video-info').replaceChildren();
    fail(new Error(`${error.message}. Convert it to MP4 (H.264) or WebM and try again.`), 'Could not open the video');
  } finally {
    state.busy = false;
    updateButtons();
  }
}

// ------------------------------------------------------------------ tracking

function currentTier() {
  const choice = $('quality').value;
  return choice === 'auto' ? state.hw.tier : choice;
}

function currentSettings() {
  return {
    ...settingsFor(currentTier(), state.hw),
    hands: $('use-hands').checked,
    face: $('use-face').checked,
  };
}

function applyTier() {
  const settings = settingsFor(currentTier(), state.hw);
  $('use-hands').checked = settings.hands;
  $('use-face').checked = settings.face;
  suitModel();
  state.viewer?.setQuality(settings);
}

async function ensureTracker(settings) {
  const key = [settings.delegate, settings.pose, settings.hands, settings.face].join();
  if (state.tracker && state.trackerKey === key) return;
  state.tracker?.dispose();
  state.tracker = new Tracker();
  state.trackerKey = '';
  status('Loading the motion models…');
  const { warning } = await state.tracker.init({
    delegate: settings.delegate, poseModel: settings.pose, useHands: settings.hands, useFace: settings.face,
  });
  if (warning) console.warn(warning);
  state.trackerKey = key;
}

const clock = (seconds) => (seconds >= 90 ? `${Math.round(seconds / 60)} min` : `${Math.ceil(seconds)} s`);

async function animate() {
  if (state.busy || !state.videoReady || !state.model?.rig) return;
  state.busy = true;
  state.abort = new AbortController();
  const { signal } = state.abort;
  updateButtons();
  video.pause();
  $('progress').hidden = false;
  $('progress-bar').removeAttribute('value');
  const settings = currentSettings();
  const began = performance.now();
  const { start, end } = state.trim;
  const hint = state.hint && state.hint.time >= start - 0.05 && state.hint.time <= end + 0.05 ? state.hint : null;
  signal.addEventListener('abort', () => {
    // a model that is still loading can only be stopped by killing its worker
    if (!state.trackerKey) state.tracker?.dispose();
  });
  try {
    await ensureTracker(settings);
    signal.throwIfAborted();
    status('Looking for the actor…');
    const survey = await surveyVideo(state.tracker, video, { start, end, longSide: settings.longSide, hint });
    signal.throwIfAborted();
    if (!survey.found) throw new Error('no person was found. Try a clearer video or a different part of it');
    const people = survey.maxPeople > 1
      ? `\n${survey.maxPeople} people seen; following ${hint ? 'the one you clicked' : 'the most prominent one. Click another and press Animate to switch'}.`
      : '';
    state.raw = state.motion = state.result = null;
    state.viewer?.clearAnimation();
    const raw = await trackVideo(state.tracker, video, {
      start, end, hint, signal,
      fps: settings.fps,
      longSide: settings.longSide,
      crop: survey.actorHeight < 0.45,
      numPoses: survey.maxPeople > 1 ? 4 : 1,
      onFrame: (frame) => { state.liveFrame = frame; },
      onProgress: ({ done, total, remaining }) => {
        $('progress-bar').value = done / total;
        status(`Reading motion: frame ${done} of ${total}, about ${clock(remaining)} left${people}`);
      },
    });
    state.raw = raw;
    state.hasHands = settings.hands;
    rebuildMotion();
    const { stats } = state.motion;
    const found = Math.round((100 * stats.detected) / Math.max(1, stats.frames - stats.repeated));
    const notes = [];
    if (state.motion.upperBodyOnly) notes.push('The legs are mostly out of view, so they stay standing.');
    if (found < 80) notes.push(`The actor was only visible in ${found}% of frames; the gaps are interpolated.`);
    status(`Done in ${clock((performance.now() - began) / 1000)}.${people}${notes.length ? `\n${notes.join('\n')}` : ''}`);
    await seek(video, raw.start);
    video.play().catch(() => {});
  } catch (error) {
    if (signal.aborted || error.name === 'AbortError') status('Cancelled.');
    else {
      fail(error, 'Animation failed');
      state.tracker?.dispose();
      state.tracker = null;
    }
  } finally {
    state.liveFrame = null;
    state.busy = false;
    state.abort = null;
    $('progress').hidden = true;
    updateButtons();
  }
}

// ------------------------------------------------------------------ live feed

function setCameraStatus(message) {
  $('live-status').textContent = message ?? '';
}

function setMirrorClass(on) {
  $('source-pane').classList.toggle('mirror', !!on);
}

function liveSettings() {
  return { ...settingsFor(currentTier(), state.hw), hands: $('live-hands').checked, face: $('live-face').checked };
}

function liveBegin() {
  return state.tracker.call('begin', { aspect: live.size.width / live.size.height, hint: null, crop: false, numPoses: 1 });
}

function setMode(mode) {
  if (mode === state.mode) return;
  if (state.busy) { status('Wait for the current job to finish first.', true); return; }
  if (mode === 'live' && !state.model?.rig) { status('Load a 3D model first (or use the mannequin).', true); return; }
  if (mode === 'batch') stopLive();
  state.mode = mode;
  for (const btn of document.querySelectorAll('#modes button')) {
    const on = btn.dataset.mode === mode;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', String(on));
  }
  const isLive = mode === 'live';
  $('live-card').hidden = !isLive;
  $('video-card').hidden = isLive;
  $('animate-card').hidden = isLive;
  $('download-card').hidden = isLive;
  document.body.classList.toggle('live', isLive);
  if (isLive) status('Press Start camera. The 3D character copies you in real time.');
  else {
    state.liveFrame = null;
    status(state.videoReady ? 'Ready. Press Animate.' : '');
    if (state.motion) applyMotion();
  }
  updateButtons();
}

async function startLive() {
  if (!state.model?.rig) { setCameraStatus('Load a 3D model first (or use the mannequin).'); return; }
  if (state.busy || live.active) return;
  live.active = true;
  live.window = [];
  live.blendNames = null;
  live.solver = null;
  live.solverModel = null;
  live.busy = false;
  live.restarting = false;
  live.clock = 0;
  live.lastTick = 0;
  live.hadVideo = state.videoReady;
  state.videoReady = false;
  updateButtons();
  $('camera-toggle').disabled = true;
  setCameraStatus('Requesting the camera…');
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('this browser does not allow camera access');
    const settings = liveSettings();
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      audio: false,
    });
    live.stream = stream;
    const loaded = once(video, 'loadeddata');
    video.srcObject = stream;
    video.muted = true;
    await loaded;
    await video.play().catch(() => {});
    live.size = processingSize(video, settings.longSide);
    live.fps = 30; // refined by measurement once frames flow
    live.solverModel = null;

    state.viewer?.clearAnimation();
    zeroMorphs(state.model);
    await ensureTracker(settings);
    await liveBegin();

    setMirrorClass($('live-mirror').checked);
    $('camera-toggle').textContent = 'Stop camera';
    setCameraStatus('Tracking. Stand so your whole body is in view.');
    scheduleLive();
  } catch (error) {
    stopLive();
    fail(error, 'Could not start the camera');
  } finally {
    $('camera-toggle').disabled = false;
    updateButtons();
  }
}

function zeroMorphs(model) {
  model.root.traverse((o) => { if (o.isMesh && o.morphTargetInfluences) o.morphTargetInfluences.fill(0); });
}

function stopLive() {
  if (!live.active && !live.stream) return;
  live.active = false;
  live.restarting = false;
  live.window = [];
  live.blendNames = null;
  live.solver = null;
  live.solverModel = null;
  state.liveFrame = null;
  live.stream?.getTracks().forEach((t) => t.stop());
  live.stream = null;
  setMirrorClass(false);
  $('camera-toggle').textContent = 'Start camera';
  setCameraStatus('');
  state.viewer?.clearAnimation();
  if (video.srcObject) restoreVideoAfterLive();
}

/** Puts the uploaded batch video back into the <video> element once the camera lets go of it. */
async function restoreVideoAfterLive() {
  const hadVideo = live.hadVideo;
  const loaded = hadVideo ? once(video, 'loadeddata') : null;
  video.srcObject = null; // assigning srcObject re-runs the load algorithm, so the file comes back
  if (!hadVideo) return;
  try {
    await loaded;
    await seek(video, state.trim.start);
    state.videoReady = true;
    $('video-empty').hidden = true;
    $('trim').hidden = false;
    updateButtons();
  } catch (error) {
    fail(error, 'Could not restore the video');
  }
}

async function reconfigureLive() {
  if (!live.active) return;
  live.restarting = true;
  try {
    const settings = liveSettings();
    await ensureTracker(settings);
    live.window = [];
    live.blendNames = null;
    await liveBegin();
    setCameraStatus('Tracking with the updated settings.');
  } catch (error) {
    fail(error, 'Could not update the camera settings');
  } finally {
    live.restarting = false;
  }
}

function pushLiveFrame(frame) {
  live.window.push(frame);
  const max = Math.max(4, Math.round(live.fps * LIVE_WINDOW_SECONDS));
  while (live.window.length > max) live.window.shift();
}

/** Turns the latest rolling window of detections into bone rotations on the 3D model. */
function applyLive() {
  const model = state.model;
  if (!model?.rig || !live.size) return;
  if (live.solverModel !== model) {
    live.solver = createSolver(model.rig);
    live.solverModel = model;
  }
  const T = live.window.length;
  if (T < 4 || live.window.filter((f) => f.pose).length < 2) return;
  const fps = live.fps;
  const raw = {
    width: live.size.width,
    height: live.size.height,
    fps,
    start: 0,
    blendNames: live.blendNames,
    frames: live.window.map((f, t) => ({ ...f, time: t / fps, duplicate: false })),
  };
  let motion;
  try {
    motion = buildMotion(raw, { smoothing: Number($('smoothing').value), autoLevel: $('auto-level').checked });
  } catch {
    return; // nobody in the window right now; keep the last pose
  }
  const mirror = $('live-mirror').checked;
  const opts = { mirror, yaw: Number($('yaw').value), fingers: $('live-hands').checked, headPitch: 10 };
  const last = T - 1;
  const D = solveFrame(model.rig, motion, last, opts);
  if (model.rig.headOnly) {
    // a head without a body only turns: everything else stays at rest
    for (const bone of Object.keys(D)) if (bone !== 'head') D[bone] = new THREE.Quaternion();
  }
  // Write the solved local rotations straight onto the model's bones (in place: no hips travel).
  const { localQuats } = live.solver.apply(D);
  model.rig.nodes.forEach((node, i) => node.quaternion.copy(localQuats[i]));

  if (model.faceChannels.length && motion.face) {
    const tracks = faceTracks(model.faceChannels, motion.face, { mirror });
    for (const [mesh, values] of tracks) {
      const len = mesh.morphTargetInfluences.length;
      const base = last * len;
      for (let i = 0; i < len; i++) mesh.morphTargetInfluences[i] = values[base + i];
    }
  }
  state.viewer.dirty = true;
}

function scheduleLive() {
  if (!live.active) return;
  if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(() => liveGrab());
  else requestAnimationFrame(() => liveGrab());
}

async function liveGrab() {
  if (!live.active) return;
  if (live.busy || live.restarting || video.readyState < 2 || !video.videoWidth) { scheduleLive(); return; }
  live.busy = true;
  try {
    const bitmap = await createImageBitmap(video, {
      resizeWidth: live.size.width,
      resizeHeight: live.size.height,
      resizeQuality: 'medium',
    });
    const result = await state.tracker.call('frame', { bitmap, time: performance.now() / 1000 }, [bitmap]);
    if (!live.active) return;
    // measure the real processing rate so motion timing matches what the camera delivers
    const now = performance.now();
    if (live.lastTick) {
      const measured = 1000 / Math.max(1, now - live.lastTick);
      live.fps = Math.min(30, Math.max(5, live.fps * 0.9 + measured * 0.1));
    }
    live.lastTick = now;
    if (result.face) {
      live.blendNames ??= result.face.names;
      delete result.face.names;
    }
    state.liveFrame = result;
    pushLiveFrame(result);
    applyLive();
    live.clock++;
  } catch (error) {
    if (live.active) console.error('Live tracking error', error);
  } finally {
    live.busy = false;
  }
  scheduleLive();
}

// ------------------------------------------------------------------ motion

function retargetOptions() {
  return {
    mirror: $('mirror').checked,
    yaw: Number($('yaw').value),
    rootMotion: $('root-motion').checked,
    groundFeet: $('ground-feet').checked,
    footLock: $('foot-lock').checked,
  };
}

function rebuildMotion() {
  if (!state.raw) return;
  state.motion = buildMotion(state.raw, { smoothing: Number($('smoothing').value), autoLevel: $('auto-level').checked });
  applyMotion();
}

function applyMotion() {
  const { model, motion } = state;
  if (!motion || !model?.rig) {
    state.result = null;
    updateButtons();
    return;
  }
  try {
    state.viewer?.clearAnimation();
    state.result = bakeConstraints(model, retarget(model.rig, motion, retargetOptions()));
    const faces = faceTracks(model.faceChannels, motion.face, { mirror: $('mirror').checked });
    state.clip = buildClip(model, state.result, faces, state.videoName.replace(/\.[^.]+$/, '') || 'capture');
    state.viewer?.setAnimation(state.clip);
    state.viewer?.setTime(video.currentTime - state.raw.start);
  } catch (error) {
    state.result = null;
    fail(error, 'Could not apply the motion');
  }
  updateButtons();
}

let pending = null;
function scheduleUpdate(rebuild) {
  clearTimeout(pending?.timer);
  const full = rebuild || pending?.full;
  pending = {
    full,
    timer: setTimeout(() => {
      pending = null;
      if (state.busy) return;
      if (full) rebuildMotion();
      else applyMotion();
    }, 120),
  };
}

// ------------------------------------------------------------------ export

const fileStem = () => `${state.model.name}_${state.videoName.replace(/\.[^.]+$/, '')}`.replace(/[^\w.-]+/g, '_');

function save(blob, name) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

async function download(kind) {
  if (state.busy || !state.result) return;
  state.busy = true;
  updateButtons();
  video.pause();
  try {
    if (kind === 'glb') {
      status('Packing the animated model…');
      save(await exportGlb(state.model, state.clip), `${fileStem()}.glb`);
      state.viewer?.setAnimation(state.clip);
      status('Saved the .glb. It opens in Blender, Unity, Unreal, Godot and most 3D viewers.');
    } else if (kind === 'bvh') {
      save(new Blob([exportBvh(state.model, state.result, state.motion.fps)], { type: 'text/plain' }), `${fileStem()}.bvh`);
      status('Saved the .bvh motion file.');
    } else {
      state.abort = new AbortController();
      state.capturing = true;
      $('progress').hidden = false;
      status('Recording the video in real time. Keep this tab visible.');
      const settings = currentSettings();
      const { blob, extension } = await recordVideo({
        viewer: state.viewer,
        video,
        start: state.raw.start,
        end: state.raw.start + state.clip.duration,
        fps: state.motion.fps,
        height: settings.videoHeight,
        sideBySide: $('side-by-side').checked,
        signal: state.abort.signal,
        onProgress: (p) => { $('progress-bar').value = p; },
      });
      save(blob, `${fileStem()}.${extension}`);
      status(`Saved the video (.${extension}).`);
    }
  } catch (error) {
    if (error.name === 'AbortError') status('Cancelled.');
    else fail(error, 'Download failed');
  } finally {
    state.capturing = false;
    state.abort = null;
    state.busy = false;
    $('progress').hidden = true;
    updateButtons();
  }
}

// ------------------------------------------------------------------ playback

function playRange() {
  if (state.result) return { start: state.raw.start, end: state.raw.start + state.clip.duration };
  return state.trim;
}

function togglePlay() {
  if (!state.videoReady || state.busy) return;
  if (video.paused) {
    const { start, end } = playRange();
    if (video.currentTime >= end - 0.03 || video.currentTime < start - 0.03) video.currentTime = start;
    video.play().catch((error) => fail(error, 'Cannot play'));
  } else video.pause();
}

function overlayFrame() {
  if (state.liveFrame) return state.liveFrame;
  const { raw } = state;
  if (!raw) return null;
  let i = Math.round((video.currentTime - raw.start) * raw.fps);
  if (i < 0 || i >= raw.frames.length) return null;
  while (i > 0 && raw.frames[i].duplicate) i--;
  return raw.frames[i];
}

function loop() {
  requestAnimationFrame(loop);
  if (state.capturing) return;
  if (state.mode === 'batch' && state.videoReady && !state.busy) {
    const { start, end } = playRange();
    // Playback loops. A video that runs to its very end reports itself paused.
    if (video.ended && state.playing) {
      video.currentTime = start;
      video.play().catch(() => {});
    } else if (!video.paused && video.currentTime >= end - 0.01) {
      video.currentTime = start;
    }
    if (!video.ended) state.playing = !video.paused;
    if (state.result) state.viewer?.setTime(video.currentTime - state.raw.start);
    if (document.activeElement !== $('scrub')) $('scrub').value = video.currentTime / (state.duration || 1);
    $('time').textContent = `${video.currentTime.toFixed(1)} / ${state.duration.toFixed(1)} s`;
    $('play').textContent = video.paused ? '▶' : '❚❚';
  }
  const hint = state.hint && !state.busy && state.mode === 'batch' && Math.abs(video.currentTime - state.hint.time) < 0.25 ? state.hint : null;
  overlay.draw({ frame: overlayFrame(), hint });
  state.viewer?.render();
}

// ------------------------------------------------------------------ wiring

function route(files) {
  if (!files.length) return;
  const clip = files.find((f) => f.type.startsWith('video/') || VIDEO_TYPES.test(f.name));
  if (clip) {
    if (state.mode === 'live') setMode('batch');
    loadVideo(clip);
  } else loadModel(files);
}

function wire() {
  for (const btn of document.querySelectorAll('#modes button')) {
    btn.addEventListener('click', () => setMode(btn.dataset.mode));
  }
  $('camera-toggle').addEventListener('click', () => { if (live.active) stopLive(); else startLive(); });
  $('live-mirror').addEventListener('change', () => { setMirrorClass(live.active && $('live-mirror').checked); });
  for (const id of ['live-hands', 'live-face']) $(id).addEventListener('change', () => reconfigureLive());
  $('model-input').addEventListener('change', (e) => { loadModel([...e.target.files]); e.target.value = ''; });
  $('video-input').addEventListener('change', (e) => { loadVideo(e.target.files[0]); e.target.value = ''; });
  for (const zone of [$('model-drop'), $('video-drop')]) {
    zone.addEventListener('dragover', () => zone.classList.add('over'));
    zone.addEventListener('dragleave', () => zone.classList.remove('over'));
    zone.addEventListener('drop', () => zone.classList.remove('over'));
  }
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    route([...(e.dataTransfer?.files ?? [])]);
  });
  $('mannequin').addEventListener('click', () => { if (!state.busy) useMannequin(); });
  document.querySelectorAll('[data-turn]').forEach((button) => button.addEventListener('click', () => {
    if (state.busy) return;
    const axis = new THREE.Vector3(...{ x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] }[button.dataset.turn]);
    state.turn.premultiply(new THREE.Quaternion().setFromAxisAngle(axis, Math.PI / 2));
    state.overrides = {};
    rebuildModel();
  }));

  $('set-start').addEventListener('click', () => {
    state.trim.start = Math.min(video.currentTime, state.duration - 0.2);
    if (state.trim.end <= state.trim.start + 0.1) state.trim.end = state.duration;
    describeVideo();
  });
  $('set-end').addEventListener('click', () => {
    state.trim.end = Math.max(video.currentTime, 0.2);
    if (state.trim.start >= state.trim.end - 0.1) state.trim.start = 0;
    describeVideo();
  });
  $('reset-trim').addEventListener('click', () => {
    state.trim = { start: 0, end: state.duration };
    describeVideo();
  });
  $('overlay').addEventListener('click', (event) => {
    if (!state.videoReady || state.busy) return;
    const point = overlay.toVideo(event);
    if (!point) return;
    video.pause();
    state.hint = { ...point, time: video.currentTime };
    status('Actor selected. Press Animate.');
  });

  $('quality').addEventListener('change', applyTier);
  $('animate').addEventListener('click', animate);
  $('cancel').addEventListener('click', () => state.abort?.abort());

  $('smoothing').addEventListener('input', () => scheduleUpdate(true));
  $('auto-level').addEventListener('change', () => scheduleUpdate(true));
  $('yaw').addEventListener('input', () => {
    $('yaw-value').textContent = `${$('yaw').value}°`;
    scheduleUpdate(false);
  });
  for (const id of ['mirror', 'root-motion', 'ground-feet', 'foot-lock']) {
    $(id).addEventListener('change', () => scheduleUpdate(false));
  }

  $('save-glb').addEventListener('click', () => download('glb'));
  $('save-bvh').addEventListener('click', () => download('bvh'));
  $('save-video').addEventListener('click', () => download('video'));

  $('play').addEventListener('click', togglePlay);
  $('scrub').addEventListener('input', () => {
    if (!state.videoReady) return;
    video.pause();
    video.currentTime = Number($('scrub').value) * state.duration;
  });
  $('scrub').addEventListener('change', () => $('scrub').blur());
  $('speed').addEventListener('change', () => { video.playbackRate = video.defaultPlaybackRate = Number($('speed').value); });
  $('follow').addEventListener('change', () => { if (state.viewer) state.viewer.follow = $('follow').checked; });
  $('bones').addEventListener('change', () => state.viewer?.setSkeletonVisible($('bones').checked));
  $('reset-view').addEventListener('click', () => state.viewer?.resetCamera());
  document.addEventListener('keydown', (e) => {
    if (e.code !== 'Space' || /INPUT|SELECT|BUTTON|SUMMARY/.test(document.activeElement?.tagName)) return;
    e.preventDefault();
    togglePlay();
  });
}

async function main() {
  wire();
  try {
    state.viewer = new Viewer($('view'));
  } catch (error) {
    console.error(error);
    $('view').append(element('p', 'The 3D preview needs WebGL 2. Downloads still work.', 'empty'));
  }
  state.hw = await detectHardware();
  const { hw } = state;
  const vram = hw.vramGB ? ` ${Math.round(hw.vramGB)} GB` : '';
  $('hardware').textContent = `${hw.delegate === 'GPU' ? `GPU: ${hw.gpu}${vram}` : 'CPU mode'} · ${hw.cores} threads · ${TIERS[hw.tier].label} quality`;
  $('hardware').title = hw.hint ?? '';
  $('quality').append(new Option(`Auto (${TIERS[hw.tier].label})`, 'auto'),
    ...Object.entries(TIERS).map(([key, tier]) => new Option(tier.label, key)));
  applyTier();
  useMannequin();
  if (hw.hint) status(hw.hint);
  updateButtons();
  loop();
}

main().catch((error) => fail(error, 'The app could not start'));
