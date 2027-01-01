import { mkdirSync } from 'node:fs';
import { hostname, networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { ENV_VARS, registerSecretValues } from '@cairn/shared';
import { reapCredentialProfiles } from '@cairn/shared/credential-profile';
import { probeHostKey } from '@cairn/shared/host-identity';
import { parentPidFromEnv, watchParentProcess } from '@cairn/shared/parent-watch';
import { applyLoginShellEnv } from '@cairn/shared/shell-env';
import { serve } from '@hono/node-server';
import { and, eq } from 'drizzle-orm';
import { ProviderCredentialStateMachine } from './accounts/providers/provider-state-machine.js';
import { seedDefaultRouting } from './accounts/providers/routing-migration.js';
import { backfillTokenUsageCost } from './accounts/providers/token-usage-cost.js';
import { startTopModelsOrganizeScheduler } from './accounts/providers/top-models-organize-scheduler.js';
import { openDbWithHandle } from './db/client.js';
import { todo } from './db/schema.js';
import { seed } from './db/seed.js';
import { refreshingGithubFetch } from './integrations/github-connection.js';
import { createImService } from './integrations/im/core.js';
import { liveImEnv } from './integrations/im/env.js';
import { setImRuntime } from './integrations/im/runtime.js';
import { createSlackAdapter } from './integrations/im/slack.js';
import { createWechatAdapter } from './integrations/im/wechat.js';
import { adoptGithubConnectorGrants } from './integrations/mcp-github-connector.js';
import {
  hydrateMissingConnectorTools,
  newMcpOAuthState,
  publicOAuthFetch,
} from './integrations/mcp-servers.js';
import { registerNotificationDelivery } from './integrations/notifications/notification-router.js';
import { loadOrCreateVapidKeys } from './integrations/notifications/push.js';
import { syncRegisteredTeamSecrets } from './integrations/secrets.js';
import {
  checkSkillUpdates,
  SKILL_UPDATE_BACKGROUND_CHECK_MS,
  SKILL_UPDATE_BACKGROUND_TICK_MS,
  skillImportOptsOf,
} from './integrations/skill-import.js';
import { pruneReflexionSkills } from './integrations/skill-lifecycle.js';
import { sharedAgentSkillRoots } from './integrations/skills.js';
import { prepareSkillsHome } from './integrations/skills-home.js';
import { createClerkVerifier } from './lib/clerk-auth.js';
import { createAccessVerifier } from './lib/cloudflare-access.js';
import { installEnvProxy } from './lib/env-proxy.js';
import { environmentIdPathOf, loadOrCreateEnvironmentId } from './lib/environment-id.js';
import { applyServerHttpTimeouts } from './lib/http-timeouts.js';
import { createServerLogger } from './lib/logger.js';
import { listenOwnerChannel, ownerChannelFromEnv } from './lib/owner-channel.js';
import {
  buildRemoteRoutes,
  pickPreferredPairingOrigin,
  readTailscaleServeStatus,
} from './lib/remote-routes.js';
import { createKeyfileSecretBox } from './lib/secret-box.js';
import { isStandaloneTailscaleBinary, resolveTailscaleBinary } from './lib/tailscale-cli.js';
import { closeUnclaimedUpgrades } from './lib/upgrade-claims.js';
import { localWorkspaceRoot } from './lib/workspace-root.js';
import { browserScreensOf } from './machines/browser-screen.js';
import {
  createStreamTicketBook,
  revokeAllExternalBrowserSessions,
} from './machines/browser-session.js';
import {
  createE2eeRelayBridge,
  loadOrCreateRelayKeyPair,
  relayKeyPathOf,
  relayRoomIdOf,
} from './machines/e2ee-relay-bridge.js';
import { MachineWakeHub } from './machines/machine-wake-hub.js';
import { demoteMigratedLocalMachines, seedLocalMachine } from './machines/machines.js';
import { manualShellsOf } from './machines/manual-shell-gateway.js';
import { type MdnsAdvertiserHandle, startMdnsAdvertiser } from './machines/mdns.js';
import { createMobileBridgeService } from './machines/mobile-bridge-service.js';
import { createRunnerBootstrap, spawnRunnerSsh } from './machines/runner-bootstrap.js';
import {
  registerServerAccountsForDb,
  ServerAccountsManager,
} from './machines/server-host-accounts.js';
import { discoverSystemTailnetPeers, readSshConfigForPeer } from './machines/tailnet-discovery.js';
import { transcribeGatewayOf } from './machines/transcribe-gateway.js';
import {
  AUTODREAM_BACKGROUND_TICK_MS,
  createAutoDreamBackgroundTick,
  maybeRunAutoDreamForTeamAsync,
} from './memory/memory-autodream.js';
import { migrateRowMemoryToFiles } from './memory/memory-migrate-files.js';
import { syncApprovalSettlementToSession } from './routes/oar-streams/approval-bridge.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from './routes/oar-streams.js';
import {
  drainEffects,
  effectRegistry,
  reconcileEffects,
} from './runtime/actions/external-effects.js';
import { attachTeamStreamSockets } from './runtime/conversations/team-stream-socket.js';
import { backfillTranscriptOrigins } from './runtime/conversations/transcript-origin-backfill.js';
import { createCoordinatorAutoDreamResolver } from './runtime/coordinator/autodream-model-runner.js';
import { warnTeamsWithoutCoordinatorRule } from './runtime/coordinator/boot-guard.js';
import {
  setCoordinatorCacheAudit,
  setCoordinatorModelChange,
  setCoordinatorPrewarm,
  setCoordinatorWake,
} from './runtime/coordinator/coordinator-context.js';
import { coordinatorMachineDeps } from './runtime/coordinator/coordinator-machine-deps.js';
import { closeQuestionsOwnerWrotePast } from './runtime/coordinator/coordinator-question-store.js';
import { sweepCoordinatorQuotaRetries } from './runtime/coordinator/coordinator-quota-resume.js';
import { setCoordinatorSignal } from './runtime/coordinator/coordinator-signal.js';
import { coordinatorStoreDir, startCoordinator } from './runtime/coordinator/index.js';
import { backfillInfoReportVersions } from './runtime/coordinator/info-handoff.js';
import { rebaseOarInputToUncached } from './runtime/oar/oar-input-rebase.js';
import { reconcileLandedWaitingMergeTodos } from './runtime/oar/oar-worker-todo-sync.js';
import { drainThenReleaseStreams } from './runtime/oar/stream-drain.js';
import { backfillReplyDiagrams } from './runtime/tasks/reply-diagrams.js';
import { killInFlightPick } from './state/projects/fs-pick.js';
import { createScheduler } from './state/schedules/scheduler.js';
import { createApp } from './system/app.js';
import { BUNDLED_FORM } from './system/bundle-form.js';
import {
  attachmentsDirOf,
  authStartupRefusal,
  deployRecordPathOf,
  ensureAccessToken,
  envStr,
  loadConfig,
  logTokenAuthStartup,
  reposDirOf,
  resolveRelayUrl,
  warnInsecureBind,
} from './system/config.js';
import type { AppContext } from './system/context.js';
import { runDataMigrationOnce } from './system/data-migrations.js';
import { ConversationStreamHub, TeamStreamHub } from './system/events.js';
import { startFeedbackOutboxWorker } from './system/feedback.js';
import { createLocalApiService } from './system/local-api.js';
import { seedOwnerCheckpoints } from './system/owner.js';
import { createReleaseWatcher } from './system/release-watcher.js';
import { sealRuntimeOtel, spansDroppedBySeal } from './system/runtime-otel.js';
import { runAsyncServerCommand } from './system/server-command.js';
import {
  clearLaunchdServerOwner,
  ensureInitialOwnerPassword,
  ownerPasswordStartupRefusal,
  writeLaunchdServerOwner,
} from './system/server-owner.js';
import { maybeRetriggerIdleHostUpdate, readServerVersionInfo } from './system/server-version.js';
import { createHttpDrain } from './system/shutdown-http.js';
import {
  clearShutdownHoldingState,
  runShutdownSteps,
  SHUTDOWN_TURN_DRAIN_MS,
} from './system/shutdown-sequence.js';
import { startupMessage } from './system/startup-log.js';
import { fillSystemAvatar } from './system/system-avatar.js';

const commandExit = await runAsyncServerCommand(process.argv.slice(2), {
  env: process.env,
  writeOut: (text) => process.stdout.write(text),
  writeErr: (text) => process.stderr.write(text),
});
if (commandExit !== null) process.exit(commandExit);
process.title = 'cairn-server';
await applyLoginShellEnv({ onlyWhenNonTty: true });

const loadedConfig = loadConfig();
const logSecrets = [loadedConfig.authToken ?? '', process.env[ENV_VARS.password] ?? ''];
const logger = createServerLogger(logSecrets, {
  level: process.env.LOG_LEVEL ?? 'info',
  ...(process.env.NODE_ENV === 'production' || BUNDLED_FORM
    ? {}
    : { transport: { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss' } } }),
});

const envProxy = installEnvProxy();
if (envProxy.ignored)
  logger.warn('a proxy environment variable is not an http(s) URL and is ignored');
if (envProxy.proxy !== null)
  logger.info(
    { proxy: envProxy.proxy },
    'outbound requests go through the proxy from the environment',
  );

const refusal =
  authStartupRefusal(loadedConfig) ??
  (loadedConfig.authOff ? null : ownerPasswordStartupRefusal(loadedConfig.homeDir));
if (refusal !== null) {
  logger.fatal(refusal);
  process.exit(1);
}
const config = ensureAccessToken(loadedConfig);
logSecrets.push(config.authToken ?? '');
registerSecretValues(logSecrets);
if (!config.authOff && ensureInitialOwnerPassword(config.homeDir) === 'created') {
  logger.info(`initialized sign-in password from ${ENV_VARS.password}`);
}

const opened = (() => {
  try {
    return openDbWithHandle(config.dbPath);
  } catch (error) {
    logger.fatal(
      { err: error },
      error instanceof Error ? error.message : 'database migration failed',
    );
    process.exit(1);
  }
})();
const { db, close } = opened;
const skillsHome = await prepareSkillsHome({
  db,
  skillsDir: config.skillsDir,
  pinned: envStr(ENV_VARS.skillsDir) !== null,
  legacyDir: sharedAgentSkillRoots()[0],
  skillSourcesPath: join(config.dataDir, 'skill-sources.json'),
}).catch((error: unknown) => {
  logger.fatal(
    { err: error, skillsDir: config.skillsDir },
    'could not prepare the Cairn skills directory',
  );
  process.exit(1);
});
if (skillsHome.kind === 'shared') {
  logger.warn(
    { skillsDir: config.skillsDir },
    'the skills directory overlaps one other agent tools share; Cairn reads it and refuses every write there',
  );
} else {
  logger.info({ skillsDir: config.skillsDir, ...skillsHome }, 'skills directory ready');
}
const secretBox = createKeyfileSecretBox(config.keyfilePath);
syncRegisteredTeamSecrets({ db, box: secretBox });
const vapidKeys = loadOrCreateVapidKeys(
  config.vapidKeysPath,
  config.vapidSubject,
  config.webOrigin,
);
const seeded = seed(db);
const memoryFileMigration = migrateRowMemoryToFiles({ db, dataDir: config.dataDir });
if (memoryFileMigration.files > 0 || memoryFileMigration.conflicts > 0) {
  logger.info(
    { files: memoryFileMigration.files, conflicts: memoryFileMigration.conflicts },
    'markdown memory migration complete',
  );
}
await fillSystemAvatar(seeded.user);
const demotedLocalMachines = demoteMigratedLocalMachines(db, {
  name: hostname(),
  hostKey: probeHostKey(),
});
if (demotedLocalMachines > 0) {
  logger.info(
    { count: demotedLocalMachines, name: hostname() },
    'demoted migrated local machine record(s) from another host to remote',
  );
}
if (seedLocalMachine(db, seeded.team.id) === 'blocked') {
  logger.warn(
    { name: hostname() },
    'an enrolled machine holds the server hostname; the local-machine row stays unseeded until it is renamed or removed',
  );
}
logger.info(seedDefaultRouting(db), 'default routing rules and policies');
runDataMigrationOnce(db, 'token-usage-cost-backfill', () => backfillTokenUsageCost(db));
runDataMigrationOnce(db, 'token-usage-cost-catalog-backfill', () => backfillTokenUsageCost(db));
runDataMigrationOnce(db, 'token-usage-cost-chief-and-oar-backfill', () =>
  backfillTokenUsageCost(db),
);
runDataMigrationOnce(db, 'oar-input-rebase-to-uncached', () => rebaseOarInputToUncached(db));
const originsStamped = runDataMigrationOnce(db, 'transcript-origin-backfill', () =>
  backfillTranscriptOrigins(db),
);
if (originsStamped !== undefined)
  logger.info(originsStamped, 'transcript user-row provenance backfilled');
const ownersSeeded = runDataMigrationOnce(db, 'owner-checkpoints-seed', () =>
  seedOwnerCheckpoints(db),
);
if ((ownersSeeded ?? 0) > 0)
  logger.info({ tasks: ownersSeeded }, 'thread owner checkpoints seeded');
const questionsClosed = runDataMigrationOnce(db, 'close-questions-owner-wrote-past', () =>
  closeQuestionsOwnerWrotePast(db),
);
if ((questionsClosed ?? 0) > 0)
  logger.info({ questions: questionsClosed }, 'question cards the owner wrote past closed');
const hub = new TeamStreamHub(
  (teamId, todoId) =>
    db
      .select({ projectId: todo.projectId })
      .from(todo)
      .where(and(eq(todo.id, todoId), eq(todo.teamId, teamId)))
      .get()?.projectId ?? undefined,
);
const convHub = new ConversationStreamHub();
const machineHub = new MachineWakeHub();
const reposDir = reposDirOf(config);
mkdirSync(reposDir, { recursive: true });
const workspacesDirOf = () =>
  localWorkspaceRoot(
    config.homeDir,
    resolve(process.env[ENV_VARS.workspacesDir] ?? join(config.homeDir, 'workspaces')),
  );
const attachmentsDir = attachmentsDirOf(config);
mkdirSync(attachmentsDir, { recursive: true });
const infoReportsBackfilled = runDataMigrationOnce(db, 'info-report-design-version-backfill', () =>
  backfillInfoReportVersions(db, attachmentsDir),
);
if ((infoReportsBackfilled ?? 0) > 0)
  logger.info({ versions: infoReportsBackfilled }, 'legacy info report versions backfilled');
const replyDiagramsBackfilled = runDataMigrationOnce(db, 'reply-diagram-files-backfill', () =>
  backfillReplyDiagrams({ db, attachmentsDir }),
);
if ((replyDiagramsBackfilled ?? 0) > 0)
  logger.info({ diagrams: replyDiagramsBackfilled }, 'Coordinator reply diagrams became files');
const githubFetch = refreshingGithubFetch(
  { db, box: secretBox, oauthClient: config.githubOauth },
  globalThis.fetch,
);
const environmentId = loadOrCreateEnvironmentId(environmentIdPathOf(config.dataDir));
try {
  reapCredentialProfiles(config.dataDir);
} catch (error) {
  logger.warn({ err: String(error) }, 'failed to reap leftover credential profiles');
}
const im = createImService({
  db,
  hub,
  machineHub,
  convHub,
  box: secretBox,
  githubAppTokenSocket: config.githubAppTokenSocket,
  oarWorkers: () => oarWorkerDispatchOf(ctx),
  syncOarApproval: (settled) => syncApprovalSettlementToSession(ctx, settled),
  user: seeded.user,
  env: liveImEnv,
  attachmentsDir,
  reposDir,
  adapters: {
    wechat: createWechatAdapter(),
    slack: createSlackAdapter(),
  },
});
setImRuntime(im.runtime, db);
registerNotificationDelivery(db, vapidKeys);
const ownerChannel = ownerChannelFromEnv(process.env);
listenOwnerChannel(ownerChannel);

const isTestMode = process.env.NODE_ENV === 'test' || process.env.VITEST !== undefined;
const releaseWatcher = createReleaseWatcher({
  db,
  homeDir: config.homeDir,
  deployRecordPath: deployRecordPathOf(config),
  logger,
  autoStart: !isTestMode,
});

const mcpOAuthState = newMcpOAuthState();
const providerCredentialStateMachine = new ProviderCredentialStateMachine(db);
const serverAccounts = new ServerAccountsManager({
  dataDir: config.dataDir,
  hub,
  onAccountsChanged: () => {
    void ctx.oarCoordinatorSupervisor?.disposeAll();
    sweepCoordinatorQuotaRetries({ db, hub, user: ctx.user }, Date.now());
  },
});
registerServerAccountsForDb(db, serverAccounts);
const ctx: AppContext = {
  serverAccounts,
  remote: {
    environmentId,
    listenHost: config.host,
    listenPort: config.port,
    signalUrl: config.signalUrl,
    webrtcIceServers: config.webrtcIceServers,
  },
  db,
  hub,
  machineHub,
  convHub,
  secretBox,
  vapidKeys,
  user: seeded.user,
  team: seeded.team,
  im,
  pingIntervalMs: config.pingIntervalMs,
  claimHoldMs: config.claimHoldMs,
  streamTickets: createStreamTicketBook(),
  manualShells: manualShellsOf({
    db,
    machineHub,
    secretBox,
    trustedProxies: new Set(config.trustedProxies),
  }),
  ...(process.env.CAIRN_PREVIEW_ORIGIN?.trim()
    ? { previewOrigin: process.env.CAIRN_PREVIEW_ORIGIN.trim().replace(/\/+$/, '') }
    : {}),
  enrollments: new Map(),
  oauthStates: new Map(),
  githubConnectionDeviceStates: new Map(),
  mcpOAuthState,
  oauthClient: config.githubOauth,
  githubAppTokenSocket: config.githubAppTokenSocket,
  githubAppIdentity: config.githubAppIdentity,
  githubFetch,
  githubBaseFetch: globalThis.fetch,
  reposDir,
  get workspacesDir() {
    return workspacesDirOf();
  },
  attachmentsDir,
  deployRecordPath: deployRecordPathOf(config),
  releaseWatcher,
  skillsDir: config.skillsDir,
  skillSourcesPath: join(config.dataDir, 'skill-sources.json'),
  homeDir: config.homeDir,
  dataDir: config.dataDir,
  scheduleLocalStop: () => {
    const timer = setTimeout(() => {
      process.kill(process.pid, 'SIGTERM');
    }, 250);
    timer.unref();
  },
  providerCredentialStateMachine,
  runnerPackagesDir: config.runnerPackagesDir,
  webOrigin: config.webOrigin,
  trustedProxies: new Set(config.trustedProxies),
  loopbackOwner: !config.requireToken,
  authToken: config.authToken,
  ownerChannel,
  accessVerifier:
    config.cloudflareAccess === null ? null : createAccessVerifier(config.cloudflareAccess),
  clerkAuth:
    config.clerkAuth === null
      ? null
      : {
          publishableKey: config.clerkAuth.publishableKey,
          issuer: config.clerkAuth.issuer,
          verify: createClerkVerifier(config.clerkAuth),
        },
  logger,
};
const tailscaleBin = resolveTailscaleBinary();
const runnerBootstrap = createRunnerBootstrap({
  db,
  box: secretBox,
  machineDeps: { ...ctx, box: secretBox },
  enrollments: ctx.enrollments,
  teamId: seeded.team.id,
  serverUrl: async () => {
    const tailscaleServeJson = await readTailscaleServeStatus();
    const remoteRoutes = buildRemoteRoutes(environmentId, {
      listenHost: config.host,
      listenPort: config.port,
      interfaces: networkInterfaces(),
      tailscaleServeJson,
    });
    return pickPreferredPairingOrigin(remoteRoutes.routes, config.webOrigin) ?? config.webOrigin;
  },
  discoverPeers: () => discoverSystemTailnetPeers({ bin: tailscaleBin }),
  runSsh: async (input) => {
    if (input.transport === 'tailscale') {
      return spawnRunnerSsh({ bin: tailscaleBin, prefixArgs: [], ...input });
    }
    return spawnRunnerSsh({ bin: 'ssh', prefixArgs: [], ...input });
  },
  peerHostKeys: async (peerId) => {
    const snapshot = await discoverSystemTailnetPeers({ bin: tailscaleBin });
    const match = snapshot.peers.find((peer) => peer.id === peerId);
    return match ? match.sshHostKeys : null;
  },
  resolveSshConfig: (peer) =>
    readSshConfigForPeer([...peer.tailscaleIPs, ...(peer.dnsName ? [peer.dnsName] : [])]),
  tailscaleSshAvailable: isStandaloneTailscaleBinary(tailscaleBin),
});
if (ctx.remote !== undefined) ctx.remote.runnerBootstrap = runnerBootstrap;
const localApi = createLocalApiService(
  {
    db,
    hub,
    machineHub,
    convHub,
    secretBox,
    vapidKeys,
    user: seeded.user,
    team: seeded.team,
    reposDir,
    attachmentsDir,
    githubAppTokenSocket: config.githubAppTokenSocket,
    oarWorkers: () => oarWorkerDispatchOf(ctx),
    homeDir: config.homeDir,
    logger,
  },
  {
    onToken: (token) => {
      logSecrets.push(token);
    },
  },
);
ctx.localApi = localApi;
const app = createApp(ctx, logger);

// A merge performed inside a task conversation (custom ship instruction, landingMode=main,
// or a manual landing) leaves no ship record, so the worker sync cannot settle the task on
// its own. Repair already-stuck waiting_merge tasks whose stream receipt proves the branch
// landed on the base branch. Idempotent: only touches waiting_merge tasks with landed receipts.
try {
  const settledLanded = reconcileLandedWaitingMergeTodos({
    db,
    hub,
    store: oarStreamStoreOf(ctx),
  });
  if (settledLanded > 0)
    logger.info(
      { tasks: settledLanded },
      'waiting_merge tasks whose branch already landed settled to done',
    );
} catch (error) {
  logger.warn({ err: error }, 'waiting_merge landed reconciliation failed');
}

adoptGithubConnectorGrants({ db, box: secretBox });
void hydrateMissingConnectorTools({
  db,
  box: secretBox,
  fetch: publicOAuthFetch,
  oauthFetch: publicOAuthFetch,
  oauthState: mcpOAuthState,
  githubFetch,
  oauthClient: config.githubOauth,
}).catch((err) => {
  logger.warn(
    { error: err instanceof Error ? err.message : String(err) },
    'startup connector tool hydration failed',
  );
});

warnInsecureBind(logger, config);
logTokenAuthStartup(logger, config);

let isCoordThreadActive = (_threadId: string) => false;
const scheduler = createScheduler(
  {
    db,
    hub,
    machineHub,
    user: seeded.user,
    vapidKeys,
    convHub,
    box: secretBox,
    reposDir,
    attachmentsDir,
    githubFetch,
    oauthClient: config.githubOauth,
    githubAppTokenSocket: config.githubAppTokenSocket,
    githubAppIdentity: config.githubAppIdentity,
    oarWorkers: () => oarWorkerDispatchOf(ctx),
    isCoordinatorThreadActive: (threadId) => isCoordThreadActive(threadId),
  },
  {
    tickMs: config.schedulerTickMs,
    logger,
  },
  { attachmentsDir, logger },
);
warnTeamsWithoutCoordinatorRule(db, logger);
const coordinator = startCoordinator({
  machine: coordinatorMachineDeps({
    db,
    hub,
    machineHub,
    box: secretBox,
    user: seeded.user,
    vapidKeys,
    reposDir,
    workspacesDirOf,
    attachmentsDir,
    skillsDir: config.skillsDir,
    homeDir: config.homeDir,
    dataDir: config.dataDir,
    mcpOAuthState,
    convHub,
    githubFetch,
    githubBaseFetch: globalThis.fetch,
    oauthClient: config.githubOauth,
    githubAppTokenSocket: config.githubAppTokenSocket,
    githubAppIdentity: config.githubAppIdentity,
    oarWorkers: () => oarWorkerDispatchOf(ctx),
  }),
  storageDir: coordinatorStoreDir(config.dataDir),
  oarStreamStore: oarStreamStoreOf(ctx),
  stateMachine: providerCredentialStateMachine,
  prewarmMainThreads: true,
  logger,
});
ctx.oarCoordinatorSupervisor = coordinator.supervisor;
isCoordThreadActive = (threadId) => coordinator.isThreadActive(threadId);
setCoordinatorWake((threadId) => coordinator.wake(threadId));
setCoordinatorPrewarm((threadId) => coordinator.prewarmThread(threadId));
setCoordinatorModelChange((threadId) => coordinator.modelChanging(threadId));
setCoordinatorCacheAudit((threadId) => coordinator.cacheAuditSnapshot(threadId));
setCoordinatorSignal((threadId, kind) =>
  kind === 'steer' ? coordinator.signalSteer(threadId) : coordinator.signalStop(threadId),
);
if (config.disableExternalConnectors) {
  logger.warn(
    'CAIRN_DISABLE_EXTERNAL_CONNECTORS is set (migration staging only): IM polling and scheduled runs are paused so this instance does not conflict with the source server; remove it before cutover',
  );
} else {
  scheduler.start();
  void im.resume().catch((error: unknown) => {
    logger.warn({ err: error }, 'im connections could not be resumed');
  });
}

if (config.cloudflareAccess === null && config.clerkAuth === null) {
  revokeAllExternalBrowserSessions(db);
}

await localApi.sync().catch((error: unknown) => {
  logger.warn({ err: error }, 'local scripts API could not start');
});

let mdnsAdvertiser: MdnsAdvertiserHandle | null = null;
const server = serve(
  {
    fetch: app.fetch,
    port: config.port,
    hostname: config.host,
  },
  (info) => {
    if (ctx.remote !== undefined) ctx.remote.listenPort = info.port;
    writeLaunchdServerOwner(config.homeDir, info.port);
    if (!isTestMode) {
      const { version } = readServerVersionInfo({ deployRecordPath: deployRecordPathOf(config) });
      mdnsAdvertiser = startMdnsAdvertiser({
        port: info.port,
        listenHost: config.host,
        boundAddress: info.address,
        hostName: hostname(),
        instanceId: environmentId,
        version: version ?? '0.0.0',
        logger,
      });
    }
    logger.info(
      { host: info.address, port: info.port, dataDir: config.dataDir, teamId: seeded.team.id },
      startupMessage({ host: info.address, port: info.port }),
    );
  },
);

applyServerHttpTimeouts(server);
const drainHttp = createHttpDrain(server);
const browserScreens = browserScreensOf({
  db,
  machineHub,
  secretBox,
  trustedProxies: new Set(config.trustedProxies),
});
browserScreens.recover();
void reconcileEffects(db, effectRegistry)
  .then(() => drainEffects(db, effectRegistry))
  .catch((error: unknown) => {
    logger.warn({ err: error }, 'external effects could not be reconciled');
  });
const manualShells = manualShellsOf({
  db,
  machineHub,
  secretBox,
  trustedProxies: new Set(config.trustedProxies),
});
browserScreens.attach(server);
manualShells.attach(server);
const transcribeGateway = transcribeGatewayOf({
  db,
  machineHub,
  secretBox,
  trustedProxies: new Set(config.trustedProxies),
});
transcribeGateway.attach(server);
const mobileBridge = createMobileBridgeService();
ctx.mobileBridge = mobileBridge;
const relayBridge = createE2eeRelayBridge({
  relayUrl: resolveRelayUrl(),
  roomId: relayRoomIdOf(environmentId),
  keyPair: loadOrCreateRelayKeyPair(relayKeyPathOf(config.dataDir)),
  handler: (req) => Promise.resolve(app.fetch(req)),
});
ctx.relayBridge = relayBridge;
relayBridge.start();
const offMobileMachineDisconnect = machineHub.onDisconnect((machineId) => {
  mobileBridge.closeMachineSessions(machineId);
});
const stopTeamStreams = attachTeamStreamSockets(server, ctx);
const stopUnclaimedUpgrades = closeUnclaimedUpgrades(server);

const hostUpdateIdleWatch = setInterval(() => {
  void maybeRetriggerIdleHostUpdate({ db, homeDir: config.homeDir }).catch((error: unknown) => {
    logger.warn({ err: error }, 'idle host update trigger failed');
  });
}, 15_000);
hostUpdateIdleWatch.unref();

const skillUpdateWatch = setInterval(() => {
  const now = Date.now();
  try {
    pruneReflexionSkills(ctx.db, ctx.skillsDir, now);
  } catch (error: unknown) {
    logger.warn({ err: error }, 'reflexion skill prune failed');
  }
  void checkSkillUpdates(skillImportOptsOf(ctx, ctx.team.id), {
    minIntervalMs: SKILL_UPDATE_BACKGROUND_CHECK_MS,
  }).catch((error: unknown) => {
    logger.warn({ err: error }, 'skill update check failed');
  });
}, SKILL_UPDATE_BACKGROUND_TICK_MS);
skillUpdateWatch.unref();

const autoDreamTick = createAutoDreamBackgroundTick(
  () =>
    maybeRunAutoDreamForTeamAsync({
      db: ctx.db,
      dataDir: ctx.dataDir,
      teamId: ctx.team.id,
      resolveRunner: createCoordinatorAutoDreamResolver({
        db: ctx.db,
        box: secretBox,
        oarOneShot: (req) => ctx.oarCoordinatorSupervisor?.runOneShot(req) ?? Promise.resolve(null),
      }),
    }),
  (error) => {
    logger.warn({ err: error }, 'autoDream background memory consolidation failed');
  },
);
const autoDreamWatch = setInterval(() => {
  void autoDreamTick();
}, AUTODREAM_BACKGROUND_TICK_MS);
autoDreamWatch.unref();

const feedbackOutboxWatch = startFeedbackOutboxWorker({ db: ctx.db });
const topModelsAutoOrganizeWatch = startTopModelsOrganizeScheduler({
  db: ctx.db,
  box: ctx.secretBox,
  dataDir: ctx.dataDir,
  logger,
  hub: ctx.hub,
  resolveOarOneShot: () => {
    const sup = ctx.oarCoordinatorSupervisor;
    return sup ? (req) => sup.runOneShot(req) : undefined;
  },
});

const COORDINATOR_CLOSE_MS = SHUTDOWN_TURN_DRAIN_MS;
const SHUTDOWN_STEP_MS = 3_000;
const OTEL_SEAL_MS = 2_000;
let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  releaseWatcher.stop();
  clearInterval(hostUpdateIdleWatch);
  clearInterval(skillUpdateWatch);
  clearInterval(autoDreamWatch);
  clearInterval(feedbackOutboxWatch);
  topModelsAutoOrganizeWatch.stop();
  scheduler.stop();
  clearShutdownHoldingState(ctx.db);
  killInFlightPick();
  const drained = drainThenReleaseStreams({
    drain: drainHttp,
    release: () => {
      browserScreens.close();
      manualShells.close();
      transcribeGateway.close();
      offMobileMachineDisconnect();
      mobileBridge.close();
      relayBridge.stop();
      stopTeamStreams();
      stopUnclaimedUpgrades();
    },
  });
  await runShutdownSteps(
    [
      { run: () => drained, deadlineMs: SHUTDOWN_STEP_MS },
      { run: () => mdnsAdvertiser?.stop() ?? Promise.resolve(), deadlineMs: SHUTDOWN_STEP_MS },
      { run: () => localApi.stop(), deadlineMs: SHUTDOWN_STEP_MS },
      { run: () => coordinator.close(), deadlineMs: COORDINATOR_CLOSE_MS },
      {
        run: () => im.shutdown(),
        deadlineMs: SHUTDOWN_STEP_MS,
      },
    ],
    { run: () => sealRuntimeOtel(), deadlineMs: OTEL_SEAL_MS },
  );
  setImRuntime(null);
  const dropped = spansDroppedBySeal();
  if (dropped > 0) {
    logger.warn({ spans: dropped }, 'spans dropped after the final tracing shutdown');
  }
  close();
  clearLaunchdServerOwner(config.homeDir);
  logger.info('cairn-server stopped');
  process.exit(0);
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void shutdown();
  });
}

const parentPid = parentPidFromEnv(process.env);
if (parentPid !== null) {
  watchParentProcess({ pid: parentPid, onDead: () => void shutdown() });
}
