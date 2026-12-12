import { extname } from 'node:path';
import { workspaceFilePathSchema } from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from './context.js';
import { chiefMessage, machine, message } from './db/schema.js';
import { pairedDeviceIdOf } from './lib/token-auth.js';
import { zodJson } from './routes-helpers.js';
import { eligibleFileSource, sameFileSource } from './services/file-source.js';
import { isChiefConversation } from './services/machine-deps.js';
import { messageFileReferences } from './services/message-file-references.js';
import { pairedDeviceExists } from './services/paired-devices.js';
import { requireTeamConversation } from './services/tool-guards.js';
import {
  type RawFileRangeSpec,
  requestWorkspaceFile,
  requestWorkspaceFileRaw,
} from './services/workspace-file-read.js';

const requestSchema = z.strictObject({ path: workspaceFilePathSchema });

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.pdf': 'application/pdf',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
};

const SANDBOXED_EXTS = new Set(['.svg', '.html', '.htm']);

function contentTypeForPath(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

function parseSingleByteRange(
  header: string | undefined,
): { ok: true; range: RawFileRangeSpec } | { ok: false } {
  if (header === undefined || header.trim() === '') return { ok: true, range: {} };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return { ok: false };
  const [, startStr, endStr] = match;
  if (startStr === '' && endStr === '') return { ok: false };
  if (startStr === '') {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { ok: false };
    return { ok: true, range: { rangeSuffix: suffix } };
  }
  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0) return { ok: false };
  if (endStr === '') return { ok: true, range: { rangeStart: start } };
  const end = Number(endStr);
  if (!Number.isSafeInteger(end) || end < start) return { ok: false };
  return { ok: true, range: { rangeStart: start, rangeEnd: end } };
}

function makeSourceFinder(
  ctx: AppContext,
  conversationId: string,
  messageId: string,
  teamId: string,
  path: string,
) {
  return () => {
    requireTeamConversation(ctx.db, conversationId, teamId);
    const row = isChiefConversation(conversationId)
      ? ctx.db
          .select()
          .from(chiefMessage)
          .where(and(eq(chiefMessage.threadId, conversationId), eq(chiefMessage.id, messageId)))
          .get()
      : ctx.db
          .select()
          .from(message)
          .where(and(eq(message.conversationId, conversationId), eq(message.id, messageId)))
          .get();
    if (row?.role !== 'assistant' || !eligibleFileSource(row.fileSource)) return undefined;
    return messageFileReferences(row.content).includes(path) ? row.fileSource : undefined;
  };
}

function isStillAuthorized(
  ctx: AppContext,
  c: Context,
  findSource: () => ReturnType<ReturnType<typeof makeSourceFinder>>,
  source: NonNullable<ReturnType<ReturnType<typeof makeSourceFinder>>>,
): boolean {
  const deviceId = pairedDeviceIdOf(c);
  if (deviceId !== null && !pairedDeviceExists(ctx.db, deviceId)) return false;
  return sameFileSource(findSource(), source);
}

export function createMessageFileRoutes(ctx: AppContext) {
  return new Hono()
    .post('/api/conversations/:id/messages/:messageId/file', zodJson(requestSchema), async (c) => {
      c.header('Cache-Control', 'no-store');
      const conversationId = c.req.param('id');
      const messageId = c.req.param('messageId');
      const { path } = c.req.valid('json');
      const teamId = ctx.team.id;
      const findSource = makeSourceFinder(ctx, conversationId, messageId, teamId, path);
      const source = findSource();
      if (!source) return c.json({ status: 'unavailable' }, 404);
      const runner = ctx.db
        .select({ capabilities: machine.capabilities })
        .from(machine)
        .where(
          and(
            eq(machine.id, source.machineId),
            eq(machine.teamId, teamId),
            isNull(machine.retiredAt),
          ),
        )
        .get();
      const finishRead = (result: Awaited<ReturnType<typeof requestWorkspaceFile>>) => {
        if (result.status === 'ok') {
          if (!isStillAuthorized(ctx, c, findSource, source)) {
            return c.json({ status: 'unavailable' }, 404);
          }
          return c.json(result);
        }
        return c.json(
          result,
          result.status === 'gone' ? 404 : result.status === 'unsupported' ? 415 : 503,
        );
      };
      if (!runner || !ctx.machineHub.isConnected(source.machineId)) {
        return c.json({ status: 'offline' }, 503);
      }
      const result = await requestWorkspaceFile(
        ctx.machineHub,
        { teamId, machineId: source.machineId, workspace: source.workspace },
        path,
        c.req.raw.signal,
      );
      return finishRead(result);
    })
    .get('/api/conversations/:id/messages/:messageId/file/raw', async (c) => {
      c.header('Cache-Control', 'no-store');
      const conversationId = c.req.param('id');
      const messageId = c.req.param('messageId');
      const parsedPath = workspaceFilePathSchema.safeParse(c.req.query('path') ?? '');
      if (!parsedPath.success) {
        return c.json({ status: 'unavailable' }, 400);
      }
      const path = parsedPath.data;
      const teamId = ctx.team.id;
      const findSource = makeSourceFinder(ctx, conversationId, messageId, teamId, path);
      const source = findSource();
      if (!source) return c.json({ status: 'unavailable' }, 404);
      const runner = ctx.db
        .select({ capabilities: machine.capabilities })
        .from(machine)
        .where(
          and(
            eq(machine.id, source.machineId),
            eq(machine.teamId, teamId),
            isNull(machine.retiredAt),
          ),
        )
        .get();
      if (!runner || !ctx.machineHub.isConnected(source.machineId)) {
        return c.json({ status: 'offline' }, 503);
      }

      const parsedRange = parseSingleByteRange(c.req.header('range'));
      if (!parsedRange.ok) {
        return new Response(null, {
          status: 416,
          headers: {
            'Cache-Control': 'no-store',
            'Accept-Ranges': 'bytes',
          },
        });
      }

      const outcome = await requestWorkspaceFileRaw(
        ctx.machineHub,
        { teamId, machineId: source.machineId, workspace: source.workspace },
        path,
        parsedRange.range,
        c.req.raw.signal,
      );

      if (outcome.status === 'ok') {
        if (!isStillAuthorized(ctx, c, findSource, source)) {
          outcome.cancel();
          return c.json({ status: 'unavailable' }, 404);
        }
        const byteLength =
          outcome.totalSize === 0 && !outcome.partial ? 0 : outcome.end - outcome.start + 1;
        const headers = new Headers({
          'Cache-Control': 'no-store',
          'Content-Type': contentTypeForPath(path),
          'Content-Length': String(byteLength),
          'Accept-Ranges': 'bytes',
          'X-Content-Type-Options': 'nosniff',
        });
        if (SANDBOXED_EXTS.has(extname(path).toLowerCase())) {
          headers.set('Content-Security-Policy', 'sandbox');
        }
        if (outcome.partial) {
          headers.set(
            'Content-Range',
            `bytes ${outcome.start}-${outcome.end}/${outcome.totalSize}`,
          );
        }
        return new Response(outcome.body, {
          status: outcome.partial ? 206 : 200,
          headers,
        });
      }

      if (outcome.status === 'range-not-satisfiable') {
        return new Response(null, {
          status: 416,
          headers: {
            'Cache-Control': 'no-store',
            'Accept-Ranges': 'bytes',
            'Content-Range': `bytes */${outcome.totalSize}`,
          },
        });
      }

      return c.json(
        outcome,
        outcome.status === 'gone' ? 404 : outcome.status === 'unsupported' ? 415 : 503,
      );
    });
}
