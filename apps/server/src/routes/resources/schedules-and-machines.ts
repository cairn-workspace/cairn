import {
  capabilitiesResponseSchema,
  createScheduleBodySchema,
  isDeprecatedPresetModel,
  machineDiskCleanupRequestBodySchema,
  PHASE_VALUES,
  patchMachineBodySchema,
  patchScheduleBodySchema,
  runnerUpdateAllRequestBodySchema,
  runnerUpdateRequestBodySchema,
  SSE_EVENT_TYPES,
  THINKING_LEVELS,
  updateScheduleBodySchema,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { machine, provider, schedule, team, todo } from '../../db/schema.js';
import { conditionalGet } from '../../lib/conditional-get.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { peerHostOf } from '../../lib/peer-host.js';
import { requestPeerOf } from '../../lib/request-origin.js';
import { pairedDeviceIdOf } from '../../lib/token-auth.js';
import { newWebhookToken } from '../../lib/webhook-token.js';
import { githubConnectionInstallUrl } from '../../services/integrations/github-connection-device.js';
import { githubAppOfDeps } from '../../services/integrations/mcp-servers.js';
import { requestMachineDiskCleanup } from '../../services/machines/machine-disk-cleanup.js';
import {
  listPendingEnrollments,
  publishEnrollmentsChanged,
  rejectEnrollment,
} from '../../services/machines/machine-enrollment.js';
import { deleteMachineRecord, revokeMachineToken } from '../../services/machines/machine-revoke.js';
import { machineRunningCount, toMachineRecord } from '../../services/machines/machines.js';
import { runnerUpdateOrchestratorOf } from '../../services/machines/runner-update-orchestrator.js';
import { search } from '../../services/memory/search.js';
import { probeGuiSession } from '../../services/projects/fs-pick.js';
import { outsideArchivedProject } from '../../services/projects/project-visibility.js';
import { clearTeamRuleMachinePins } from '../../services/providers/routing-rules.js';
import { listAutomationRuns } from '../../services/schedules/automation-pipeline.js';
import { runScheduleNow } from '../../services/schedules/schedule-run.js';
import {
  createSchedule,
  deleteSchedule,
  listSchedules,
  setScheduleEnabled,
  updateSchedule,
} from '../../services/schedules/schedules.js';
import { listTeamMachines } from '../../services/system/bootstrap.js';
import type { MachinePresenceFacet } from '../../services/system/events.js';
import { planDocumentDiff } from '../../services/tasks/documents.js';
import {
  integerQuery,
  optionalNumber,
  requestOrigin,
  requireTeam,
  svcOf,
  zodJson,
  zodQuery,
} from '../helpers.js';

export function createSchedulesAndMachinesRoutes(ctx: AppContext) {
  const svc = svcOf(ctx);

  return new Hono()
    .get(
      '/api/documents/:id/diff',
      zodQuery(z.object({ againstVersion: integerQuery({ min: 1, max: 2_147_483_647 }) })),
      (c) => {
        const diff = planDocumentDiff(
          ctx.db,
          ctx.team.id,
          c.req.param('id'),
          optionalNumber(c.req.valid('query').againstVersion),
        );
        return c.json(diff);
      },
    )

    .get('/api/schedules', zodQuery(z.object({ team: z.string().optional() })), (c) => {
      const teamId = requireTeam(ctx, c.req.valid('query').team ?? ctx.team.id);
      return c.json(listSchedules(svc, teamId));
    })

    .post('/api/schedules', zodJson(createScheduleBodySchema), (c) => {
      const body = c.req.valid('json');
      const webhookToken = body.kind === 'webhook' ? newWebhookToken() : null;
      const record = createSchedule(
        svc,
        {
          ...body,
          teamId: ctx.team.id,
          createdBy: ctx.user.id,
        },
        webhookToken === null ? {} : { webhookToken: webhookToken.token },
      );
      const response: typeof record & { webhookToken?: string; webhookUrl?: string } =
        webhookToken === null
          ? record
          : {
              ...record,
              webhookToken: webhookToken.token,
              webhookUrl: `${requestOrigin(c)}/api/webhook/schedule/${webhookToken.token}`,
            };
      return c.json(response, 201);
    })

    .put('/api/schedules/:id', zodJson(updateScheduleBodySchema), (c) => {
      const id = c.req.param('id');
      const body = c.req.valid('json');
      const updated = updateSchedule(svc, id, { ...body, teamId: ctx.team.id });
      if (!updated) throw notFound(`schedule ${id}`);
      const response: typeof updated.record & { webhookToken?: string; webhookUrl?: string } =
        updated.webhookToken === null
          ? updated.record
          : {
              ...updated.record,
              webhookToken: updated.webhookToken,
              webhookUrl: `${requestOrigin(c)}/api/webhook/schedule/${updated.webhookToken}`,
            };
      return c.json(response);
    })

    .patch('/api/schedules/:id', zodJson(patchScheduleBodySchema), (c) => {
      const id = c.req.param('id');
      const body = c.req.valid('json');
      const record = setScheduleEnabled(svc, id, body, ctx.team.id);
      if (!record) throw notFound(`schedule ${id}`);
      return c.json(record);
    })

    .delete('/api/schedules/:id', (c) => {
      const id = c.req.param('id');
      if (!deleteSchedule(svc, id, ctx.team.id)) throw notFound(`schedule ${id}`);
      return c.body(null, 204);
    })

    .post('/api/schedules/:id/run', (c) =>
      c.json(runScheduleNow(svc, ctx.team.id, c.req.param('id'))),
    )

    .get(
      '/api/schedules/:id/runs',
      zodQuery(z.object({ limit: integerQuery({ min: 1, max: 100 }) })),
      (c) => {
        const id = c.req.param('id');
        const existing = ctx.db.select().from(schedule).where(eq(schedule.id, id)).get();
        if (!existing || existing.teamId !== ctx.team.id) throw notFound(`schedule ${id}`);
        return c.json(
          listAutomationRuns(ctx.db, id, optionalNumber(c.req.valid('query').limit) ?? 20),
        );
      },
    )

    .get('/api/search', zodQuery(z.object({ q: z.string().optional() })), (c) =>
      c.json(
        search(svc, {
          teamId: ctx.team.id,
          userId: ctx.user.id,
          q: c.req.valid('query').q ?? null,
        }),
      ),
    )

    .get('/api/teams/:id/machines', conditionalGet(), (c) => {
      const id = requireTeam(ctx, c.req.param('id'));
      return c.json(listTeamMachines(ctx, id));
    })

    .get('/api/teams/:id/machine-enrollments', (c) => {
      const id = requireTeam(ctx, c.req.param('id'));
      c.header('cache-control', 'no-store');
      return c.json({ enrollments: listPendingEnrollments(ctx.enrollments, id) });
    })

    .post('/api/teams/:id/machine-enrollments/:enrollId/reject', (c) => {
      const id = requireTeam(ctx, c.req.param('id'));
      rejectEnrollment(ctx.enrollments, { enrollId: c.req.param('enrollId'), teamId: id });
      publishEnrollmentsChanged(ctx.hub, id);
      return c.body(null, 204);
    })

    .post(
      '/api/teams/:team/machines/:machine/cleanup',
      zodJson(machineDiskCleanupRequestBodySchema),
      async (c) => {
        const teamId = requireTeam(ctx, c.req.param('team'));
        const machineId = c.req.param('machine');
        const body = c.req.valid('json');
        const result = await requestMachineDiskCleanup(
          { db: ctx.db, machineHub: ctx.machineHub },
          teamId,
          machineId,
          body.groups,
        );
        return c.json(result);
      },
    )

    .get('/api/teams/:team/machines/runner-update-all', (c) => {
      const teamId = requireTeam(ctx, c.req.param('team'));
      c.header('cache-control', 'no-store');
      return c.json(runnerUpdateOrchestratorOf(ctx).getTeamStatus(ctx, teamId));
    })

    .post(
      '/api/teams/:team/machines/runner-update-all',
      zodJson(runnerUpdateAllRequestBodySchema),
      (c) => {
        const teamId = requireTeam(ctx, c.req.param('team'));
        const body = c.req.valid('json');
        const batch = runnerUpdateOrchestratorOf(ctx).startUpdateAll(ctx, teamId, {
          ...(body.machineIds !== undefined ? { machineIds: body.machineIds } : {}),
          ...(body.maxConcurrency !== undefined ? { maxConcurrency: body.maxConcurrency } : {}),
          ...(body.targetVersion !== undefined ? { targetVersion: body.targetVersion } : {}),
          ...(body.updatePolicy !== undefined ? { updatePolicy: body.updatePolicy } : {}),
          ...(body.keepTerminals !== undefined ? { keepTerminals: body.keepTerminals } : {}),
          ...(body.stopOnFailure !== undefined ? { stopOnFailure: body.stopOnFailure } : {}),
        });
        return c.json(batch, 202);
      },
    )

    .post('/api/machines/:id/runner-update', zodJson(runnerUpdateRequestBodySchema), (c) => {
      const id = c.req.param('id');
      const row = ctx.db.select().from(machine).where(eq(machine.id, id)).get();
      if (!row || row.retiredAt !== null) throw notFound(`machine ${id}`);
      requireTeam(ctx, row.teamId);
      const body = c.req.valid('json');
      const result = runnerUpdateOrchestratorOf(ctx).triggerSingleRunnerUpdate(
        ctx,
        row.teamId,
        id,
        {
          ...(body.targetVersion !== undefined ? { targetVersion: body.targetVersion } : {}),
          ...(body.updatePolicy !== undefined ? { updatePolicy: body.updatePolicy } : {}),
          ...(body.keepTerminals !== undefined ? { keepTerminals: body.keepTerminals } : {}),
        },
      );
      return c.json(result, 202);
    })

    .get('/api/teams/:id/machines/here', (c) => {
      const id = c.req.param('id');
      requireTeam(ctx, id);
      c.header('cache-control', 'no-store');
      const host = peerHostOf(requestPeerOf(c, ctx.trustedProxies));
      return c.json({ machineId: host === null ? null : ctx.machineHub.machineAt(id, host) });
    })

    .patch('/api/machines/:id', zodJson(patchMachineBodySchema), (c) => {
      const id = c.req.param('id');
      const row = ctx.db
        .select()
        .from(machine)
        .where(and(eq(machine.id, id), isNull(machine.retiredAt)))
        .get();
      if (!row) throw notFound(`machine ${id}`);
      requireTeam(ctx, row.teamId);
      const body = c.req.valid('json');
      if (body.isDefault === true && row.tokenHash === null) {
        throw new HttpError(409, 'machine is not enrolled');
      }
      if (body.enabledRuntimes !== undefined) {
        throw new HttpError(
          409,
          'runtimes follow what the Runner detects; there is no runtime switch to change',
        );
      }
      const patch: Partial<typeof machine.$inferInsert> = {};
      if (body.name !== undefined) patch.name = body.name;
      if (body.acceptsAutoDispatch !== undefined) {
        patch.acceptsAutoDispatch = body.acceptsAutoDispatch;
      }
      if (body.roleNote !== undefined) {
        patch.roleNote = body.roleNote;
      }
      if (body.tags !== undefined) {
        patch.tags = body.tags.length > 0 ? body.tags : null;
      }
      ctx.db.transaction((tx) => {
        if (Object.keys(patch).length > 0) {
          tx.update(machine).set(patch).where(eq(machine.id, id)).run();
        }
        if (body.isDefault === true) {
          tx.update(team).set({ defaultMachineId: id }).where(eq(team.id, row.teamId)).run();
          clearTeamRuleMachinePins(tx, row.teamId);
        }
      });
      if (body.isDefault === true) {
        ctx.machineHub.wake(row.teamId);
      }
      const updated = ctx.db.select().from(machine).where(eq(machine.id, id)).get();
      if (!updated) throw notFound(`machine ${id}`);
      return c.json(toMachineRecord(updated, machineRunningCount(ctx.db, id)));
    })

    .delete('/api/machines/:id', (c) => {
      const id = c.req.param('id');
      const row = ctx.db.select().from(machine).where(eq(machine.id, id)).get();
      if (!row) throw notFound(`machine ${id}`);
      requireTeam(ctx, row.teamId);
      const { isCurrentDefault, nextDefaultId } = deleteMachineRecord(ctx.db, row.teamId, id);
      ctx.machineHub.revokeMachine(id);
      if (isCurrentDefault && nextDefaultId !== null) {
        ctx.machineHub.wake(row.teamId);
      }
      return c.body(null, 204);
    })

    .post('/api/machines/:id/revoke', (c) => {
      const id = c.req.param('id');
      const row = ctx.db.select().from(machine).where(eq(machine.id, id)).get();
      if (!row) throw notFound(`machine ${id}`);
      requireTeam(ctx, row.teamId);
      revokeMachineToken(ctx, id);
      return c.body(null, 204);
    })

    .post('/api/machines/:id/desktop/install', (c) => {
      const id = c.req.param('id');
      const row = ctx.db.select().from(machine).where(eq(machine.id, id)).get();
      if (!row || row.retiredAt !== null) throw notFound(`machine ${id}`);
      requireTeam(ctx, row.teamId);
      if (!row.online || !ctx.machineHub.isConnected(row.id)) {
        throw new HttpError(409, 'machine is offline');
      }
      if (!ctx.machineHub.sendToMachine(row.id, { type: 'machine.desktop.install' })) {
        throw new HttpError(409, 'machine is offline');
      }
      const nextCaps = {
        ...(row.capabilities ?? { mcpServers: [], skills: [] }),
        desktop: { ready: false, reason: 'installing' as const },
      };
      ctx.db.update(machine).set({ capabilities: nextCaps }).where(eq(machine.id, row.id)).run();
      ctx.hub.publish(row.teamId, () => ({
        type: SSE_EVENT_TYPES.machinePresence,
        machineId: row.id,
        online: row.online,
        facets: ['desktop'] satisfies MachinePresenceFacet[],
      }));
      return c.json({ ok: true as const }, 202);
    })

    .on(['POST', 'DELETE'], '/api/machines/:id/speech-models/:modelId', (c) => {
      const id = c.req.param('id');
      const modelId = c.req.param('modelId');
      const row = ctx.db.select().from(machine).where(eq(machine.id, id)).get();
      if (!row || row.retiredAt !== null) throw notFound(`machine ${id}`);
      requireTeam(ctx, row.teamId);
      const listed = [
        ...(row.capabilities?.transcribe?.models ?? []),
        ...(row.capabilities?.tts?.models ?? []),
      ];
      if (!listed.some((model) => model.id === modelId)) {
        throw notFound(`speech model ${modelId}`);
      }
      const sent = ctx.machineHub.sendToMachine(row.id, {
        type: 'machine.speech_model',
        modelId,
        action: c.req.method === 'POST' ? 'install' : 'remove',
      });
      if (!sent) throw new HttpError(409, 'machine is offline');
      return c.json({ ok: true as const }, 202);
    })

    .post('/api/machines/:id/desktop/permission-settings', async (c) => {
      const id = c.req.param('id');
      const row = ctx.db.select().from(machine).where(eq(machine.id, id)).get();
      if (!row || row.retiredAt !== null) throw notFound(`machine ${id}`);
      requireTeam(ctx, row.teamId);
      if (!row.online || !ctx.machineHub.isConnected(row.id)) {
        throw new HttpError(409, 'machine is offline');
      }
      const rawBody = await c.req.json().catch(() => ({}));
      const parsed = z
        .object({
          permission: z.enum(['accessibility', 'screenRecording']).optional(),
        })
        .safeParse(rawBody ?? {});
      if (!parsed.success) throw new HttpError(400, 'invalid permission-settings body');
      const sent = ctx.machineHub.sendToMachine(row.id, {
        type: 'machine.desktop.permission_settings',
        ...(parsed.data.permission !== undefined ? { permission: parsed.data.permission } : {}),
      });
      if (!sent) throw new HttpError(409, 'machine is offline');
      return c.json({ ok: true as const }, 202);
    })

    .post('/api/machines/:id/desktop/start-driver', (c) => {
      const id = c.req.param('id');
      const row = ctx.db.select().from(machine).where(eq(machine.id, id)).get();
      if (!row || row.retiredAt !== null) throw notFound(`machine ${id}`);
      requireTeam(ctx, row.teamId);
      if (!row.online || !ctx.machineHub.isConnected(row.id)) {
        throw new HttpError(409, 'machine is offline');
      }
      if (row.capabilities?.osPlatform !== undefined && row.capabilities.osPlatform !== 'darwin') {
        throw new HttpError(409, 'start-driver is only supported on macOS');
      }
      if (row.capabilities?.desktop?.reason === 'not-installed') {
        throw new HttpError(409, 'CuaDriver is not installed on this machine');
      }
      const sent = ctx.machineHub.sendToMachine(row.id, {
        type: 'machine.desktop.start_driver',
      });
      if (!sent) throw new HttpError(409, 'machine is offline');
      return c.json({ ok: true as const }, 202);
    })

    .post('/api/machines/:id/pty-token', async (c) => {
      const id = c.req.param('id');
      const row = ctx.db.select().from(machine).where(eq(machine.id, id)).get();
      if (!row || row.retiredAt !== null) throw notFound(`machine ${id}`);
      const teamId = requireTeam(ctx, row.teamId);
      if (!ctx.manualShells) throw new HttpError(503, 'manual shell gateway unavailable');
      const rawBody = await c.req.json().catch(() => ({}));
      const opened = ctx.manualShells.open(
        teamId,
        ctx.user.id,
        row.id,
        rawBody,
        pairedDeviceIdOf(c),
      );
      return c.json(opened, 201);
    })

    .delete('/api/machines/:id/pty/:sessionKey', (c) => {
      const id = c.req.param('id');
      const sessionKey = c.req.param('sessionKey');
      const row = ctx.db.select().from(machine).where(eq(machine.id, id)).get();
      if (!row || row.retiredAt !== null) throw notFound(`machine ${id}`);
      const teamId = requireTeam(ctx, row.teamId);
      if (!ctx.manualShells) throw new HttpError(503, 'manual shell gateway unavailable');
      ctx.manualShells.closeSession(teamId, row.id, sessionKey);
      return c.body(null, 204);
    })

    .get('/api/capabilities', conditionalGet(), async (c) => {
      return c.json(
        capabilitiesResponseSchema.parse({
          thinkingLevels: THINKING_LEVELS,
          githubOAuth: ctx.oauthClient !== null,
          githubDeviceInstallUrl: githubConnectionInstallUrl(
            githubAppOfDeps(ctx.mcpGithubApp === undefined ? {} : { githubApp: ctx.mcpGithubApp }),
          ),
          nativeFolderPicker: await probeGuiSession(),
        }),
      );
    })

    .get('/api/teams/:id/models', (c) => {
      const id = requireTeam(ctx, c.req.param('id'));
      const rows = ctx.db.select().from(provider).where(eq(provider.teamId, id)).all();
      const models = rows.flatMap((r) =>
        r.models
          .filter((m) => !isDeprecatedPresetModel(r.providerId, m.id))
          .map((m) => ({ ...m, providerId: r.providerId, providerLabel: r.label })),
      );
      return c.json(models);
    })

    .get('/api/teams/:id/progress', (c) => {
      const id = requireTeam(ctx, c.req.param('id'));
      const rows = ctx.db
        .select({ phase: todo.phase })
        .from(todo)
        .where(
          and(
            eq(todo.teamId, id),
            isNull(todo.archivedAt),
            outsideArchivedProject(ctx.db, todo.projectId),
          ),
        )
        .all();
      const byPhase: Record<string, number> = Object.fromEntries(PHASE_VALUES.map((p) => [p, 0]));
      for (const r of rows) byPhase[r.phase] = (byPhase[r.phase] ?? 0) + 1;
      return c.json({ todos: { total: rows.length, byPhase } });
    });
}
