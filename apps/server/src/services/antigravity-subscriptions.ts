import type {
  AntigravityRunnerLogin,
  AntigravitySubscription,
  AntigravitySubscriptionListEntry,
  AntigravitySubscriptionModel,
  AntigravitySubscriptionVerifyResult,
  ClaudeSubscriptionQuotaWindow,
  CreateAntigravitySubscription,
  MachineCapabilities,
  MachineModelTurnClaim,
  PatchAntigravitySubscription,
  ProviderFailure,
  ProviderTestResult,
  SecretBox,
  UpstreamModelsResult,
} from '@cairn/shared';
import {
  ANTIGRAVITY_OAUTH_CIPHER_PREFIX,
  DEFAULT_ANTIGRAVITY_MODELS,
  isInternalAntigravityModelId,
  isRegisteredMachine,
  sanitizeAccountName,
} from '@cairn/shared';
import { and, asc, desc, eq, isNull, like, or, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  antigravitySubscription,
  chiefThread,
  chiefTurnUsage,
  machine,
  session,
  todo,
} from '../db/schema.js';
import { HttpError, notFound } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import {
  fetchAntigravityApiKeyModels,
  verifyAntigravitySubscription,
} from './antigravity-subscription-verification.js';
import { dispatchAntigravityUsageProbe } from './antigravity-usage-probes.js';
import {
  buildTokenPatchChanges,
  CliSubscriptionService,
  fetchTokenUpstreamModels,
  verifyTokenCredentials,
} from './cli-subscriptions.js';
import { requestAntigravityVerify } from './machine-antigravity-verify.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import { timedCheck } from './subscription-check.js';
import {
  assertLabelHidesToken,
  claimRateWindow,
  dedupeSubscriptionModels,
  hasFreshQuotaObservation,
  isActiveQuotaWindow,
} from './subscription-helpers.js';
import { modelTurnFailure, runSubscriptionModelTurn } from './subscription-model-turn.js';

export type AntigravityAccountStepsPage = {
  steps: {
    stepId: string;
    kind: 'build' | 'plan' | 'chief' | 'review' | 'merge';
    threadId: string;
    todoId: string;
    title: string | null;
    startedAt: number;
    outcome: 'done' | 'failed' | 'running';
  }[];
  hasEarlier: boolean;
};

type Deps = {
  db: Db;
  box: SecretBox;
  machineHub?: MachineWakeHub;
  verifyTimeoutMs?: number;
  fetchImpl?: typeof fetch;
};
type Row = typeof antigravitySubscription.$inferSelect;
type RunnerDb = Pick<Db, 'select' | 'update'>;
type Runner = Pick<
  typeof machine.$inferSelect,
  'id' | 'name' | 'online' | 'kind' | 'lastSeenAt' | 'capabilities'
>;
const runnerColumns = {
  id: machine.id,
  name: machine.name,
  online: machine.online,
  kind: machine.kind,
  lastSeenAt: machine.lastSeenAt,
  capabilities: machine.capabilities,
};

const verificationWindows = new WeakMap<Db, Map<string, number>>();
const activeVerifications = new WeakMap<Db, Set<string>>();
const upstreamModelsWindows = new WeakMap<Db, Map<string, number>>();
export const ANTIGRAVITY_QUOTA_REFRESH_MS = 60_000;
export const ANTIGRAVITY_QUOTA_FRESH_MS = 5 * 60_000;
const OAUTH_CIPHER_PREFIX = ANTIGRAVITY_OAUTH_CIPHER_PREFIX;

function isHostModeRow(row: Pick<Row, 'tokenCipher'>): boolean {
  return row.tokenCipher === null || row.tokenCipher.startsWith(OAUTH_CIPHER_PREFIX);
}

function defaultSeedModels(): AntigravitySubscriptionModel[] {
  return DEFAULT_ANTIGRAVITY_MODELS.map(({ id, name }) => ({ id, name }));
}

function toRecord(row: Row): AntigravitySubscription {
  const hostMode = isHostModeRow(row);
  return {
    id: row.id,
    kind: 'antigravity-subscription',
    label: row.label,
    accountName: sanitizeAccountName(row.accountName),
    hasToken: !hostMode,
    ...(hostMode ? { runnerId: row.runnerId } : {}),
    expiresAt: row.expiresAt,
    enabled: row.enabledAt !== null,
    enabledAt: row.enabledAt,
    models: row.models,
    createdAt: row.createdAt,
  };
}

const subscriptions = new CliSubscriptionService<Row, AntigravitySubscription>({
  table: antigravitySubscription,
  notFoundLabel: 'Antigravity subscription connection',
  toRecord,
});

function registeredRunners(db: Pick<Db, 'select'>, teamId: string): Runner[] {
  return db
    .select(runnerColumns)
    .from(machine)
    .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .orderBy(asc(machine.name), asc(machine.id))
    .all()
    .filter(isRegisteredMachine);
}

function runnerLoginStatus(runner: Runner): AntigravityRunnerLogin['status'] {
  const report = runner.capabilities?.antigravity;
  if (!runner.online || report?.installed !== true) return 'unavailable';
  return report.authenticated === true ? 'ok' : 'missing_local_login';
}

function hostReportedAccountName(
  runners: readonly Runner[],
  boundRunnerId: string | null = null,
): string | null {
  const names = new Set<string>();
  for (const runner of runners) {
    if (boundRunnerId !== null && runner.id !== boundRunnerId) continue;
    if (!runner.online || runner.capabilities?.antigravity?.authenticated !== true) continue;
    const clean = sanitizeAccountName(runner.capabilities?.antigravity?.accountName);
    if (clean !== null) names.add(clean);
  }
  return names.size === 1 ? ([...names][0] ?? null) : null;
}

function effectiveHostAccountName(
  row: Pick<Row, 'runnerId' | 'accountName' | 'tokenCipher'>,
  registered: readonly Runner[],
): string | null {
  if (!isHostModeRow(row) || row.runnerId === null) {
    return sanitizeAccountName(row.accountName);
  }
  const bound = registered.find((entry) => entry.id === row.runnerId);
  const boundReported =
    bound !== undefined && bound.capabilities?.antigravity?.authenticated === true
      ? sanitizeAccountName(bound.capabilities?.antigravity?.accountName)
      : null;
  if (boundReported !== null) return boundReported;
  const stored = sanitizeAccountName(row.accountName);
  if (stored === null) return null;
  const claimedByOther = registered.some(
    (entry) =>
      entry.id !== row.runnerId &&
      sanitizeAccountName(entry.capabilities?.antigravity?.accountName) === stored,
  );
  return claimedByOther ? null : stored;
}

function nextHostAccountName(
  tx: Pick<Db, 'select'>,
  row: Pick<Row, 'teamId' | 'runnerId' | 'accountName' | 'tokenCipher'>,
  allowReportedUpdate: boolean,
): string | null | undefined {
  if (!isHostModeRow(row)) return undefined;
  const reported = allowReportedUpdate
    ? hostReportedAccountName(authenticatedRunners(tx, row.teamId), row.runnerId)
    : null;
  const target = reported ?? effectiveHostAccountName(row, registeredRunners(tx, row.teamId));
  return target !== row.accountName ? target : undefined;
}

function teamRunnerLogins(db: Pick<Db, 'select'>, teamId: string): AntigravityRunnerLogin[] {
  return registeredRunners(db, teamId).map((runner) => {
    const status = runnerLoginStatus(runner);
    const accountName =
      status === 'ok' ? sanitizeAccountName(runner.capabilities?.antigravity?.accountName) : null;
    return {
      runnerId: runner.id,
      name: runner.name,
      online: runner.online,
      status,
      ...(accountName !== null ? { accountName } : {}),
    };
  });
}

function subscriptionRunner(
  db: Pick<Db, 'select'>,
  teamId: string,
  id?: string,
): Runner | undefined {
  if (id !== undefined) {
    return db
      .select(runnerColumns)
      .from(machine)
      .where(and(eq(machine.teamId, teamId), eq(machine.id, id), isNull(machine.retiredAt)))
      .get();
  }
  const registered = registeredRunners(db, teamId);
  return registered.length === 1 ? registered[0] : undefined;
}

function bindRunner(db: RunnerDb, row: Row, runnerId: string): string | null {
  const pinned = db
    .update(antigravitySubscription)
    .set({ runnerId })
    .where(
      and(
        eq(antigravitySubscription.teamId, row.teamId),
        eq(antigravitySubscription.id, row.id),
        or(
          isNull(antigravitySubscription.tokenCipher),
          like(antigravitySubscription.tokenCipher, `${OAUTH_CIPHER_PREFIX}%`),
        ),
        isNull(antigravitySubscription.runnerId),
      ),
    )
    .run();
  return pinned.changes === 1
    ? runnerId
    : (subscriptions.row(db, row.teamId, row.id)?.runnerId ?? null);
}

function isAuthenticatedRunner(runner: Runner): boolean {
  return (
    runner.online &&
    runner.capabilities?.antigravity?.installed === true &&
    runner.capabilities.antigravity.authenticated === true
  );
}

function authenticatedRunners(db: Pick<Db, 'select'>, teamId: string): Runner[] {
  return registeredRunners(db, teamId).filter(isAuthenticatedRunner);
}

function orderRunnersWithBound(runners: readonly Runner[], boundId: string | null): Runner[] {
  if (boundId === null) return [...runners];
  const bound = runners.find((entry) => entry.id === boundId);
  if (bound === undefined) return [...runners];
  return [bound, ...runners.filter((entry) => entry.id !== bound.id)];
}

function resolveBoundRunner(db: Pick<Db, 'select'>, row: Row) {
  const sole = row.runnerId === null ? subscriptionRunner(db, row.teamId) : undefined;
  const runnerId = row.runnerId ?? sole?.id ?? null;
  const runner =
    sole !== undefined
      ? sole
      : runnerId === null
        ? undefined
        : subscriptionRunner(db, row.teamId, runnerId);
  return { runnerId, runner };
}

function runnerLogin(db: Pick<Db, 'select'>, row: Row) {
  if (row.runnerId !== null) {
    const runner = subscriptionRunner(db, row.teamId, row.runnerId);
    const report = runner?.capabilities?.antigravity;
    if (runner === undefined || !runner.online || report?.installed !== true) {
      return {
        status: 'unavailable',
        runnerId: row.runnerId,
        hostname: runner?.name ?? null,
        offline: runner !== undefined && !runner.online,
      } as const;
    }
    if (report.authenticated !== true) {
      return { status: 'missing_local_login', runnerId: runner.id, hostname: runner.name } as const;
    }
    return {
      status: 'ok',
      runnerId: runner.id,
      hostname: runner.name,
      models: report.models ?? [],
      runners: [runner],
    } as const;
  }
  const runners = authenticatedRunners(db, row.teamId);
  const primary = runners[0];
  if (primary !== undefined) {
    const merged = new Map<
      string,
      NonNullable<NonNullable<NonNullable<Runner['capabilities']>['antigravity']>['models']>[number]
    >();
    for (const entry of runners) {
      for (const model of entry.capabilities?.antigravity?.models ?? []) {
        if (!merged.has(model.id)) merged.set(model.id, model);
      }
    }
    return {
      status: 'ok',
      runnerId: primary.id,
      hostname: primary.name,
      models: [...merged.values()],
      runners,
    } as const;
  }
  const { runnerId, runner } = resolveBoundRunner(db, row);
  const report = runner?.capabilities?.antigravity;
  if (runner === undefined || !runner.online || report?.installed !== true) {
    return {
      status: 'unavailable',
      runnerId,
      hostname: runner?.name ?? null,
      offline: runnerId !== null && runner?.online !== true,
    } as const;
  }
  if (report.authenticated !== true) {
    return { status: 'missing_local_login', runnerId, hostname: runner.name } as const;
  }
  return {
    status: 'ok',
    runnerId: runner.id,
    hostname: runner.name,
    models: report.models ?? [],
    runners: [runner],
  } as const;
}
type VerifiedCredentials = AntigravitySubscriptionVerifyResult & {
  reportedDurationMs?: number;
  command: string;
  via: 'cli' | 'api';
  seededModels?: AntigravitySubscriptionModel[];
};

async function verifyRowCredentials(
  deps: Deps,
  row: Row,
  signal?: AbortSignal,
): Promise<VerifiedCredentials> {
  if (!isHostModeRow(row) && row.tokenCipher !== null) {
    const result = await verifyTokenCredentials(deps.box, row.tokenCipher, (token) =>
      verifyAntigravitySubscription(token),
    );
    return {
      ...result,
      command: 'Antigravity account API',
      via: 'api',
      ...(result.ok ? { seededModels: defaultSeedModels() } : {}),
    };
  }
  const authed = authenticatedRunners(deps.db, row.teamId);
  const { runner: boundOrSole } = resolveBoundRunner(deps.db, row);
  const runner =
    row.runnerId !== null
      ? boundOrSole
      : boundOrSole !== undefined && authed.some((entry) => entry.id === boundOrSole.id)
        ? boundOrSole
        : (authed[0] ?? boundOrSole);
  if (runner === undefined) {
    return {
      ok: false,
      reason: 'unavailable',
      command: 'agy acp · Runner sign-in',
      via: 'cli',
    };
  }
  const runnerName = runner.name;
  const command = `agy acp · ${runnerName}`;
  if (!runner.online || deps.machineHub === undefined) {
    return { ok: false, reason: 'unavailable', runnerName, command, via: 'cli' };
  }
  const outcome = await requestAntigravityVerify({ machineHub: deps.machineHub }, runner.id, {
    ...(deps.verifyTimeoutMs === undefined ? {} : { timeoutMs: deps.verifyTimeoutMs }),
    ...(signal === undefined ? {} : { signal }),
  });
  return {
    ok: outcome.ok,
    ...(outcome.ok ? {} : { reason: outcome.reason }),
    runnerName,
    command,
    via: 'cli',
    ...(outcome.durationMs !== undefined ? { reportedDurationMs: outcome.durationMs } : {}),
  };
}

export function patchAntigravitySubscription(
  deps: Deps,
  teamId: string,
  id: string,
  patch: PatchAntigravitySubscription,
): AntigravitySubscription {
  const row = subscriptions.requireRow(deps.db, teamId, id);
  const effectiveLabel = patch.label ?? row.label;
  const hostMode = isHostModeRow(row);
  if (patch.token !== undefined) {
    if (hostMode) {
      throw new HttpError(400, 'Host Antigravity connections do not take an API key');
    }
    assertLabelHidesToken(effectiveLabel, patch.token);
  } else if (!hostMode && row.tokenCipher !== null) {
    assertLabelHidesToken(patch.label, deps.box.open(row.tokenCipher));
  }
  const models =
    patch.models === undefined ? undefined : dedupeSubscriptionModels(patch.models, true);
  const updated = deps.db.transaction((tx) => {
    let runnerId = row.runnerId;
    if (hostMode && runnerId === null && patch.runnerId !== undefined) {
      const runner = subscriptionRunner(tx, teamId, patch.runnerId);
      if (!runner) throw notFound('Runner');
      runnerId = bindRunner(tx, row, runner.id);
    }
    const newlyBound = hostMode && row.runnerId === null && runnerId !== null;
    const nextAccountName = newlyBound
      ? nextHostAccountName(tx, { ...row, runnerId }, true)
      : undefined;
    const changes = {
      ...buildTokenPatchChanges({
        box: deps.box,
        label: patch.label,
        models,
        token: patch.token,
        expiresAt: patch.expiresAt,
        defaultExpiresOnTokenChange: null,
      }),
      ...(nextAccountName !== undefined ? { accountName: nextAccountName } : {}),
      ...(newlyBound ? { quotaWindows: null } : {}),
    };
    if (Object.keys(changes).length > 0) {
      subscriptions.updateRow(tx, teamId, id, changes);
    }
    return toRecord({ ...row, ...changes, runnerId });
  });
  if (patch.token !== undefined || (row.runnerId === null && updated.runnerId != null)) {
    verificationWindows.get(deps.db)?.delete(id);
    upstreamModelsWindows.get(deps.db)?.delete(id);
    subscriptions.clearQuotaProbeCache(deps.db, id);
  }
  return updated;
}

export async function enableAntigravitySubscription(
  deps: Deps,
  teamId: string,
  id: string,
  opts: { signal?: AbortSignal } = {},
): Promise<AntigravitySubscription> {
  return subscriptions.enable(deps.db, teamId, id, {
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    verify: (target) => verifyRowCredentials(deps, target, opts.signal),
    conflictCheck: (target, fresh) =>
      fresh.tokenCipher !== target.tokenCipher || fresh.runnerId !== target.runnerId,
    onEnableInTx: (tx, innerTeamId, fresh, verified, enabledAt) => {
      const seeded =
        !isHostModeRow(fresh) &&
        fresh.models.length === 0 &&
        verified.seededModels !== undefined &&
        verified.seededModels.length > 0
          ? dedupeSubscriptionModels(verified.seededModels, true)
          : undefined;
      const nextAccountName = nextHostAccountName(tx, fresh, true);
      subscriptions.updateRow(tx, innerTeamId, id, {
        enabledAt,
        ...(seeded !== undefined ? { models: seeded } : {}),
        ...(nextAccountName !== undefined ? { accountName: nextAccountName } : {}),
      });
      return {
        ...(seeded !== undefined ? { models: seeded } : {}),
        ...(nextAccountName !== undefined ? { accountName: nextAccountName } : {}),
      };
    },
  });
}

export function disableAntigravitySubscription(
  deps: Deps,
  teamId: string,
  id: string,
): AntigravitySubscription {
  return subscriptions.disable(deps.db, teamId, id);
}

export function listAntigravitySubscriptionSteps(
  deps: { db: Db },
  teamId: string,
  id: string,
  limit: number,
): AntigravityAccountStepsPage {
  const account = subscriptions.requireRow(deps.db, teamId, id);
  const chiefRows = deps.db
    .select({
      stepId: chiefTurnUsage.stepId,
      threadId: chiefTurnUsage.threadId,
      title: chiefThread.title,
      archivedAt: chiefThread.archivedAt,
      at: chiefTurnUsage.firstReportAt,
      model: chiefTurnUsage.model,
    })
    .from(chiefTurnUsage)
    .innerJoin(chiefThread, eq(chiefThread.id, chiefTurnUsage.threadId))
    .where(eq(chiefThread.teamId, teamId))
    .orderBy(desc(chiefTurnUsage.firstReportAt), desc(chiefTurnUsage.stepId))
    .all()
    .filter((row) => row.archivedAt === null && row.model.startsWith('antigravity/'));
  const seenChiefSteps = new Set<string>();
  const chiefSteps = chiefRows.flatMap((row) => {
    if (seenChiefSteps.has(row.stepId)) return [];
    seenChiefSteps.add(row.stepId);
    return [
      {
        stepId: row.stepId,
        kind: 'chief' as const,
        threadId: row.threadId,
        todoId: '',
        title: row.title,
        startedAt: row.at,
        outcome: 'done' as const,
      },
    ];
  });
  const workerSteps =
    account.runnerId === null
      ? []
      : deps.db
          .select({
            sessionId: session.id,
            status: session.status,
            createdAt: session.createdAt,
            todoId: todo.id,
            title: todo.title,
            todoArchivedAt: todo.archivedAt,
          })
          .from(session)
          .leftJoin(todo, eq(todo.latestBuildId, session.id))
          .where(
            and(
              eq(session.teamId, teamId),
              eq(session.kind, 'worker'),
              sql`${session.machineId} = ${account.runnerId}`,
              or(isNull(todo.archivedAt), isNull(todo.id)),
            ),
          )
          .orderBy(desc(session.createdAt), desc(session.id))
          .all()
          .map((row) => ({
            stepId: row.sessionId,
            kind: 'build' as const,
            threadId: row.sessionId,
            todoId: row.todoId ?? '',
            title: row.title,
            startedAt: row.createdAt,
            outcome:
              row.status === 'completed'
                ? ('done' as const)
                : row.status === 'failed'
                  ? ('failed' as const)
                  : ('running' as const),
          }));
  const rows = [...chiefSteps, ...workerSteps].sort((left, right) =>
    right.startedAt !== left.startedAt
      ? right.startedAt - left.startedAt
      : right.stepId.localeCompare(left.stepId),
  );
  return { steps: rows.slice(0, limit), hasEarlier: rows.length > limit };
}

function quotaWindowWire(
  window: ClaudeSubscriptionQuotaWindow,
  now: number,
): ClaudeSubscriptionQuotaWindow | null {
  return isActiveQuotaWindow(window, now) ? window : null;
}

export function listAntigravitySubscriptions(
  deps: Pick<Deps, 'db'>,
  teamId: string,
): AntigravitySubscriptionListEntry[] {
  const registered = registeredRunners(deps.db, teamId);
  const runnerLogins = teamRunnerLogins(deps.db, teamId);
  return subscriptions.list(deps.db, teamId, (row, stats, now) => {
    const login = isHostModeRow(row) ? runnerLogin(deps.db, row) : undefined;
    const runnerModels =
      login?.status === 'ok' ? login.models.map(({ id, name }) => ({ id, name })) : [];
    const models =
      login === undefined
        ? row.models
        : row.models.filter((model) => runnerModels.some((entry) => entry.id === model.id));
    const windows = (row.quotaWindows ?? [])
      .map((window) => quotaWindowWire(window, now))
      .filter((window) => window !== null);
    const reportedAccountName =
      login?.status === 'ok' ? hostReportedAccountName(login.runners, row.runnerId) : null;
    const record = toRecord(
      login === undefined ? row : { ...row, runnerId: login.runnerId, models },
    );
    const fallbackAccountName = isHostModeRow(row)
      ? effectiveHostAccountName(row, registered)
      : (record.accountName ?? null);
    return {
      ...record,
      accountName: reportedAccountName ?? fallbackAccountName,
      windows,
      ...(login !== undefined
        ? { runnerName: login.hostname, runnerLogin: login.status, runnerModels, runnerLogins }
        : {}),
      ...(login?.status === 'unavailable' && login.offline ? { runnerOffline: true } : {}),
      lastUsedAt: stats?.lastUsedAt ?? null,
      stepsLast24h: stats?.stepsLast24h ?? null,
      lastCheck: row.lastCheck,
    };
  });
}

export function createAntigravitySubscription(
  deps: Deps,
  teamId: string,
  body: CreateAntigravitySubscription,
): AntigravitySubscription {
  const token = body.token ?? null;
  assertLabelHidesToken(body.label, token);
  return subscriptions.create(
    deps.db,
    teamId,
    (tx, now) => {
      const runner = token === null ? subscriptionRunner(tx, teamId, body.runnerId) : undefined;
      if (token === null && body.runnerId !== undefined && runner === undefined) {
        throw notFound('Runner');
      }
      const initialAccountName =
        token === null
          ? hostReportedAccountName(
              runner !== undefined ? [runner] : authenticatedRunners(tx, teamId),
              runner?.id ?? null,
            )
          : null;
      return {
        id: newRecordId(),
        teamId,
        label: body.label,
        accountName: initialAccountName,
        tokenCipher: token === null ? null : deps.box.seal(token),
        runnerId: runner?.id ?? null,
        expiresAt: body.expiresAt ?? null,
        enabledAt: null,
        quotaWindows: null,
        models: [],
        lastCheck: null,
        createdAt: now,
      };
    },
    { guardExpiredSwitchWithRunning: true },
  );
}

export async function verifyAntigravitySubscriptionConnection(
  deps: Deps,
  teamId: string,
  id: string,
  options: { signal?: AbortSignal } = {},
): Promise<AntigravitySubscriptionVerifyResult> {
  const row = subscriptions.requireRow(deps.db, teamId, id);
  if (row.expiresAt !== null && row.expiresAt <= nowMs()) return { ok: false, reason: 'auth' };
  const inFlight = activeVerifications.get(deps.db) ?? new Set<string>();
  if (inFlight.has(row.id)) {
    throw new HttpError(
      429,
      'A verification attempt is already running for this connection; try again shortly.',
    );
  }
  claimRateWindow(verificationWindows, deps.db, row.id, 'verification attempts');
  inFlight.add(row.id);
  activeVerifications.set(deps.db, inFlight);
  try {
    const hostMode = isHostModeRow(row);
    const raw = await timedCheck(() => verifyRowCredentials(deps, row, options.signal), {
      check: 'sign-in',
      command: hostMode ? 'agy acp · Runner sign-in' : 'Antigravity account API',
      via: hostMode ? 'cli' : 'api',
      model: null,
    });
    const { reportedDurationMs, command, via, seededModels, ...rest } = raw;
    const check = {
      ...raw.check,
      command,
      via,
      durationMs: Math.max(raw.check.durationMs, reportedDurationMs ?? 0),
    };
    const result: AntigravitySubscriptionVerifyResult = { ...rest, check };
    if (!options.signal?.aborted) {
      deps.db.transaction((tx) => {
        const fresh = subscriptions.row(tx, teamId, row.id);
        if (
          fresh === undefined ||
          fresh.tokenCipher !== row.tokenCipher ||
          fresh.runnerId !== row.runnerId
        ) {
          return;
        }
        const modelsToSeed =
          rest.ok &&
          !isHostModeRow(fresh) &&
          fresh.models.length === 0 &&
          seededModels !== undefined &&
          seededModels.length > 0
            ? dedupeSubscriptionModels(seededModels, true)
            : undefined;
        const nextAccountName = nextHostAccountName(tx, fresh, rest.ok);
        subscriptions.updateRow(tx, teamId, row.id, {
          lastCheck: check,
          ...(modelsToSeed !== undefined ? { models: modelsToSeed } : {}),
          ...(nextAccountName !== undefined ? { accountName: nextAccountName } : {}),
        });
      });
    }
    return result;
  } finally {
    inFlight.delete(row.id);
  }
}

export async function antigravitySubscriptionUpstreamModels(
  deps: Deps & {
    ownerInitiated?: boolean;
  },
  teamId: string,
  id: string,
  signal?: AbortSignal,
): Promise<UpstreamModelsResult> {
  const row = subscriptions.requireRow(deps.db, teamId, id);
  const fallback = (
    failure: ProviderFailure,
    httpStatus: number | null = null,
  ): UpstreamModelsResult => ({
    status: 'fallback',
    failure,
    httpStatus,
    models: defaultSeedModels(),
  });
  if (deps.ownerInitiated === false) return fallback('auth');
  if (row.expiresAt !== null && row.expiresAt <= nowMs()) return fallback('auth');
  claimRateWindow(upstreamModelsWindows, deps.db, row.id, 'model list attempts');
  if (isHostModeRow(row) || row.tokenCipher === null) {
    const login = runnerLogin(deps.db, row);
    if (login.status === 'ok' && login.models.length > 0) {
      const models = [
        ...new Map(
          login.models
            .filter((entry) => !isInternalAntigravityModelId(entry.id))
            .map(({ id: modelId, name }) => [modelId, { id: modelId, name }]),
        ).values(),
      ];
      return models.length > 0 ? { status: 'ok', models } : fallback('no-model');
    }
    return fallback(
      login.status === 'missing_local_login'
        ? 'auth'
        : login.status === 'ok'
          ? 'no-model'
          : 'not-found',
    );
  }
  return fetchTokenUpstreamModels(
    deps.box,
    row.tokenCipher,
    (token) =>
      fetchAntigravityApiKeyModels(token, {
        ...(signal !== undefined ? { signal } : {}),
        ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
      }),
    fallback,
  );
}

function observedQuotaFresh(row: Row, now: number): boolean {
  return hasFreshQuotaObservation(
    row.quotaWindows,
    (window) => window.observedAt,
    now,
    ANTIGRAVITY_QUOTA_FRESH_MS,
  );
}

function isQuotaEligibleRow(row: Row, now: number): boolean {
  if (row.enabledAt === null) return false;
  if (row.expiresAt !== null && row.expiresAt <= now) return false;
  return isHostModeRow(row);
}

export async function testAntigravitySubscriptionModel(
  deps: Deps & {
    machineHub: MachineWakeHub;
    apiKeyProbeRunnerGrant: (machineId: string) => string | null;
  },
  teamId: string,
  id: string,
  model: string,
  signal?: AbortSignal,
): Promise<ProviderTestResult> {
  const prepared = subscriptions.prepareModelTest(deps.db, teamId, id);
  if (!prepared.ok) return prepared.result;
  const row = prepared.row;
  const isHost = isHostModeRow(row);
  const host = isHost ? runnerLogin(deps.db, row) : null;
  const models =
    row.models.length > 0 ? row.models : host?.status === 'ok' ? host.models : defaultSeedModels();
  if (!models.some((entry) => entry.id === model) || isInternalAntigravityModelId(model)) {
    throw new HttpError(400, 'Unknown model for this subscription');
  }
  if (host?.status === 'missing_local_login') return modelTurnFailure('auth');
  const cipher = row.tokenCipher;
  const isKey = !isHost && cipher !== null;
  const runners =
    isHost && host?.status === 'ok'
      ? host.runners
      : registeredRunners(deps.db, teamId).filter((r) => host === null || host.runnerId === r.id);
  const grants = new Map(
    runners.map((r) => [r.id, isKey ? deps.apiKeyProbeRunnerGrant(r.id) : null]),
  );
  return runSubscriptionModelTurn(
    deps.db,
    deps.machineHub,
    id,
    model,
    runners.map((r) => r.id),
    (): MachineModelTurnClaim =>
      isHost || cipher === null
        ? { mode: 'antigravity-host', model }
        : { mode: 'antigravity-key', model, token: deps.box.open(cipher) },
    (machineId) =>
      subscriptions.isFreshModelTestRow(deps.db, teamId, id, cipher, (fresh) => {
        if (fresh.runnerId !== row.runnerId) return false;
        if (
          isKey &&
          (grants.get(machineId) == null ||
            deps.apiKeyProbeRunnerGrant(machineId) !== grants.get(machineId))
        )
          return false;
        const runner = subscriptionRunner(deps.db, teamId, machineId);
        if (
          runner?.online !== true ||
          runner.capabilities?.modelTurnProbe !== true ||
          runner.capabilities.antigravity?.installed !== true
        )
          return false;
        if (!isHost) return true;
        const login = runnerLogin(deps.db, fresh);
        return login.status === 'ok' && login.runners.some((entry) => entry.id === machineId);
      }),
    signal,
  );
}

async function probeAndStoreAntigravityQuota(
  deps: Deps,
  row: Row,
  signal?: AbortSignal,
): Promise<void> {
  if (deps.machineHub === undefined) return;
  const hub = deps.machineHub;
  const now = nowMs();
  if (!isQuotaEligibleRow(row, now)) return;

  const candidates = orderRunnersWithBound(
    authenticatedRunners(deps.db, row.teamId).filter(
      (entry) =>
        (row.runnerId === null || entry.id === row.runnerId) &&
        hub.isConnected(entry.id) &&
        entry.capabilities?.antigravityUsage === true,
    ),
    row.runnerId,
  );
  if (candidates.length === 0) return;
  const isAuthorized = (machineId: string) => {
    const fresh = subscriptions.row(deps.db, row.teamId, row.id);
    if (
      fresh === undefined ||
      fresh.enabledAt === null ||
      fresh.tokenCipher !== row.tokenCipher ||
      !isHostModeRow(fresh) ||
      (fresh.runnerId !== null && fresh.runnerId !== machineId) ||
      (fresh.expiresAt !== null && fresh.expiresAt <= nowMs())
    ) {
      return false;
    }
    const candidate = authenticatedRunners(deps.db, fresh.teamId).find(
      (entry) => entry.id === machineId,
    );
    return candidate !== undefined && candidate.capabilities?.antigravityUsage === true;
  };

  const probed = await dispatchAntigravityUsageProbe(
    hub,
    candidates.map((entry) => entry.id),
    () => ({ mode: 'host' }),
    isAuthorized,
    signal,
  );
  if (probed.status !== 'ok' || !isAuthorized(probed.machineId)) return;

  deps.db.transaction((tx) => {
    const fresh = subscriptions.row(tx, row.teamId, row.id);
    if (
      fresh === undefined ||
      fresh.enabledAt === null ||
      fresh.tokenCipher !== row.tokenCipher ||
      fresh.runnerId !== row.runnerId
    ) {
      return;
    }
    subscriptions.updateRow(tx, row.teamId, row.id, { quotaWindows: probed.windows });
  });
}

export async function refreshAntigravityQuota(
  deps: Deps,
  teamId: string,
  options: { force?: boolean; signal?: AbortSignal } = {},
): Promise<AntigravitySubscriptionListEntry[]> {
  return subscriptions.refreshQuota(deps.db, teamId, {
    ...(options.force !== undefined ? { force: options.force } : {}),
    refreshMs: ANTIGRAVITY_QUOTA_REFRESH_MS,
    isEligible: isQuotaEligibleRow,
    isFresh: observedQuotaFresh,
    probe: (row) => probeAndStoreAntigravityQuota(deps, row, options.signal),
    list: () => listAntigravitySubscriptions(deps, teamId),
  });
}

export function openAntigravitySubscription(
  deps: Deps,
  teamId: string,
  provider: string | null | undefined,
  boundSubscriptionId: string | null | undefined,
): string | undefined {
  return subscriptions.openBoundToken(
    deps.db,
    deps.box,
    teamId,
    provider,
    'antigravity',
    boundSubscriptionId,
    {
      missingBoundMessage: 'The step has no bound Antigravity connection.',
      missingRowMessage: 'The bound Antigravity connection is missing.',
      expiredMessage: 'The bound Antigravity connection has expired.',
      skipRow: isHostModeRow,
    },
  );
}

export function enabledAntigravitySubscriptionId(
  deps: { db: Pick<Db, 'select'> },
  teamId: string,
  at?: number,
): string | null {
  return subscriptions.activeRow(deps.db, teamId, at)?.id ?? null;
}

export function activeAntigravitySource(db: Pick<Db, 'select'>, teamId: string) {
  const row = subscriptions.activeRow(db, teamId);
  if (row === undefined) return { kind: 'none' } as const;
  if (isHostModeRow(row)) {
    return {
      kind: 'host',
      runnerId: row.runnerId,
      login: runnerLogin(db, row),
      models: row.models,
    } as const;
  }
  return { kind: 'token', models: row.models } as const;
}

export function antigravitySubscriptionAllowsRunner(
  db: Pick<Db, 'select'>,
  teamId: string,
  runnerId: string,
  capabilities?: MachineCapabilities | null,
): boolean {
  const source = activeAntigravitySource(db, teamId);
  if (source.kind === 'none') return false;
  if (source.kind === 'token') return true;
  if (source.runnerId !== null && source.runnerId !== runnerId) return false;
  if (capabilities !== undefined) {
    return (
      capabilities?.antigravity?.installed === true &&
      capabilities.antigravity.authenticated === true
    );
  }
  return (
    source.login.status === 'ok' && source.login.runners.some((entry) => entry.id === runnerId)
  );
}

export function deleteAntigravitySubscription(
  deps: { db: Db },
  teamId: string,
  id: string,
): boolean {
  return subscriptions.delete(deps.db, teamId, id, { checkRunningWhenDisabled: true });
}
