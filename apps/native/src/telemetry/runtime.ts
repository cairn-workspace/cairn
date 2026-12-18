import type { DesktopPerfStatus } from '@cairn/shared';
import { effect, fpsEnabled, perfStats, setFpsEnabled, setFpsMode } from 'nsh';
import process from 'process';
import { deviceTokenFor } from '../core/hosts.js';
import { createTelemetrySampler, TELEMETRY_INTERVAL_MS } from '../core/telemetry.js';
import { hostFile } from '../shell/hostStore.js';
import { hostOrigin, webViewMounted } from '../shell/state.js';
import { NSH_VERSION, shellVersion } from '../shell/version.js';

const STALL_TICK_MS = 100;

export function startTelemetry(startedAtMs: number, firstFrameAtMs: () => number | null): void {
  const gate = process.env.CAIRN_NATIVE_GATE === '1';
  let sampler: ReturnType<typeof createTelemetrySampler> | null = null;
  const begin = () => {
    if (sampler !== null) return;
    const meta = {
      appVersion: shellVersion(),
      nshVersion: NSH_VERSION,
      startMs: Math.max(0, (firstFrameAtMs() ?? Date.now()) - startedAtMs),
    };
    sampler = createTelemetrySampler(meta, () => Date.now());
    setFpsEnabled(true);
    setFpsMode('hidden');
    let last = Date.now();
    setInterval(() => {
      const now = Date.now();
      sampler?.stall(Math.max(0, now - last - STALL_TICK_MS));
      last = now;
    }, STALL_TICK_MS);
    effect(() => {
      const stats = perfStats();
      if (stats !== null)
        sampler?.sample(
          { fps: stats.fps, dropped: stats.dropped, memory: stats.memory },
          webViewMounted(),
        );
    });
  };
  if (gate) {
    begin();
    return;
  }
  const origin = hostOrigin();
  if (origin === null) return;
  const token = deviceTokenFor(hostFile().hosts, origin);
  const headers: Record<string, string> =
    token === null ? {} : { authorization: `Bearer ${token}` };
  void fetch(`${origin}/api/desktop-perf`, { headers })
    .then(async (res) => (res.ok ? ((await res.json()) as DesktopPerfStatus) : { enabled: false }))
    .then((status) => {
      if (!status.enabled) return;
      begin();
      setInterval(() => {
        const report = sampler?.report() ?? null;
        if (report === null) return;
        void fetch(`${origin}/api/desktop-perf`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(report),
        });
      }, TELEMETRY_INTERVAL_MS);
    })
    .catch(() => {});
}

export { fpsEnabled };
