import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import type { TailnetPeer } from '@cairn/shared';
import {
  MACHINE_ENROLL_TTL_MS,
  type RunnerBootstrapErrorKind,
  type RunnerBootstrapJob,
  runnerBootstrapErrorKindSchema,
  runnerBootstrapJobSchema,
  type TailnetDiscovery,
  tailnetBootstrapStartBodySchema,
} from '@cairn/shared';
import { and, desc, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { machine, runnerBootstrapJob } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { newRecordId } from '../lib/ids.js';
import type { KeySecretBox } from '../lib/secret-box.js';
import type { MachineDeps } from './machine-deps.js';
import { confirmEnrollment, createEnrollment, type EnrollmentBook } from './machine-enrollment.js';
import { machineOnlineWakeups } from './machines.js';
import { buildRunnerBootstrapScript } from './runner-bootstrap-script.js';

export type TailnetPeerView = Omit<TailnetPeer, 'enrolledMachineId'> & {
  tailscaleIPs: string[];
  dnsName: string | null;
  keyExpiry: number | null;
};

function peerAddress(peer: Pick<TailnetPeerView, 'tailscaleIPs' | 'dnsName'>): string | null {
  return peer.tailscaleIPs[0] ?? peer.dnsName;
}

export interface RunnerSshInput {
  transport: 'tailscale' | 'ssh';
  target: string;
  port?: number;
  script: string;
  signal: AbortSignal;
  onOutput: (output: string) => void;
  hostKeys?: readonly string[];
}

export interface RunnerSshResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface RunnerBootstrapDeps {
  db: Db;
  box: KeySecretBox;
  machineDeps: MachineDeps;
  enrollments: EnrollmentBook;
  teamId: string;
  serverUrl: string | (() => Promise<string>);
  discoverPeers: () =>
    | Promise<TailnetPeerView[]>
    | Promise<{ state: TailnetDiscovery['state']; peers: TailnetPeerView[] }>;
  runSsh: (input: RunnerSshInput) => Promise<RunnerSshResult>;
  peerHostKeys?: (peerId: string) => Promise<string[] | null>;
  resolveSshConfig?: (peer: TailnetPeerView) => { user?: string; port?: number } | null;
  waitForOnline?: (machineId: string, signal: AbortSignal) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  tailscaleSshAvailable?: boolean;
}

export interface RunnerBootstrap {
  discover(): Promise<TailnetDiscovery>;
  start(input: { peerId: string; loginUser?: string }): Promise<RunnerBootstrapJob>;
  get(id: string): RunnerBootstrapJob | null;
}

type JobRow = typeof runnerBootstrapJob.$inferSelect;

const ACTIVE_STATUSES = ['installing', 'enrolling', 'starting'] as const;
const CHECK_URL_PATTERN = /https:\/\/login\.tailscale\.com\/[^\s"'<>]+/;
const EVENT_PREFIX = 'CAIRN_BOOTSTRAP ';

function normalizedMachineName(value: string): string {
  return value
    .trim()
    .replace(/\.local$/i, '')
    .toLowerCase();
}

function eventRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function eventText(value: unknown, maxLength: number): string | null {
  return typeof value === 'string' && value.length <= maxLength ? value : null;
}

function sshTarget(address: string, loginUser: string): string {
  const host = address.includes(':') && !address.startsWith('[') ? `[${address}]` : address;
  return `${loginUser}@${host}`;
}

function parseHostKeys(value: string | null): string[] {
  if (value === null) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((key): key is string => typeof key === 'string' && key.trim() !== '')
      : [];
  } catch {
    return [];
  }
}

function toView(row: JobRow): RunnerBootstrapJob {
  return runnerBootstrapJobSchema.parse({
    id: row.id,
    peerId: row.peerId,
    peerName: row.peerName,
    os: row.os,
    status: row.status,
    step: row.step,
    errorKind: row.errorKind,
    message: row.message,
    consentUrl: row.consentUrl,
    installPath: row.installPath,
    version: row.version,
    service: row.service,
    machineId: row.machineId,
    enrollmentId: row.enrollmentId,
    loginUser: row.loginUser,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

export function classifySshFailure(result: RunnerSshResult): {
  kind: RunnerBootstrapErrorKind;
  message: string;
  retryable: boolean;
} {
  const output = `${result.stderr}\n${result.stdout}`;
  if (/host key verification failed|no ed25519 host key is known|offending key/i.test(output)) {
    return {
      kind: 'host-key-unknown',
      message: 'The SSH host key is not trusted. Verify it on the server before retrying.',
      retryable: false,
    };
  }
  if (/remote host identification has changed|host key for .* has changed/i.test(output)) {
    return {
      kind: 'host-key-changed',
      message: 'The SSH host key changed. Verify the computer before retrying.',
      retryable: false,
    };
  }
  if (
    /permission denied|authentication failed|auth refused|tailnet policy does not permit/i.test(
      output,
    )
  ) {
    return {
      kind: 'auth-refused',
      message: 'Tailscale did not allow this login user. Check the ACL or choose another user.',
      retryable: true,
    };
  }
  if (
    /network is unreachable|no route to host|connection timed out|could not resolve/i.test(output)
  ) {
    return {
      kind: 'network-unreachable',
      message: 'The computer could not be reached over Tailscale. Check its connection and retry.',
      retryable: true,
    };
  }
  if (/node\.js 22\.19|node\.js.*required|node: command not found/i.test(output)) {
    return {
      kind: 'no-node',
      message: 'Node.js 22.19 or newer is required on this computer.',
      retryable: true,
    };
  }
  if (/enrollment (?:expired|credentials were already claimed)/i.test(output)) {
    return {
      kind: 'enrollment-expired',
      message: 'The enrollment credential expired. Retry to create a new one.',
      retryable: true,
    };
  }
  return {
    kind: 'remote-command',
    message:
      'The remote setup command failed. Installed files are kept; retry continues from the last completed step.',
    retryable: true,
  };
}

function pinnedKnownHosts(
  target: string,
  keys: readonly string[],
): { dir: string; file: string } | null {
  const at = target.lastIndexOf('@');
  const host = (at >= 0 ? target.slice(at + 1) : target).replace(/^\[(.*)\]$/, '$1');
  const lines = keys
    .map((key) => key.trim())
    .filter((key) => /^ssh-(rsa|ed25519|dss)|^ecdsa-sha2-nistp(256|384|521) /.test(key))
    .map((key) => `${host} ${key}\n`);
  if (host === '' || lines.length === 0) return null;
  const dir = mkdtempSync(join(tmpdir(), 'cairn-known-hosts-'));
  const file = join(dir, 'known_hosts');
  writeFileSync(file, lines.join(''), { mode: 0o600 });
  return { dir, file };
}

const MAX_SSH_STREAM_CHARS = 256 * 1024;

function appendCappedTail(prev: string, chunk: string, maxChars: number): string {
  const combined = prev + chunk;
  return combined.length > maxChars ? combined.slice(-maxChars) : combined;
}

export async function spawnRunnerSsh(input: {
  bin: string;
  prefixArgs: readonly string[];
  transport: RunnerSshInput['transport'];
  target: string;
  port?: number;
  script: string;
  signal: AbortSignal;
  onOutput: (output: string) => void;
  timeoutMs?: number;
  hostKeys?: readonly string[];
}): Promise<RunnerSshResult> {
  const pinned =
    input.transport === 'ssh' && input.hostKeys !== undefined && input.hostKeys.length > 0
      ? pinnedKnownHosts(input.target, input.hostKeys)
      : null;
  const args =
    input.transport === 'tailscale'
      ? [...input.prefixArgs, 'ssh', input.target, 'sh', '-s']
      : [
          '-o',
          'BatchMode=yes',
          '-o',
          'StrictHostKeyChecking=yes',
          '-o',
          'ConnectTimeout=5',
          ...(input.port !== undefined && input.port !== 22 ? ['-p', String(input.port)] : []),
          ...(pinned === null
            ? []
            : ['-o', `UserKnownHostsFile=${pinned.file}`, '-o', 'GlobalKnownHostsFile=/dev/null']),
          input.target,
          'sh',
          '-s',
        ];
  try {
    return await new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const child = spawn(input.bin, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        signal: input.signal,
      });
      const timeoutMs = input.timeoutMs ?? 10 * 60_000;
      const killGraceMs = Math.min(5_000, Math.max(100, Math.floor(timeoutMs / 2)));
      const timer = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch (err) {
          const code =
            typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
          if (code !== 'ESRCH') {
            console.warn('[runner-bootstrap] failed to send SIGTERM to timed-out SSH child', {
              pid: child.pid,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        }
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch (err) {
            const code =
              typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
            if (code !== 'ESRCH') {
              console.warn('[runner-bootstrap] failed to send SIGKILL to timed-out SSH child', {
                pid: child.pid,
                err: err instanceof Error ? err.message : String(err),
              });
            }
          }
        }, killGraceMs);
        killTimer.unref?.();
      }, timeoutMs);
      timer.unref?.();
      const settle = (result: RunnerSshResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killTimer !== undefined) clearTimeout(killTimer);
        resolve(result);
      };
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout = appendCappedTail(stdout, chunk, MAX_SSH_STREAM_CHARS);
        input.onOutput(`${stdout}\n${stderr}`);
      });
      child.stderr.on('data', (chunk: string) => {
        stderr = appendCappedTail(stderr, chunk, MAX_SSH_STREAM_CHARS);
        input.onOutput(`${stdout}\n${stderr}`);
      });
      child.once('error', (error) => settle({ code: null, stdout, stderr: error.message }));
      child.once('close', (code) => settle({ code, stdout, stderr }));
      child.stdin.on('error', () => {});
      child.stdin.end(input.script);
    });
  } finally {
    if (pinned !== null) rmSync(pinned.dir, { recursive: true, force: true });
  }
}

export function createRunnerBootstrap(deps: RunnerBootstrapDeps): RunnerBootstrap {
  const now = deps.now ?? Date.now;

  const peerSnapshot = async (): Promise<{
    state: TailnetDiscovery['state'];
    peers: TailnetPeerView[];
  }> => {
    const result = await deps.discoverPeers();
    return Array.isArray(result) ? { state: 'ready', peers: result } : result;
  };

  const resolveServerUrl = async (): Promise<string> =>
    typeof deps.serverUrl === 'string' ? deps.serverUrl : deps.serverUrl();

  const rowOf = (id: string): JobRow | undefined =>
    deps.db
      .select()
      .from(runnerBootstrapJob)
      .where(and(eq(runnerBootstrapJob.id, id), eq(runnerBootstrapJob.teamId, deps.teamId)))
      .get();

  const requireRow = (id: string): JobRow => {
    const row = rowOf(id);
    if (row === undefined) throw new HttpError(404, 'bootstrap job not found');
    return row;
  };

  const update = (id: string, values: Partial<JobRow>): JobRow => {
    deps.db
      .update(runnerBootstrapJob)
      .set({ ...values, updatedAt: now() })
      .where(eq(runnerBootstrapJob.id, id))
      .run();
    return requireRow(id);
  };

  const deleteUnreportedMachine = (machineId: string | null): void => {
    if (machineId === null) return;
    deps.db
      .delete(machine)
      .where(
        and(
          eq(machine.id, machineId),
          eq(machine.teamId, deps.teamId),
          eq(machine.online, false),
          isNull(machine.lastSeenAt),
        ),
      )
      .run();
  };

  const fail = (id: string, kind: RunnerBootstrapErrorKind, message: string): JobRow => {
    const updated = update(id, {
      status: 'failed',
      errorKind: kind,
      message,
      consentUrl: null,
      updatedAt: now(),
    });
    deleteUnreportedMachine(updated.machineId);
    return updated;
  };

  const recoverInterrupted = (): void => {
    const active = deps.db
      .select()
      .from(runnerBootstrapJob)
      .where(
        and(
          eq(runnerBootstrapJob.teamId, deps.teamId),
          inArray(runnerBootstrapJob.status, [...ACTIVE_STATUSES]),
        ),
      )
      .all();
    for (const row of active) {
      const connected =
        row.machineId !== null &&
        deps.db
          .select({ online: machine.online })
          .from(machine)
          .where(eq(machine.id, row.machineId))
          .get()?.online === true;
      if (connected) {
        update(row.id, {
          status: 'online',
          step: 'starting',
          errorKind: null,
          message: null,
          consentUrl: null,
        });
      } else {
        update(row.id, {
          status: 'interrupted',
          errorKind: 'interrupted',
          message: 'The server restarted during setup. Retry continues from the installed files.',
          consentUrl: null,
        });
        if (!row.enrollmentClaimed) {
          deleteUnreportedMachine(row.machineId);
        }
      }
    }
    const staleUnclaimed = deps.db
      .select({ machineId: runnerBootstrapJob.machineId })
      .from(runnerBootstrapJob)
      .where(
        and(
          eq(runnerBootstrapJob.teamId, deps.teamId),
          inArray(runnerBootstrapJob.status, ['failed', 'interrupted']),
          eq(runnerBootstrapJob.enrollmentClaimed, false),
          isNotNull(runnerBootstrapJob.machineId),
        ),
      )
      .all();
    for (const row of staleUnclaimed) {
      deleteUnreportedMachine(row.machineId);
    }
  };

  const discover = async (): Promise<TailnetDiscovery> => {
    const snapshot = await peerSnapshot();
    const rows = deps.db
      .select()
      .from(machine)
      .where(and(eq(machine.teamId, deps.teamId), isNull(machine.retiredAt)))
      .all();
    const jobs = deps.db
      .select()
      .from(runnerBootstrapJob)
      .where(eq(runnerBootstrapJob.teamId, deps.teamId))
      .orderBy(desc(runnerBootstrapJob.updatedAt))
      .limit(20)
      .all();
    return {
      state: snapshot.state,
      peers:
        snapshot.state === 'ready'
          ? snapshot.peers.map((peer) => {
              const enrolled = rows.find(
                (row) =>
                  (row.online || row.lastSeenAt !== null) &&
                  (normalizedMachineName(row.name) === normalizedMachineName(peer.name) ||
                    normalizedMachineName(row.capabilities?.hostname ?? '') ===
                      normalizedMachineName(peer.name)),
              );
              return {
                id: peer.id,
                name: peer.name,
                os: peer.os,
                address: peerAddress(peer),
                online: peer.online,
                lastSeen: peer.lastSeen,
                sshHostKeys: peer.sshHostKeys,
                readiness: peer.readiness,
                reason: peer.reason,
                enrolledMachineId: enrolled?.id ?? null,
              };
            })
          : [],
      jobs: jobs.map(toView),
    };
  };

  const ensureEnrollment = async (row: JobRow): Promise<JobRow> => {
    const entry = row.enrollmentId === null ? undefined : deps.enrollments.get(row.enrollmentId);
    if (
      row.enrollmentId !== null &&
      row.enrollmentSecretCipher !== null &&
      row.enrollmentExpiresAt !== null &&
      row.enrollmentExpiresAt > now() &&
      (row.enrollmentClaimed || entry !== undefined)
    ) {
      return row;
    }
    const created = createEnrollment(deps.db, deps.enrollments, {
      teamId: deps.teamId,
      name: row.peerName,
      fromLocalHost: false,
    });
    const authorized = confirmEnrollment(deps.machineDeps, deps.enrollments, {
      enrollId: created.enrollId,
      teamId: deps.teamId,
      serverUrl: await resolveServerUrl(),
      ownerApproved: true,
    });
    return update(row.id, {
      enrollmentId: created.enrollId,
      enrollmentSecretCipher: deps.box.seal(created.pollSecret),
      enrollmentExpiresAt: now() + MACHINE_ENROLL_TTL_MS,
      enrollmentClaimed: false,
      machineId: authorized.machineId,
    });
  };

  const waitForOnline = async (machineId: string, signal: AbortSignal): Promise<boolean> => {
    if (deps.waitForOnline !== undefined) return deps.waitForOnline(machineId, signal);
    const deadline = now() + 60_000;
    while (now() < deadline) {
      if (signal.aborted) return false;
      const row = deps.db.select().from(machine).where(eq(machine.id, machineId)).get();
      if (row?.online === true) return true;
      await machineOnlineWakeups.wait(machineId, deadline - now(), signal);
    }
    return false;
  };

  const execute = async (id: string): Promise<void> => {
    const initial = requireRow(id);
    const controller = new AbortController();
    let output = '';
    let checkMode = false;
    let scriptError: RunnerBootstrapErrorKind | null = null;
    let sawStarting = false;
    const onOutput = (chunk: string): void => {
      output = chunk;
      const consentUrl = CHECK_URL_PATTERN.exec(output)?.[0];
      if (consentUrl !== undefined && !checkMode) {
        checkMode = true;
        update(id, {
          status: 'enrolling',
          step: 'enrolling',
          errorKind: 'check-mode',
          message: 'Approve this SSH connection in Tailscale, then continue.',
          consentUrl,
        });
      }
      const lines = output.split('\n');
      for (const line of lines) {
        const trimmed = line.trimStart();
        if (!trimmed.startsWith(EVENT_PREFIX)) continue;
        const payload = trimmed.slice(EVENT_PREFIX.length).trim();
        if (!payload.startsWith('{')) continue;
        let event: Record<string, unknown> | null;
        try {
          event = eventRecord(JSON.parse(payload));
        } catch {
          continue;
        }
        if (event === null) continue;
        if (event.step === 'installed') {
          const installPath = eventText(event.path, 512);
          const version = eventText(event.version, 64);
          if (installPath === null || version === null) continue;
          update(id, {
            status: 'installing',
            step: 'installing',
            installPath,
            version,
            errorKind: null,
            message: null,
            consentUrl: null,
          });
        } else if (event.step === 'enrolled') {
          update(id, {
            status: 'enrolling',
            step: 'enrolling',
            enrollmentClaimed: true,
            errorKind: null,
            message: null,
            consentUrl: null,
          });
        } else if (event.step === 'starting') {
          const service =
            event.service === 'systemd' ||
            event.service === 'launchd' ||
            event.service === 'detached'
              ? event.service
              : null;
          if (service === null) continue;
          sawStarting = true;
          update(id, {
            status: 'starting',
            step: 'starting',
            service,
            errorKind: null,
            message: null,
            consentUrl: null,
          });
        } else if (typeof event.error === 'string') {
          const parsed = runnerBootstrapErrorKindSchema.safeParse(event.error);
          if (parsed.success) scriptError = parsed.data;
        }
      }
    };
    const promise = (async () => {
      try {
        const row = await ensureEnrollment(initial);
        if (row.enrollmentSecretCipher === null || row.machineId === null) {
          fail(
            id,
            'enrollment-expired',
            'The enrollment credential is unavailable. Retry to create a new one.',
          );
          return;
        }
        const pollSecret = deps.box.open(row.enrollmentSecretCipher);
        const script = buildRunnerBootstrapScript({
          serverUrl: await resolveServerUrl(),
          enrollId: row.enrollmentId ?? '',
          pollSecret,
          peerName: row.peerName,
        });
        let hostKeys = parseHostKeys(row.hostKeys);
        if (deps.peerHostKeys !== undefined) {
          const fresh = await deps.peerHostKeys(row.peerId).catch(() => null);
          if (fresh !== null && fresh.length > 0) {
            hostKeys = fresh;
            if (JSON.stringify(fresh) !== JSON.stringify(parseHostKeys(row.hostKeys))) {
              update(id, { hostKeys: JSON.stringify(fresh) });
            }
          }
        }
        const useTailscaleTransport = hostKeys.length > 0 && deps.tailscaleSshAvailable !== false;
        const sshCfg =
          !useTailscaleTransport && deps.resolveSshConfig !== undefined
            ? (() => {
                const matched: TailnetPeerView = {
                  id: row.peerId,
                  name: row.peerName,
                  os: row.os,
                  online: true,
                  lastSeen: null,
                  sshHostKeys: hostKeys,
                  tailscaleIPs: [row.address],
                  dnsName: null,
                  keyExpiry: null,
                  readiness: 'ready',
                  reason: 'ready',
                };
                return deps.resolveSshConfig?.(matched) ?? null;
              })()
            : null;
        const result = await deps.runSsh({
          transport: useTailscaleTransport ? 'tailscale' : 'ssh',
          target: sshTarget(row.address, row.loginUser),
          ...(!useTailscaleTransport && sshCfg?.port !== undefined ? { port: sshCfg.port } : {}),
          script,
          signal: controller.signal,
          onOutput,
          ...(hostKeys.length > 0 ? { hostKeys } : {}),
        });
        if (controller.signal.aborted || rowOf(id)?.status === 'cancelled') return;
        if (scriptError !== null) {
          const failure = classifySshFailure({
            code: result.code,
            stdout: '',
            stderr: scriptError,
          });
          fail(id, scriptError, failure.message);
          return;
        }
        if (result.code !== 0) {
          const failure = classifySshFailure(result);
          fail(id, failure.kind, failure.message);
          return;
        }
        if (!sawStarting) {
          fail(
            id,
            'remote-command',
            'The remote setup did not start the Runner. Retry to continue.',
          );
          return;
        }
        const online = await waitForOnline(row.machineId, controller.signal);
        if (controller.signal.aborted || rowOf(id)?.status === 'cancelled') return;
        if (!online) {
          fail(
            id,
            'network-unreachable',
            'The Runner started but did not come online. Check its connection and retry.',
          );
          return;
        }
        update(id, {
          status: 'online',
          errorKind: null,
          message: null,
          consentUrl: null,
        });
      } catch (error) {
        if (controller.signal.aborted || rowOf(id)?.status === 'cancelled') return;
        const message = error instanceof Error ? error.message : String(error);
        const failure = classifySshFailure({ code: null, stdout: '', stderr: message });
        fail(id, failure.kind, failure.message);
      }
    })();
    return promise;
  };

  recoverInterrupted();

  return {
    discover,
    get(id) {
      const row = rowOf(id);
      return row === undefined ? null : toView(row);
    },
    async start(input) {
      const body = tailnetBootstrapStartBodySchema.parse(input);
      const snapshot = await peerSnapshot();
      if (snapshot.state !== 'ready') throw new HttpError(409, 'Tailscale is not connected');
      const peer = snapshot.peers.find((candidate) => candidate.id === body.peerId);
      if (peer === undefined) throw new HttpError(404, 'Tailscale computer not found');
      if (peer.readiness !== 'ready') {
        throw new HttpError(409, 'This Tailscale computer is not ready for automatic setup');
      }
      const active = deps.db
        .select()
        .from(runnerBootstrapJob)
        .where(
          and(
            eq(runnerBootstrapJob.teamId, deps.teamId),
            eq(runnerBootstrapJob.peerId, peer.id),
            inArray(runnerBootstrapJob.status, [...ACTIVE_STATUSES]),
          ),
        )
        .get();
      if (active !== undefined) return toView(active);
      const discovered = await discover();
      if (
        discovered.peers.find((candidate) => candidate.id === peer.id)?.enrolledMachineId != null
      ) {
        throw new HttpError(409, 'This computer already has a Cairn Runner');
      }
      const address = peerAddress(peer);
      if (address === null)
        throw new HttpError(409, 'This computer has no reachable Tailscale address');
      deps.db
        .delete(machine)
        .where(
          and(
            eq(machine.teamId, deps.teamId),
            isNull(machine.retiredAt),
            eq(machine.online, false),
            isNull(machine.lastSeenAt),
            eq(machine.name, peer.name),
          ),
        )
        .run();
      const sshCfg = deps.resolveSshConfig?.(peer) ?? null;
      const loginUser = body.loginUser ?? sshCfg?.user ?? userInfo().username;
      const id = newRecordId();
      const createdAt = now();
      try {
        deps.db
          .insert(runnerBootstrapJob)
          .values({
            id,
            teamId: deps.teamId,
            peerId: peer.id,
            peerName: peer.name,
            os: peer.os,
            address,
            loginUser,
            hostKeys: JSON.stringify(peer.sshHostKeys),
            status: 'installing',
            step: 'installing',
            errorKind: null,
            message: null,
            consentUrl: null,
            installPath: null,
            version: null,
            service: null,
            machineId: null,
            enrollmentId: null,
            enrollmentSecretCipher: null,
            enrollmentExpiresAt: null,
            enrollmentClaimed: false,
            createdAt,
            updatedAt: createdAt,
          })
          .run();
      } catch {
        const joined = deps.db
          .select()
          .from(runnerBootstrapJob)
          .where(
            and(
              eq(runnerBootstrapJob.teamId, deps.teamId),
              eq(runnerBootstrapJob.peerId, peer.id),
              inArray(runnerBootstrapJob.status, [...ACTIVE_STATUSES]),
            ),
          )
          .get();
        if (joined !== undefined) return toView(joined);
        throw new HttpError(409, 'Could not start a bootstrap job for this computer');
      }
      void execute(id);
      return toView(requireRow(id));
    },
  };
}
