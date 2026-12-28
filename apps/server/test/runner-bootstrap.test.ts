import { eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import { machine } from '../src/db/schema.js';
import type { MachineDeps } from '../src/services/machines/machine-deps.js';
import type { TailnetPeerView } from '../src/services/machines/runner-bootstrap.js';
import {
  createRunnerBootstrap,
  type RunnerBootstrap,
  type RunnerBootstrapDeps,
  type RunnerSshInput,
  type RunnerSshResult,
} from '../src/services/machines/runner-bootstrap.js';
import { bootServer, type TestServer } from './helpers.js';

const SERVER_URL = 'http://server.test:8787';

function bootstrapEvent(value: Record<string, unknown>): string {
  return `CAIRN_BOOTSTRAP ${JSON.stringify(value)}`;
}

function readyPeer(overrides: Partial<TailnetPeerView> = {}): TailnetPeerView {
  return {
    id: 'linux-node',
    name: 'linux-box',
    os: 'linux',
    online: true,
    lastSeen: Date.now(),
    sshHostKeys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest'],
    tailscaleIPs: ['100.64.0.2'],
    dnsName: 'linux-box.tail.test',
    keyExpiry: Date.now() + 600_000,
    readiness: 'ready',
    reason: 'ready',
    ...overrides,
  };
}

function machineDeps(s: TestServer): MachineDeps {
  return {
    db: s.db,
    hub: s.hub,
    machineHub: s.machineHub,
    convHub: s.convHub,
    box: s.secretBox,
    user: s.user,
    vapidKeys: s.vapidKeys,
    reposDir: s.reposDir,
    workspacesDir: s.workspacesDir,
    attachmentsDir: s.attachmentsDir,
    skillsDir: s.skillsDir,
    githubFetch: s.svc.githubFetch,
  };
}

function successfulRun(input: RunnerSshInput): RunnerSshResult {
  input.onOutput(
    bootstrapEvent({ step: 'installed', version: '0.1.2', path: '~/.cairn/versions/0.1.2' }),
  );
  input.onOutput(bootstrapEvent({ step: 'enrolled' }));
  input.onOutput(bootstrapEvent({ step: 'starting', service: 'systemd' }));
  input.onOutput(bootstrapEvent({ step: 'online' }));
  return { code: 0, stdout: '', stderr: '' };
}

function deps(s: TestServer, overrides: Partial<RunnerBootstrapDeps> = {}): RunnerBootstrapDeps {
  return {
    db: s.db,
    box: s.secretBox,
    machineDeps: machineDeps(s),
    enrollments: s.ctx.enrollments,
    teamId: s.team.id,
    serverUrl: SERVER_URL,
    discoverPeers: async () => [readyPeer()],
    runSsh: async (input) => successfulRun(input),
    waitForOnline: async (machineId) => {
      s.db.update(machine).set({ online: true }).where(eq(machine.id, machineId)).run();
      return true;
    },
    sleep: async () => {},
    ...overrides,
  };
}

async function waitFor(
  service: RunnerBootstrap,
  id: string,
  predicate: (job: NonNullable<ReturnType<RunnerBootstrap['get']>>) => boolean,
): Promise<NonNullable<ReturnType<RunnerBootstrap['get']>>> {
  return vi.waitFor(
    () => {
      const job = service.get(id);
      if (job === null || !predicate(job)) {
        throw new Error(`job ${id} did not settle: ${JSON.stringify(job)}`);
      }
      return job;
    },
    { timeout: 2_000, interval: 5 },
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('runner bootstrap jobs', () => {
  test('installs, claims one enrollment, starts and waits for the real machine row', async () => {
    const s = bootServer();
    const service = createRunnerBootstrap(deps(s));
    const started = await service.start({ peerId: 'linux-node' });
    expect(started).toMatchObject({
      peerName: 'linux-box',
      status: 'installing',
      step: 'installing',
    });
    const online = await waitFor(service, started.id, (job) => job.status === 'online');
    expect(online).toMatchObject({
      status: 'online',
      step: 'starting',
      version: '0.1.2',
      installPath: '~/.cairn/versions/0.1.2',
      service: 'systemd',
    });
    expect(online.machineId).not.toBeNull();
    expect(
      s.db
        .select()
        .from(machine)
        .where(eq(machine.id, online.machineId ?? ''))
        .get(),
    ).toMatchObject({
      name: 'linux-box',
      online: true,
      kind: 'remote',
    });
    expect(s.ctx.enrollments.size).toBe(1);
  });

  test('two starts for one peer join the same job and one enrollment', async () => {
    const s = bootServer();
    const entered = deferred<void>();
    const release = deferred<RunnerSshResult>();
    let runs = 0;
    const service = createRunnerBootstrap(
      deps(s, {
        runSsh: async () => {
          runs += 1;
          entered.resolve();
          return release.promise;
        },
      }),
    );
    const first = await service.start({ peerId: 'linux-node' });
    await entered.promise;
    const second = await service.start({ peerId: 'linux-node' });
    expect(second.id).toBe(first.id);
    expect(runs).toBe(1);
    expect(s.ctx.enrollments.size).toBe(1);
    release.resolve({ code: 1, stdout: '', stderr: 'remote command failed' });
    await waitFor(service, first.id, (job) => job.status === 'failed');
  });

  test('a server restart marks an active job interrupted', async () => {
    const s = bootServer();
    const release = deferred<RunnerSshResult>();
    const firstService = createRunnerBootstrap(deps(s, { runSsh: async () => release.promise }));
    const started = await firstService.start({ peerId: 'linux-node' });
    const restarted = createRunnerBootstrap(deps(s));
    expect(restarted.get(started.id)).toMatchObject({
      status: 'interrupted',
      errorKind: 'interrupted',
    });
    release.resolve({ code: null, stdout: '', stderr: 'disconnected' });
  });

  test('a restart keeps a job online when its machine already connected', async () => {
    const s = bootServer();
    const connected = deferred<void>();
    const release = deferred<boolean>();
    const firstService = createRunnerBootstrap(
      deps(s, {
        waitForOnline: async (machineId) => {
          s.db.update(machine).set({ online: true }).where(eq(machine.id, machineId)).run();
          connected.resolve();
          return release.promise;
        },
      }),
    );
    const started = await firstService.start({ peerId: 'linux-node' });
    await connected.promise;
    const restarted = createRunnerBootstrap(deps(s));
    expect(restarted.get(started.id)).toMatchObject({ status: 'online', errorKind: null });
    release.resolve(true);
  });

  test('MagicDNS-disabled peers connect by tailnet IP', async () => {
    const s = bootServer();
    let target = '';
    const service = createRunnerBootstrap(
      deps(s, {
        discoverPeers: async () => [readyPeer({ dnsName: null })],
        runSsh: async (input) => {
          target = input.target;
          return successfulRun(input);
        },
      }),
    );
    const started = await service.start({ peerId: 'linux-node' });
    await waitFor(service, started.id, (job) => job.status === 'online');
    expect(target).toContain('100.64.0.2');
    expect(target).not.toContain('tail.test');
  });

  test('sandboxed macOS falls back to strict plain SSH over the tailnet IP', async () => {
    const s = bootServer();
    const seen: { input: RunnerSshInput | null } = { input: null };
    const service = createRunnerBootstrap(
      deps(s, {
        tailscaleSshAvailable: false,
        discoverPeers: async () => [readyPeer({ dnsName: null })],
        runSsh: async (input) => {
          seen.input = input;
          return successfulRun(input);
        },
      }),
    );
    const started = await service.start({ peerId: 'linux-node' });
    await waitFor(service, started.id, (job) => job.status === 'online');
    expect(seen.input?.transport).toBe('ssh');
    expect(seen.input?.target).toContain('100.64.0.2');
  });
});
