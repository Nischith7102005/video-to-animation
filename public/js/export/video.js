// Records the animated 3D view (optionally next to the source video).
import { seek } from '../tracking/tracker.js';

export function videoMimeType() {
  const types = ['video/mp4;codecs=avc1.640028', 'video/mp4;codecs=avc1', 'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus', 'video/webm'];
  return types.find((t) => globalThis.MediaRecorder?.isTypeSupported(t)) ?? null;
}

export async function recordVideo({ viewer, video, start, end, fps, height = 720, sideBySide = false, signal, onProgress }) {
  const mimeType = videoMimeType();
  if (!mimeType) throw new Error('This browser cannot record video. Use Chrome, Edge or Firefox.');
  const even = (v) => 2 * Math.round(v / 2);
  const videoAspect = video.videoWidth / video.videoHeight;
  const viewWidth = even(height * (sideBySide ? Math.max(videoAspect, 0.75) : 16 / 9));
  const sourceWidth = sideBySide ? even(height * videoAspect) : 0;
  const canvas = document.createElement('canvas');
  canvas.width = sourceWidth + viewWidth;
  canvas.height = height;
  const context = canvas.getContext('2d');

  const restore = viewer.beginCapture(viewWidth, height);
  const wasMuted = video.muted;
  const rate = video.playbackRate;
  const paint = () => {
    viewer.setTime(Math.max(0, video.currentTime - start));
    viewer.render();
    if (sideBySide) context.drawImage(video, 0, 0, sourceWidth, height);
    context.drawImage(viewer.canvas, sourceWidth, 0, viewWidth, height);
  };
  try {
    video.pause();
    video.playbackRate = 1;
    await seek(video, start);
    paint();
    const stream = canvas.captureStream(Math.min(60, Math.round(fps)));
    try {
      video.muted = false;
      for (const track of (video.captureStream ?? video.mozCaptureStream)?.call(video).getAudioTracks() ?? []) {
        stream.addTrack(track);
      }
    } catch { /* no audio is fine */ }
    const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: height >= 1080 ? 14e6 : 8e6 });
    const chunks = [];
    recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    const stopped = new Promise((resolve, reject) => {
      recorder.onstop = resolve;
      recorder.onerror = (e) => reject(e.error ?? new Error('recording failed'));
    });
    recorder.start(500);
    await video.play();
    await new Promise((resolve) => {
      const step = () => {
        if (signal?.aborted || video.ended || video.currentTime >= end - 1e-3 || video.paused) return resolve();
        paint();
        onProgress?.((video.currentTime - start) / Math.max(end - start, 1e-3));
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
    video.pause();
    recorder.stop();
    await stopped;
    stream.getTracks().forEach((t) => t.stop());
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    return { blob: new Blob(chunks, { type: mimeType.split(';')[0] }), extension: mimeType.includes('mp4') ? 'mp4' : 'webm' };
  } finally {
    video.muted = wasMuted;
    video.playbackRate = rate;
    restore();
  }
}
