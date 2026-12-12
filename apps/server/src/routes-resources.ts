import {
  bindGithubConnectorBodySchema,
  capabilitiesResponseSchema,
  claudeSubscriptionTestSchema,
  composioConnectBodySchema,
  composioKeyBodySchema,
  createAntigravitySubscriptionSchema,
  createClaudeSubscriptionSchema,
  createDevinSubscriptionSchema,
  createMcpConnectorBodySchema,
  createProviderBodySchema,
  createScheduleBodySchema,
  createSkillBodySchema,
  githubReposResponseSchema,
  importSkillBodySchema,
  isDeprecatedPresetModel,
  lockSkillBodySchema,
  managedUpdateRuntimeSchema,
  mcpOAuthRelayCancelBodySchema,
  mcpOAuthRelayCompleteBodySchema,
  PHASE_VALUES,
  patchMachineBodySchema,
  patchMcpConnectorBodySchema,
  patchProviderBodySchema,
  patchScheduleBodySchema,
  probeProviderModelsRequestSchema,
  providerOrderBodySchema,
  REMOTE_MCP_DIRECTORY,
  refreshSkillBodySchema,
  registerSecretValue,
  renameAntigravitySubscriptionSchema,
  renameClaudeSubscriptionSchema,
  renameDevinSubscriptionSchema,
  type SecretListEntry,
  SKILL_ENTRY_FILE,
  secretRequestAnswerSchema,
  setSecretBodySchema,
  skillRecordSchema,
  startAccountLoginBodySchema,
  startGithubConnectorDeviceBodySchema,
  startMcpConnectorOAuthBodySchema,
  submitAccountLoginCodeBodySchema,
  THINKING_LEVELS,
  testProviderBodySchema,
  updateScheduleBodySchema,
} from '@cairn/shared';
import { and, eq, isNotNull, isNull, ne } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from './context.js';
import { machine, provider, routingRule, team, todo } from './db/schema.js';
import { conditionalGet } from './lib/conditional-get.js';
import { sha256Hex } from './lib/crypto.js';
import { HttpError, notFound, parseWith } from './lib/errors.js';
import {
  type GithubUserRepo,
  githubAppUserRepos,
  githubUserRepos,
  isGithubAppUserToken,
} from './lib/github.js';
import { nowMs } from './lib/ids.js';
import { peerHostOf } from './lib/peer-host.js';
import { requestPeerOf } from './lib/request-origin.js';
import { pairedDeviceIdOf } from './lib/token-auth.js';
import { newWebhookToken } from './lib/webhook-token.js';
import {
  githubAppOf,
  jsonBody,
  patchSecretBodySchema,
  requestOrigin,
  requireTeam,
  svcOf,
  zodJson,
  zodQuery,
} from './routes-helpers.js';
import { apiKeyProbeRunnerGrant } from './services/antigravity-model-probe-authorization.js';
import {
  antigravitySubscriptionUpstreamModels,
  createAntigravitySubscription,
  deleteAntigravitySubscription,
  disableAntigravitySubscription,
  enableAntigravitySubscription,
  listAntigravitySubscriptionSteps,
  listAntigravitySubscriptions,
  patchAntigravitySubscription,
  refreshAntigravityQuota,
  testAntigravitySubscriptionModel,
  verifyAntigravitySubscriptionConnection,
} from './services/antigravity-subscriptions.js';
import { listAutomationRuns } from './services/automation-pipeline.js';
import { listTeamMachines, listTeamSkills, withSkillSource } from './services/bootstrap.js';
import { AUTH_COOKIE } from './services/browser-session.js';
import {
  claudeSubscriptionUpstreamModels,
  createClaudeSubscription,
  deleteClaudeSubscription,
  disableClaudeSubscription,
  enableClaudeSubscription,
  listClaudeSubscriptions,
  refreshClaudeQuota,
  testClaudeSubscriptionModel,
  updateClaudeSubscription,
  verifySubscriptionConnection,
} from './services/claude-subscriptions.js';
import { pollCodexDeviceLogin, startCodexDeviceLogin } from './services/codex-device-login.js';
import {
  deleteComposioKey,
  readComposioKey,
  saveComposioKey,
  verifyComposioKey,
} from './services/composio.js';
import {
  type ComposioConnectorDeps,
  completeComposioApp,
  connectComposioApp,
  listComposioApps,
  removeComposioApp,
} from './services/composio-connectors.js';
import {
  createDevinSubscription,
  deleteDevinSubscription,
  devinSubscriptionUpstreamModels,
  disableDevinSubscription,
  enableDevinSubscription,
  listDevinSubscriptions,
  testDevinSubscriptionModel,
  updateDevinSubscription,
  verifyDevinSubscriptionConnection,
} from './services/devin-subscriptions.js';
import { planDocumentDiff } from './services/documents.js';
import { probeGuiSession } from './services/fs-pick.js';
import {
  deleteGithubConnection,
  hasGithubConnection,
  readGithubConnectionStatus,
  refreshingGithubFetch,
  teamGithubToken,
} from './services/github-connection.js';
import {
  cancelGithubConnectionDevice,
  type GithubConnectionDeviceDeps,
  githubConnectionInstallUrl,
  pollGithubConnectionDevice,
  startGithubConnectionDevice,
} from './services/github-connection-device.js';
import { adoptGithubProfile } from './services/github-profile.js';
import {
  cancelMachineAccountLogin,
  getMachineAccountLogin,
  startMachineAccountLogin,
  submitMachineAccountLoginCode,
} from './services/machine-account-login.js';
import {
  deleteMachineVendorAccount,
  moveMachineVendorSessions,
  parseAccountVendor,
  patchMachineVendorAccount,
  reorderMachineVendorAccounts,
  setMachineVendorActiveAccount,
} from './services/machine-accounts.js';
import {
  listPendingEnrollments,
  publishEnrollmentsChanged,
  rejectEnrollment,
} from './services/machine-enrollment.js';
import { revokeMachineToken } from './services/machine-revoke.js';
import { machineRunningCount, toMachineRecord } from './services/machines.js';
import {
  bindGithubConnector,
  cancelGithubConnectorDevice,
  githubConnectorAvailability,
  githubConnectorInstalled,
  githubConnectorTarget,
  pollGithubConnectorDevice,
  startGithubConnectorDevice,
} from './services/mcp-github-connector.js';
import { parseMcpPaste } from './services/mcp-paste-parser.js';
import {
  checkMcpConnector,
  connectorRow,
  createMcpConnector,
  deleteMcpConnector,
  githubAppOfDeps,
  listMcpConnectors,
  listMcpServers,
  type McpConnectorDeps,
  parseAndProbeMcpPaste,
  publicOAuthFetch,
  toConnectorRecord,
  updateMcpConnector,
} from './services/mcp-servers.js';
import { refreshAllRelayCatalogs } from './services/model-liveness.js';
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
  startOAuthAuthorize,
} from './services/oauth.js';
import { outsideArchivedProject } from './services/project-visibility.js';
import { probeProviderModels } from './services/provider-probe-models.js';
import {
  listUpstreamModels,
  ProviderTestLimiter,
  testProviderConnection,
} from './services/provider-test.js';
import {
  createProvider,
  deleteProvider,
  getModelSources,
  getProvidersEnvelope,
  updateProvider,
  writeProviderOrder,
} from './services/providers.js';
import { clearTeamRuleMachinePins, seedClaudeCodeRules } from './services/routing-rules.js';
import { runScheduleNow } from './services/schedule-run.js';
import {
  createSchedule,
  deleteSchedule,
  listSchedules,
  setScheduleEnabled,
  updateSchedule,
} from './services/schedules.js';
import { search } from './services/search.js';
import { answerSecretRequest } from './services/secret-requests.js';
import {
  createSecret,
  deleteSecret,
  listSecretAudits,
  listSecretsWithEnvValues,
  updateSecret,
} from './services/secrets.js';
import {
  checkSkillUpdates,
  importSkill,
  listGithubSkillCandidates,
  refreshSkill,
  SKILL_UPDATE_CHECK_MIN_INTERVAL_MS,
  type SkillImportOpts,
  skillImportOptsOf,
} from './services/skill-import.js';
import {
  listArchivedSkills,
  restoreArchivedSkill,
  setSkillLocked,
} from './services/skill-lifecycle.js';
import {
  createLocalSkill,
  deleteLocalSkill,
  listSkillFiles,
  readSkillFile,
  resolveTeamSkill,
  updateLocalSkill,
} from './services/skills.js';
import { getSubscriptionQuota } from './services/subscription-quota.js';
import { pollXaiDeviceLogin, startXaiDeviceLogin } from './services/xai-device-login.js';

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
    .get('/api/teams/:id/mcp-servers', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(listMcpServers({ mcpConfigPath: ctx.mcpConfigPath, db: ctx.db }, teamId));
    })

    .post(
      '/api/teams/:id/mcp-servers/parse-paste',
      zodJson(
        z.object({
          input: z.string().min(1),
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

    .get('/api/documents/:id/diff', (c) => {
      const against = c.req.query('againstVersion');
      const diff = planDocumentDiff(
        ctx.db,
        c.req.param('id'),
        against !== undefined && against !== '' ? Number(against) : undefined,
      );
      return c.json(diff);
    })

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

    .get('/api/schedules/:id/runs', zodQuery(z.object({ limit: z.string().optional() })), (c) => {
      const limit = Number(c.req.valid('query').limit ?? '20');
      return c.json(
        listAutomationRuns(ctx.db, c.req.param('id'), Number.isFinite(limit) ? limit : 20),
      );
    })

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
      const row = ctx.db.select().from(machine).where(eq(machine.id, id)).get();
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
      ctx.db
        .update(routingRule)
        .set({ machineId: null, updatedAt: nowMs() })
        .where(eq(routingRule.machineId, id))
        .run();
      const isCurrentDefault =
        ctx.db
          .select({ defaultMachineId: team.defaultMachineId })
          .from(team)
          .where(eq(team.id, row.teamId))
          .get()?.defaultMachineId === id;
      let nextDefaultId: string | null = null;
      if (isCurrentDefault) {
        const remaining = ctx.db
          .select({ id: machine.id, online: machine.online })
          .from(machine)
          .where(
            and(
              eq(machine.teamId, row.teamId),
              ne(machine.id, id),
              isNull(machine.retiredAt),
              isNotNull(machine.tokenHash),
            ),
          )
          .all()
          .sort(
            (a, b) =>
              Number(b.online) - Number(a.online) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
          );
        nextDefaultId = remaining[0]?.id ?? null;
        ctx.db
          .update(team)
          .set({ defaultMachineId: nextDefaultId })
          .where(and(eq(team.id, row.teamId), eq(team.defaultMachineId, id)))
          .run();
      }
      ctx.db.delete(machine).where(eq(machine.id, id)).run();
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

    .get('/api/capabilities', async (c) => {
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

    .put('/api/teams/:id/skills/:sid/lock', async (c) => {
      requireTeam(ctx, c.req.param('id'));
      const body = parseWith(lockSkillBodySchema, await jsonBody(c), 'body');
      setSkillLocked(ctx.db, ctx.skillsDir, c.req.param('sid'), body.locked, nowMs());
      return c.json({ id: c.req.param('sid'), locked: body.locked });
    })

    .get('/api/teams/:id/archived-skills', (c) => {
      requireTeam(ctx, c.req.param('id'));
      return c.json(listArchivedSkills(ctx.db, ctx.skillsDir));
    })

    .post('/api/teams/:id/archived-skills/:sid/restore', (c) => {
      requireTeam(ctx, c.req.param('id'));
      restoreArchivedSkill(ctx.db, ctx.skillsDir, c.req.param('sid'), nowMs());
      return c.json({ id: c.req.param('sid') });
    })

    .get('/api/teams/:id/skills/:sid', (c) => {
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

    .get('/api/teams/:id/skills/:sid/file', (c) => {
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
    });

  const keysvc = { db: ctx.db, box: ctx.secretBox };
  const antigravitySvc = {
    ...keysvc,
    machineHub: ctx.machineHub,
    fetchImpl: ctx.providerTestFetch ?? globalThis.fetch,
    ...(ctx.antigravityVerifyTimeoutMs !== undefined
      ? { verifyTimeoutMs: ctx.antigravityVerifyTimeoutMs }
      : {}),
  };
  const claudeUpstreamSvc = () => ({
    ...keysvc,
    fetch: ctx.providerTestFetch ?? globalThis.fetch,
    ...(ctx.providerTestTimeoutMs !== undefined ? { timeoutMs: ctx.providerTestTimeoutMs } : {}),
  });

  interface SubscriptionHandlerConfig<TCreate, TPatch> {
    notFoundLabel: string;
    parseCreate: (raw: unknown) => TCreate;
    parsePatch: (raw: unknown) => TPatch;
    list: (teamId: string) => unknown;
    create: (c: Context, teamId: string, body: TCreate) => unknown;
    remove: (teamId: string, cid: string) => boolean;
    patch: (teamId: string, cid: string, body: TPatch) => unknown;
    enable: (c: Context, teamId: string, cid: string) => Promise<unknown>;
    disable: (teamId: string, cid: string) => unknown;
    verify: (c: Context, teamId: string, cid: string) => Promise<unknown>;
    upstreamModels: (c: Context, teamId: string, cid: string) => Promise<unknown>;
    testModel: (
      teamId: string,
      cid: string,
      model: string,
      signal: AbortSignal,
    ) => Promise<unknown>;
    refreshQuota?: (c: Context, teamId: string) => Promise<unknown>;
  }

  function subscriptionHandlers<TCreate, TPatch>(spec: SubscriptionHandlerConfig<TCreate, TPatch>) {
    const param = (c: Context, key: string) => c.req.param(key) ?? '';
    return {
      list: (c: Context) => {
        const teamId = requireTeam(ctx, param(c, 'id'));
        return c.json(spec.list(teamId));
      },
      quota: async (c: Context) => {
        const teamId = requireTeam(ctx, param(c, 'id'));
        if (!spec.refreshQuota) throw notFound(spec.notFoundLabel);
        return c.json(await spec.refreshQuota(c, teamId));
      },
      create: async (c: Context) => {
        const teamId = requireTeam(ctx, param(c, 'id'));
        const body = spec.parseCreate(await jsonBody(c));
        return c.json(spec.create(c, teamId, body), 201);
      },
      remove: (c: Context) => {
        const teamId = requireTeam(ctx, param(c, 'id'));
        if (!spec.remove(teamId, param(c, 'cid'))) throw notFound(spec.notFoundLabel);
        return c.body(null, 204);
      },
      patch: async (c: Context) => {
        const teamId = requireTeam(ctx, param(c, 'id'));
        const body = spec.parsePatch(await jsonBody(c));
        return c.json(spec.patch(teamId, param(c, 'cid'), body));
      },
      upstreamModels: async (c: Context) => {
        const teamId = requireTeam(ctx, param(c, 'id'));
        return c.json(await spec.upstreamModels(c, teamId, param(c, 'cid')));
      },
      testModel: async (c: Context) => {
        const teamId = requireTeam(ctx, param(c, 'id'));
        const { model } = parseWith(claudeSubscriptionTestSchema, await jsonBody(c), 'body');
        return c.json(await spec.testModel(teamId, param(c, 'cid'), model, c.req.raw.signal));
      },
      enable: async (c: Context) => {
        const teamId = requireTeam(ctx, param(c, 'id'));
        return c.json(await spec.enable(c, teamId, param(c, 'cid')));
      },
      disable: (c: Context) => {
        const teamId = requireTeam(ctx, param(c, 'id'));
        return c.json(spec.disable(teamId, param(c, 'cid')));
      },
      verify: async (c: Context) => {
        const teamId = requireTeam(ctx, param(c, 'id'));
        return c.json(await spec.verify(c, teamId, param(c, 'cid')));
      },
    };
  }

  const claudeSub = subscriptionHandlers({
    notFoundLabel: 'Claude subscription connection',
    parseCreate: (raw) => parseWith(createClaudeSubscriptionSchema, raw, 'body'),
    parsePatch: (raw) => parseWith(renameClaudeSubscriptionSchema, raw, 'body'),
    list: (teamId) => listClaudeSubscriptions(keysvc, teamId),
    refreshQuota: (_c, teamId) => refreshClaudeQuota(claudeUpstreamSvc(), teamId),
    create: (_c, teamId, body) => {
      const created = createClaudeSubscription(keysvc, teamId, body);
      if (created.enabled) seedClaudeCodeRules(ctx.db, teamId);
      return created;
    },
    remove: (teamId, cid) => deleteClaudeSubscription(keysvc, teamId, cid),
    patch: (teamId, cid, body) => updateClaudeSubscription(keysvc, teamId, cid, body),
    upstreamModels: (_c, teamId, cid) =>
      claudeSubscriptionUpstreamModels(claudeUpstreamSvc(), teamId, cid),
    testModel: (teamId, cid, model) =>
      testClaudeSubscriptionModel(claudeUpstreamSvc(), teamId, cid, model),
    enable: (_c, teamId, cid) => enableClaudeSubscription(claudeUpstreamSvc(), teamId, cid),
    disable: (teamId, cid) => disableClaudeSubscription(keysvc, teamId, cid),
    verify: async (_c, teamId, subscriptionId) => {
      const started = performance.now();
      const result = await verifySubscriptionConnection(
        claudeUpstreamSvc(),
        teamId,
        subscriptionId,
      );
      ctx.logger?.info(
        {
          teamId,
          subscriptionId,
          ok: result.ok,
          reason: result.reason ?? null,
          durationMs: Math.round(performance.now() - started),
        },
        'Claude subscription verification completed',
      );
      return result;
    },
  });
  const sub4 = new Hono()
    .get('/api/teams/:id/claude-subscriptions', conditionalGet(), claudeSub.list)
    .post('/api/teams/:id/claude-subscriptions/quota', claudeSub.quota)
    .post('/api/teams/:id/claude-subscriptions', claudeSub.create)
    .delete('/api/teams/:id/claude-subscriptions/:cid', claudeSub.remove)
    .patch('/api/teams/:id/claude-subscriptions/:cid', claudeSub.patch)
    .post('/api/teams/:id/claude-subscriptions/:cid/upstream-models', claudeSub.upstreamModels)
    .post('/api/teams/:id/claude-subscriptions/:cid/test', claudeSub.testModel)
    .post('/api/teams/:id/claude-subscriptions/:cid/enable', claudeSub.enable)
    .post('/api/teams/:id/claude-subscriptions/:cid/disable', claudeSub.disable)
    .post('/api/teams/:id/claude-subscriptions/:cid/verify', claudeSub.verify);

  const devinSub = subscriptionHandlers({
    notFoundLabel: 'Devin subscription connection',
    parseCreate: (raw) => parseWith(createDevinSubscriptionSchema, raw, 'body'),
    parsePatch: (raw) => parseWith(renameDevinSubscriptionSchema, raw, 'body'),
    list: (teamId) => listDevinSubscriptions(keysvc, teamId),
    create: (_c, teamId, body) => createDevinSubscription(keysvc, teamId, body),
    remove: (teamId, cid) => deleteDevinSubscription(keysvc, teamId, cid),
    patch: (teamId, cid, body) => updateDevinSubscription(keysvc, teamId, cid, body),
    upstreamModels: (_c, teamId, cid) => devinSubscriptionUpstreamModels(keysvc, teamId, cid),
    testModel: (teamId, cid, model, signal) =>
      testDevinSubscriptionModel(
        { ...keysvc, machineHub: ctx.machineHub },
        teamId,
        cid,
        model,
        signal,
      ),
    enable: (_c, teamId, cid) => enableDevinSubscription(keysvc, teamId, cid),
    disable: (teamId, cid) => disableDevinSubscription(keysvc, teamId, cid),
    verify: (_c, teamId, cid) => verifyDevinSubscriptionConnection(keysvc, teamId, cid),
  });
  const sub5 = new Hono()
    .get('/api/teams/:id/devin-subscriptions', conditionalGet(), devinSub.list)
    .post('/api/teams/:id/devin-subscriptions', devinSub.create)
    .delete('/api/teams/:id/devin-subscriptions/:cid', devinSub.remove)
    .patch('/api/teams/:id/devin-subscriptions/:cid', devinSub.patch)
    .post('/api/teams/:id/devin-subscriptions/:cid/upstream-models', devinSub.upstreamModels)
    .post('/api/teams/:id/devin-subscriptions/:cid/test', devinSub.testModel);
  const sub6 = new Hono()
    .post('/api/teams/:id/devin-subscriptions/:cid/enable', devinSub.enable)
    .post('/api/teams/:id/devin-subscriptions/:cid/disable', devinSub.disable)
    .post('/api/teams/:id/devin-subscriptions/:cid/verify', devinSub.verify);

  const antigravitySub = subscriptionHandlers({
    notFoundLabel: 'Antigravity subscription connection',
    parseCreate: (raw) => parseWith(createAntigravitySubscriptionSchema, raw, 'body'),
    parsePatch: (raw) => parseWith(renameAntigravitySubscriptionSchema, raw, 'body'),
    list: (teamId) => listAntigravitySubscriptions(keysvc, teamId),
    refreshQuota: (c, teamId) =>
      refreshAntigravityQuota(antigravitySvc, teamId, { signal: c.req.raw.signal }),
    create: (_c, teamId, body) => createAntigravitySubscription(keysvc, teamId, body),
    remove: (teamId, cid) => deleteAntigravitySubscription(keysvc, teamId, cid),
    patch: (teamId, cid, body) => patchAntigravitySubscription(keysvc, teamId, cid, body),
    upstreamModels: (c, teamId, cid) =>
      antigravitySubscriptionUpstreamModels(antigravitySvc, teamId, cid, c.req.raw.signal),
    testModel: (teamId, cid, model, signal) =>
      testAntigravitySubscriptionModel(
        {
          ...antigravitySvc,
          machineHub: ctx.machineHub,
          apiKeyProbeRunnerGrant: (machineId) => apiKeyProbeRunnerGrant(ctx.db, teamId, machineId),
        },
        teamId,
        cid,
        model,
        signal,
      ),
    enable: (c, teamId, cid) =>
      enableAntigravitySubscription(antigravitySvc, teamId, cid, { signal: c.req.raw.signal }),
    disable: (teamId, cid) => disableAntigravitySubscription(keysvc, teamId, cid),
    verify: (c, teamId, cid) =>
      verifyAntigravitySubscriptionConnection(antigravitySvc, teamId, cid, {
        signal: c.req.raw.signal,
      }),
  });
  const sub7 = new Hono()
    .get('/api/teams/:id/antigravity-subscriptions', conditionalGet(), antigravitySub.list)
    .post('/api/teams/:id/antigravity-subscriptions/quota', antigravitySub.quota)
    .post('/api/teams/:id/antigravity-subscriptions', antigravitySub.create)
    .delete('/api/teams/:id/antigravity-subscriptions/:cid', antigravitySub.remove)
    .patch('/api/teams/:id/antigravity-subscriptions/:cid', antigravitySub.patch)
    .post(
      '/api/teams/:id/antigravity-subscriptions/:cid/upstream-models',
      antigravitySub.upstreamModels,
    )
    .post('/api/teams/:id/antigravity-subscriptions/:cid/test', antigravitySub.testModel)
    .post('/api/teams/:id/antigravity-subscriptions/:cid/enable', antigravitySub.enable)
    .post('/api/teams/:id/antigravity-subscriptions/:cid/disable', antigravitySub.disable)
    .post('/api/teams/:id/antigravity-subscriptions/:cid/verify', antigravitySub.verify)

    .post('/api/teams/:id/machines/:mid/accounts/:vendor/login', async (c) => {
      if (pairedDeviceIdOf(c) !== null) throw new HttpError(403, 'Owner access required');
      const teamId = requireTeam(ctx, c.req.param('id'));
      const vendor = parseAccountVendor(c.req.param('vendor'));
      const raw = await jsonBody(c);
      const body = parseWith(startAccountLoginBodySchema, raw ?? {}, 'body');
      const result = startMachineAccountLogin(
        { db: ctx.db, machineHub: ctx.machineHub, hub: ctx.hub },
        {
          teamId,
          machineId: c.req.param('mid'),
          vendor,
          ...(body.label !== undefined ? { label: body.label } : {}),
          ...(body.accountId !== undefined ? { accountId: body.accountId } : {}),
        },
      );
      return c.json(result, 202);
    })

    .get('/api/teams/:id/machines/:mid/accounts/logins/:loginId', (c) => {
      if (pairedDeviceIdOf(c) !== null) throw new HttpError(403, 'Owner access required');
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(
        getMachineAccountLogin(
          { db: ctx.db, machineHub: ctx.machineHub },
          {
            teamId,
            machineId: c.req.param('mid'),
            loginId: c.req.param('loginId'),
          },
        ),
      );
    })

    .post('/api/teams/:id/machines/:mid/accounts/logins/:loginId/code', async (c) => {
      if (pairedDeviceIdOf(c) !== null) throw new HttpError(403, 'Owner access required');
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(submitAccountLoginCodeBodySchema, await jsonBody(c), 'body');
      return c.json(
        submitMachineAccountLoginCode(
          { db: ctx.db, machineHub: ctx.machineHub },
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
      if (pairedDeviceIdOf(c) !== null) throw new HttpError(403, 'Owner access required');
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(
        cancelMachineAccountLogin(
          { db: ctx.db, machineHub: ctx.machineHub, hub: ctx.hub },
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
        setMachineVendorActiveAccount(ctx, {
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
        moveMachineVendorSessions(ctx, {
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
        reorderMachineVendorAccounts(ctx, {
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
        patchMachineVendorAccount(ctx, {
          teamId,
          machineId: c.req.param('mid'),
          vendor,
          accountId: c.req.param('accountId'),
          ...(typeof body?.label === 'string' ? { label: body.label } : {}),
          ...(typeof body?.paused === 'boolean' ? { paused: body.paused } : {}),
        }),
      );
    })

    .delete('/api/teams/:id/machines/:mid/accounts/:vendor/:accountId', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const vendor = parseAccountVendor(c.req.param('vendor'));
      return c.json(
        deleteMachineVendorAccount(ctx, {
          teamId,
          machineId: c.req.param('mid'),
          vendor,
          accountId: c.req.param('accountId'),
        }),
      );
    });

  const sub8 = new Hono()
    .get('/api/teams/:id/antigravity-subscriptions/:cid/steps', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const limit = Math.min(
        Math.max(Math.trunc(Number(c.req.query('limit') ?? 20)) || 20, 1),
        100,
      );
      return c.json(listAntigravitySubscriptionSteps(keysvc, teamId, c.req.param('cid'), limit));
    })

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

    .get('/api/teams/:id/model-sources', conditionalGet(), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      refreshAllRelayCatalogs(keysvc, teamId).catch(() => {});
      return c.json(getModelSources(keysvc, teamId));
    })

    .post('/api/teams/:id/providers/runtimes/check-updates', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const rawBody = await c.req.text();
      let bodyValue: unknown = {};
      if (rawBody.trim() !== '') {
        try {
          bodyValue = JSON.parse(rawBody);
        } catch {
          throw new HttpError(400, 'Invalid JSON body');
        }
      }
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

    .post('/api/teams/:id/providers/runtimes/:runtime/update', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const parsed = managedUpdateRuntimeSchema.safeParse(c.req.param('runtime'));
      if (!parsed.success) throw notFound(`runtime ${c.req.param('runtime')}`);
      const onlineMachines = ctx.db
        .select({ id: machine.id })
        .from(machine)
        .where(and(eq(machine.teamId, teamId), eq(machine.online, true), isNull(machine.retiredAt)))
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
    mcpConfigPath: ctx.mcpConfigPath,
    fetch: ctx.mcpFetch ?? publicOAuthFetch,
    oauthFetch: ctx.mcpFetch ?? publicOAuthFetch,
    oauthState: ctx.mcpOAuthState,
    githubFetch: ctx.githubFetch,
    oauthClient: ctx.oauthClient,
    ...(ctx.mcpGithubApp !== undefined ? { githubApp: ctx.mcpGithubApp } : {}),
    ...(ctx.mcpDnsLookupFn !== undefined ? { dnsLookupFn: ctx.mcpDnsLookupFn } : {}),
  });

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

  const xaiDeviceDeps = () => ({
    db: ctx.db,
    box: ctx.secretBox,
    fetch: ctx.oauthFetch ?? globalThis.fetch,
    states: ctx.xaiDeviceStates,
  });

  const sub10 = new Hono()
    .post('/api/teams/:id/providers/oauth/xai/device', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const started = await startXaiDeviceLogin(xaiDeviceDeps(), {
        teamId,
        createdBy: ctx.user.id,
      });
      return c.json(started);
    })

    .post('/api/teams/:id/providers/oauth/xai/device/poll', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = (await jsonBody(c)) as { state?: unknown };
      if (typeof body.state !== 'string' || body.state === '') {
        throw new HttpError(400, 'state required');
      }
      return c.json(await pollXaiDeviceLogin(xaiDeviceDeps(), { teamId, state: body.state }));
    });

  const codexDeviceDeps = () => ({
    db: ctx.db,
    box: ctx.secretBox,
    fetch: ctx.oauthFetch ?? globalThis.fetch,
    states: ctx.codexDeviceStates,
  });

  const sub11 = new Hono().post('/api/teams/:id/providers/oauth/openai-codex/device', async (c) => {
    const teamId = requireTeam(ctx, c.req.param('id'));
    const started = await startCodexDeviceLogin(codexDeviceDeps(), {
      teamId,
      createdBy: ctx.user.id,
    });
    return c.json(started);
  });

  const sub12 = new Hono()
    .post('/api/teams/:id/providers/oauth/openai-codex/device/poll', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = (await jsonBody(c)) as { state?: unknown };
      if (typeof body.state !== 'string' || body.state === '') {
        throw new HttpError(400, 'state required');
      }
      return c.json(await pollCodexDeviceLogin(codexDeviceDeps(), { teamId, state: body.state }));
    })

    .post('/api/teams/:id/providers/oauth/:preset/authorize', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const origin = c.req.header('origin') ?? requestOrigin(c);
      try {
        const { authorizationUrl } = startOAuthAuthorize(oauthDeps(), {
          teamId,
          presetId: c.req.param('preset'),
          origin,
        });
        return c.json({ authorizationUrl });
      } catch (err) {
        if (err instanceof OAuthFlowError) {
          if (err.reason === 'unknown-family') throw new HttpError(404, err.message);
          if (err.reason === 'not-configured') throw new HttpError(400, err.message);
        }
        throw err;
      }
    })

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
          outcome.kind === 'provider'
            ? `oauth=connected&provider=${outcome.presetId}`
            : outcome.kind === 'mcp-connector'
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

    .get('/api/teams/:id/github/connection', (c) => {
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

    .get('/api/teams/:id/mcp-connectors/directory', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json({
        remoteMcp: REMOTE_MCP_DIRECTORY,
        composioConfigured: readComposioKey(composioDeps().composio, teamId) !== null,
      });
    })

    .get('/api/teams/:id/mcp-connectors/composio', async (c) => {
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

    .get('/api/teams/:id/mcp-connectors', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(listMcpConnectors(mcpDeps(), teamId));
    })

    .post('/api/teams/:id/mcp-connectors', zodJson(createMcpConnectorBodySchema), async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      const created = createMcpConnector(mcpDeps(), teamId, body);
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

    .get('/api/teams/:id/mcp-connectors/github', (c) => {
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
      return c.json(record, 201);
    })

    .patch('/api/teams/:id/secrets/:sid', zodJson(patchSecretBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      return c.json(updateSecret(keysvc, teamId, c.req.param('sid'), body));
    })

    .delete('/api/teams/:id/secrets/:sid', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      if (!deleteSecret(keysvc, teamId, c.req.param('sid'))) {
        throw notFound(`secret ${c.req.param('sid')}`);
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
    .route('/', sub4)
    .route('/', sub5)
    .route('/', sub6)
    .route('/', sub7)
    .route('/', sub8)
    .route('/', sub9)
    .route('/', sub10)
    .route('/', sub11)
    .route('/', sub12)
    .route('/', sub13)
    .route('/', sub14);
}
