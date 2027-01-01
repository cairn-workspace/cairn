import type {
  HostMigrationBootstrapTarget,
  HostMigrationCounts,
  HostMigrationLitestreamStatus,
  HostMigrationLocalBackup,
} from '@cairn/shared';
import { HttpError } from '../lib/errors.js';
import {
  type RunnerSshInput,
  type RunnerSshResult,
  spawnRunnerSsh,
} from '../machines/runner-bootstrap.js';
import {
  buildCloudServerBootstrapScript,
  buildTargetRunnerBootstrapScript,
  CLOUD_BOOTSTRAP_EVENT_PREFIX,
  RESTORE_DRILL_TIMER_UNIT,
  TARGET_RUNNER_READY_MARKER,
} from './cloud-server-bootstrap-script.js';
import {
  buildLitestreamRecoveryInfo,
  type MigrationFetchImpl,
  saveCompactLocalMigrationBackup,
  verifyTargetCloudHealth,
} from './host-migration-backup.js';

export interface CloudMigrationRuntimeDeps {
  fetchImpl?: MigrationFetchImpl;
  runSsh?: (input: RunnerSshInput) => Promise<RunnerSshResult>;
  nowMs?: () => number;
}

export interface CloudBootstrapOutcome {
  bootstrapped: true;
  origin: string;
  litestream: HostMigrationLitestreamStatus;
}

function hasControlOrWhitespace(value: string): boolean {
  if (/\s/.test(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function formatBootstrapTarget(target: string, loginUser?: string): string {
  const trimmedTarget = target.trim();
  if (trimmedTarget === '' || hasControlOrWhitespace(trimmedTarget)) {
    throw new HttpError(
      400,
      'bootstrap target host must not contain whitespace or control characters',
    );
  }
  if (!loginUser) return trimmedTarget;
  const trimmedUser = loginUser.trim();
  if (trimmedUser === '' || hasControlOrWhitespace(trimmedUser)) {
    throw new HttpError(
      400,
      'bootstrap loginUser must not contain whitespace or control characters',
    );
  }
  return `${trimmedUser}@${trimmedTarget}`;
}

function parseReadyBootstrapEvent(stdout: string): {
  origin?: string;
  litestreamEnabled?: boolean;
  restoreDrillTimer?: string;
} | null {
  let latest: { origin?: string; litestreamEnabled?: boolean; restoreDrillTimer?: string } | null =
    null;
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith(CLOUD_BOOTSTRAP_EVENT_PREFIX)) continue;
    try {
      const parsed = JSON.parse(line.slice(CLOUD_BOOTSTRAP_EVENT_PREFIX.length)) as Record<
        string,
        unknown
      >;
      if (parsed.phase !== 'ready') continue;
      latest = {
        ...(typeof parsed.origin === 'string' ? { origin: parsed.origin } : {}),
        ...(typeof parsed.litestreamEnabled === 'boolean'
          ? { litestreamEnabled: parsed.litestreamEnabled }
          : {}),
        ...(typeof parsed.restoreDrillTimer === 'string'
          ? { restoreDrillTimer: parsed.restoreDrillTimer }
          : {}),
      };
    } catch {}
  }
  return latest;
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '0.0.0.0' ||
      host === '::' ||
      host === '[::]' ||
      host === '::1' ||
      host === '[::1]' ||
      /^127(?:\.\d{1,3}){3}$/.test(host)
    );
  } catch {
    return true;
  }
}

export async function bootstrapCloudServerTarget(
  targetSpec: HostMigrationBootstrapTarget,
  fallbackOrigin: string,
  deps?: CloudMigrationRuntimeDeps,
): Promise<CloudBootstrapOutcome> {
  const target = formatBootstrapTarget(targetSpec.target, targetSpec.loginUser);
  const script = buildCloudServerBootstrapScript({
    targetHost: targetSpec.target.replace(/^[^@]+@/, ''),
    port: targetSpec.port,
    litestream: targetSpec.litestream,
  });
  const controller = new AbortController();
  const runSsh =
    deps?.runSsh ??
    ((input: RunnerSshInput) =>
      spawnRunnerSsh({
        bin: input.transport === 'tailscale' ? 'tailscale' : 'ssh',
        prefixArgs: [],
        transport: input.transport,
        target: input.target,
        script: input.script,
        signal: input.signal,
        onOutput: input.onOutput,
        hostKeys: input.hostKeys,
      }));
  const res = await runSsh({
    transport: targetSpec.transport,
    target,
    script,
    signal: controller.signal,
    onOutput: () => {},
    hostKeys: targetSpec.hostKeys,
  });
  if (res.code !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.code ?? 'signal'}`;
    throw new HttpError(502, `cloud server bootstrap failed: ${detail}`);
  }
  const ready = parseReadyBootstrapEvent(res.stdout);
  if (!ready) {
    throw new HttpError(502, 'cloud server bootstrap did not emit a ready event');
  }
  const litestream = buildLitestreamRecoveryInfo({
    enabled: Boolean(ready.litestreamEnabled ?? targetSpec.litestream),
    config: targetSpec.litestream,
    restoreDrillTimer: ready.restoreDrillTimer ?? RESTORE_DRILL_TIMER_UNIT,
  });
  const resolvedOrigin =
    ready.origin && !isLoopbackOrigin(ready.origin) ? ready.origin : fallbackOrigin;
  return {
    bootstrapped: true,
    origin: resolvedOrigin,
    litestream,
  };
}

export async function bootstrapTargetRunner(
  targetSpec: HostMigrationBootstrapTarget,
  input: {
    machineId: string;
    token: string;
    teamId: string;
    runnerName: string;
  },
  deps?: CloudMigrationRuntimeDeps,
): Promise<void> {
  const target = formatBootstrapTarget(targetSpec.target, targetSpec.loginUser);
  const script = buildTargetRunnerBootstrapScript({
    localPort: targetSpec.port ?? 8787,
    machineId: input.machineId,
    token: input.token,
    teamId: input.teamId,
    runnerName: input.runnerName,
  });
  const controller = new AbortController();
  const runSsh =
    deps?.runSsh ??
    ((sshInput: RunnerSshInput) =>
      spawnRunnerSsh({
        bin: sshInput.transport === 'tailscale' ? 'tailscale' : 'ssh',
        prefixArgs: [],
        transport: sshInput.transport,
        target: sshInput.target,
        script: sshInput.script,
        signal: sshInput.signal,
        onOutput: sshInput.onOutput,
        hostKeys: sshInput.hostKeys,
      }));
  const res = await runSsh({
    transport: targetSpec.transport,
    target,
    script,
    signal: controller.signal,
    onOutput: () => {},
    hostKeys: targetSpec.hostKeys,
  });
  if (res.code !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.code ?? 'signal'}`;
    throw new HttpError(502, `target runner bootstrap failed: ${detail}`);
  }
  if (!res.stdout.includes(TARGET_RUNNER_READY_MARKER)) {
    throw new HttpError(502, 'target runner bootstrap did not emit ready marker');
  }
}

export async function runCloudPostMoveVerificationAndCleanup(opts: {
  targetOrigin: string;
  headers: Record<string, string>;
  expectedCounts: HostMigrationCounts;
  bundlePath: string;
  homeDir: string;
  verifyHealth: boolean;
  compactLocalBackup: boolean;
  deleteLocalAfterVerified: boolean;
  deleteLocalData: () => void;
  deps?: CloudMigrationRuntimeDeps;
}): Promise<{
  healthVerified?: boolean;
  localBackup?: HostMigrationLocalBackup;
  localDataDeleted?: boolean;
}> {
  let healthVerified: boolean | undefined;
  let localBackup: HostMigrationLocalBackup | undefined;
  let localDataDeleted: boolean | undefined;

  if (opts.verifyHealth || opts.compactLocalBackup || opts.deleteLocalAfterVerified) {
    healthVerified = await verifyTargetCloudHealth({
      targetOrigin: opts.targetOrigin,
      headers: opts.headers,
      expectedCounts: opts.expectedCounts,
      fetchImpl: opts.deps?.fetchImpl,
    });
  }

  if (opts.compactLocalBackup || opts.deleteLocalAfterVerified) {
    localBackup = await saveCompactLocalMigrationBackup(
      opts.bundlePath,
      opts.homeDir,
      opts.deps?.nowMs?.() ?? Date.now(),
    );
  }

  if (opts.deleteLocalAfterVerified) {
    if (!healthVerified || !localBackup) {
      throw new HttpError(500, 'refusing to delete local data without verified health and backup');
    }
    opts.deleteLocalData();
    localDataDeleted = true;
  }

  return {
    ...(healthVerified !== undefined ? { healthVerified } : {}),
    ...(localBackup !== undefined ? { localBackup } : {}),
    ...(localDataDeleted !== undefined ? { localDataDeleted } : {}),
  };
}
