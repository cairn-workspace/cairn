import {
  computerCallIdSchema,
  gitReceiptDelivered,
  gitReceiptOfEpoch,
  MACHINE_API_ROUTES,
  machineAccountChangeReplySchema,
  machineAccountLoginEventBodySchema,
  machineAccountSyncEventBodySchema,
  machineAppOutputReplySchema,
  machineBrowserEnsureReplySchema,
  machineCredentialBindBodySchema,
  machineCredentialChallengeBodySchema,
  machineCredentialTokenBodySchema,
  machineDiskCleanupReplySchema,
  machineModelCheckReplySchema,
  machineScriptWatchEventBodySchema,
  machineToolResultBodySchema,
  machineWorkspaceFileReplySchema,
  machineWorkspaceReclaimResponseSchema,
  machineWorkspaceTestMergeReplySchema,
  machineWorktreesRemoveReplySchema,
  taskAppsReportBodySchema,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { receiveMachineAccountSyncEvent } from '../accounts/providers/account-sync.js';
import { machine } from '../db/schema.js';
import { HttpError, notFound, parseWith } from '../lib/errors.js';
import { openSseStream } from '../lib/sse-headers.js';
import { isAuthenticatedCaller } from '../lib/token-auth.js';
import { redeemBrowserSecretGrant } from '../machines/browser-vault.js';
import { receiveMachineAccountLoginEvent } from '../machines/machine-account-login.js';
import {
  findMachineByBearer,
  isDevicePublicKey,
  isMachineAccessToken,
  mintMachineAccessToken,
  newMachineChallenge,
  redeemMachineChallenge,
} from '../machines/machine-credential.js';
import { acceptMachineToolResult } from '../machines/machine-tool-calls.js';
import {
  listReclaimableArchivedProjects,
  listReclaimableMachineWorkspaces,
} from '../machines/machine-workspaces.js';
import { markConnected, markOffline } from '../machines/machines.js';
import { acceptRunnerAccountChange } from '../machines/runner-account-changes.js';
import { acceptRunnerReply } from '../machines/runner-replies.js';
import {
  drainQueuedOarFollowupsForMachine,
  resendUnconfirmedOarWorkerInputsForMachine,
} from '../runtime/oar/oar-worker-dispatch.js';
import { applyTaskAppReports } from '../runtime/tasks/task-apps.js';
import { acceptWorkspaceFile } from '../runtime/tasks/workspace-file-read.js';
import { acceptWorkspaceTestMerge } from '../runtime/tasks/workspace-test-merge.js';
import {
  ingestScriptWatchEvent,
  syncActiveScriptWatchesForMachine,
} from '../state/schedules/script-watch.js';
import type { AppContext } from '../system/context.js';
import { jsonBody } from './helpers.js';
import {
  bearer,
  type MachineRouteHelpers,
  machineStillAuthorized,
  resumeAndPublishQueuedWorkers,
  unauthorized,
} from './machine-auth.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from './oar-streams.js';

export function createMachineCallbackRoutes(ctx: AppContext, helpers: MachineRouteHelpers) {
  const { deps, me, executeMachineCommand } = helpers;
  const sub2 = new Hono()
    .get(MACHINE_API_ROUTES.stream, (c) => {
      const row = me(c);
      const token = bearer(c) ?? '';
      return openSseStream(c, async (stream) => {
        let lastWrite: Promise<unknown> = Promise.resolve();
        const unsubscribe = ctx.machineHub.subscribeMachine(
          row.teamId,
          row.id,
          (ev) => {
            lastWrite = stream.writeSSE({ data: JSON.stringify(ev) }).catch(() => {});
          },
          () => {
            void lastWrite.then(() => release());
          },
        );
        const connectionId = ctx.machineHub.connectionId(row.id) ?? '';
        markConnected(deps, row.id);
        lastWrite = stream
          .writeSSE({ data: JSON.stringify({ type: 'hello', connectionId }) })
          .catch(() => {});
        try {
          resumeAndPublishQueuedWorkers(ctx, row.teamId, row.id);
        } catch (error) {
          ctx.logger?.warn(
            { err: error, machineId: row.id },
            'failed to resume parked OAR workers for newly connected runner',
          );
        }
        try {
          await resendUnconfirmedOarWorkerInputsForMachine(oarWorkerDispatchOf(ctx), row.id, {
            immediate: true,
          });
        } catch (error) {
          ctx.logger?.warn(
            { err: error, machineId: row.id },
            'failed to resend unconfirmed OAR worker inputs on hello',
          );
        }
        try {
          await drainQueuedOarFollowupsForMachine(oarWorkerDispatchOf(ctx), row.id);
        } catch (error) {
          ctx.logger?.warn(
            { err: error, machineId: row.id },
            'failed to drain queued OAR follow-ups on hello',
          );
        }
        try {
          syncActiveScriptWatchesForMachine(ctx.db, ctx.machineHub, row.id);
        } catch (error) {
          ctx.logger?.warn(
            { err: error, machineId: row.id },
            'failed to sync active script watches on hello',
          );
        }
        const pingTimer = setInterval(() => {
          if (!machineStillAuthorized(ctx, token, row.id)) {
            if (ctx.machineHub.endConnection(row.id, connectionId))
              markOffline(deps, row.id, 'closed');
            release();
            return;
          }
          void stream.write(': ping\n\n').catch(() => {});
        }, ctx.pingIntervalMs);
        let release: () => void = () => {};
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        stream.onAbort(() => {
          ctx.machineHub.dropConnection(row.id, connectionId, () =>
            markOffline(deps, row.id, 'connection_lost'),
          );
          release();
        });
        await held;
        clearInterval(pingTimer);
        unsubscribe();
      });
    })

    .post(MACHINE_API_ROUTES.workspaceFile, async (c) => {
      const requestId = c.req.param('requestId');
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        (row, decoded) => {
          const body = parseWith(machineWorkspaceFileReplySchema, decoded, 'body');
          if (!acceptWorkspaceFile(ctx.machineHub, row.id, requestId, body)) {
            throw new HttpError(404, 'Workspace file request not found');
          }
          return c.json({ ok: true as const });
        },
      );
    })

    .post(MACHINE_API_ROUTES.workspaceTestMerge, async (c) => {
      const requestId = c.req.param('requestId');
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        (row, decoded) => {
          const body = parseWith(machineWorkspaceTestMergeReplySchema, decoded, 'body');
          if (!acceptWorkspaceTestMerge(ctx.machineHub, row.id, requestId, body)) {
            throw new HttpError(404, 'Workspace test merge request not found');
          }
          return c.json({ ok: true as const });
        },
      );
    })

    .post(MACHINE_API_ROUTES.tool, async (c) => {
      const requestId = c.req.param('requestId');
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        (row, decoded) => {
          const body = parseWith(machineToolResultBodySchema, decoded, 'body');
          if (!acceptMachineToolResult(ctx.machineHub, row.id, requestId, body)) {
            throw new HttpError(404, 'Machine tool request not found');
          }
          return c.json({ ok: true as const });
        },
      );
    });

  const sub3 = new Hono()
    .post(MACHINE_API_ROUTES.accountsChange, async (c) => {
      const requestId = c.req.param('requestId');
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        (row, decoded) => {
          const body = parseWith(machineAccountChangeReplySchema, decoded, 'body');
          if (!acceptRunnerAccountChange(ctx.machineHub, row.id, requestId, body)) {
            throw new HttpError(404, 'Account change request not found');
          }
          return c.json({ ok: true as const });
        },
      );
    })

    .post(MACHINE_API_ROUTES.modelCheck, async (c) => {
      const requestId = c.req.param('requestId');
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        (row, decoded) => {
          const body = parseWith(machineModelCheckReplySchema, decoded, 'body');
          if (!acceptRunnerReply(ctx.machineHub, row.id, 'model-check', requestId, body)) {
            throw new HttpError(404, 'Model check request not found');
          }
          return c.json({ ok: true as const });
        },
      );
    })

    .post('/api/machine/browser/ensure/:requestId', async (c) => {
      const requestId = c.req.param('requestId');
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        (row, decoded) => {
          const body = parseWith(machineBrowserEnsureReplySchema, decoded, 'body');
          if (!acceptRunnerReply(ctx.machineHub, row.id, 'browser-ensure', requestId, body)) {
            throw new HttpError(404, 'Browser ensure request not found');
          }
          return c.json({ ok: true as const });
        },
      );
    })

    .post('/api/machine/disk-cleanup/:requestId', async (c) => {
      const requestId = c.req.param('requestId');
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        (row, decoded) => {
          const body = parseWith(machineDiskCleanupReplySchema, decoded, 'body');
          if (!acceptRunnerReply(ctx.machineHub, row.id, 'disk-cleanup', requestId, body)) {
            throw new HttpError(404, 'Disk cleanup request not found');
          }
          return c.json({ ok: true as const });
        },
      );
    })

    .post(MACHINE_API_ROUTES.apps, async (c) => {
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        (row, decoded) => {
          applyTaskAppReports(ctx, row, parseWith(taskAppsReportBodySchema, decoded, 'body'));
          return c.json({ ok: true as const });
        },
      );
    })

    .post(MACHINE_API_ROUTES.appOutput, async (c) => {
      const requestId = c.req.param('requestId');
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        (row, decoded) => {
          const body = parseWith(machineAppOutputReplySchema, decoded, 'body');
          if (!acceptRunnerReply(ctx.machineHub, row.id, 'app-output', requestId, body)) {
            throw new HttpError(404, 'App output request not found');
          }
          return c.json({ ok: true as const });
        },
      );
    })

    .post(MACHINE_API_ROUTES.watchScriptEvent, async (c) => {
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        (row, decoded) => {
          const body = parseWith(machineScriptWatchEventBodySchema, decoded, 'body');
          return c.json(
            ingestScriptWatchEvent({ db: ctx.db, machineHub: ctx.machineHub }, row.id, body),
          );
        },
      );
    })

    .post('/api/machine/worktrees/remove/:requestId', async (c) => {
      const requestId = c.req.param('requestId');
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        (row, decoded) => {
          const body = parseWith(machineWorktreesRemoveReplySchema, decoded, 'body');
          if (!acceptRunnerReply(ctx.machineHub, row.id, 'worktrees-remove', requestId, body)) {
            throw new HttpError(404, 'Worktree remove request not found');
          }
          return c.json({ ok: true as const });
        },
      );
    })

    .post(MACHINE_API_ROUTES.accountsLoginEvent, async (c) => {
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        async (row, decoded) => {
          const body = parseWith(machineAccountLoginEventBodySchema, decoded ?? {}, 'body');
          const accepted = receiveMachineAccountLoginEvent(
            { machineHub: ctx.machineHub, hub: ctx.hub },
            row.id,
            body,
          );
          if (!accepted) throw notFound('Account login session');
          return c.json({ ok: true as const });
        },
      );
    })

    .post(MACHINE_API_ROUTES.accountsSyncEvent, async (c) => {
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        async (row, decoded) => {
          const body = parseWith(machineAccountSyncEventBodySchema, decoded ?? {}, 'body');
          if (!receiveMachineAccountSyncEvent(ctx, row.id, body)) throw notFound('Account sync');
          return c.json({ ok: true as const });
        },
      );
    })

    .get(MACHINE_API_ROUTES.computerSecrets, (c) => {
      const callId = parseWith(computerCallIdSchema, c.req.param('callId'), 'callId');
      const row = me(c);
      const payload = redeemBrowserSecretGrant({ db: deps.db, box: deps.box }, row.id, callId);
      c.header('cache-control', 'no-store');
      return c.json(payload);
    })

    .post(MACHINE_API_ROUTES.credentialBind, async (c) => {
      const token = bearer(c);
      if (!token) throw unauthorized();
      const body = parseWith(machineCredentialBindBodySchema, await jsonBody(c), 'body');
      if (!isDevicePublicKey(body.devicePublicKey)) throw new HttpError(400, 'invalid device key');
      const row = findMachineByBearer(ctx.db, ctx.secretBox, token);
      if (row === undefined || isMachineAccessToken(token)) throw unauthorized();
      const bound = ctx.db
        .update(machine)
        .set({ devicePublicKey: body.devicePublicKey })
        .where(and(eq(machine.id, row.id), isNull(machine.devicePublicKey)))
        .run();
      if (bound.changes !== 1) throw unauthorized();
      c.header('cache-control', 'no-store');
      return c.json({ ok: true as const });
    })

    .post(MACHINE_API_ROUTES.credentialChallenge, async (c) => {
      const body = parseWith(machineCredentialChallengeBodySchema, await jsonBody(c), 'body');
      c.header('cache-control', 'no-store');
      return c.json({ challenge: newMachineChallenge(ctx.secretBox, body.machineId) });
    })

    .post(MACHINE_API_ROUTES.credentialToken, async (c) => {
      const body = parseWith(machineCredentialTokenBodySchema, await jsonBody(c), 'body');
      const row = ctx.db.select().from(machine).where(eq(machine.id, body.machineId)).get();
      if (
        row === undefined ||
        row.retiredAt !== null ||
        row.tokenHash === null ||
        !redeemMachineChallenge(ctx.secretBox, row, body.challenge, body.signature)
      ) {
        throw unauthorized();
      }
      c.header('cache-control', 'no-store');
      return c.json(mintMachineAccessToken(ctx.secretBox, row));
    })

    .get(MACHINE_API_ROUTES.workspacesReclaimable, (c) => {
      const machineId = c.req.param('id');
      const token = bearer(c);
      const machineCaller = token ? findMachineByBearer(ctx.db, ctx.secretBox, token) : undefined;
      let teamId: string;
      if (machineCaller !== undefined) {
        if (machineCaller.id !== machineId) throw unauthorized();
        teamId = machineCaller.teamId;
      } else {
        if (ctx.authToken !== null && !isAuthenticatedCaller(c)) throw unauthorized();
        teamId = ctx.team.id;
      }
      const rawIds = c.req.query('ids') ?? c.req.query('conversationIds');
      const conversationIds =
        rawIds === undefined || rawIds.trim() === ''
          ? undefined
          : rawIds
              .split(',')
              .map((s) => s.trim())
              .filter((s) => s !== '');
      const store = oarStreamStoreOf(ctx);
      const hasRequiredGitReceipt = (sessionId: string, runEpoch: number): boolean => {
        const metadata = store.readSessionMetadata(sessionId);
        if (metadata?.workspace === undefined) return true;
        try {
          const receipt = gitReceiptOfEpoch(store.readAll(sessionId), runEpoch);
          return receipt !== null && gitReceiptDelivered(receipt);
        } catch {
          return false;
        }
      };
      const rawProjectIds = c.req.query('projectIds');
      const projectIds =
        rawProjectIds === undefined || rawProjectIds.trim() === ''
          ? undefined
          : rawProjectIds
              .split(',')
              .map((s) => s.trim())
              .filter((s) => s !== '');
      const reclaimable = listReclaimableMachineWorkspaces(ctx.db, {
        machineId,
        teamId,
        ...(conversationIds !== undefined ? { conversationIds } : {}),
        hasRequiredGitReceipt,
      });
      const archivedProjectIds =
        projectIds === undefined
          ? []
          : listReclaimableArchivedProjects(ctx.db, { teamId, projectIds });
      return c.json(
        machineWorkspaceReclaimResponseSchema.parse({
          conversationIds: reclaimable,
          ...(archivedProjectIds.length > 0 ? { archivedProjectIds } : {}),
        }),
      );
    });
  return new Hono().route('/', sub2).route('/', sub3);
}
