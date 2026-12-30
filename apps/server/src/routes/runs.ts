import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { runListQuerySchema } from '@cairn/shared';
import { Hono } from 'hono';
import { attachmentDownloadDisposition } from '../lib/attachment-disposition.js';
import { listRuns, readRunTrace } from '../services/oar/run-trace.js';
import type { AppContext } from '../system/context.js';
import { requireTeam, zodQuery } from './helpers.js';

const NO_STORE = { 'cache-control': 'no-store' };

export function createRunRoutes(ctx: AppContext) {
  return new Hono()
    .get('/api/teams/:id/runs/:runId', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const download = c.req.query('download') === '1';
      const trace = readRunTrace(ctx.db, teamId, c.req.param('runId'), download, {
        streamsDir: join(ctx.homeDir, 'streams'),
      });
      if (!download) {
        const etag = `"${createHash('sha256').update(JSON.stringify(trace)).digest('hex')}"`;
        const headers = { ...NO_STORE, etag };
        if (
          c.req
            .header('if-none-match')
            ?.split(',')
            .some((value) => value.trim() === etag)
        )
          return new Response(null, { status: 304, headers });
        return c.json(trace, 200, headers);
      }
      return new Response(`${JSON.stringify(trace, null, 2)}\n`, {
        headers: {
          ...NO_STORE,
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': attachmentDownloadDisposition(`cairn-run-${trace.id}.json`),
        },
      });
    })
    .get('/api/teams/:id/runs', zodQuery(runListQuerySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const query = c.req.valid('query');
      return c.json(
        listRuns(
          ctx.db,
          teamId,
          {
            thread: query.thread,
            todo: query.todo,
            limit: query.limit,
            before: query.before,
            problems: query.problems === '1',
            includeCounts: query.includeCounts === '1',
          },
          { streamsDir: join(ctx.homeDir, 'streams') },
        ),
        200,
        NO_STORE,
      );
    });
}
