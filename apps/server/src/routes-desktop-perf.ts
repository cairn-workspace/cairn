import { desktopPerfReportSchema, otelEnvironment, otelResourceAttributes } from '@cairn/shared';
import {
  createTracingPool,
  type OtlpTarget,
  otelConfigEnv,
  parseOtlpTarget,
} from '@cairn/shared/otel';
import { Hono } from 'hono';
import type { AppContext } from './context.js';
import { zodJson } from './routes-helpers.js';

const tracings = createTracingPool('cairn.desktop-perf');

function otlpTarget(env: NodeJS.ProcessEnv): OtlpTarget | null {
  try {
    return parseOtlpTarget(otelConfigEnv(env));
  } catch {
    return null;
  }
}

export function createDesktopPerfRoutes(_ctx: AppContext, env: NodeJS.ProcessEnv = process.env) {
  return new Hono()
    .get('/api/desktop-perf', (c) => {
      c.header('cache-control', 'no-store');
      return c.json({ enabled: otlpTarget(env) !== null });
    })
    .post('/api/desktop-perf', zodJson(desktopPerfReportSchema), (c) => {
      c.header('cache-control', 'no-store');
      const target = otlpTarget(env);
      if (target === null) return c.body(null, 204);
      const report = c.req.valid('json');
      const environment = otelEnvironment(otelConfigEnv(env));
      const now = Date.now();
      tracings.get(target, otelResourceAttributes(environment), environment).record([
        {
          name: 'cairn.desktop.perf',
          kind: 'internal',
          startMs: now - report.windowSec * 1000,
          endMs: now,
          attributes: {
            'cairn.desktop.client': report.client,
            'cairn.desktop.app_version': report.appVersion,
            'cairn.desktop.nsh_version': report.nshVersion,
            'cairn.desktop.start_ms': report.startMs,
            'cairn.desktop.js_stall_max_ms': report.jsStallMaxMs,
            'cairn.desktop.dropped_max': report.droppedMax,
            'cairn.desktop.fps_min': report.fpsMin,
            'cairn.desktop.memory_max_bytes': report.memoryMaxBytes,
            'cairn.desktop.memory_last_bytes': report.memoryLastBytes,
            'cairn.desktop.web_view_open_sec': report.webViewOpenSec,
          },
        },
      ]);
      return c.body(null, 204);
    });
}
