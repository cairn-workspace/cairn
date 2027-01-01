import { spawn as spawnChild } from 'node:child_process';
import { join } from 'node:path';
import type { FailureClass } from '@cairn/oar-runtime';
import {
  extractObservedAccountQuota,
  loadGlobalInstructionBackfillPrompt,
  loadRepoInstructionBackfillPrompt,
  type OarStreamRecordPart,
} from '@cairn/oar-runtime';
import { isOarSessionCloseRejection } from '@cairn/oar-runtime/record-pump';
import {
  type BoundGitCredentials,
  gitReceiptStreamPayload,
  isQuotaOrRateLimitError,
  type OarWorkerShipSpec,
  taskBranchForSession,
  workspaceCheckoutStreamPayload,
} from '@cairn/shared';
import { MemoryHold } from '../backend/memory-hold.js';
import { loadOptionalRunnerCapabilities } from '../inventory/capabilities/runner-loader.js';
import { probeDarwinMemoryPressureLevel } from '../inventory/memory-probe.js';
import { startLocalSessionAutoIndex } from '../inventory/sessions/local-session-auto-index.js';
import { startOutsideUsageReports } from '../inventory/usage/outside-usage-reports.js';
import { createMobileBridge } from '../machine/mobile/mobile-bridge.js';
import { mobileRuntime } from '../machine/mobile/mobile-runtime-adapters.js';
import { ScriptWatches } from '../machine/script-watches.js';
import { TaskApps } from '../machine/task-apps.js';
import { createTaskSleepPrevention } from '../machine/task-sleep-prevention.js';
import {
  baseBranchGuardEnv,
  baseGuardGitProblem,
  grantShipTurn,
  installBaseBranchGuardHooks,
  protectBaseBranch,
  revokeShipTurn,
} from '../workspace/base-branch-guard.js';
import { commitEnv, runGit } from '../workspace/git/index.js';
import {
  formatOarGithubPrepareError,
  type OarSessionGitCredential,
  openOarSessionGitCredential,
} from '../workspace/git-credential.js';
import {
  type ActiveWorkspaceShipContext,
  appendAtNextOarSeq,
  isWorktreeClean,
  LOCAL_OWNER_DIRTY_SHIP_REFUSAL,
  listRemoteHeadRefs,
  repoMissingGitReceipt,
} from '../workspace/git-receipt/index.js';
import { WorkspaceManager } from '../workspace/index.js';
import { isScratchDir } from '../workspace/paths.js';
import { WorkspacePortAllocator, worktreePortEnv } from '../workspace/port-allocator.js';
import { createAccountProber } from './machine-oar-runner/capabilities.js';
import { createRunnerDrainReporter } from './machine-oar-runner/drain-reporter.js';
import { authenticatedMachineClient } from './machine-oar-runner/enrollment.js';
import {
  buildCombinedGitReceipt,
  buildPrimaryLandingTarget,
  prepareAdditionalWorkspaces,
  type RepoLandingTarget,
} from './machine-oar-runner/multi-repo.js';
import { createPreparingStepTracker } from './machine-oar-runner/preparing-step.js';
import { createPresenceController } from './machine-oar-runner/presence.js';
import { createRunnerLifecycle } from './machine-oar-runner/shutdown.js';
import { DEFAULT_MCP_READINESS_GRACE_MS } from './machine-oar-runner/startup-readiness.js';
import { createRunnerStreamHandlers } from './machine-oar-runner/stream-handlers.js';
import {
  MERGE_STEP_NOTE,
  messageOf,
  type OarMachineRunnerHandle,
  type OarMachineRunnerOptions,
  PROJECT_FOLDER_WORKER_NOTE,
  SCRATCH_NO_REPO_WORKER_NOTE,
} from './machine-oar-runner/types.js';
import { createWorkspaceReclaimer } from './machine-oar-runner/workspace-reclaim.js';
import { isRunnerAccountVendor, RunnerAccountsManager } from './oar/runner-accounts.js';
import {
  type OarWorkerAdapterOptions,
  type OarWorkerRunInput,
  runOarWorkerSession,
} from './oar/worker-adapter.js';
import {
  type OarWorkerMachineStreamOptions,
  startOarWorkerMachineStream,
} from './oar/worker-stream.js';
import type { FetchOarWorkerCredential } from './oar-runtime-env.js';

export type {
  CachedAccountProber,
  OarMachineRunnerHandle,
  OarMachineRunnerOptions,
  OarRunnerRelease,
  OarRunnerSelfUpdateControls,
} from './machine-oar-runner/types.js';

export async function connectOarMachineRunner(
  options: OarMachineRunnerOptions,
): Promise<OarMachineRunnerHandle> {
  const authenticated = await authenticatedMachineClient(options);
  const workspaces = new WorkspaceManager({ logger: options.logger });
  const activeSessionIds = new Set<string>();
  const drainReporter = createRunnerDrainReporter();
  const keepAwake = createTaskSleepPrevention({
    enabled: true,
    platform: options.keepAwake?.platform ?? process.platform,
    pid: options.keepAwake?.pid ?? process.pid,
    hasPending: () => activeSessionIds.size > 0,
    spawn:
      options.keepAwake?.spawn ??
      ((command, args, spawnOptions) => {
        const child = spawnChild(command, args, spawnOptions);
        return {
          kill: (s) => child.kill(s),
          once: (e, fn) => child.once(e, fn),
          unref: () => child.unref(),
        };
      }),
  });
  const portAllocator = options.portAllocator ?? new WorkspacePortAllocator();
  const taskApps = new TaskApps({
    home: options.paths.home,
    ports: portAllocator,
    report: (body) => authenticated.client.reportTaskApps(body, options.signal),
    log: (line) => options.logger.machine(line),
    signal: options.signal,
  });
  const scriptWatches = new ScriptWatches({
    home: options.paths.home,
    report: (body) => authenticated.client.reportScriptWatchEvent(body, options.signal),
    log: (line) => options.logger.machine(line),
    signal: options.signal,
  });
  let isServerShutdown = () => false;
  const { reclaimFinishedWorkspaces, diskGuard } = createWorkspaceReclaimer({
    workspaces,
    paths: options.paths,
    client: authenticated.client,
    machineId: authenticated.machineId,
    signal: options.signal,
    logger: options.logger,
    activeSessionIds,
    portAllocator,
    taskApps,
    scriptWatches,
    isServerShutdown: () => isServerShutdown(),
    ...(options.measureDisk !== undefined ? { measureDisk: options.measureDisk } : {}),
    ...(options.diskFloorMb !== undefined ? { diskFloorMb: options.diskFloorMb } : {}),
  });

  let triggerPresenceIfConnected = () => {};
  const { desktop, speech } = await loadOptionalRunnerCapabilities(options, () =>
    triggerPresenceIfConnected(),
  );
  const mobileBridge =
    options.mobileBridge ??
    createMobileBridge({ adapters: mobileRuntime.createDefaultMobileAdapters() });
  options.bindDesktopStateChange?.(() => triggerPresenceIfConnected());

  const accounts =
    options.accounts ??
    new RunnerAccountsManager({
      home: options.paths.home,
      ...(options.skillsSyncHomeDir !== undefined ? { hostHome: options.skillsSyncHomeDir } : {}),
      disableHostProbes: true,
      log: (line) => options.logger.machine(line),
    });
  const accountProber = createAccountProber(accounts, (error) =>
    options.logger.machine(`account probe failed: ${messageOf(error)}`),
  );

  const presence = createPresenceController({
    paths: options.paths,
    logger: options.logger,
    signal: options.signal,
    release: options.release,
    ...(options.selfUpdate !== undefined ? { selfUpdate: options.selfUpdate } : {}),
    probeCapabilities: options.probeCapabilities,
    machineTools: options.machineTools,
    desktop,
    accountProber,
    client: authenticated.client,
    machineId: authenticated.machineId,
    diskGuard,
    reclaimOnHeartbeat: () => reclaimFinishedWorkspaces({ includeOrphans: true }),
    listCachedProjectIds: () => workspaces.listCachedProjectIds(options.paths.workspacesDir),
    ...(speech !== null
      ? { getTranscribeCapability: () => speech.transcribeService.capability() }
      : {}),
    workspaces,
    activeSessionIds,
    skillsSyncHomeDir: options.skillsSyncHomeDir,
    mcpChecker: options.mcpChecker,
    presenceIntervalMs: options.presenceIntervalMs,
    presenceTimeoutMs: options.presenceTimeoutMs,
  });
  isServerShutdown = () => presence.isServerShutdown();
  triggerPresenceIfConnected = () => presence.triggerPresenceIfConnected();

  const handlers = createRunnerStreamHandlers({
    paths: options.paths,
    logger: options.logger,
    signal: options.signal,
    machineId: authenticated.machineId,
    serverUrl: authenticated.serverUrl,
    authHeader: authenticated.authHeader,
    client: authenticated.client,
    desktop,
    taskApps,
    scriptWatches,
    machineTools: options.machineTools,
    accounts,
    accountProber,
    probeCapabilities: options.probeCapabilities,
    presence,
    ...(options.selfUpdate !== undefined ? { selfUpdate: options.selfUpdate } : {}),
    ...(speech ?? {}),
    activeSessionIds,
    portAllocator,
    workspaces,
    ...(options.worker?.adapter !== undefined ? { workerAdapter: options.worker.adapter } : {}),
  });
  const unwatchAccounts = accounts.watch((change) => {
    if (change?.kind === 'progressive') {
      handlers.presentObservedAccounts();
      return;
    }
    if (change?.vendor !== undefined) {
      accountProber.markDirty({
        vendors: [change.vendor],
        force: change.kind !== 'retry',
      });
      presence.triggerPresenceIfConnected();
      return;
    }
    handlers.presentFreshAccounts();
  });
  const unwatchObservedAccounts = accounts.watchObserved(handlers.presentObservedAccounts);

  let runnerDisposeStarted = false;
  const activeShipsBySession = new Map<string, ActiveWorkspaceShipContext>();
  const registerActiveShip = async (
    sessionId: string,
    cwd: string,
    spec: OarWorkerShipSpec,
    credentials?: BoundGitCredentials | null,
    refreshCredentials?: () => Promise<BoundGitCredentials>,
  ): Promise<void> => {
    const beforeRefs = await listRemoteHeadRefs(cwd, credentials, refreshCredentials).catch(
      () => new Map<string, string>(),
    );
    activeShipsBySession.set(sessionId, { spec, beforeRefs, startedAt: Date.now() });
  };
  const disposedWorkerResult = {
    status: 'failed' as const,
    runtimeSessionId: null,
    unackedRecords: [],
    error: 'the runner is shutting down',
  };
  const innerRunSession = options.worker?.runSession ?? runOarWorkerSession;
  const reportWorkerRefusal = async (
    event: OarWorkerRunInput,
    ctx: OarWorkerAdapterOptions,
    reason: string,
    failureClass: FailureClass = 'invalid_request',
    structured?: { code?: string; detail?: string },
  ) => {
    try {
      await appendAtNextOarSeq(ctx.append, {
        sessionId: event.sessionId,
        runEpoch: event.runEpoch,
        record: {
          at: Date.now(),
          kind: 'error',
          payload: {
            code: structured?.code ?? failureClass,
            message: reason,
            ...(structured?.detail ? { detail: structured.detail } : {}),
            event: 'runner_refused',
            outcome: 'failed',
            failure: failureClass,
            reason,
            ...(event.model ? { model: event.model } : {}),
          },
        },
      });
    } catch (error) {
      options.logger.machine(
        `OAR worker ${event.sessionId} refusal stream append failed: ${messageOf(error)}`,
      );
    }
    await ctx.reportStatus({
      sessionId: event.sessionId,
      runEpoch: event.runEpoch,
      status: 'failed',
    });
    return { status: 'failed' as const, runtimeSessionId: null, unackedRecords: [], error: reason };
  };

  const guardedRunSession: NonNullable<OarWorkerMachineStreamOptions['runSession']> = async (
    event,
    ctx,
  ) => {
    if (runnerDisposeStarted) {
      return reportWorkerRefusal(event, ctx, disposedWorkerResult.error, 'runtime_exited');
    }
    if (!presence.isReadyForDispatch()) {
      await presence.waitUntilReady({
        timeoutMs: DEFAULT_MCP_READINESS_GRACE_MS,
        signal: options.signal,
      });
    }
    let boundWorkspace: string | undefined;
    let sessionGitCred: OarSessionGitCredential | null = null;
    let additionalGitCreds: BoundGitCredentials[] = [];
    let repoLanding: RepoLandingTarget | null = null;
    let extraLandings: RepoLandingTarget[] = [];
    const gitReceiptPart = async (): Promise<OarStreamRecordPart> => {
      const landing = repoLanding;
      if (landing === null) throw new Error('git receipt requires a repo workspace');
      const activeShip = activeShipsBySession.get(event.sessionId);
      activeShipsBySession.delete(event.sessionId);
      const receipt = await buildCombinedGitReceipt({
        primary: landing,
        extras: extraLandings,
        sessionId: event.sessionId,
        workspaces,
        activeCred: sessionGitCred,
        activeShip,
      });
      return { at: Date.now(), kind: 'tool' as const, payload: gitReceiptStreamPayload(receipt) };
    };
    let sawFirstRecord = false;
    let initialNextOarSeq = 0;
    const observedVendor =
      event.runtime !== undefined && isRunnerAccountVendor(event.runtime) ? event.runtime : null;
    const observedCtx: typeof ctx = {
      ...ctx,
      append: async (input) => {
        const res = await ctx.append(input);
        if (input.records.length > 0) sawFirstRecord = true;
        return res;
      },
      onRawEvent: (record) => {
        ctx.onRawEvent?.(record);
        if (observedVendor === null || event.runtime === undefined) return;
        const targetAccountId = event.accountId ?? accounts.activeAccountId(observedVendor);
        const observed = extractObservedAccountQuota(event.runtime, record, { model: event.model });
        if (observed !== null) {
          accounts.observeUsage(observedVendor, targetAccountId, observed);
          return;
        }
        if (observedVendor !== 'antigravity' || record.kind !== 'frame') return;
        const rawBody: unknown = record.body;
        const body =
          rawBody !== null && typeof rawBody === 'object'
            ? (rawBody as Record<string, unknown>)
            : undefined;
        if (body === undefined) return;
        const bodyType = typeof body.type === 'string' ? body.type : '';
        if (bodyType !== 'error' && !bodyType.endsWith('/error') && bodyType !== 'turn_ended')
          return;
        if (isAntigravityTurnQuotaFailure(body)) {
          accounts.notifyAntigravityTurnQuotaLimit(targetAccountId);
        }
      },
      reportStatus: (body) =>
        ctx.reportStatus({
          ...body,
          ...(boundWorkspace !== undefined ? { workspace: boundWorkspace } : {}),
        }),
      terminalStreamRecords: async () => {
        if (repoLanding === null) return [];
        return [await gitReceiptPart()];
      },
    };
    const preparing = createPreparingStepTracker({
      sessionId: event.sessionId,
      runEpoch: event.runEpoch,
      reportStatus: (body) => observedCtx.reportStatus(body),
      hasFirstRecord: () => sawFirstRecord,
      log: (line) => options.logger.machine(line),
    });
    const controlAbortController = new AbortController();
    if (ctx.control?.closed === true || ctx.control?.terminalState !== undefined) {
      controlAbortController.abort(new Error('OAR worker session closed before prepare'));
    } else {
      void ctx.control?.terminal.then((state) => {
        controlAbortController.abort(
          new Error(state.error ?? `OAR worker session ${state.status}`),
        );
      });
    }
    const prepareSignal = AbortSignal.any([
      options.signal,
      preparing.signal,
      controlAbortController.signal,
    ]);
    const disk = await diskGuard.check();
    if (runnerDisposeStarted) {
      return reportWorkerRefusal(event, ctx, disposedWorkerResult.error, 'runtime_exited');
    }
    if (disk.blocked) {
      const reason = `workspace disk ${disk.freeMb} MB is below floor ${disk.floorMb} MB`;
      options.logger.machine(`refusing OAR worker ${event.sessionId}: ${reason}`);
      presence.triggerPresenceIfConnected();
      return reportWorkerRefusal(event, ctx, reason, 'limit_reached', {
        code: 'workspace_disk_low',
        detail: `freeMb=${disk.freeMb}, floorMb=${disk.floorMb}`,
      });
    }
    activeSessionIds.add(event.sessionId);
    drainReporter.report(activeSessionIds.size);
    keepAwake.claim();
    try {
      const { workspace, projectFolder, ...eventWithoutWorkspace } = event;
      let resolvedEvent: OarWorkerRunInput;
      if (workspace !== undefined) {
        const taskBranch = workspace.branch ?? taskBranchForSession(event.sessionId);
        let primaryFreshCwd: string | undefined;
        try {
          preparing.report('fetching');
          const isLocal = workspace.repoKind === 'local';
          const fetchSessionCredential: FetchOarWorkerCredential =
            options.fetchCredential ??
            ((req, signal) => authenticated.client.fetchOarWorkerCredential(req, signal));
          const openedGitCred = await openOarSessionGitCredential({
            home: options.paths.home,
            sessionId: event.sessionId,
            runEpoch: event.runEpoch,
            fetchCredential: fetchSessionCredential,
            prepareSignal,
            lifetimeSignal: options.signal,
            log: (line) => options.logger.machine(line),
            onAdditionalGit: (creds) => {
              additionalGitCreds = creds;
            },
          });
          sessionGitCred = openedGitCred;
          const refreshGitCred = openedGitCred !== null ? () => openedGitCred.refresh() : undefined;
          const prepared = await workspaces.prepare({
            projectId: workspace.projectId,
            conversationId: event.sessionId,
            cloneUrl: isLocal ? workspace.localPath : workspace.cloneUrl,
            repoKind: workspace.repoKind,
            workspacesRoot: options.paths.workspacesDir,
            credentials: openedGitCred?.current() ?? null,
            ...(refreshGitCred !== undefined ? { refresh: refreshGitCred } : {}),
            ...(isLocal ? {} : { machineCredentialFallback: openedGitCred === null }),
            baseBranch: workspace.baseBranch ?? null,
            branch: taskBranch,
            onPreparingStep: preparing.report,
            signal: prepareSignal,
          });
          if (!prepared.reused) primaryFreshCwd = prepared.cwd;
          if (prepareSignal.aborted) {
            throw prepareSignal.reason instanceof Error
              ? prepareSignal.reason
              : Object.assign(new Error('workspace preparation aborted'), { name: 'AbortError' });
          }
          if (runnerDisposeStarted) {
            await preparing.flush();
            return reportWorkerRefusal(event, ctx, disposedWorkerResult.error, 'runtime_exited');
          }
          const allUnacked = ctx.lifecycle?.unackedBufferFor?.(event.sessionId) ?? [];
          const heldUnacked = allUnacked
            .filter((record) => record.runEpoch === event.runEpoch)
            .sort((a, b) => a.oarSeq - b.oarSeq);
          if (heldUnacked.length > 0) {
            for (let i = 0; i < heldUnacked.length; i += 500) {
              const chunk = heldUnacked.slice(i, i + 500);
              await ctx.append({
                sessionId: event.sessionId,
                runEpoch: event.runEpoch,
                records: chunk.map(({ oarSeq, at, kind, payload }) => ({
                  oarSeq,
                  at,
                  kind,
                  payload,
                })),
              });
            }
            ctx.lifecycle
              ?.unackedSpoolFor?.(event.sessionId)
              ?.trim(allUnacked.filter((record) => record.runEpoch !== event.runEpoch));
            initialNextOarSeq = Math.max(
              initialNextOarSeq,
              (heldUnacked[heldUnacked.length - 1]?.oarSeq ?? -1) + 1,
            );
          }
          initialNextOarSeq = await appendAtNextOarSeq(ctx.append, {
            sessionId: event.sessionId,
            runEpoch: event.runEpoch,
            startSeq: initialNextOarSeq,
            record: {
              at: Date.now(),
              kind: 'tool',
              payload: workspaceCheckoutStreamPayload({
                branch: prepared.branch,
                baseBranch: prepared.defaultBranch ?? null,
                cwd: prepared.cwd,
                status: 'ok',
                reason: null,
              }),
            },
          });
          const extra = await prepareAdditionalWorkspaces({
            workspaces,
            workspacesRoot: options.paths.workspacesDir,
            sessionId: event.sessionId,
            primaryBranch: prepared.branch,
            extras: event.additionalWorkspaces ?? [],
            prompt: event.prompt,
            taskTitle: event.taskTitle,
            commitIdentity: event.commitIdentity,
            additionalGitCreds,
            onPreparingStep: preparing.report,
            signal: prepareSignal,
          });
          extraLandings = extra.landings;
          const extraRepoNotes = extra.notes;
          preparing.report('starting-agent');
          repoLanding = buildPrimaryLandingTarget(
            workspace,
            prepared.cwd,
            prepared.branch,
            prepared.defaultBranch,
            event.prompt,
            event.taskTitle,
            event.commitIdentity,
          );
          if (
            isLocal &&
            event.ship?.customInstruction === true &&
            !(await isWorktreeClean(workspace.localPath))
          ) {
            options.logger.machine(
              `refusing OAR worker ${event.sessionId} custom ship: ${LOCAL_OWNER_DIRTY_SHIP_REFUSAL}`,
            );
            await preparing.flush();
            return reportWorkerRefusal(event, ctx, LOCAL_OWNER_DIRTY_SHIP_REFUSAL);
          }
          installBaseBranchGuardHooks(options.paths.home);
          const guardRepoDirs =
            workspace.repoKind === 'local' ? [prepared.cwd, workspace.localPath] : [prepared.cwd];
          const protectedRepos = await protectBaseBranch({
            home: options.paths.home,
            sessionId: event.sessionId,
            repoDirs: guardRepoDirs,
            baseBranch: prepared.defaultBranch,
          });
          if (protectedRepos < guardRepoDirs.length) {
            const version = (await runGit(['--version'])).stdout;
            options.logger.machine(
              `base-branch guard NOT enforced for OAR worker ${event.sessionId}: ${baseGuardGitProblem(version) ?? 'git rev-parse --git-common-dir failed in a guarded repository'}`,
            );
          }
          revokeShipTurn(options.paths.home, event.sessionId);
          if (event.ship !== undefined) {
            grantShipTurn(options.paths.home, event.sessionId);
            await registerActiveShip(
              event.sessionId,
              prepared.cwd,
              event.ship,
              sessionGitCred?.current() ?? null,
              refreshGitCred,
            );
            if (runnerDisposeStarted) {
              await preparing.flush();
              return reportWorkerRefusal(event, ctx, disposedWorkerResult.error, 'runtime_exited');
            }
          }
          const portAllocation = await portAllocator.allocate(event.sessionId);
          if (runnerDisposeStarted) {
            await preparing.flush();
            return reportWorkerRefusal(event, ctx, disposedWorkerResult.error, 'runtime_exited');
          }
          const portEnv = worktreePortEnv(portAllocation);
          const workspaceNote = [
            `[Workspace] Your task worktree is at ${prepared.cwd} (branch ${prepared.branch}).`,
            ...(extraRepoNotes.length > 0
              ? ['Additional repositories prepared beside it:', ...extraRepoNotes]
              : []),
            `Allocated local ports: ${portAllocation.base}-${portAllocation.end} (PORT=${portEnv.PORT}, VITE_PORT=${portEnv.VITE_PORT}, CAIRN_PORT_BASE=${portEnv.CAIRN_PORT_BASE}).`,
            'Before finishing or committing, silently delete any untracked temporary test artifacts you generated (such as summary.json, .pytest_cache, or temp reports) so the worktree stays clean.',
            ...(event.ship === undefined ? [MERGE_STEP_NOTE] : []),
          ].join(' ');
          const runtimeForBackfill = event.runtime ?? 'acp';
          const repoInstructionBackfill = loadRepoInstructionBackfillPrompt(
            runtimeForBackfill,
            prepared.cwd,
          );
          const globalInstructionBackfill = loadGlobalInstructionBackfillPrompt(
            runtimeForBackfill,
            { homeDir: options.paths.home, repoRoot: prepared.cwd },
          );
          const appendSections = [
            eventWithoutWorkspace.appendSystemPrompt?.trim() || null,
            globalInstructionBackfill.prompt,
            repoInstructionBackfill.prompt,
            workspaceNote,
          ].filter((section): section is string => section !== null && section !== '');
          const nextAppendSystemPrompt = appendSections.join('\n\n');
          boundWorkspace = handlers.workspaceFiles.bind(prepared.cwd) ?? undefined;
          const baseParentEnv = { ...process.env, ...eventWithoutWorkspace.env };
          const guardEnv = baseBranchGuardEnv({
            home: options.paths.home,
            sessionId: event.sessionId,
            parentEnv: baseParentEnv,
          });
          const gitEnv =
            sessionGitCred !== null ? sessionGitCred.env({ ...baseParentEnv, ...guardEnv }) : {};
          resolvedEvent = {
            ...eventWithoutWorkspace,
            cwd: prepared.cwd,
            prompt: eventWithoutWorkspace.prompt,
            appendSystemPrompt: nextAppendSystemPrompt,
            env: {
              PORT: portEnv.PORT,
              VITE_PORT: portEnv.VITE_PORT,
              ...eventWithoutWorkspace.env,
              CAIRN_PORT_BASE: portEnv.CAIRN_PORT_BASE,
              CAIRN_PORT_END: portEnv.CAIRN_PORT_END,
              CAIRN_PORT_RANGE: portEnv.CAIRN_PORT_RANGE,
              ...(event.commitIdentity !== undefined ? commitEnv(event.commitIdentity) : {}),
              ...(event.taskTitle !== undefined ? { CAIRN_TASK_TITLE: event.taskTitle } : {}),
              ...guardEnv,
              ...gitEnv,
            },
          };
        } catch (error) {
          await preparing.flush();
          const closeRejection = preparing.closeRejection();
          const sessionClosed =
            closeRejection !== undefined ||
            isOarSessionCloseRejection(error) ||
            ctx.control?.closed === true ||
            controlAbortController.signal.aborted;
          if (sessionClosed) {
            if (primaryFreshCwd !== undefined) {
              await workspaces.removeStale(primaryFreshCwd).catch(() => {});
            }
            const reason = messageOf(closeRejection ?? error);
            options.logger.machine(
              `OAR worker ${event.sessionId} workspace preparation aborted (session closed): ${reason}`,
            );
            return {
              status: 'failed' as const,
              runtimeSessionId: null,
              unackedRecords: [],
              error: reason,
            };
          }
          if (runnerDisposeStarted || options.signal.aborted) {
            if (primaryFreshCwd !== undefined) {
              await workspaces.removeStale(primaryFreshCwd).catch(() => {});
            }
            return reportWorkerRefusal(event, ctx, disposedWorkerResult.error, 'runtime_exited');
          }
          const detail = formatOarGithubPrepareError(
            workspace.repoKind,
            workspace.repoKind === 'local' ? workspace.localPath : workspace.cloneUrl,
            sessionGitCred?.current() ?? null,
            messageOf(error),
          );
          const reason = preparing.formatPrepareReason(detail);
          options.logger.machine(`refusing OAR worker ${event.sessionId}: ${reason}`);
          await appendAtNextOarSeq(ctx.append, {
            sessionId: event.sessionId,
            runEpoch: event.runEpoch,
            record: {
              at: Date.now(),
              kind: 'tool',
              payload: workspaceCheckoutStreamPayload({
                branch: taskBranch,
                baseBranch: workspace.baseBranch ?? null,
                cwd: null,
                status: 'failed',
                reason: detail,
              }),
            },
          });
          await appendAtNextOarSeq(ctx.append, {
            sessionId: event.sessionId,
            runEpoch: event.runEpoch,
            record: {
              at: Date.now(),
              kind: 'tool',
              payload: gitReceiptStreamPayload(
                repoMissingGitReceipt({
                  branch: taskBranch,
                  detail,
                }),
              ),
            },
          });
          return reportWorkerRefusal(event, ctx, reason, 'invalid_request', {
            code: 'workspace_prepare_failed',
            detail,
          });
        }
      } else {
        const scratchDir = join(options.paths.workspacesDir, event.sessionId);
        const ownFolder = projectFolder !== undefined && !isScratchDir(scratchDir);
        const sessionDir = ownFolder
          ? workspaces.prepareProjectFolder(options.paths.home, projectFolder)
          : workspaces.prepareScratch(options.paths.workspacesDir, event.sessionId);
        const note = ownFolder ? PROJECT_FOLDER_WORKER_NOTE : SCRATCH_NO_REPO_WORKER_NOTE;
        boundWorkspace = handlers.workspaceFiles.bind(sessionDir) ?? undefined;
        preparing.report('starting-agent');
        const globalInstructionBackfill = loadGlobalInstructionBackfillPrompt(
          event.runtime ?? 'acp',
          { homeDir: options.paths.home, repoRoot: ownFolder ? sessionDir : null },
        );
        const appendSystemPrompt = [
          eventWithoutWorkspace.appendSystemPrompt?.trim() || null,
          globalInstructionBackfill.prompt,
          note,
        ]
          .filter((section): section is string => section !== null && section !== '')
          .join('\n\n');
        resolvedEvent = {
          ...eventWithoutWorkspace,
          cwd: sessionDir,
          appendSystemPrompt,
        };
      }
      await preparing.flush();
      try {
        return preparing.annotateResult(
          await innerRunSession(resolvedEvent, { ...observedCtx, initialNextOarSeq }),
        );
      } catch (error) {
        throw preparing.annotateError(error);
      }
    } finally {
      portAllocator.release(event.sessionId);
      sessionGitCred?.dispose();
      activeSessionIds.delete(event.sessionId);
      drainReporter.report(activeSessionIds.size);
      activeShipsBySession.delete(event.sessionId);
      revokeShipTurn(options.paths.home, event.sessionId);
      keepAwake.sync();
      await reclaimFinishedWorkspaces();
      handlers.refreshWorktrees();
    }
  };

  const provisionAbort = new AbortController();
  const provisionSignal = AbortSignal.any([options.signal, provisionAbort.signal]);
  options.machineTools.setOwnerControlProbe(handlers.isControlRelayActive);
  options.machineTools.startProvisioning?.({
    signal: provisionSignal,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    log: (line) => options.logger.machine(line),
    onChange: () => presence.triggerPresenceIfConnected(),
  });
  const { scanOutsideUsage } = options;
  const { client } = authenticated;
  if (scanOutsideUsage !== undefined && client.outsideUsage !== undefined) {
    startOutsideUsageReports({
      scan: scanOutsideUsage,
      report: (rows, signal) => client.outsideUsage?.(rows, signal) ?? Promise.resolve(),
      signal: provisionSignal,
      statePath: join(options.paths.home, 'outside-usage-report.json'),
      log: (line) => options.logger.machine(line),
    });
  }
  startLocalSessionAutoIndex({
    cairnHome: options.paths.home,
    signal: provisionSignal,
    log: (line) => options.logger.machine(line),
  });
  const stream = startOarWorkerMachineStream({
    client: authenticated.client,
    signal: options.signal,
    log: (line) => options.logger.wake(line),
    onHello: (connectionId) => {
      presence.handleHello(connectionId);
      taskApps.reportAll();
      handlers.refreshWorktrees();
    },
    onDisconnected: presence.handleDisconnected,
    onShutdown: presence.handleShutdown,
    ...handlers.callbacks,
    runSession: guardedRunSession,
    ...(options.worker?.adapter !== undefined ? { adapter: options.worker.adapter } : {}),
    ...(options.worker?.sleep !== undefined ? { sleep: options.worker.sleep } : {}),
    ...(options.worker?.initialBackoffMs !== undefined
      ? { initialBackoffMs: options.worker.initialBackoffMs }
      : {}),
    ...(options.worker?.maxBackoffMs !== undefined
      ? { maxBackoffMs: options.worker.maxBackoffMs }
      : {}),
  });
  presence.setDispatcher({
    abort: (ev) => stream.dispatcher.abort(ev),
    heldSessions: () =>
      stream.dispatcher.heldSessions().map((h) => ({
        sessionId: h.sessionId,
        runEpoch: h.runEpoch,
        phase: h.phase,
        ...(h.terminal !== undefined ? { terminal: h.terminal } : {}),
      })),
    flushPendingTerminals: () => stream.dispatcher.flushPendingTerminals(),
  });
  const memoryHold = new MemoryHold({
    releaseIdleSessions: () => stream.dispatcher.reclaimIdleSessions(),
    releaseCriticalIdleSessions: () =>
      stream.dispatcher.reclaimIdleSessions({ includeProtected: true }),
    releaseExpiredIdleSessions: (maxIdleMs) => stream.dispatcher.reclaimIdleSessions({ maxIdleMs }),
    darwinPressureLevel: () => probeDarwinMemoryPressureLevel(),
  });
  memoryHold.start();

  return createRunnerLifecycle({
    machineId: authenticated.machineId,
    client: authenticated.client,
    stopAuthenticated: authenticated.stop,
    stream,
    presence,
    provisionAbort,
    unwatchAccounts: () => {
      unwatchObservedAccounts();
      unwatchAccounts();
    },
    portAllocator,
    keepAwakeStop: () => keepAwake.stop(),
    ptySessions: handlers.ptySessions,
    taskApps,
    scriptWatches,
    desktop,
    mobileBridge,
    machineTools: options.machineTools,
    ...(options.selfUpdate !== undefined ? { selfUpdate: options.selfUpdate } : {}),
    isRelaysIdle: handlers.isRelaysIdle,
    stopMemoryHold: () => memoryHold.stop(),
    onDisposeStart: () => {
      runnerDisposeStarted = true;
    },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExplicitQuotaSignal(value: Record<string, unknown>): boolean {
  if (isQuotaOrRateLimitError(value)) return true;
  for (const key of ['code', 'status']) {
    const v = value[key];
    if (v === 429 || v === '429' || v === 'RESOURCE_EXHAUSTED' || v === 'resource_exhausted')
      return true;
  }
  for (const key of ['message', 'statusText', 'error', 'reason']) {
    const v = value[key];
    if (
      typeof v === 'string' &&
      (/\b429\b/u.test(v) || /resource_exhausted|too many requests/iu.test(v))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Pure numeric 429 / RESOURCE_EXHAUSTED turn errors that carry neither a
 * structured quota bucket nor the standalone notice text (so
 * extractObservedAccountQuota returned null). Deliberately ignores generic
 * "limit" text such as context-length errors. Never mutates account state here;
 * it only schedules a throttled read-only /usage refresh.
 */
function isAntigravityTurnQuotaFailure(body: Record<string, unknown>): boolean {
  if (hasExplicitQuotaSignal(body)) return true;
  const native = isRecord(body.native) ? body.native : undefined;
  if (native !== undefined && hasExplicitQuotaSignal(native)) return true;
  const err =
    native !== undefined && isRecord(native.error)
      ? native.error
      : isRecord(body.error)
        ? body.error
        : undefined;
  return err !== undefined && hasExplicitQuotaSignal(err);
}
