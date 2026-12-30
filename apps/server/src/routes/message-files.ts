import { workspaceFilePathSchema } from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { chiefMessage, machine, message } from '../db/schema.js';
import { pairedDeviceIdOf } from '../lib/token-auth.js';
import { messageFileReferences } from '../services/conversations/message-file-references.js';
import { isChiefConversation } from '../services/machines/machine-deps.js';
import { pairedDeviceExists } from '../services/machines/paired-devices.js';
import { eligibleFileSource, sameFileSource } from '../services/projects/file-source.js';
import { requireTeamConversation } from '../services/tasks/tool-guards.js';
import { requestWorkspaceFile } from '../services/tasks/workspace-file-read.js';
import type { AppContext } from '../system/context.js';
import { zodJson } from './helpers.js';

const requestSchema = z.strictObject({ path: workspaceFilePathSchema });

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
  return new Hono().post(
    '/api/conversations/:id/messages/:messageId/file',
    zodJson(requestSchema),
    async (c) => {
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
    },
  );
}
