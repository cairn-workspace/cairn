import type { DesktopPerfReport } from '@cairn/shared';

export interface PerfSample {
  fps: number;
  dropped: number;
  memory: number | null;
}

export interface TelemetryMeta {
  appVersion: string;
  nshVersion: string;
  startMs: number;
}

export function createTelemetrySampler(meta: TelemetryMeta, nowMs: () => number) {
  let samples = 0;
  let droppedMax = 0;
  let fpsMin = Number.POSITIVE_INFINITY;
  let memoryMax = 0;
  let memoryLast = 0;
  let jsStallMax = 0;
  let webViewOpenSec = 0;
  let windowStart = nowMs();
  return {
    sample(sample: PerfSample, webViewOpen: boolean): void {
      samples += 1;
      droppedMax = Math.max(droppedMax, sample.dropped);
      if (sample.fps > 0) fpsMin = Math.min(fpsMin, sample.fps);
      if (sample.memory !== null) {
        memoryMax = Math.max(memoryMax, sample.memory);
        memoryLast = sample.memory;
      }
      if (webViewOpen) webViewOpenSec += 1;
    },
    stall(lagMs: number): void {
      jsStallMax = Math.max(jsStallMax, lagMs);
    },
    report(): DesktopPerfReport | null {
      if (samples === 0) return null;
      const now = nowMs();
      const report: DesktopPerfReport = {
        client: 'native',
        appVersion: meta.appVersion,
        nshVersion: meta.nshVersion,
        startMs: meta.startMs,
        jsStallMaxMs: Math.round(jsStallMax * 10) / 10,
        droppedMax: Math.min(1, Math.max(0, droppedMax)),
        fpsMin: Number.isFinite(fpsMin) ? Math.round(fpsMin * 10) / 10 : 0,
        memoryMaxBytes: Math.round(memoryMax),
        memoryLastBytes: Math.round(memoryLast),
        windowSec: Math.max(1, Math.round((now - windowStart) / 1000)),
        webViewOpenSec,
      };
      samples = 0;
      droppedMax = 0;
      fpsMin = Number.POSITIVE_INFINITY;
      memoryMax = 0;
      jsStallMax = 0;
      webViewOpenSec = 0;
      windowStart = now;
      return report;
    },
  };
}

export const TELEMETRY_INTERVAL_MS = 10 * 60 * 1000;
