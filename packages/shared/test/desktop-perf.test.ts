import { describe, expect, it } from 'vitest';
import { desktopPerfReportSchema } from '../src/desktop-perf.js';

const report = {
  client: 'native',
  appVersion: '0.1.1',
  nshVersion: '0.10.0',
  startMs: 700,
  jsStallMaxMs: 12,
  droppedMax: 0,
  fpsMin: 58,
  memoryMaxBytes: 1,
  memoryLastBytes: 1,
  windowSec: 600,
  webViewOpenSec: 0,
};

describe('desktop perf report', () => {
  it('accepts a native report and refuses extra fields (no user data rides along)', () => {
    expect(desktopPerfReportSchema.safeParse(report).success).toBe(true);
    expect(desktopPerfReportSchema.safeParse({ ...report, route: '/app/secret' }).success).toBe(
      false,
    );
    expect(desktopPerfReportSchema.safeParse({ ...report, droppedMax: 2 }).success).toBe(false);
  });
});
