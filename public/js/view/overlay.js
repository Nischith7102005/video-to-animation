// Draws the tracked skeleton (and the chosen actor) on top of the source video.
import { HAND_CONNECTIONS, POSE_CONNECTIONS } from '../tracking/landmarks.js';

export class Overlay {
  constructor(video, canvas) {
    this.video = video;
    this.canvas = canvas;
    this.context = canvas.getContext('2d');
  }

  /** The rectangle the video actually occupies inside its element (letterboxed). */
  #area() {
    const { clientWidth: w, clientHeight: h } = this.canvas;
    const vw = this.video.videoWidth || w;
    const vh = this.video.videoHeight || h;
    const scale = Math.min(w / vw, h / vh);
    return { x: (w - vw * scale) / 2, y: (h - vh * scale) / 2, w: vw * scale, h: vh * scale };
  }

  /** Mouse position -> normalised video coordinates, or null outside the picture. */
  toVideo(event) {
    const rect = this.canvas.getBoundingClientRect();
    const area = this.#area();
    const x = (event.clientX - rect.left - area.x) / area.w;
    const y = (event.clientY - rect.top - area.y) / area.h;
    return x >= 0 && x <= 1 && y >= 0 && y <= 1 ? { x, y } : null;
  }

  draw({ frame = null, hint = null } = {}) {
    const { canvas, context } = this;
    const ratio = window.devicePixelRatio || 1;
    const width = Math.round(canvas.clientWidth * ratio);
    const height = Math.round(canvas.clientHeight * ratio);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      this.drawn = null;
    }
    const key = [frame, hint, this.video.videoWidth, this.video.videoHeight];
    if (this.drawn?.every((value, i) => value === key[i])) return;
    this.drawn = key;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
    const area = this.#area();
    const px = (x) => area.x + x * area.w;
    const py = (y) => area.y + y * area.h;

    const lines = (points, stride, connections, color, size) => {
      context.strokeStyle = color;
      context.lineWidth = size;
      context.lineCap = 'round';
      context.beginPath();
      for (const [a, b] of connections) {
        if (stride === 4 && (points[a * 4 + 3] < 0.4 || points[b * 4 + 3] < 0.4)) continue;
        context.moveTo(px(points[a * stride]), py(points[a * stride + 1]));
        context.lineTo(px(points[b * stride]), py(points[b * stride + 1]));
      }
      context.stroke();
    };

    if (frame?.pose) {
      lines(frame.pose.norm, 4, POSE_CONNECTIONS, 'rgba(120,140,255,0.95)', 3);
      context.fillStyle = '#fff';
      for (let i = 11; i < 33; i++) {
        if (frame.pose.norm[i * 4 + 3] < 0.4) continue;
        context.beginPath();
        context.arc(px(frame.pose.norm[i * 4]), py(frame.pose.norm[i * 4 + 1]), 2.5, 0, 7);
        context.fill();
      }
      for (const side of ['left', 'right']) {
        const hand = frame.handsImage?.[side];
        if (hand) lines(hand, 2, HAND_CONNECTIONS, side === 'left' ? '#5ee0a0' : '#ffb45e', 1.5);
      }
    }
    if (hint) {
      context.strokeStyle = '#ffd166';
      context.lineWidth = 2;
      context.beginPath();
      context.arc(px(hint.x), py(hint.y), 11, 0, 7);
      context.moveTo(px(hint.x) - 16, py(hint.y));
      context.lineTo(px(hint.x) + 16, py(hint.y));
      context.moveTo(px(hint.x), py(hint.y) - 16);
      context.lineTo(px(hint.x), py(hint.y) + 16);
      context.stroke();
    }
  }
}
