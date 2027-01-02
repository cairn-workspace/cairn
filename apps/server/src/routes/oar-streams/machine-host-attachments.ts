import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isReportName, MACHINE_API_ROUTES, parseConnectorToolName } from '@cairn/shared';
import { and, eq, isNull, or } from 'drizzle-orm';
import type { Hono } from 'hono';
import { attachment, chiefThread, machine, mcpConnector, project, todo } from '../../db/schema.js';
import { connectorToolDescriptorsForTeam } from '../../integrations/connector-broker.js';
import { recordSkillUses } from '../../integrations/skill-lifecycle.js';
import { listSkillFiles, readSkillFile, resolveLocalSkill } from '../../integrations/skills.js';
import { HttpError, parseWith } from '../../lib/errors.js';
import { attachOarWorkerFile } from '../../runtime/conversations/agent-attachments.js';
import { normalizeAttachmentIdRef } from '../../runtime/conversations/attachment-authorization.js';
import { expiredReport } from '../../runtime/conversations/attachments.js';
import { shrinkReportImages } from '../../runtime/conversations/report-images.js';
import { resolveOarTargetThread } from '../../runtime/oar/oar-control-plane-hooks.js';
import { grantWorkerAttachments } from '../../runtime/oar/oar-worker-dispatch.js';
import { oarStreamStoreOf } from '../../runtime/oar/oar-worker-dispatch-context.js';
import {
  surfaceWorkerSessionAttachments,
  wakeThreadOf,
} from '../../runtime/oar/oar-worker-todo-sync.js';
import { getTodo } from '../../runtime/tasks/todo-read.js';
import type { AppContext } from '../../system/context.js';
import { jsonBody } from '../helpers.js';
import {
  oarHostToolAttachmentBodySchema,
  oarHostToolAttachmentReadBodySchema,
  oarHostToolMentionReadBodySchema,
} from './schemas.js';
import {
  assertThreadInTeam,
  hostToolWorkerSession,
  machineRow,
  oarControlPlaneDepsOf,
} from './shared.js';

export function registerMachineOarHostAttachmentRoutes(app: Hono, ctx: AppContext): void {
  app.post(MACHINE_API_ROUTES.oarAttachmentsRead, async (c) => {
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(oarHostToolAttachmentReadBodySchema, await jsonBody(c), 'body');
    const bound = hostToolWorkerSession(ctx, runner, body);
    const cleanId = normalizeAttachmentIdRef(body.attachmentId);
    const meta = oarStreamStoreOf(ctx).readSessionMetadata(bound.id);
    const granted = meta?.grantedAttachmentIds ?? [];
    if (!granted.includes(cleanId)) {
      throw new HttpError(403, 'Attachment is not granted to this worker session');
    }
    const row = ctx.db
      .select()
      .from(attachment)
      .where(and(eq(attachment.id, cleanId), eq(attachment.teamId, runner.teamId)))
      .get();
    if (!row) throw new HttpError(404, `attachment ${cleanId} not found`);
    if (row.status === 'expired') throw expiredReport(row.fileName);
    if (row.status !== 'ready') {
      throw new HttpError(409, `attachment ${cleanId} is not ready`);
    }
    const path = join(ctx.attachmentsDir, row.storageKey);
    let buf: Buffer;
    try {
      buf = readFileSync(path);
    } catch {
      throw new HttpError(404, `attachment ${cleanId} file not found`);
    }
    const mimeType = row.mimeType;
    const isText =
      mimeType.startsWith('text/') ||
      mimeType === 'application/json' ||
      mimeType === 'application/xml' ||
      mimeType.endsWith('+json') ||
      mimeType.endsWith('+xml');
    if (isText) {
      return c.json({
        id: row.id,
        filename: row.fileName,
        mimeType,
        sizeBytes: row.sizeBytes,
        encoding: 'utf8',
        content: buf.toString('utf8'),
      });
    }
    return c.json({
      id: row.id,
      filename: row.fileName,
      mimeType,
      sizeBytes: row.sizeBytes,
      encoding: 'base64',
      content: buf.toString('base64'),
    });
  });

  app.post(MACHINE_API_ROUTES.oarMentionsRead, async (c) => {
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(oarHostToolMentionReadBodySchema, await jsonBody(c), 'body');
    hostToolWorkerSession(ctx, runner, body);
    const rawRef = body.ref?.trim() ?? '';
    const sep = rawRef.indexOf(':');
    const kind = body.kind ?? (sep > 0 ? rawRef.slice(0, sep) : undefined);
    const id = (body.id ?? (sep > 0 ? rawRef.slice(sep + 1) : rawRef)).trim();
    if (
      kind === undefined ||
      id === '' ||
      !['skill', 'project', 'machine', 'todo', 'app'].includes(kind)
    ) {
      throw new HttpError(
        400,
        "mention ref must be 'skill:<id>', 'project:<id>', 'machine:<id>', 'todo:<id>' or 'app:<slug>'",
      );
    }
    if (kind === 'skill') {
      const found = resolveLocalSkill(ctx.skillsDir, id);
      if (found === null) throw new HttpError(404, `skill ${id} not found`);
      recordSkillUses(ctx.db, [found.skill.id], Date.now());
      return c.json({
        kind: 'skill' as const,
        id: found.skill.id,
        name: found.skill.name,
        description: found.skill.description,
        content: readSkillFile(found.dir, 'SKILL.md') ?? '',
        files: listSkillFiles(found.dir),
      });
    }
    if (kind === 'app') {
      const row = ctx.db
        .select()
        .from(mcpConnector)
        .where(and(eq(mcpConnector.slug, id), eq(mcpConnector.teamId, runner.teamId)))
        .get();
      if (row === undefined) throw new HttpError(404, `app ${id} not found`);
      return c.json({
        kind: 'app' as const,
        id: row.slug,
        name: row.label,
        status: row.status,
        transport: row.transport,
        tools: connectorToolDescriptorsForTeam(ctx.db, runner.teamId)
          .map((tool) => tool.name)
          .filter((name) => parseConnectorToolName(name)?.slug === row.slug),
      });
    }
    if (kind === 'todo') {
      const row = ctx.db
        .select()
        .from(todo)
        .where(and(eq(todo.id, id), eq(todo.teamId, runner.teamId)))
        .get();
      if (row === undefined) throw new HttpError(404, `todo ${id} not found`);
      return c.json({
        kind: 'todo' as const,
        id: row.id,
        seqNum: row.seqNum,
        title: row.title,
        phase: row.phase,
        spec: row.spec,
        projectId: row.projectId,
      });
    }
    if (kind === 'project') {
      const row = ctx.db
        .select()
        .from(project)
        .where(and(eq(project.id, id), eq(project.teamId, runner.teamId)))
        .get();
      if (row === undefined) throw new HttpError(404, `project ${id} not found`);
      return c.json({
        kind: 'project' as const,
        id: row.id,
        name: row.name,
        description: row.description,
        repoUrl: row.githubRepo,
        localPath: row.localPath,
      });
    }
    const row = ctx.db
      .select()
      .from(machine)
      .where(
        and(
          eq(machine.teamId, runner.teamId),
          isNull(machine.retiredAt),
          or(eq(machine.id, id), eq(machine.name, id)),
        ),
      )
      .get();
    if (row === undefined) throw new HttpError(404, `machine ${id} not found`);
    return c.json({
      kind: 'machine' as const,
      id: row.id,
      name: row.name,
      online: ctx.machineHub?.isConnected(row.id) ?? false,
      capabilities: row.capabilities,
    });
  });

  app.post(MACHINE_API_ROUTES.oarAttachments, async (c) => {
    const runner = machineRow(ctx, c.get('authenticatedMachineId'));
    const body = parseWith(oarHostToolAttachmentBodySchema, await jsonBody(c), 'body');
    const bound = hostToolWorkerSession(ctx, runner, body);
    if (body.threadId !== undefined) assertThreadInTeam(ctx, runner.teamId, body.threadId);
    const contentBase64 = isReportName(body.fileName)
      ? await shrinkReportImages(body.contentBase64)
      : body.contentBase64;
    const linkedTodo = ctx.db
      .select({ id: todo.id })
      .from(todo)
      .where(and(eq(todo.latestBuildId, bound.id), eq(todo.teamId, runner.teamId)))
      .get();
    const attached = attachOarWorkerFile(
      { db: ctx.db, attachmentsDir: ctx.attachmentsDir, convHub: ctx.convHub },
      {
        sessionId: bound.id,
        requestId: body.requestId,
        todoId: linkedTodo?.id ?? null,
        threadId: body.threadId ?? null,
        fileName: body.fileName,
        ...(body.caption !== undefined ? { caption: body.caption } : {}),
        contentBase64,
      },
    );
    const controlDeps = oarControlPlaneDepsOf(ctx);
    grantWorkerAttachments(
      { db: ctx.db, store: controlDeps.store, teamId: runner.teamId },
      bound.id,
      { attachmentIds: [attached.id] },
    );
    const todoRecord = linkedTodo ? getTodo({ db: ctx.db, user: ctx.user }, linkedTodo.id) : null;
    const target =
      todoRecord !== null
        ? {
            id: wakeThreadOf(controlDeps, todoRecord, bound.parentChiefThreadId),
            projectId: todoRecord.projectId,
          }
        : body.threadId !== undefined
          ? {
              id: body.threadId,
              projectId:
                ctx.db
                  .select({ projectId: chiefThread.projectId })
                  .from(chiefThread)
                  .where(eq(chiefThread.id, body.threadId))
                  .get()?.projectId ?? null,
            }
          : resolveOarTargetThread(controlDeps, {
              teamId: runner.teamId,
              sessionId: bound.id,
              parentChiefThreadId: bound.parentChiefThreadId,
            });
    surfaceWorkerSessionAttachments(controlDeps, {
      sessionIds: [bound.id],
      teamId: runner.teamId,
      projectId: target.projectId ?? null,
      threadId: target.id,
    });
    return c.json(attached);
  });
}
