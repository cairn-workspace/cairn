import { randomUUID } from 'node:crypto';
import {
  browserActionSchema,
  browserFileChooserBodySchema,
  type ComputerRecord,
  computerClipboardBodySchema,
  computerControlLeaseSchema,
  MAX_BROWSER_FILECHOOSER_FILE_BYTES,
  MAX_BROWSER_FILECHOOSER_TOTAL_BYTES,
  openComputerScreenSchema,
} from '@cairn/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { computer, machine } from '../db/schema.js';
import { conditionalGet } from '../lib/conditional-get.js';
import { HttpError } from '../lib/errors.js';
import { pairedDeviceIdOf } from '../lib/token-auth.js';
import {
  ensureMachineBrowser,
  readAgentBrowserActivity,
} from '../services/machines/agent-browser-computer.js';
import { browserScreensOf } from '../services/machines/browser-screen.js';
import { machineRowDisplayName } from '../services/machines/machine-display.js';
import type { AppContext } from '../system/context.js';
import { zodJson } from './helpers.js';

const leaseIdBodySchema = computerControlLeaseSchema.pick({ leaseId: true }).strict();
const FILECHOOSER_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

function validateFileChooserFiles(
  files: ReadonlyArray<{ name: string; contentBase64: string }>,
): void {
  let totalBytes = 0;
  for (const file of files) {
    const normalized = file.contentBase64.replace(/[\r\n\t ]+/g, '');
    if (normalized.length % 4 !== 0 || !FILECHOOSER_BASE64_RE.test(normalized)) {
      throw new HttpError(400, 'invalid base64 file content');
    }
    const bytes = Buffer.from(normalized, 'base64').byteLength;
    if (bytes > MAX_BROWSER_FILECHOOSER_FILE_BYTES) {
      throw new HttpError(400, 'file exceeds maximum allowed size');
    }
    totalBytes += bytes;
    if (totalBytes > MAX_BROWSER_FILECHOOSER_TOTAL_BYTES) {
      throw new HttpError(400, 'total upload size exceeds maximum allowed size');
    }
  }
}

export function createBrowserRoutes(ctx: AppContext) {
  const checkedTeam = (c: Context): string => {
    if (c.req.param('teamId') !== ctx.team.id) throw new HttpError(404, 'team not found');
    c.header('cache-control', 'no-store');
    c.header('referrer-policy', 'no-referrer');
    return ctx.team.id;
  };

  return new Hono()
    .get('/api/computers', conditionalGet(), (c) => {
      const rows = ctx.db
        .select({ row: computer, machineRow: machine })
        .from(computer)
        .innerJoin(machine, eq(machine.id, computer.machineId))
        .where(
          and(
            eq(computer.teamId, ctx.team.id),
            eq(machine.teamId, ctx.team.id),
            inArray(computer.kind, ['browser', 'desktop']),
          ),
        )
        .all();
      const computers: ComputerRecord[] = rows.map(({ row, machineRow }) => ({
        id: row.id,
        kind: row.kind,
        scopeKey: row.scopeKey,
        state: machineRow.online ? row.state : 'stopped',
        controlHolder: row.controlHolder,
        handoffReason: row.handoffReason,
        machine: {
          id: machineRow.id,
          name: machineRowDisplayName(machineRow),
          online: machineRow.online,
          capabilities: machineRow.capabilities,
        },
        activity:
          row.kind === 'browser'
            ? readAgentBrowserActivity(ctx.db, row.scopeKey, row.machineId)
            : null,
      }));
      return c.json({ computers });
    })
    .post('/api/teams/:teamId/machines/:machineId/browser/ensure', async (c) => {
      const teamId = checkedTeam(c);
      const result = await ensureMachineBrowser(ctx, teamId, c.req.param('machineId'));
      return c.json(result, result.created ? 201 : 200);
    })
    .use('/api/teams/:teamId/computers/:computerId/*', async (c, next) => {
      if (!['POST', 'PATCH', 'DELETE'].includes(c.req.method)) return next();
      if (!/^application\/json(?:\s*;|$)/i.test(c.req.header('content-type') ?? '')) {
        throw new HttpError(415, 'browser control requires an application/json request');
      }
      return next();
    })
    .post(
      '/api/teams/:teamId/computers/:computerId/screen',
      zodJson(openComputerScreenSchema),
      (c) => {
        const teamId = checkedTeam(c);
        const body = c.req.valid('json');
        return c.json(
          browserScreensOf(ctx).open(
            teamId,
            ctx.user.id,
            c.req.param('computerId'),
            body,
            pairedDeviceIdOf(c),
          ),
          201,
        );
      },
    )
    .post('/api/teams/:teamId/computers/:computerId/control', (c) => {
      const teamId = checkedTeam(c);
      return c.json(
        browserScreensOf(ctx).acquireControl(teamId, ctx.user.id, c.req.param('computerId')),
        201,
      );
    })
    .patch('/api/teams/:teamId/computers/:computerId/control', zodJson(leaseIdBodySchema), (c) => {
      const teamId = checkedTeam(c);
      const { leaseId } = c.req.valid('json');
      return c.json(
        browserScreensOf(ctx).renewControl(teamId, ctx.user.id, c.req.param('computerId'), leaseId),
      );
    })
    .delete('/api/teams/:teamId/computers/:computerId/control', zodJson(leaseIdBodySchema), (c) => {
      const teamId = checkedTeam(c);
      const { leaseId } = c.req.valid('json');
      browserScreensOf(ctx).releaseControl(teamId, ctx.user.id, c.req.param('computerId'), leaseId);
      return c.json({ released: true });
    })
    .post(
      '/api/teams/:teamId/computers/:computerId/browser-action',
      zodJson(browserActionSchema),
      (c) => {
        const teamId = checkedTeam(c);
        const computerId = c.req.param('computerId');
        const row = ctx.db
          .select({ row: computer })
          .from(computer)
          .innerJoin(machine, eq(machine.id, computer.machineId))
          .where(
            and(
              eq(computer.id, computerId),
              eq(computer.teamId, teamId),
              eq(machine.teamId, teamId),
            ),
          )
          .get()?.row;
        if (row?.kind !== 'browser') throw new HttpError(404, 'browser not found');
        if (!ctx.machineHub.isConnected(row.machineId)) {
          throw new HttpError(409, 'the browser host is not connected');
        }
        const action = c.req.valid('json');
        const sent = ctx.machineHub.sendToMachine(row.machineId, {
          type: 'browser.action',
          requestId: randomUUID(),
          scopeKey: row.scopeKey,
          action,
        });
        if (!sent) throw new HttpError(409, 'the browser host is not connected');
        return c.json({ ok: true as const });
      },
    )
    .post(
      '/api/teams/:teamId/computers/:computerId/clipboard',
      zodJson(computerClipboardBodySchema),
      (c) => {
        const teamId = checkedTeam(c);
        const computerId = c.req.param('computerId');
        const body = c.req.valid('json');
        browserScreensOf(ctx).renewControl(teamId, ctx.user.id, computerId, body.leaseId);
        const row = ctx.db
          .select({ row: computer })
          .from(computer)
          .innerJoin(machine, eq(machine.id, computer.machineId))
          .where(
            and(
              eq(computer.id, computerId),
              eq(computer.teamId, teamId),
              eq(machine.teamId, teamId),
            ),
          )
          .get()?.row;
        if (row === undefined) throw new HttpError(404, 'computer not found');
        if (!ctx.machineHub.isConnected(row.machineId)) {
          throw new HttpError(409, 'the computer host is not connected');
        }
        const sent = ctx.machineHub.sendToMachine(row.machineId, {
          type: 'computer.clipboard',
          text: body.text,
        });
        if (!sent) throw new HttpError(409, 'the computer host is not connected');
        return c.json({ ok: true as const });
      },
    )
    .post(
      '/api/teams/:teamId/computers/:computerId/filechooser',
      zodJson(browserFileChooserBodySchema),
      (c) => {
        const teamId = checkedTeam(c);
        const computerId = c.req.param('computerId');
        const body = c.req.valid('json');
        browserScreensOf(ctx).renewControl(teamId, ctx.user.id, computerId, body.leaseId);
        const row = ctx.db
          .select({ row: computer })
          .from(computer)
          .innerJoin(machine, eq(machine.id, computer.machineId))
          .where(
            and(
              eq(computer.id, computerId),
              eq(computer.teamId, teamId),
              eq(machine.teamId, teamId),
            ),
          )
          .get()?.row;
        if (row?.kind !== 'browser') throw new HttpError(404, 'browser not found');
        if (!ctx.machineHub.isConnected(row.machineId)) {
          throw new HttpError(409, 'the browser host is not connected');
        }
        const canceled = body.canceled === true;
        const files = body.files ?? [];
        if (!canceled && files.length === 0) {
          throw new HttpError(400, 'at least one file is required unless canceled');
        }
        if (!canceled) {
          validateFileChooserFiles(files);
        }
        const sent = ctx.machineHub.sendToMachine(row.machineId, {
          type: 'browser.filechooser.respond',
          requestId: body.requestId,
          scopeKey: row.scopeKey,
          canceled,
          files: canceled ? [] : files,
        });
        if (!sent) throw new HttpError(409, 'the browser host is not connected');
        return c.json({ ok: true as const });
      },
    );
}
