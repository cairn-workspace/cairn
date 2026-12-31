import { feedbackSubmitBodySchema } from '@cairn/shared';
import { Hono } from 'hono';
import { pairedDeviceIdOf } from '../lib/token-auth.js';
import type { AppContext } from '../system/context.js';
import {
  collectSanitizedDiagnostics,
  getFeedbackStatus,
  submitFeedbackReport,
} from '../system/feedback.js';
import { zodJson } from './helpers.js';

const FEEDBACK_WINDOW_MS = 60_000;
const FEEDBACK_MAX_PER_WINDOW = 20;
const MAX_TRACKED_CALLERS = 2_000;

export function createFeedbackRoutes(ctx: AppContext) {
  const feedbackHits = new Map<string, number[]>();

  return new Hono()
    .post('/api/feedback', zodJson(feedbackSubmitBodySchema), async (c) => {
      c.header('cache-control', 'no-store');
      const callerKey = pairedDeviceIdOf(c) ?? ctx.user.id;
      const now = Date.now();
      if (feedbackHits.size > MAX_TRACKED_CALLERS) {
        for (const [key, times] of feedbackHits) {
          if (times.every((ts) => now - ts >= FEEDBACK_WINDOW_MS)) feedbackHits.delete(key);
        }
        while (feedbackHits.size > MAX_TRACKED_CALLERS) {
          const oldest = feedbackHits.keys().next().value;
          if (oldest === undefined) break;
          feedbackHits.delete(oldest);
        }
      }
      const recent = (feedbackHits.get(callerKey) ?? []).filter(
        (ts) => now - ts < FEEDBACK_WINDOW_MS,
      );
      if (recent.length >= FEEDBACK_MAX_PER_WINDOW) {
        return c.json({ error: 'too many feedback submissions' }, 429);
      }
      recent.push(now);
      feedbackHits.set(callerKey, recent);

      const result = await submitFeedbackReport({
        db: ctx.db,
        teamId: ctx.team.id,
        body: c.req.valid('json'),
        homeDir: ctx.homeDir,
        dataDir: ctx.dataDir ?? ctx.homeDir,
        localAppDataDir: process.env.LOCALAPPDATA ?? null,
        ...(ctx.feedbackEndpoint !== undefined ? { endpoint: ctx.feedbackEndpoint } : {}),
        ...(ctx.feedbackFetch !== undefined ? { fetchImpl: ctx.feedbackFetch } : {}),
        ...(ctx.feedbackSyncTimeoutMs !== undefined
          ? { syncTimeoutMs: ctx.feedbackSyncTimeoutMs }
          : {}),
        extraSecrets: typeof ctx.authToken === 'string' ? [ctx.authToken] : [],
      });
      if (result.httpStatus === 422) {
        return c.json(result.body, 422);
      }
      return c.json(result.body, 201);
    })
    .get('/api/feedback/logs', (c) => {
      c.header('cache-control', 'no-store');
      const logs = collectSanitizedDiagnostics({
        homeDir: ctx.homeDir,
        dataDir: ctx.dataDir ?? ctx.homeDir,
        localAppDataDir: process.env.LOCALAPPDATA ?? null,
        extraSecrets: typeof ctx.authToken === 'string' ? [ctx.authToken] : [],
      });
      return c.json({ logs, sanitized: true as const }, 200);
    })
    .get('/api/feedback/:reportId', (c) => {
      c.header('cache-control', 'no-store');
      const status = getFeedbackStatus({
        db: ctx.db,
        teamId: ctx.team.id,
        reportId: c.req.param('reportId'),
      });
      if (!status) return c.json({ error: 'feedback report not found' }, 404);
      return c.json(status, 200);
    });
}
