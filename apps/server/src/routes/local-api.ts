import type { TeamRecord, UserRecord } from '@cairn/shared';
import {
  askUserAnswerBodySchema,
  chiefSendMessageBodySchema,
  LOCAL_API_BODY_LIMIT_BYTES,
  localApiApprovalRespondBodySchema,
  localApiMessageBodySchema,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Logger } from 'pino';
import type { Db } from '../db/client.js';
import { actionProposal, chiefMessage, chiefThread, project } from '../db/schema.js';
import type { VapidKeys } from '../integrations/notifications/push.js';
import { HttpError, notFound, parseWith } from '../lib/errors.js';
import { newRecordId } from '../lib/ids.js';
import type { KeySecretBox } from '../lib/secret-box.js';
import { matchesAuthToken } from '../lib/token-auth.js';
import { type Decision, proposalCardId } from '../runtime/actions/action-proposals.js';
import { findClientMessage } from '../services/conversations/client-message.js';
import { existingCoordinatorThread } from '../services/coordinator/coordinator-rows.js';
import { settleInteractionCard } from '../services/coordinator/interaction-card-settlement.js';
import {
  ensureChief,
  existingProjectChannelThread,
  sendChiefMessageFromComposer,
} from '../services/coordinator/service.js';
import type { MachineWakeHub } from '../services/machines/machine-wake-hub.js';
import type { OarApprovalSettlement } from '../services/oar/oar-control-plane-hooks.js';
import type { OarWorkerDispatchDeps } from '../services/oar/oar-worker-dispatch.js';
import { toProjectRecord } from '../services/projects/git.js';
import { listedProjects } from '../services/projects/project-scope.js';
import { runScheduleNow } from '../services/schedules/schedule-run.js';
import { listSchedules } from '../services/schedules/schedules.js';
import type { ConversationStreamHub, TeamStreamHub } from '../services/system/events.js';
import { listLocalApiPending } from '../services/system/local-api-pending.js';

export interface LocalApiAppDeps {
  db: Db;
  hub: TeamStreamHub;
  machineHub: MachineWakeHub;
  convHub?: ConversationStreamHub;
  secretBox: KeySecretBox;
  vapidKeys?: VapidKeys | null;
  user: UserRecord;
  team: TeamRecord;
  reposDir: string;
  dataDir?: string;
  attachmentsDir: string;
  oarWorkers?: (() => OarWorkerDispatchDeps) | undefined;
  syncOarApproval?: ((settled: OarApprovalSettlement) => Promise<void> | void) | undefined;
  logger?: Logger;
}

const APPROVAL_DECISION_MAP: Record<
  'accept' | 'decline' | 'allow-once' | 'refuse',
  Extract<Decision, 'allow-once' | 'refuse'>
> = {
  accept: 'allow-once',
  'allow-once': 'allow-once',
  decline: 'refuse',
  refuse: 'refuse',
};

async function readLocalJson(c: Context): Promise<unknown> {
  const contentType = c.req.header('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw new HttpError(415, 'Content-Type must be application/json');
  }
  const raw = await c.req.text();
  if (raw.length === 0) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Request body is not valid JSON');
  }
}

export function createLocalApiApp(
  deps: LocalApiAppDeps,
  options: { port: () => number; token: () => string | null },
): Hono {
  const app = new Hono();
  const svc = {
    db: deps.db,
    hub: deps.hub,
    machineHub: deps.machineHub,
    user: deps.user,
    vapidKeys: deps.vapidKeys,
    convHub: deps.convHub,
    reposDir: deps.reposDir,
    attachmentsDir: deps.attachmentsDir,
    box: deps.secretBox,
    oarWorkers: deps.oarWorkers,
  };

  app.use('*', async (c, next) => {
    c.header('cache-control', 'no-store');
    const origin = c.req.header('origin');
    const host = c.req.header('host');
    const expectedHost = `127.0.0.1:${options.port()}`;
    if (origin !== undefined || host !== expectedHost) {
      return c.json({ error: 'Forbidden' }, 403);
    }

    const activeToken = options.token();
    const match = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '');
    const provided = match?.[1] ?? null;
    if (activeToken === null || provided === null || !matchesAuthToken(activeToken, provided)) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    await next();
    deps.logger?.info(
      { component: 'local-api', method: c.req.method, path: c.req.path, status: c.res.status },
      'local-api request',
    );
    return undefined;
  });

  app.use(
    '/v1/*',
    bodyLimit({
      maxSize: LOCAL_API_BODY_LIMIT_BYTES,
      onError: (c) => c.json({ error: 'Request body too large' }, 413),
    }),
  );

  app.get('/v1/status', (c) =>
    c.json({
      ok: true,
      teamId: deps.team.id,
      port: options.port(),
    }),
  );

  app.get('/v1/projects', (c) => {
    const rows = deps.db
      .select()
      .from(project)
      .where(and(listedProjects(deps.team.id), isNull(project.archivedAt)))
      .all();
    return c.json(rows.map((row) => toProjectRecord(row, `http://127.0.0.1:${options.port()}`)));
  });

  app.get('/v1/schedules', (c) => c.json(listSchedules(svc, deps.team.id)));

  app.get('/v1/pending', (c) => c.json(listLocalApiPending(deps.db, deps.team.id, deps.convHub)));

  app.post('/v1/coordinator/messages', async (c) => {
    const parsed = parseWith(localApiMessageBodySchema, await readLocalJson(c), 'body');
    const clientMessageId = parsed.clientMessageId ?? `local-api-${newRecordId()}`;
    const body = parseWith(
      chiefSendMessageBodySchema,
      {
        threadId: parsed.threadId ?? null,
        content: parsed.text,
        projectId: parsed.projectId ?? null,
        clientMessageId,
        tz: parsed.tz,
      },
      'body',
    );
    const chiefRow = ensureChief(svc, deps.team.id);
    const globalThread = existingCoordinatorThread(svc, chiefRow);
    const replayInMain =
      body.threadId === null &&
      globalThread !== undefined &&
      findClientMessage(deps.db, globalThread.id, body.clientMessageId) !== undefined;
    const channel =
      body.threadId !== null || body.projectId == null || replayInMain
        ? null
        : existingProjectChannelThread(svc, deps.team.id, body.projectId);
    const target =
      body.threadId !== null || body.projectId == null || replayInMain || channel === null
        ? body
        : { ...body, threadId: channel.id };

    const { result, replayed } = sendChiefMessageFromComposer(svc, deps.team.id, target, {
      turnOrigin: 'woken',
    });
    if (!replayed) {
      deps.convHub?.publishMessage(
        result.thread.id,
        { ...result.message },
        undefined,
        body.clientMessageId,
      );
    }
    return c.json(
      {
        ok: true,
        threadId: result.thread.id,
        messageId: result.message.id,
        clientMessageId: result.message.clientMessageId ?? clientMessageId,
        replayed,
      },
      202,
    );
  });

  app.post('/v1/schedules/:scheduleId/run', (c) => {
    const record = runScheduleNow(svc, deps.team.id, c.req.param('scheduleId'));
    return c.json({ ok: true, schedule: record }, 202);
  });

  app.post('/v1/questions/:questionId/answer', async (c) => {
    const { answers } = parseWith(askUserAnswerBodySchema, await readLocalJson(c), 'body');
    const questionId = c.req.param('questionId');
    const row = deps.db
      .select({ id: chiefMessage.id, threadId: chiefMessage.threadId })
      .from(chiefMessage)
      .innerJoin(chiefThread, eq(chiefThread.id, chiefMessage.threadId))
      .where(and(eq(chiefMessage.id, questionId), eq(chiefThread.teamId, deps.team.id)))
      .get();
    if (row === undefined) throw notFound(`question ${questionId}`);
    const settled = await settleInteractionCard(
      {
        ...svc,
        reposDir: deps.reposDir,
        ...(deps.dataDir !== undefined ? { dataDir: deps.dataDir } : {}),
        ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
        ...(deps.oarWorkers !== undefined ? { oarWorkers: deps.oarWorkers } : {}),
        ...(deps.syncOarApproval !== undefined ? { syncOarApproval: deps.syncOarApproval } : {}),
      },
      {
        kind: 'question',
        action: 'answer',
        teamId: deps.team.id,
        threadId: row.threadId,
        requestId: questionId,
        answers,
        decidedBy: 'local-api',
      },
    );
    return c.json({ ok: true, question: 'content' in settled ? settled.content : null });
  });

  app.post('/v1/approvals/:requestId/respond', async (c) => {
    const body = parseWith(localApiApprovalRespondBodySchema, await readLocalJson(c), 'body');
    const requestId = c.req.param('requestId');
    const proposal = deps.db
      .select()
      .from(actionProposal)
      .where(and(eq(actionProposal.id, requestId), eq(actionProposal.teamId, deps.team.id)))
      .get();
    if (proposal === undefined) throw notFound(`approval ${requestId}`);

    const cardRow = deps.db
      .select({ id: chiefMessage.id, threadId: chiefMessage.threadId })
      .from(chiefMessage)
      .where(eq(chiefMessage.id, proposalCardId(requestId)))
      .get();
    const decision = APPROVAL_DECISION_MAP[body.decision];

    const outcome = await settleInteractionCard(
      {
        ...svc,
        reposDir: deps.reposDir,
        ...(deps.dataDir !== undefined ? { dataDir: deps.dataDir } : {}),
        ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
        ...(deps.oarWorkers !== undefined ? { oarWorkers: deps.oarWorkers } : {}),
      },
      {
        kind: 'proposal',
        teamId: deps.team.id,
        proposalId: requestId,
        decision,
        decidedBy: 'local-api',
        viaCard: cardRow !== undefined,
        ...(cardRow !== undefined ? { cardRow } : {}),
      },
    );
    return c.json({ ok: true, status: outcome.kind === 'proposal' ? outcome.status : 'executed' });
  });

  app.notFound((c) => c.json({ error: 'Not found' }, 404));
  app.onError((err, c) => {
    if (err instanceof HttpError) {
      return c.json(
        {
          error: err.message,
          ...(err.reason !== undefined ? { reason: err.reason } : {}),
          ...err.fields,
        },
        err.status as 400,
      );
    }
    deps.logger?.warn({ component: 'local-api', err }, 'local-api unhandled error');
    return c.json({ error: 'Internal error' }, 500);
  });

  return app;
}
