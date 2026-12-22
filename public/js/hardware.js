// Detects what this computer can do and picks matching processing settings.

export const TIERS = {
  fast: { label: 'Fast', pose: 'pose_landmarker_lite', longSide: 640, fps: 20, hands: false, face: false, shadows: false, pixelRatio: 1, shadowMap: 1024, videoHeight: 720 },
  balanced: { label: 'Balanced', pose: 'pose_landmarker_full', longSide: 960, fps: 30, hands: true, face: false, shadows: true, pixelRatio: 1.25, shadowMap: 1024, videoHeight: 720 },
  high: { label: 'High', pose: 'pose_landmarker_heavy', longSide: 1280, fps: 30, hands: true, face: true, shadows: true, pixelRatio: 2, shadowMap: 2048, videoHeight: 1080 },
  ultra: { label: 'Ultra', pose: 'pose_landmarker_heavy', longSide: 1920, fps: 60, hands: true, face: true, shadows: true, pixelRatio: 2, shadowMap: 4096, videoHeight: 1080 },
};

export function classifyGpu(renderer) {
  const r = renderer || '';
  if (!r) return 'unknown';
  if (/swiftshader|llvmpipe|softpipe|basic render|software/i.test(r)) return 'software';
  if (/apple m\d|apple gpu|angle metal renderer: apple/i.test(r)) return 'apple';
  if (/nvidia|geforce|quadro|\brtx\b|\bgtx\b|radeon (rx|pro)|\brx ?\d{3,4}\b|arc(\(tm\))? [ab]\d{3}/i.test(r)) return 'discrete';
  if (/intel|uhd|iris|radeon|vega|mali|adreno|powervr/i.test(r)) return 'integrated';
  return 'unknown';
}

/** "ANGLE (NVIDIA, NVIDIA GeForce RTX 3050 (0x25A2) Direct3D11 ..., D3D11)" -> short name */
export function gpuName(renderer) {
  let name = renderer || 'unknown GPU';
  const angle = name.match(/^ANGLE \([^,]+, (.+?)(?:, [^,]*)?\)$/);
  if (angle) name = angle[1];
  return name.replace(/\s*\(0x[0-9a-f]+\)/i, '').replace(/\s*(Direct3D|OpenGL|vs_\d).*$/i, '')
    .replace(/^ANGLE Metal Renderer: /, '').replace(/\((TM|R)\)/gi, '').trim();
}

function probeWebGl() {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2', { powerPreference: 'high-performance' });
    if (!gl) return { webgl2: false, renderer: '' };
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || '';
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return { webgl2: true, renderer };
  } catch {
    return { webgl2: false, renderer: '' };
  }
}

/** VRAM (GB) of the GPU the browser is using, according to the local server. */
function matchVram(gpus, kind, renderer) {
  const words = (s) => new Set((s || '').toLowerCase().match(/[a-z]+|\d+/g) ?? []);
  const wanted = words(gpuName(renderer));
  let best = null;
  let bestScore = 1;
  for (const gpu of gpus ?? []) {
    const score = [...words(gpu.name)].filter((w) => wanted.has(w)).length;
    if (score > bestScore && classifyGpu(gpu.name) === kind) { best = gpu; bestScore = score; }
  }
  return best?.vramMB ? best.vramMB / 1024 : null;
}

export function pickTier(hw) {
  if (hw.gpuKind === 'software') return hw.cores >= 8 ? 'balanced' : 'fast';
  if (hw.gpuKind === 'discrete') {
    if (hw.vramGB !== null && hw.vramGB < 3) return 'balanced';
    return hw.vramGB >= 7.5 ? 'ultra' : 'high';
  }
  if (hw.gpuKind === 'apple') return hw.cores >= 10 ? 'ultra' : 'high';
  return hw.cores >= 4 ? 'balanced' : 'fast';
}

export async function detectHardware() {
  const { webgl2, renderer } = probeWebGl();
  let server = null;
  try {
    const response = await fetch('api/system', { cache: 'no-store' });
    if (response.ok) server = await response.json();
  } catch { /* served by some other static server */ }
  const gpuKind = webgl2 ? classifyGpu(renderer) : 'software';
  const hw = {
    webgl2,
    renderer,
    gpuKind,
    gpu: webgl2 ? gpuName(renderer) : 'no WebGL2',
    cores: navigator.hardwareConcurrency || server?.cores || 4,
    ramGB: server?.ramGB ?? navigator.deviceMemory ?? null,
    vramGB: matchVram(server?.gpus, gpuKind, renderer),
    server,
    delegate: webgl2 && gpuKind !== 'software' && typeof OffscreenCanvas !== 'undefined' ? 'GPU' : 'CPU',
    hint: null,
  };
  if (gpuKind !== 'discrete' && server?.gpus?.some((g) => classifyGpu(g.name) === 'discrete')) {
    hw.hint = 'This computer has a dedicated graphics card, but the browser is not using it. Set your browser to "High performance" in the system graphics settings for much faster processing.';
  } else if (gpuKind === 'software') {
    hw.hint = 'No graphics acceleration detected, so everything runs on the CPU. It works, just more slowly.';
  }
  hw.tier = pickTier(hw);
  return hw;
}

/** Tier values adjusted to what actually works well on this machine. */
export function settingsFor(name, hw) {
  const tier = TIERS[name] ?? TIERS[hw.tier];
  const cpu = hw.delegate === 'CPU';
  return {
    ...tier,
    delegate: hw.delegate,
    hands: tier.hands && !(cpu && name !== 'high' && name !== 'ultra'),
    shadows: tier.shadows && hw.gpuKind !== 'software',
    pixelRatio: hw.gpuKind === 'software' ? 1 : tier.pixelRatio,
  };
}
