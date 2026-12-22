// Offline (look-ahead) filters for per-frame series stored as flat arrays of
// `stride` numbers per frame.

/** Linear interpolation over frames where valid[t] is false (ends are held). */
export function interpolate(data, stride, valid) {
  const T = valid.length;
  const out = Float32Array.from(data);
  let previous = -1;
  for (let t = 0; t <= T; t++) {
    if (t < T && !valid[t]) continue;
    const next = t < T ? t : -1;
    for (let g = previous + 1; g < t; g++) {
      const a = previous >= 0 ? previous : next;
      const b = next >= 0 ? next : previous;
      if (a < 0) break;
      const w = a === b ? 0 : (g - a) / (b - a);
      for (let c = 0; c < stride; c++) out[g * stride + c] = data[a * stride + c] * (1 - w) + data[b * stride + c] * w;
    }
    previous = t;
  }
  return out;
}

/**
 * How much to trust each frame: 1 where observed or inside a short gap, fading
 * to 0 inside long gaps and beyond the first / last observation.
 */
export function presence(valid, maxGap, fade) {
  const T = valid.length;
  const before = new Int32Array(T).fill(1e9);
  const after = new Int32Array(T).fill(1e9);
  for (let t = 0, d = 1e9; t < T; t++) { d = valid[t] ? 0 : d + 1; before[t] = d; }
  for (let t = T - 1, d = 1e9; t >= 0; t--) { d = valid[t] ? 0 : d + 1; after[t] = d; }
  return Float32Array.from({ length: T }, (_, t) => {
    if (valid[t]) return 1;
    if (before[t] + after[t] - 1 <= maxGap) return 1;
    return Math.max(0, 1 - Math.min(before[t], after[t]) / Math.max(fade, 1));
  });
}

/** Removes single-frame spikes (3-sample median). */
export function median3(data, stride, valid) {
  const out = Float32Array.from(data);
  for (let t = 1; t < valid.length - 1; t++) {
    if (!valid[t - 1] || !valid[t] || !valid[t + 1]) continue;
    for (let c = 0; c < stride; c++) {
      const a = data[(t - 1) * stride + c];
      const b = data[t * stride + c];
      const d = data[(t + 1) * stride + c];
      out[t * stride + c] = Math.max(Math.min(a, b), Math.min(Math.max(a, b), d));
    }
  }
  return out;
}

/** Zero-lag Gaussian smoothing of every channel. sigma is in frames. */
export function gaussian(data, stride, sigma, weights = null) {
  const T = data.length / stride;
  const out = Float32Array.from(data);
  if (sigma < 0.3) return out;
  const radius = Math.ceil(sigma * 2.5);
  for (let t = 0; t < T; t++) {
    const lo = Math.max(0, t - radius);
    const hi = Math.min(T - 1, t + radius);
    for (let c = 0; c < stride; c++) {
      let sum = 0;
      let total = 0;
      for (let k = lo; k <= hi; k++) {
        const w = Math.exp(-((k - t) ** 2) / (2 * sigma * sigma)) * (weights ? weights[k] + 1e-3 : 1);
        sum += w * data[k * stride + c];
        total += w;
      }
      out[t * stride + c] = sum / total;
    }
  }
  return out;
}

/**
 * Smooths 3D points, less when they move fast (keeps punches and kicks crisp),
 * and leaning on confident observations.
 * @param confidence flat array T * points
 */
export function smoothPoints(data, points, { sigma, fps, confidence = null, fastSpeed = 0.8 }) {
  const stride = points * 3;
  const T = data.length / stride;
  const out = Float32Array.from(data);
  if (sigma < 0.3 || T < 3) return out;
  const coarse = gaussian(data, stride, 1);
  for (let p = 0; p < points; p++) {
    for (let t = 0; t < T; t++) {
      const a = Math.max(0, t - 2) * stride + p * 3;
      const b = Math.min(T - 1, t + 2) * stride + p * 3;
      const span = (b - a) / stride / fps;
      const speed = Math.hypot(coarse[b] - coarse[a], coarse[b + 1] - coarse[a + 1], coarse[b + 2] - coarse[a + 2]) / (span || 1);
      const s = sigma / (1 + speed / fastSpeed);
      if (s < 0.3) continue;
      const radius = Math.ceil(s * 2.5);
      let x = 0, y = 0, z = 0, total = 0;
      for (let k = Math.max(0, t - radius); k <= Math.min(T - 1, t + radius); k++) {
        const c = confidence ? confidence[k * points + p] ** 2 + 0.02 : 1;
        const w = c * Math.exp(-((k - t) ** 2) / (2 * s * s));
        const o = k * stride + p * 3;
        x += w * data[o];
        y += w * data[o + 1];
        z += w * data[o + 2];
        total += w;
      }
      out.set([x / total, y / total, z / total], t * stride + p * 3);
    }
  }
  return out;
}

export function percentile(values, q) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];
}
