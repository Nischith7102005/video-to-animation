import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyGpu, gpuName, pickTier, settingsFor } from '../public/js/hardware.js';

test('classifies GPU renderers accurately', () => {
  assert.equal(classifyGpu(''), 'unknown');
  assert.equal(classifyGpu('SwiftShader'), 'software');
  assert.equal(classifyGpu('llvmpipe (LLVM 15.0)'), 'software');
  assert.equal(classifyGpu('ANGLE Metal Renderer: Apple M2 Pro'), 'apple');
  assert.equal(classifyGpu('ANGLE (NVIDIA, NVIDIA GeForce RTX 3050 (0x25A2) Direct3D11, D3D11)'), 'discrete');
  assert.equal(classifyGpu('AMD Radeon RX 6600'), 'discrete');
  assert.equal(classifyGpu('Intel(R) Iris(R) Xe Graphics'), 'integrated');
});

test('shortens ANGLE GPU names', () => {
  assert.equal(
    gpuName('ANGLE (NVIDIA, NVIDIA GeForce RTX 3050 (0x25A2) Direct3D11 vs_5_0, D3D11)'),
    'NVIDIA GeForce RTX 3050',
  );
  assert.equal(gpuName('ANGLE Metal Renderer: Apple M3'), 'Apple M3');
});

test('picks hardware tiers for CPU, 4GB GPU, and high-end GPUs', () => {
  assert.equal(pickTier({ gpuKind: 'software', cores: 4, vramGB: null }), 'fast');
  assert.equal(pickTier({ gpuKind: 'software', cores: 8, vramGB: null }), 'balanced');
  assert.equal(pickTier({ gpuKind: 'discrete', cores: 6, vramGB: 2 }), 'balanced');
  assert.equal(pickTier({ gpuKind: 'discrete', cores: 6, vramGB: 4 }), 'high');
  assert.equal(pickTier({ gpuKind: 'discrete', cores: 8, vramGB: 8 }), 'ultra');
  assert.equal(pickTier({ gpuKind: 'apple', cores: 8, vramGB: null }), 'high');
  assert.equal(pickTier({ gpuKind: 'apple', cores: 10, vramGB: null }), 'ultra');
  assert.equal(pickTier({ gpuKind: 'integrated', cores: 4, vramGB: null }), 'balanced');
  assert.equal(pickTier({ gpuKind: 'integrated', cores: 2, vramGB: null }), 'fast');
});

test('settingsFor adapts hands, shadows, and pixelRatio on CPU', () => {
  const cpuHw = { gpuKind: 'software', delegate: 'CPU', tier: 'fast' };
  const balanced = settingsFor('balanced', cpuHw);
  assert.equal(balanced.hands, false);
  assert.equal(balanced.shadows, false);
  assert.equal(balanced.pixelRatio, 1);

  const gpuHw = { gpuKind: 'discrete', delegate: 'GPU', tier: 'high' };
  const high = settingsFor('high', gpuHw);
  assert.equal(high.hands, true);
  assert.equal(high.face, true);
  assert.equal(high.shadows, true);
  assert.equal(high.pixelRatio, 2);
});
