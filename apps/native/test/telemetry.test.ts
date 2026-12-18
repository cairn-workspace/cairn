import { describe, expect, it } from 'vitest';
import { createTelemetrySampler } from '../src/core/telemetry.js';

describe('desktop telemetry sampler', () => {
  it('reports worst frame, stall and memory over the window, then starts a new window', () => {
    let now = 0;
    const sampler = createTelemetrySampler(
      { appVersion: '1', nshVersion: '0.10.0', startMs: 800 },
      () => now,
    );
    expect(sampler.report()).toBeNull();
    sampler.sample({ fps: 60, dropped: 0, memory: 100 }, false);
    sampler.sample({ fps: 41, dropped: 0.2, memory: 300 }, true);
    sampler.sample({ fps: 58, dropped: 0, memory: 200 }, true);
    sampler.stall(12);
    sampler.stall(47.26);
    now = 600_000;
    expect(sampler.report()).toEqual({
      client: 'native',
      appVersion: '1',
      nshVersion: '0.10.0',
      startMs: 800,
      jsStallMaxMs: 47.3,
      droppedMax: 0.2,
      fpsMin: 41,
      memoryMaxBytes: 300,
      memoryLastBytes: 200,
      windowSec: 600,
      webViewOpenSec: 2,
    });
    expect(sampler.report()).toBeNull();
  });
});
