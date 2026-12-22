import {
  acpAgentSpecSchema,
  bindGithubConnectorBodySchema,
  capabilitiesResponseSchema,
  composioConnectBodySchema,
  composioKeyBodySchema,
  createMcpConnectorBodySchema,
  createProviderBodySchema,
  createScheduleBodySchema,
  createSkillBodySchema,
  desiredHarnessVersionsSchema,
  githubReposResponseSchema,
  importLocalMcpBodySchema,
  importSkillBodySchema,
  isComposioSecretName,
  isDeprecatedPresetModel,
  lockSkillBodySchema,
  managedUpdateRuntimeSchema,
  mcpOAuthRelayCancelBodySchema,
  mcpOAuthRelayCompleteBodySchema,
  nonBlankText,
  PHASE_VALUES,
  patchAccountSyncBodySchema,
  patchMachineBodySchema,
  patchMcpConnectorBodySchema,
  patchProviderBodySchema,
  patchScheduleBodySchema,
  patchSkillStateBodySchema,
  probeProviderModelsRequestSchema,
  providerOrderBodySchema,
  putSubscriptionModelsBodySchema,
  REMOTE_MCP_DIRECTORY,
  refreshSkillBodySchema,
  registerSecretValue,
  resolveGlobalInstructionsConflictBodySchema,
  retryAccountSyncBodySchema,
  type SecretListEntry,
  SKILL_ENTRY_FILE,
  secretRequestAnswerSchema,
  setSecretBodySchema,
  skillRecordSchema,
  startAccountLoginBodySchema,
  startAccountSyncBodySchema,
  startGithubConnectorDeviceBodySchema,
  startMcpConnectorOAuthBodySchema,
  submitAccountLoginCodeBodySchema,
  submitAccountSyncCodeBodySchema,
  THINKING_LEVELS,
  testProviderBodySchema,
  testSubscriptionModelBodySchema,
  updateGlobalInstructionsBodySchema,
  updateScheduleBodySchema,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { machine, provider, schedule, team, todo } from '../db/schema.js';
import { conditionalGet } from '../lib/conditional-get.js';
import { sha256Hex } from '../lib/crypto.js';
import { HttpError, notFound, parseWith } from '../lib/errors.js';
import {
  type GithubUserRepo,
  githubAppUserRepos,
  githubUserRepos,
  isGithubAppUserToken,
} from '../lib/github.js';
import { nowMs } from '../lib/ids.js';
import { peerHostOf } from '../lib/peer-host.js';
import { requestPeerOf } from '../lib/request-origin.js';
import { pairedDeviceIdOf } from '../lib/token-auth.js';
import { newWebhookToken } from '../lib/webhook-token.js';
import {
  deleteComposioKey,
  invalidateComposioToolkitCache,
  readComposioKey,
  saveComposioKey,
  verifyComposioKey,
} from '../services/integrations/composio.js';
import {
  type ComposioConnectorDeps,
  completeComposioApp,
  connectComposioApp,
  listComposioApps,
  removeComposioApp,
} from '../services/integrations/composio-connectors.js';
import {
  deleteGithubConnection,
  hasGithubConnection,
  readGithubConnectionStatus,
  refreshingGithubFetch,
  teamGithubToken,
} from '../services/integrations/github-connection.js';
import {
  cancelGithubConnectionDevice,
  type GithubConnectionDeviceDeps,
  githubConnectionInstallUrl,
  pollGithubConnectionDevice,
  startGithubConnectionDevice,
} from '../services/integrations/github-connection-device.js';
import { adoptGithubProfile } from '../services/integrations/github-profile.js';
import {
  bindGithubConnector,
  cancelGithubConnectorDevice,
  githubConnectorAvailability,
  githubConnectorInstalled,
  githubConnectorTarget,
  pollGithubConnectorDevice,
  startGithubConnectorDevice,
} from '../services/integrations/mcp-github-connector.js';
import { refreshMcpIcons } from '../services/integrations/mcp-icons.js';
import { importLocalMcp, localMcpEntries } from '../services/integrations/mcp-local.js';
import { parseMcpPaste } from '../services/integrations/mcp-paste-parser.js';
import {
  checkMcpConnector,
  connectorRow,
  createMcpConnector,
  deleteMcpConnector,
  githubAppOfDeps,
  listMcpConnectors,
  type McpConnectorDeps,
  parseAndProbeMcpPaste,
  publicOAuthFetch,
  toConnectorRecord,
  updateMcpConnector,
} from '../services/integrations/mcp-servers.js';
import { answerSecretRequest } from '../services/integrations/secret-requests.js';
import {
  createSecret,
  deleteSecret,
  listSecretAudits,
  listSecretsWithEnvValues,
  updateSecret,
} from '../services/integrations/secrets.js';
import {
  checkSkillUpdates,
  importSkill,
  listGithubSkillCandidates,
  refreshSkill,
  SKILL_UPDATE_CHECK_MIN_INTERVAL_MS,
  type SkillImportOpts,
  skillImportOptsOf,
} from '../services/integrations/skill-import.js';
import {
  listArchivedSkills,
  pruneReflexionSkills,
  restoreArchivedSkill,
  runReflexionCycle,
  setSkillLocked,
  setSkillState,
} from '../services/integrations/skill-lifecycle.js';
import {
  createLocalSkill,
  deleteLocalSkill,
  listSkillFiles,
  readSkillFile,
  resolveTeamSkill,
  updateLocalSkill,
} from '../services/integrations/skills.js';
import {
  getTeamGlobalInstructions,
  resolveTeamGlobalInstructionsConflict,
  updateTeamGlobalInstructions,
} from '../services/integrations/skills-sync.js';
import { AUTH_COOKIE } from '../services/machines/browser-session.js';
import {
  getTeamDesiredHarnessVersions,
  setTeamDesiredHarnessVersions,
} from '../services/machines/desired-harness-versions.js';
import {
  cancelMachineAccountLogin,
  getMachineAccountLogin,
  startMachineAccountLogin,
  submitMachineAccountLoginCode,
} from '../services/machines/machine-account-login.js';
import {
  deleteMachineVendorAccount,
  getMachineAccountsSnapshot,
  moveMachineVendorSessions,
  parseAccountVendor,
  patchMachineVendorAccount,
  refreshRunnerLogins,
  reorderMachineVendorAccounts,
  setMachineVendorActiveAccount,
} from '../services/machines/machine-accounts.js';
import {
  listPendingEnrollments,
  publishEnrollmentsChanged,
  rejectEnrollment,
} from '../services/machines/machine-enrollment.js';
import { deleteMachineRecord, revokeMachineToken } from '../services/machines/machine-revoke.js';
import { machineRunningCount, toMachineRecord } from '../services/machines/machines.js';
import {
  loadLockedHoldoutCases,
  runHoldoutGatedPrune,
} from '../services/memory/reflexion-holdout-prune.js';
import { search } from '../services/memory/search.js';
import { getAcpRegistryService } from '../services/oar/acp-registry.js';
import { probeGuiSession } from '../services/projects/fs-pick.js';
import { outsideArchivedProject } from '../services/projects/project-visibility.js';
import {
  cancelAccountSyncAuthorization,
  listAccountSyncs,
  patchAccountSync,
  retryAccountSync,
  startAccountSync,
  submitAccountSyncCode,
} from '../services/providers/account-sync.js';
import { refreshAllRelayCatalogs } from '../services/providers/model-liveness.js';
import {
  abortOAuthCallback,
  cancelMcpOAuthRelay,
  completeMcpOAuthRelay,
  completeOAuthCallback,
  getMcpOAuthRelayStatus,
  type OAuthDeps,
  OAuthFlowError,
  type OAuthStateKind,
  startGithubConnectionAuthorize,
  startMcpConnectorAuthorize,
  startMcpOAuthRelay,
} from '../services/providers/oauth.js';
import { probeProviderModels } from '../services/providers/provider-probe-models.js';
import {
  listUpstreamModels,
  ProviderTestLimiter,
  testProviderConnection,
} from '../services/providers/provider-test.js';
import {
  createProvider,
  deleteProvider,
  getModelSources,
  getProvidersEnvelope,
  updateProvider,
  writeProviderOrder,
  writeSubscriptionModels,
} from '../services/providers/providers.js';
import { clearTeamRuleMachinePins } from '../services/providers/routing-rules.js';
import {
  subscriptionModelsRecord,
  subscriptionUpstreamModels,
  testSubscriptionModel,
} from '../services/providers/subscription-models.js';
import { getSubscriptionQuota } from '../services/providers/subscription-quota.js';
import { listAutomationRuns } from '../services/schedules/automation-pipeline.js';
import { runScheduleNow } from '../services/schedules/schedule-run.js';
import {
  createSchedule,
  deleteSchedule,
  listSchedules,
  setScheduleEnabled,
  updateSchedule,
} from '../services/schedules/schedules.js';
import { listTeamMachines, listTeamSkills, withSkillSource } from '../services/system/bootstrap.js';
import type { MachinePresenceFacet } from '../services/system/events.js';
import { planDocumentDiff } from '../services/tasks/documents.js';
import {
  githubAppOf,
  integerQuery,
  jsonBody,
  optionalJsonBody,
  optionalNumber,
  patchSecretBodySchema,
  requestOrigin,
  requireTeam,
  svcOf,
  zodJson,
  zodQuery,
} from './helpers.js';

const reflexionBodySchema = z.object({
  taskId: nonBlankText,
  title: z.string().optional(),
  domain: z.string().optional(),
  failureTrace: z.string().optional(),
  ownerCorrection: z.string().optional(),
  replay: z
    .object({
      beforePassRate: z.number().min(0).max(1),
      afterPassRate: z.number().min(0).max(1),
      preventedRecurrence: z.boolean(),
    })
    .optional(),
});

export function createResourceRoutes(ctx: AppContext) {
  const svc = svcOf(ctx);

  const importOpts = (teamId: string): SkillImportOpts => skillImportOptsOf(ctx, teamId);

  const composioDeps = (): ComposioConnectorDeps => ({
    composio: {
      db: ctx.db,
      box: ctx.secretBox,
      fetch: ctx.composioFetch ?? ctx.mcpFetch ?? globalThis.fetch,
    },
    mcp: mcpDeps(),
  });

  const sub1 = new Hono()
    .post(
      '/api/teams/:id/mcp-servers/parse-paste',
      zodJson(
        z.object({
          input: nonBlankText,
          probe: z.boolean().optional(),
          secrets: z.record(z.string(), z.string()).optional(),
        }),
      ),
      async (c) => {
        requireTeam(ctx, c.req.param('id'));
        const body = c.req.valid('json');
        const parsedPreview = parseMcpPaste(body.input);
        let isLoopbackHost = false;
        if (parsedPreview.primary.kind === 'http' && parsedPreview.primary.url) {
          const host = new URL(parsedPreview.primary.url).hostname
            .replace(/^\[|\]$/g, '')
            .toLowerCase();
          isLoopbackHost = host === '127.0.0.1' || host === 'localhost' || host === '::1';
        }
        return c.json(
          await parseAndProbeMcpPaste(body.input, {
            ...(body.probe !== undefined ? { probe: body.probe } : {}),
            ...(body.secrets !== undefined ? { secrets: body.secrets } : {}),
            probeOptions: {
              fetchImpl: ctx.mcpFetch ?? (isLoopbackHost ? globalThis.fetch : publicOAuthFetch),
            },
          }),
        );
      },
    )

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

    // The runner on the computer this request comes from: the one connected runner whose stream shares its address.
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
        type: 'machine_presence',
        machineId: row.id,
        online: row.online,
        facets: ['desktop'] satisfies MachinePresenceFacet[],
      }));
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
    });

  const sub2 = new Hono()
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
    })

    .get(
      '/api/skills',
      conditionalGet(),
      zodQuery(z.object({ teamId: z.string().optional() })),
      (c) => {
        const teamId = requireTeam(ctx, c.req.valid('query').teamId ?? ctx.team.id);
        return c.json(listTeamSkills(ctx, teamId));
      },
    )

    .get(
      '/api/teams/:id/skills/github-candidates',
      zodQuery(z.object({ repo: z.string().optional() })),
      async (c) => {
        const teamId = requireTeam(ctx, c.req.param('id'));
        const repo = c.req.valid('query').repo ?? '';
        return c.json(await listGithubSkillCandidates(importOpts(teamId), repo));
      },
    )

    .post(
      '/api/skills',
      zodQuery(z.object({ teamId: z.string().optional() })),
      zodJson(createSkillBodySchema),
      (c) => {
        const teamId = requireTeam(ctx, c.req.valid('query').teamId ?? ctx.team.id);
        const body = c.req.valid('json');
        const record = createLocalSkill(
          {
            db: ctx.db,
            skillsDir: ctx.skillsDir,
            teamId,
            actor: { type: 'member', id: ctx.user.id },
          },
          body,
        );
        return c.json(record, 201);
      },
    )

    .put('/api/teams/:id/skills/:sid', zodJson(createSkillBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      const record = updateLocalSkill(
        {
          db: ctx.db,
          skillsDir: ctx.skillsDir,
          skillSourcesPath: ctx.skillSourcesPath,
          teamId,
          actor: { type: 'member', id: ctx.user.id },
        },
        c.req.param('sid'),
        body,
      );
      return c.json(record);
    })

    .delete('/api/teams/:id/skills/:sid', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const deleted = await deleteLocalSkill(
        {
          db: ctx.db,
          skillsDir: ctx.skillsDir,
          skillSourcesPath: ctx.skillSourcesPath,
          teamId,
          actor: { type: 'member', id: ctx.user.id },
          cairnHome: ctx.homeDir,
          trash: ctx.skillTrash,
          logger: ctx.logger,
        },
        c.req.param('sid'),
      );
      return c.json(deleted);
    })

    .patch('/api/teams/:id/skills/:sid/state', zodJson(patchSkillStateBodySchema), async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      setSkillState(ctx.db, ctx.skillsDir, teamId, c.req.param('sid'), body, nowMs());
      return c.json({ ok: true });
    })

    .put('/api/teams/:id/skills/:sid/lock', async (c) => {
      requireTeam(ctx, c.req.param('id'));
      const body = parseWith(lockSkillBodySchema, await jsonBody(c), 'body');
      setSkillLocked(ctx.db, ctx.skillsDir, c.req.param('sid'), body.locked, nowMs());
      return c.json({ id: c.req.param('sid'), locked: body.locked });
    })

    .get('/api/teams/:id/archived-skills', conditionalGet(), (c) => {
      requireTeam(ctx, c.req.param('id'));
      return c.json(listArchivedSkills(ctx.db, ctx.skillsDir));
    })

    .post('/api/teams/:id/archived-skills/:sid/restore', (c) => {
      requireTeam(ctx, c.req.param('id'));
      restoreArchivedSkill(ctx.db, ctx.skillsDir, c.req.param('sid'), nowMs());
      return c.json({ id: c.req.param('sid') });
    })

    .post('/api/teams/:id/skills/reflexion', async (c) => {
      requireTeam(ctx, c.req.param('id'));
      const body = parseWith(reflexionBodySchema, await jsonBody(c), 'body');
      const outcome = await runReflexionCycle({
        db: ctx.db,
        skillsDir: ctx.skillsDir,
        taskId: body.taskId,
        title: body.title,
        domain: body.domain,
        failureTrace: body.failureTrace,
        ownerCorrection: body.ownerCorrection,
        replayEvaluator: body.replay,
        now: nowMs(),
      });
      return c.json(outcome, outcome.gate?.promoted ? 201 : 200);
    })

    .post('/api/teams/:id/skills/prune', async (c) => {
      requireTeam(ctx, c.req.param('id'));
      const rawBody = await optionalJsonBody(c);
      const body =
        rawBody !== undefined
          ? parseWith(
              z.object({
                staleAfterMs: z.number().int().positive().optional(),
                holdoutAudit: z.boolean().optional(),
                repoRoot: nonBlankText.optional(),
                evalResults: z
                  .record(
                    z.string(),
                    z.object({
                      beforePassRate: z.number().min(0).max(1),
                      afterPassRate: z.number().min(0).max(1),
                      preventedRecurrence: z.boolean(),
                    }),
                  )
                  .optional(),
              }),
              rawBody,
              'body',
            )
          : {};
      if (body.holdoutAudit === true) {
        if (body.repoRoot !== undefined) {
          try {
            loadLockedHoldoutCases(body.repoRoot);
          } catch (error) {
            throw new HttpError(
              400,
              `invalid body at repoRoot: ${error instanceof Error ? error.message : 'holdout cases unreadable'}`,
            );
          }
        }
        const report = runHoldoutGatedPrune({
          db: ctx.db,
          skillsDir: ctx.skillsDir,
          repoRoot: body.repoRoot,
          now: nowMs(),
          staleAfterMs: body.staleAfterMs,
        });
        return c.json({
          holdoutCaseCount: report.holdoutCaseCount,
          evaluatedSkillCount: report.evaluatedSkillCount,
          regressiveSkillIds: report.regressiveSkillIds,
          ...report.outcome,
        });
      }
      const outcome = pruneReflexionSkills(ctx.db, ctx.skillsDir, nowMs(), {
        staleAfterMs: body.staleAfterMs,
        evalResults: body.evalResults,
      });
      return c.json(outcome);
    })

    .get('/api/teams/:id/skills/:sid', conditionalGet(), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const resolved = resolveTeamSkill(ctx, c.req.param('sid'));
      if (!resolved) throw notFound(`skill ${c.req.param('sid')}`);
      return c.json({
        ...skillRecordSchema.parse({
          id: resolved.skill.id,
          teamId,
          name: resolved.skill.name,
          description: resolved.skill.description,
          ...(resolved.skill.computerName !== undefined
            ? { computerName: resolved.skill.computerName }
            : {}),
          ...withSkillSource(ctx, teamId, resolved.skill),
        }),
        fileNames: listSkillFiles(resolved.dir),
      });
    })

    .get('/api/teams/:id/skills/:sid/file', conditionalGet(), (c) => {
      requireTeam(ctx, c.req.param('id'));
      const resolved = resolveTeamSkill(ctx, c.req.param('sid'));
      if (!resolved) throw notFound(`skill ${c.req.param('sid')}`);
      const fileName = c.req.query('fileName') ?? SKILL_ENTRY_FILE;
      const content = readSkillFile(resolved.dir, fileName);
      if (content === null) throw notFound(`file ${fileName}`);
      return c.json({ fileName, content });
    })

    .post('/api/teams/:id/skills/import', zodJson(importSkillBodySchema), async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      const record = await importSkill(importOpts(teamId), body);
      return c.json(record, 201);
    })

    .post('/api/teams/:id/skills/:sid/refresh', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(refreshSkillBodySchema, (await jsonBody(c)) ?? {}, 'body');
      const record = await refreshSkill(importOpts(teamId), c.req.param('sid'), body);
      return c.json(record);
    })

    .post('/api/teams/:id/skills/check-updates', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      await checkSkillUpdates(importOpts(teamId), {
        minIntervalMs: SKILL_UPDATE_CHECK_MIN_INTERVAL_MS,
      });
      return c.json(listTeamSkills(ctx, teamId));
    })

    .get('/api/teams/:id/global-instructions', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(getTeamGlobalInstructions(ctx.db, teamId));
    })

    .put('/api/teams/:id/global-instructions', zodJson(updateGlobalInstructionsBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      return c.json(updateTeamGlobalInstructions(ctx.db, teamId, body.content));
    })

    .post(
      '/api/teams/:id/global-instructions/resolve',
      zodJson(resolveGlobalInstructionsConflictBodySchema),
      (c) => {
        const teamId = requireTeam(ctx, c.req.param('id'));
        const body = c.req.valid('json');
        return c.json(resolveTeamGlobalInstructionsConflict(ctx.db, teamId, body));
      },
    );

  const keysvc = { db: ctx.db, box: ctx.secretBox };

  const sub7 = new Hono()
    .get('/api/teams/:id/machines/:mid/accounts', conditionalGet(), async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json({
        accounts: await getMachineAccountsSnapshot(ctx, teamId, c.req.param('mid')),
      });
    })

    .post('/api/teams/:id/account-logins/refresh', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(refreshRunnerLogins(ctx, teamId), 202);
    })

    .get('/api/teams/:id/account-syncs', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json({ syncs: listAccountSyncs(ctx, teamId) });
    })

    .post('/api/teams/:id/account-syncs', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(startAccountSyncBodySchema, await jsonBody(c), 'body');
      return c.json(startAccountSync(ctx, teamId, body), 202);
    })

    .patch('/api/teams/:id/account-syncs/:syncId', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(patchAccountSyncBodySchema, await jsonBody(c), 'body');
      return c.json(patchAccountSync(ctx, teamId, c.req.param('syncId'), body));
    })

    .post('/api/teams/:id/account-syncs/:syncId/retry', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(retryAccountSyncBodySchema, await jsonBody(c), 'body');
      return c.json(retryAccountSync(ctx, teamId, c.req.param('syncId'), body.machineIds), 202);
    })

    .post('/api/teams/:id/account-syncs/:syncId/code', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(submitAccountSyncCodeBodySchema, await jsonBody(c), 'body');
      return c.json(submitAccountSyncCode(ctx, teamId, c.req.param('syncId'), body.code));
    })

    .post('/api/teams/:id/account-syncs/:syncId/cancel', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(cancelAccountSyncAuthorization(ctx, teamId, c.req.param('syncId')));
    })

    .post('/api/teams/:id/machines/:mid/clean-broken-symlinks', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const machineId = c.req.param('mid');
      const target = ctx.db
        .select({ id: machine.id, retiredAt: machine.retiredAt })
        .from(machine)
        .where(and(eq(machine.id, machineId), eq(machine.teamId, teamId)))
        .get();
      if (!target || target.retiredAt !== null) {
        throw notFound(`machine ${machineId}`);
      }
      if (!ctx.machineHub.pushCleanBrokenSymlinks(target.id)) {
        throw new HttpError(409, `machine ${target.id} is offline`);
      }
      return c.json({ ok: true as const });
    })

    .post('/api/teams/:id/machines/:mid/accounts/:vendor/login', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const vendor = parseAccountVendor(c.req.param('vendor'));
      const raw = await jsonBody(c);
      const body = parseWith(startAccountLoginBodySchema, raw ?? {}, 'body');
      const result = startMachineAccountLogin(
        {
          db: ctx.db,
          machineHub: ctx.machineHub,
          hub: ctx.hub,
          ...(ctx.serverAccounts !== undefined ? { serverAccounts: ctx.serverAccounts } : {}),
        },
        {
          teamId,
          machineId: c.req.param('mid'),
          vendor,
          ...(body.label !== undefined ? { label: body.label } : {}),
          ...(body.accountId !== undefined ? { accountId: body.accountId } : {}),
          ...(body.mode !== undefined ? { mode: body.mode } : {}),
        },
      );
      return c.json(result, 202);
    })

    .get('/api/teams/:id/machines/:mid/accounts/logins/:loginId', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(
        getMachineAccountLogin(
          {
            db: ctx.db,
            machineHub: ctx.machineHub,
            ...(ctx.serverAccounts !== undefined ? { serverAccounts: ctx.serverAccounts } : {}),
          },
          {
            teamId,
            machineId: c.req.param('mid'),
            loginId: c.req.param('loginId'),
          },
        ),
      );
    })

    .post('/api/teams/:id/machines/:mid/accounts/logins/:loginId/code', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(submitAccountLoginCodeBodySchema, await jsonBody(c), 'body');
      return c.json(
        submitMachineAccountLoginCode(
          {
            db: ctx.db,
            machineHub: ctx.machineHub,
            ...(ctx.serverAccounts !== undefined ? { serverAccounts: ctx.serverAccounts } : {}),
          },
          {
            teamId,
            machineId: c.req.param('mid'),
            loginId: c.req.param('loginId'),
            code: body.code,
          },
        ),
      );
    })

    .post('/api/teams/:id/machines/:mid/accounts/logins/:loginId/cancel', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(
        cancelMachineAccountLogin(
          {
            db: ctx.db,
            machineHub: ctx.machineHub,
            hub: ctx.hub,
            ...(ctx.serverAccounts !== undefined ? { serverAccounts: ctx.serverAccounts } : {}),
          },
          {
            teamId,
            machineId: c.req.param('mid'),
            loginId: c.req.param('loginId'),
          },
        ),
      );
    })

    .put('/api/teams/:id/machines/:mid/accounts/:vendor/active', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const vendor = parseAccountVendor(c.req.param('vendor'));
      const body = (await jsonBody(c)) as { accountId?: unknown } | undefined;
      if (typeof body?.accountId !== 'string' || body.accountId.trim() === '') {
        throw new HttpError(400, 'accountId is required');
      }
      return c.json(
        await setMachineVendorActiveAccount(ctx, {
          teamId,
          machineId: c.req.param('mid'),
          vendor,
          accountId: body.accountId.trim(),
        }),
      );
    })

    .post('/api/teams/:id/machines/:mid/accounts/:vendor/move-sessions', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const vendor = parseAccountVendor(c.req.param('vendor'));
      const body = (await jsonBody(c)) as { sessionIds?: unknown } | undefined;
      if (
        !Array.isArray(body?.sessionIds) ||
        !body.sessionIds.every((s) => typeof s === 'string')
      ) {
        throw new HttpError(400, 'sessionIds must be an array of strings');
      }
      return c.json(
        await moveMachineVendorSessions(ctx, {
          teamId,
          machineId: c.req.param('mid'),
          vendor,
          sessionIds: body.sessionIds,
        }),
      );
    })

    .put('/api/teams/:id/machines/:mid/accounts/:vendor/order', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const vendor = parseAccountVendor(c.req.param('vendor'));
      const body = (await jsonBody(c)) as { accountIds?: unknown } | undefined;
      if (
        !Array.isArray(body?.accountIds) ||
        !body.accountIds.every((s) => typeof s === 'string')
      ) {
        throw new HttpError(400, 'accountIds must be an array of strings');
      }
      return c.json(
        await reorderMachineVendorAccounts(ctx, {
          teamId,
          machineId: c.req.param('mid'),
          vendor,
          accountIds: body.accountIds,
        }),
      );
    })

    .patch('/api/teams/:id/machines/:mid/accounts/:vendor/:accountId', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const vendor = parseAccountVendor(c.req.param('vendor'));
      const body = (await jsonBody(c)) as { label?: unknown; paused?: unknown } | undefined;
      if (body?.label !== undefined && typeof body.label !== 'string') {
        throw new HttpError(400, 'label must be a string');
      }
      if (body?.paused !== undefined && typeof body.paused !== 'boolean') {
        throw new HttpError(400, 'paused must be a boolean');
      }
      return c.json(
        await patchMachineVendorAccount(ctx, {
          teamId,
          machineId: c.req.param('mid'),
          vendor,
          accountId: c.req.param('accountId'),
          ...(typeof body?.label === 'string' ? { label: body.label } : {}),
          ...(typeof body?.paused === 'boolean' ? { paused: body.paused } : {}),
        }),
      );
    })

    .delete('/api/teams/:id/machines/:mid/accounts/:vendor/:accountId', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const vendor = parseAccountVendor(c.req.param('vendor'));
      return c.json(
        await deleteMachineVendorAccount(ctx, {
          teamId,
          machineId: c.req.param('mid'),
          vendor,
          accountId: c.req.param('accountId'),
          everywhere: c.req.query('everywhere') === '1',
        }),
      );
    });

  const sub8 = new Hono()
    .get('/api/teams/:id/subscription-quota/:kind/:accountId', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      c.header('Cache-Control', 'no-store');
      return c.json(
        await getSubscriptionQuota(
          { ...keysvc, fetch: ctx.oauthFetch ?? globalThis.fetch },
          teamId,
          c.req.param('kind'),
          c.req.param('accountId'),
          c.req.raw.signal,
        ),
      );
    })

    .get('/api/teams/:id/providers', conditionalGet(), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json({
        ...getProvidersEnvelope(keysvc, teamId),
        canTestConnection: true as boolean,
      });
    })

    .put('/api/teams/:id/provider-order', zodJson(providerOrderBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      return c.json({ order: writeProviderOrder(ctx.db, teamId, body.order) });
    })

    .get('/api/teams/:id/subscription-models/:vendor', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const vendor = parseAccountVendor(c.req.param('vendor'));
      return c.json(subscriptionModelsRecord(ctx.db, teamId, vendor));
    })

    .put(
      '/api/teams/:id/subscription-models/:vendor',
      zodJson(putSubscriptionModelsBodySchema),
      (c) => {
        const teamId = requireTeam(ctx, c.req.param('id'));
        const vendor = parseAccountVendor(c.req.param('vendor'));
        writeSubscriptionModels(ctx.db, teamId, vendor, c.req.valid('json').models);
        return c.json(subscriptionModelsRecord(ctx.db, teamId, vendor));
      },
    )

    .get('/api/teams/:id/subscription-models/:vendor/upstream', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const vendor = parseAccountVendor(c.req.param('vendor'));
      c.header('Cache-Control', 'no-store');
      return c.json(subscriptionUpstreamModels(ctx.db, teamId, vendor));
    })

    .post(
      '/api/teams/:id/subscription-models/:vendor/test',
      zodJson(testSubscriptionModelBodySchema),
      async (c) => {
        const teamId = requireTeam(ctx, c.req.param('id'));
        const vendor = parseAccountVendor(c.req.param('vendor'));
        return c.json(
          await testSubscriptionModel(
            { db: ctx.db, machineHub: ctx.machineHub, coordinator: ctx.oarCoordinatorSupervisor },
            teamId,
            vendor,
            c.req.valid('json').model,
          ),
        );
      },
    )

    .get('/api/teams/:id/model-sources', conditionalGet(), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      refreshAllRelayCatalogs(keysvc, teamId).catch(() => {});
      return c.json(getModelSources(keysvc, teamId));
    })

    .post('/api/teams/:id/providers/runtimes/check-updates', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const bodyValue = (await optionalJsonBody(c)) ?? {};
      const parsed = parseWith(
        z
          .object({
            runtime: managedUpdateRuntimeSchema.optional(),
            machineId: z.string().min(1).max(128).optional(),
          })
          .strict(),
        bodyValue,
        'body',
      );
      const onlineMachines =
        parsed.machineId !== undefined
          ? (() => {
              const target = ctx.db
                .select({ id: machine.id, online: machine.online })
                .from(machine)
                .where(
                  and(
                    eq(machine.id, parsed.machineId),
                    eq(machine.teamId, teamId),
                    isNull(machine.retiredAt),
                  ),
                )
                .get();
              if (!target) throw notFound(`machine ${parsed.machineId}`);
              return target.online ? [{ id: target.id }] : [];
            })()
          : ctx.db
              .select({ id: machine.id })
              .from(machine)
              .where(
                and(
                  eq(machine.teamId, teamId),
                  eq(machine.online, true),
                  isNull(machine.retiredAt),
                ),
              )
              .all();
      const pushed: string[] = [];
      for (const row of onlineMachines) {
        if (ctx.machineHub.pushRuntimeUpdateCheck(row.id, parsed.runtime)) pushed.push(row.id);
      }
      if (pushed.length === 0) {
        throw new HttpError(409, 'No online machine is connected to check runtime updates');
      }
      return c.json({ ok: true, machines: pushed });
    })

    .post('/api/teams/:id/providers/runtimes/:runtime/update', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const parsed = managedUpdateRuntimeSchema.safeParse(c.req.param('runtime'));
      if (!parsed.success) throw notFound(`runtime ${c.req.param('runtime')}`);
      const bodyValue = await optionalJsonBody(c);
      let machineId: string | undefined;
      if (bodyValue !== undefined) {
        const bodyParsed = parseWith(
          z.object({ machineId: z.string().min(1).max(128).optional() }).strict(),
          bodyValue,
          'body',
        );
        machineId = bodyParsed.machineId;
      }
      const onlineMachines =
        machineId !== undefined
          ? (() => {
              const target = ctx.db
                .select({ id: machine.id, online: machine.online })
                .from(machine)
                .where(
                  and(
                    eq(machine.id, machineId),
                    eq(machine.teamId, teamId),
                    isNull(machine.retiredAt),
                  ),
                )
                .get();
              if (!target) throw notFound(`machine ${machineId}`);
              return target.online ? [{ id: target.id }] : [];
            })()
          : ctx.db
              .select({ id: machine.id })
              .from(machine)
              .where(
                and(
                  eq(machine.teamId, teamId),
                  eq(machine.online, true),
                  isNull(machine.retiredAt),
                ),
              )
              .all();
      const pushed: string[] = [];
      for (const row of onlineMachines) {
        if (ctx.machineHub.pushRuntimeUpdate(row.id, parsed.data)) pushed.push(row.id);
      }
      if (pushed.length === 0) {
        throw new HttpError(409, 'No online machine is connected to update this runtime');
      }
      return c.json({ ok: true, machines: pushed });
    })

    .get('/api/teams/:id/harness-versions', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      c.header('cache-control', 'no-store');
      return c.json({ desiredHarnessVersions: getTeamDesiredHarnessVersions(ctx.db, teamId) });
    })

    .put('/api/teams/:id/harness-versions', zodJson(desiredHarnessVersionsSchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const desiredHarnessVersions = setTeamDesiredHarnessVersions(
        ctx.db,
        teamId,
        c.req.valid('json'),
      );
      const onlineMachines = ctx.db
        .select({ id: machine.id })
        .from(machine)
        .where(and(eq(machine.teamId, teamId), eq(machine.online, true), isNull(machine.retiredAt)))
        .all();
      const pushedMachines: string[] = [];
      for (const row of onlineMachines) {
        if (ctx.machineHub.pushRuntimeReconcile(row.id, desiredHarnessVersions)) {
          pushedMachines.push(row.id);
        }
      }
      ctx.hub.publish(teamId, () => ({
        type: 'machine_presence',
        machineId: pushedMachines[0] ?? '',
        online: true,
        facets: ['runtimes'] satisfies MachinePresenceFacet[],
      }));
      return c.json({ desiredHarnessVersions, pushedMachines });
    })

    .post('/api/teams/:id/machines/:machineId/align', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const machineId = c.req.param('machineId');
      const target = ctx.db
        .select({ id: machine.id, online: machine.online })
        .from(machine)
        .where(
          and(eq(machine.id, machineId), eq(machine.teamId, teamId), isNull(machine.retiredAt)),
        )
        .get();
      if (!target) throw notFound(`machine ${machineId}`);
      const desiredHarnessVersions = getTeamDesiredHarnessVersions(ctx.db, teamId);
      if (
        !target.online ||
        !ctx.machineHub.pushRuntimeReconcile(target.id, desiredHarnessVersions)
      ) {
        throw new HttpError(409, 'machine is offline');
      }
      return c.json({ ok: true as const, machineId: target.id, desiredHarnessVersions });
    })

    .get(
      '/api/teams/:id/acp/registry',
      conditionalGet({ volatileJsonKeys: ['fetchedAt', 'source'] }),
      async (c) => {
        requireTeam(ctx, c.req.param('id'));
        const forceRefresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';
        const snapshot = await getAcpRegistryService().getSnapshot({ forceRefresh });
        return c.json(snapshot);
      },
    )

    .post('/api/teams/:id/machines/:machineId/acp/agents', zodJson(acpAgentSpecSchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const machineId = c.req.param('machineId');
      const target = ctx.db
        .select({ id: machine.id, online: machine.online })
        .from(machine)
        .where(
          and(eq(machine.id, machineId), eq(machine.teamId, teamId), isNull(machine.retiredAt)),
        )
        .get();
      if (!target) throw notFound(`machine ${machineId}`);
      const agent = c.req.valid('json');
      if (!target.online || !ctx.machineHub.pushAcpAgentAdd(target.id, agent)) {
        throw new HttpError(409, 'Target machine is offline and cannot update ACP agents');
      }
      return c.json({ ok: true, machineId: target.id, agent }, 202);
    })

    .delete('/api/teams/:id/machines/:machineId/acp/agents/:agentId', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const machineId = c.req.param('machineId');
      const agentId = c.req.param('agentId').trim();
      if (!agentId || agentId.length > 100) {
        throw new HttpError(400, 'Invalid ACP agent id');
      }
      const target = ctx.db
        .select({ id: machine.id, online: machine.online })
        .from(machine)
        .where(
          and(eq(machine.id, machineId), eq(machine.teamId, teamId), isNull(machine.retiredAt)),
        )
        .get();
      if (!target) throw notFound(`machine ${machineId}`);
      if (!target.online || !ctx.machineHub.pushAcpAgentRemove(target.id, agentId)) {
        throw new HttpError(409, 'Target machine is offline and cannot update ACP agents');
      }
      return c.json({ ok: true, machineId: target.id, agentId }, 202);
    })

    .post('/api/teams/:id/providers', zodJson(createProviderBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      const record = createProvider(keysvc, { teamId, body, createdBy: ctx.user.id });
      return c.json(record, 201);
    })

    .patch('/api/teams/:id/providers/:pid', zodJson(patchProviderBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      return c.json(updateProvider(keysvc, teamId, c.req.param('pid'), body));
    });

  const providerTestLimiter = new ProviderTestLimiter();
  const providerTestDeps = () => ({
    ...keysvc,
    fetch: ctx.providerTestFetch ?? globalThis.fetch,
    tokenFetch: ctx.oauthFetch ?? globalThis.fetch,
    ...(ctx.providerTestTimeoutMs === undefined ? {} : { timeoutMs: ctx.providerTestTimeoutMs }),
  });
  const sub9 = new Hono()
    .post(
      '/api/teams/:id/providers/probe-models',
      zodJson(probeProviderModelsRequestSchema),
      async (c) => {
        requireTeam(ctx, c.req.param('id'));
        const body = c.req.valid('json');
        c.header('Cache-Control', 'no-store');
        return c.json(await probeProviderModels(providerTestDeps(), body));
      },
    )

    .post('/api/teams/:id/providers/:pid/test', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(testProviderBodySchema, (await jsonBody(c)) ?? {}, 'body');
      const id = c.req.param('pid');
      return c.json(
        await testProviderConnection(
          { ...providerTestDeps(), limiter: providerTestLimiter },
          { teamId, id, ...body },
        ),
      );
    })

    .get('/api/teams/:id/providers/:pid/upstream-models', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(
        await listUpstreamModels(providerTestDeps(), { teamId, id: c.req.param('pid') }),
      );
    })

    .delete('/api/teams/:id/providers/:pid', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      if (!deleteProvider(keysvc, teamId, c.req.param('pid'))) {
        throw notFound(`provider ${c.req.param('pid')}`);
      }
      return c.body(null, 204);
    });

  const mcpDeps = (): McpConnectorDeps => ({
    db: ctx.db,
    box: ctx.secretBox,
    fetch: ctx.mcpFetch ?? publicOAuthFetch,
    oauthFetch: ctx.mcpFetch ?? publicOAuthFetch,
    oauthState: ctx.mcpOAuthState,
    githubFetch: ctx.githubFetch,
    oauthClient: ctx.oauthClient,
    ...(ctx.mcpGithubApp !== undefined ? { githubApp: ctx.mcpGithubApp } : {}),
    ...(ctx.mcpDnsLookupFn !== undefined ? { dnsLookupFn: ctx.mcpDnsLookupFn } : {}),
  });

  const refreshConnectorIcons = (): void => {
    void refreshMcpIcons({ db: ctx.db, fetch: ctx.mcpIconFetch ?? publicOAuthFetch });
  };

  const oauthDeps = (): OAuthDeps => ({
    db: ctx.db,
    box: ctx.secretBox,
    states: ctx.oauthStates,
    ...(ctx.mcpOAuthRelayFlows !== undefined ? { relayFlows: ctx.mcpOAuthRelayFlows } : {}),
    ...(ctx.remote !== undefined
      ? {
          relayLoopback: {
            listenHost: ctx.remote.listenHost,
            listenPort: ctx.remote.listenPort,
          },
        }
      : {}),
    ...(ctx.oauthRelayFetch !== undefined ? { oauthRelayFetch: ctx.oauthRelayFetch } : {}),
    fetch: ctx.oauthFetch ?? globalThis.fetch,
    client: ctx.oauthClient,
    mcp: mcpDeps(),
  });

  const relayCallerKey = (c: Context): string => {
    const deviceId = pairedDeviceIdOf(c);
    if (deviceId !== null) return `device:${deviceId}`;
    const auth = c.req.header('authorization');
    if (auth !== undefined && auth !== '') return `auth:${sha256Hex(auth)}`;
    const cookieHeader = c.req.header('cookie') ?? '';
    for (const part of cookieHeader.split(';')) {
      const [name, ...rest] = part.trim().split('=');
      if (name === AUTH_COOKIE && rest.length > 0) {
        return `session:${sha256Hex(rest.join('='))}`;
      }
    }
    return `caller:${ctx.user.id}:${c.get('callerAuth')?.via ?? 'local'}`;
  };

  const sub12 = new Hono()
    .get('/api/oauth/callback', async (c) => {
      const code = c.req.query('code');
      if (code !== undefined && code !== '') registerSecretValue(code);
      const state = c.req.query('state') ?? '';
      const landingFor = (kind: OAuthStateKind | undefined) =>
        kind === 'github-connection'
          ? { path: '/app/project/new', flag: '&github=connection' }
          : kind === 'mcp-connector'
            ? { path: '/app/resources/mcp-servers', flag: '' }
            : { path: '/app/resources/providers', flag: '' };
      const landing = (
        origin: string | undefined,
        kind: OAuthStateKind | undefined,
        result: string,
      ) => {
        const target = landingFor(kind);
        return c.redirect(`${origin ?? ''}${target.path}?${result}${target.flag}`, 302);
      };
      const badStateLanding = (err: OAuthFlowError) =>
        landing(err.origin, err.kind, 'oauth=error&reason=state');
      if (c.req.query('error') !== undefined || code === undefined || code === '') {
        try {
          const { origin, kind } = abortOAuthCallback(oauthDeps(), state);
          return landing(origin, kind, 'oauth=error&reason=denied');
        } catch (err) {
          if (err instanceof OAuthFlowError && err.reason === 'bad-state') {
            return badStateLanding(err);
          }
          throw err;
        }
      }
      try {
        const outcome = await completeOAuthCallback(oauthDeps(), {
          code,
          state,
          iss: c.req.query('iss'),
          createdBy: ctx.user.id,
        });
        if (outcome.kind === 'github-connection') adoptGithubProfile(ctx, ctx.team.id);
        const result =
          outcome.kind === 'mcp-connector'
            ? `oauth=connected&connector=${outcome.connectorId}`
            : 'oauth=connected';
        return landing(outcome.origin, outcome.kind, result);
      } catch (err) {
        if (err instanceof OAuthFlowError) {
          if (err.reason === 'exchange-failed' && err.origin !== undefined) {
            return landing(err.origin, err.kind, 'oauth=error&reason=exchange');
          }
          if (err.reason === 'conflict' && err.origin !== undefined) {
            return landing(err.origin, err.kind, 'oauth=error&reason=conflict');
          }
          if (err.reason === 'bad-state') return badStateLanding(err);
        }
        throw err;
      }
    })

    .post('/api/teams/:id/github/oauth/authorize', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const origin = c.req.header('origin') ?? requestOrigin(c);
      try {
        const { authorizationUrl } = startGithubConnectionAuthorize(oauthDeps(), {
          teamId,
          origin,
        });
        return c.json({ authorizationUrl });
      } catch (err) {
        if (err instanceof OAuthFlowError && err.reason === 'not-configured') {
          throw new HttpError(400, err.message);
        }
        throw err;
      }
    })

    .get('/api/teams/:id/github/connection', conditionalGet(), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(readGithubConnectionStatus({ db: ctx.db, box: ctx.secretBox }, teamId));
    })

    .delete('/api/teams/:id/github/connection', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      deleteGithubConnection({ db: ctx.db, box: ctx.secretBox }, teamId);
      return c.body(null, 204);
    });

  const connectionDeviceDeps = (): GithubConnectionDeviceDeps => ({
    db: ctx.db,
    box: ctx.secretBox,
    fetch: ctx.githubFetch ?? globalThis.fetch,
    app: githubAppOfDeps(ctx.mcpGithubApp === undefined ? {} : { githubApp: ctx.mcpGithubApp }),
    attempts: ctx.githubConnectionDeviceStates,
  });

  const sub13 = new Hono()
    .post('/api/teams/:id/github/connection/device', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(
        await startGithubConnectionDevice(connectionDeviceDeps(), { teamId, userId: ctx.user.id }),
      );
    })

    .post('/api/teams/:id/github/connection/device/:attempt', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const result = await pollGithubConnectionDevice(connectionDeviceDeps(), {
        teamId,
        userId: ctx.user.id,
        attemptId: c.req.param('attempt'),
      });
      if (result.status === 'complete') adoptGithubProfile(ctx, teamId);
      return c.json(result);
    })

    .delete('/api/teams/:id/github/connection/device/:attempt', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      cancelGithubConnectionDevice(connectionDeviceDeps(), {
        teamId,
        userId: ctx.user.id,
        attemptId: c.req.param('attempt'),
      });
      return c.body(null, 204);
    })

    .get('/api/github/repos', async (c) => {
      const teamId = requireTeam(ctx, c.req.query('teamId') ?? ctx.team.id);
      const access = await teamGithubToken(
        {
          ...githubAppOf(ctx),
          db: ctx.db,
          box: ctx.secretBox,
          githubFetch: ctx.githubFetch,
          oauthClient: ctx.oauthClient,
        },
        teamId,
      );
      if (!('token' in access)) throw notFound('github connection');
      const fetchImpl = refreshingGithubFetch(
        {
          ...githubAppOf(ctx),
          db: ctx.db,
          box: ctx.secretBox,
          githubFetch: ctx.githubFetch,
          oauthClient: ctx.oauthClient,
        },
        ctx.githubBaseFetch ?? ctx.githubFetch ?? fetch,
        teamId,
      );
      let repos: GithubUserRepo[];
      let grantReposUrl: string | null = null;
      if (isGithubAppUserToken(access.token)) {
        const listed = await githubAppUserRepos(fetchImpl, access.token);
        repos = listed.repos;
        if (listed.installations === 0 || listed.selectionLimited) {
          grantReposUrl = githubConnectionInstallUrl(
            githubAppOfDeps(ctx.mcpGithubApp === undefined ? {} : { githubApp: ctx.mcpGithubApp }),
          );
        }
      } else {
        repos = await githubUserRepos(fetchImpl, access.token);
      }
      const q = c.req.query('q')?.trim().toLowerCase() ?? '';
      const hits = q === '' ? repos : repos.filter((r) => r.fullName.toLowerCase().includes(q));
      return c.json(
        githubReposResponseSchema.parse({
          repos: hits.map((r) => ({
            id: r.id,
            owner: r.owner,
            name: r.name,
            full_name: r.fullName,
            private: r.isPrivate,
          })),
          ...(grantReposUrl !== null ? { grantReposUrl } : {}),
        }),
      );
    })

    .get('/api/teams/:id/mcp-connectors/directory', conditionalGet(), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json({
        remoteMcp: REMOTE_MCP_DIRECTORY,
        composioConfigured: readComposioKey(composioDeps().composio, teamId) !== null,
      });
    })

    .get('/api/teams/:id/mcp-connectors/composio', conditionalGet(), async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(await listComposioApps(composioDeps(), teamId));
    })

    .put('/api/teams/:id/mcp-connectors/composio/key', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(composioKeyBodySchema, (await jsonBody(c)) ?? {}, 'body');
      const deps = composioDeps().composio;
      await verifyComposioKey(deps, body.apiKey);
      saveComposioKey(deps, teamId, body.apiKey);
      return c.json({ configured: true });
    })

    .delete('/api/teams/:id/mcp-connectors/composio/key', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      deleteComposioKey(composioDeps().composio, teamId);
      return c.body(null, 204);
    })

    .post('/api/teams/:id/mcp-connectors/composio/connect', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(composioConnectBodySchema, (await jsonBody(c)) ?? {}, 'body');
      return c.json(await connectComposioApp(composioDeps(), teamId, body));
    })

    .post('/api/teams/:id/mcp-connectors/composio/:cid/complete', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(await completeComposioApp(composioDeps(), teamId, c.req.param('cid')));
    })

    .get('/api/teams/:id/mcp-connectors', conditionalGet(), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      refreshConnectorIcons();
      return c.json(listMcpConnectors(mcpDeps(), teamId));
    })

    .get('/api/teams/:id/mcp-connectors/local', conditionalGet(), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(localMcpEntries(mcpDeps(), teamId));
    })

    .post(
      '/api/teams/:id/mcp-connectors/local/import',
      zodJson(importLocalMcpBodySchema),
      async (c) => {
        const teamId = requireTeam(ctx, c.req.param('id'));
        const id = importLocalMcp(mcpDeps(), teamId, c.req.valid('json').key);
        refreshConnectorIcons();
        return c.json(toConnectorRecord(mcpDeps(), connectorRow(mcpDeps(), teamId, id)), 201);
      },
    )

    .post('/api/teams/:id/mcp-connectors', zodJson(createMcpConnectorBodySchema), async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      const created = createMcpConnector(mcpDeps(), teamId, body);
      refreshConnectorIcons();
      return c.json(await checkMcpConnector(mcpDeps(), teamId, created.id), 201);
    })

    .patch(
      '/api/teams/:id/mcp-connectors/:cid',
      zodJson(patchMcpConnectorBodySchema),
      async (c) => {
        const teamId = requireTeam(ctx, c.req.param('id'));
        const body = c.req.valid('json');
        const { record, targetChanged } = updateMcpConnector(
          mcpDeps(),
          teamId,
          c.req.param('cid'),
          body,
        );
        refreshConnectorIcons();
        return c.json(
          targetChanged ? await checkMcpConnector(mcpDeps(), teamId, record.id) : record,
        );
      },
    )

    .delete('/api/teams/:id/mcp-connectors/:cid', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const cid = c.req.param('cid');
      const row = connectorRow(mcpDeps(), teamId, cid);
      if (row.authKind === 'composio') {
        if (!(await removeComposioApp(composioDeps(), teamId, cid))) {
          throw notFound(`mcp connector ${cid}`);
        }
        return c.body(null, 204);
      }
      if (!deleteMcpConnector(mcpDeps(), teamId, cid)) throw notFound(`mcp connector ${cid}`);
      return c.body(null, 204);
    })

    .post('/api/teams/:id/mcp-connectors/oauth/start', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(startMcpConnectorOAuthBodySchema, await jsonBody(c), 'body');
      return c.json(
        await startMcpConnectorAuthorize(oauthDeps(), {
          teamId,
          origin: c.req.header('origin') ?? requestOrigin(c),
          body,
        }),
      );
    })

    .post('/api/teams/:id/mcp-connectors/oauth/relay/start', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(startMcpConnectorOAuthBodySchema, await jsonBody(c), 'body');
      return c.json(
        await startMcpOAuthRelay(oauthDeps(), {
          teamId,
          callerKey: relayCallerKey(c),
          body,
        }),
      );
    });

  const sub14 = new Hono()
    .get('/api/teams/:id/mcp-connectors/oauth/relay/:flowId', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(
        getMcpOAuthRelayStatus(oauthDeps(), {
          teamId,
          callerKey: relayCallerKey(c),
          flowId: c.req.param('flowId'),
        }),
      );
    })

    .post('/api/teams/:id/mcp-connectors/oauth/relay/complete', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(mcpOAuthRelayCompleteBodySchema, await jsonBody(c), 'body');
      return c.json(
        await completeMcpOAuthRelay(oauthDeps(), {
          teamId,
          callerKey: relayCallerKey(c),
          flowId: body.flowId,
          query: body.query,
        }),
      );
    })

    .post('/api/teams/:id/mcp-connectors/oauth/relay/cancel', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(mcpOAuthRelayCancelBodySchema, await jsonBody(c), 'body');
      cancelMcpOAuthRelay(oauthDeps(), {
        teamId,
        callerKey: relayCallerKey(c),
        flowId: body.flowId,
      });
      return c.body(null, 204);
    })

    .get('/api/teams/:id/mcp-connectors/github', conditionalGet(), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(githubConnectorAvailability(mcpDeps(), teamId));
    })

    .post('/api/teams/:id/mcp-connectors/github/bind', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(bindGithubConnectorBodySchema, (await jsonBody(c)) ?? {}, 'body');
      if (!hasGithubConnection(ctx.db, teamId)) throw new HttpError(409, 'connect GitHub first');
      const deps = mcpDeps();
      const target = githubConnectorTarget(deps, teamId, body.connectorId);
      const id = bindGithubConnector(deps, teamId, target);
      try {
        await checkMcpConnector(deps, teamId, id);
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
      }
      return c.json(toConnectorRecord(deps, connectorRow(deps, teamId, id)), 201);
    })

    .post('/api/teams/:id/mcp-connectors/github/device', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(
        startGithubConnectorDeviceBodySchema,
        (await jsonBody(c)) ?? {},
        'body',
      );
      return c.json(
        await startGithubConnectorDevice(mcpDeps(), connectionDeviceDeps(), {
          teamId,
          userId: ctx.user.id,
          connectorId: body.connectorId,
        }),
      );
    })

    .post('/api/teams/:id/mcp-connectors/github/device/:attempt', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const result = await pollGithubConnectorDevice(mcpDeps(), connectionDeviceDeps(), {
        teamId,
        userId: ctx.user.id,
        attemptId: c.req.param('attempt'),
      });
      if (result.status === 'complete') adoptGithubProfile(ctx, teamId);
      return c.json(result);
    })

    .delete('/api/teams/:id/mcp-connectors/github/device/:attempt', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      cancelGithubConnectorDevice(connectionDeviceDeps(), {
        teamId,
        userId: ctx.user.id,
        attemptId: c.req.param('attempt'),
      });
      return c.body(null, 204);
    })

    .post('/api/teams/:id/mcp-connectors/:cid/github/installations', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json({
        installed: await githubConnectorInstalled(mcpDeps(), teamId, c.req.param('cid')),
      });
    })

    .post('/api/teams/:id/mcp-connectors/:cid/check', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(await checkMcpConnector(mcpDeps(), teamId, c.req.param('cid')));
    })

    .get('/api/teams/:id/secrets', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      c.header('Cache-Control', 'no-store');
      const secrets: SecretListEntry[] = listSecretsWithEnvValues(keysvc, teamId);
      return c.json(secrets);
    })

    .get('/api/teams/:id/secrets/audit', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      c.header('Cache-Control', 'no-store');
      return c.json(listSecretAudits(ctx.db, teamId));
    })

    .post('/api/teams/:id/secrets', zodJson(setSecretBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      const record = createSecret(keysvc, {
        teamId,
        name: body.name,
        description: body.description ?? null,
        value: body.value,
        projectId: body.projectId ?? null,
        ...(body.kind !== undefined ? { kind: body.kind } : {}),
        ...(body.delivery !== undefined ? { delivery: body.delivery } : {}),
        ...(body.http !== undefined ? { http: body.http } : {}),
      });
      if (isComposioSecretName(record.name)) {
        invalidateComposioToolkitCache(ctx.db, teamId);
      }
      return c.json(record, 201);
    })

    .patch('/api/teams/:id/secrets/:sid', zodJson(patchSecretBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      const hadComposioKey = readComposioKey(composioDeps().composio, teamId) !== null;
      const updated = updateSecret(keysvc, teamId, c.req.param('sid'), body);
      if (
        isComposioSecretName(updated.name) ||
        (hadComposioKey && readComposioKey(composioDeps().composio, teamId) === null)
      ) {
        invalidateComposioToolkitCache(ctx.db, teamId);
      }
      return c.json(updated);
    })

    .delete('/api/teams/:id/secrets/:sid', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const hadComposioKey = readComposioKey(composioDeps().composio, teamId) !== null;
      if (!deleteSecret(keysvc, teamId, c.req.param('sid'))) {
        throw notFound(`secret ${c.req.param('sid')}`);
      }
      if (hadComposioKey && readComposioKey(composioDeps().composio, teamId) === null) {
        invalidateComposioToolkitCache(ctx.db, teamId);
      }
      return c.body(null, 204);
    })

    .post('/api/teams/:id/secret-requests', zodJson(secretRequestAnswerSchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      c.header('Cache-Control', 'no-store');
      return c.json(answerSecretRequest(keysvc, teamId, body));
    });
  return new Hono()
    .route('/', sub1)
    .route('/', sub2)
    .route('/', sub7)
    .route('/', sub8)
    .route('/', sub9)
    .route('/', sub12)
    .route('/', sub13)
    .route('/', sub14);
}
