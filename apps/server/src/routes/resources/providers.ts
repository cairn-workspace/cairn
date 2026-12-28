import {
  acpAgentSpecSchema,
  batchImportApiKeysRequestSchema,
  createProviderBodySchema,
  desiredHarnessVersionsSchema,
  managedUpdateRuntimeSchema,
  patchProviderBodySchema,
  probeProviderModelsRequestSchema,
  providerOrderBodySchema,
  putSubscriptionModelsBodySchema,
  SSE_EVENT_TYPES,
  testProviderBodySchema,
  testSubscriptionModelBodySchema,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { machine } from '../../db/schema.js';
import { conditionalGet } from '../../lib/conditional-get.js';
import { HttpError, notFound, parseWith } from '../../lib/errors.js';
import {
  getTeamDesiredHarnessVersions,
  setTeamDesiredHarnessVersions,
} from '../../services/machines/desired-harness-versions.js';
import { parseAccountVendor } from '../../services/machines/machine-accounts.js';
import { getAcpRegistryService } from '../../services/oar/acp-registry.js';
import { batchImportApiKeys } from '../../services/providers/batch-import.js';
import { refreshAllRelayCatalogs } from '../../services/providers/model-liveness.js';
import { probeProviderModels } from '../../services/providers/provider-probe-models.js';
import {
  listUpstreamModels,
  ProviderTestLimiter,
  testProviderConnection,
} from '../../services/providers/provider-test.js';
import {
  createProvider,
  deleteProvider,
  getModelSources,
  getProvidersEnvelope,
  updateProvider,
  writeProviderOrder,
  writeSubscriptionModels,
} from '../../services/providers/providers.js';
import {
  subscriptionModelsRecord,
  subscriptionUpstreamModels,
  testSubscriptionModel,
} from '../../services/providers/subscription-models.js';
import type { MachinePresenceFacet } from '../../services/system/events.js';
import { jsonBody, optionalJsonBody, requireTeam, zodJson } from '../helpers.js';

export function createProviderResourceRoutes(ctx: AppContext) {
  const keysvc = { db: ctx.db, box: ctx.secretBox };
  const providerTestLimiter = new ProviderTestLimiter();
  const providerTestDeps = () => ({
    ...keysvc,
    fetch: ctx.providerTestFetch ?? globalThis.fetch,
    tokenFetch: ctx.oauthFetch ?? globalThis.fetch,
    ...(ctx.providerTestTimeoutMs === undefined ? {} : { timeoutMs: ctx.providerTestTimeoutMs }),
  });

  const core = new Hono()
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
        type: SSE_EVENT_TYPES.machinePresence,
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

  const probing = new Hono()
    .post(
      '/api/teams/:id/providers/batch-import',
      zodJson(batchImportApiKeysRequestSchema),
      async (c) => {
        const teamId = requireTeam(ctx, c.req.param('id'));
        const body = c.req.valid('json');
        c.header('Cache-Control', 'no-store');
        return c.json(
          await batchImportApiKeys(keysvc, {
            teamId,
            createdBy: ctx.user.id,
            rawText: body.rawText,
            validate: body.validate,
            probeDeps: providerTestDeps(),
          }),
        );
      },
    )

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

  return new Hono().route('/', core).route('/', probing);
}
