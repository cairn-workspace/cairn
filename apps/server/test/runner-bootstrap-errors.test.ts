import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { machine, runnerBootstrapJob } from '../src/db/schema.js';
import { listMachinesHealth } from '../src/machines/machine-health.js';
import type { TailnetPeerView } from '../src/machines/runner-bootstrap.js';
import {
  classifySshFailure,
  createRunnerBootstrap,
  type RunnerBootstrapDeps,
  type RunnerSshInput,
} from '../src/machines/runner-bootstrap.js';
import { listTeamMachines } from '../src/system/bootstrap.js';
import { bootServer, type TestServer } from './helpers.js';

const CHECK_URL = 'https://login.tailscale.com/f/ssh?node=linux-box.test';

function peer(): TailnetPeerView {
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
  };
}

function deps(s: TestServer, overrides: Partial<RunnerBootstrapDeps> = {}): RunnerBootstrapDeps {
  return {
    db: s.db,
    box: s.secretBox,
    machineDeps: {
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
    },
    enrollments: s.ctx.enrollments,
    teamId: s.team.id,
    serverUrl: 'http://server.test:8787',
    discoverPeers: async () => [peer()],
    runSsh: async () => ({ code: 1, stdout: '', stderr: 'remote command failed' }),
    waitForOnline: async (machineId) => {
      s.db.update(machine).set({ online: true }).where(eq(machine.id, machineId)).run();
      return true;
    },
    sleep: async () => {},
    ...overrides,
  };
}

async function waitFor(
  service: ReturnType<typeof createRunnerBootstrap>,
  id: string,
  status: string,
  errorKind?: string,
) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const job = service.get(id);
    if (job?.status === status && (errorKind === undefined || job.errorKind === errorKind))
      return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`job ${id} did not reach ${status}/${errorKind ?? 'any'}`);
}

describe('SSH failure taxonomy', () => {
  test.each([
    ['No ED25519 host key is known for this host', 'host-key-unknown'],
    ['REMOTE HOST IDENTIFICATION HAS CHANGED', 'host-key-changed'],
    ['Permission denied (publickey)', 'auth-refused'],
    ['tailscale: tailnet policy does not permit you to SSH as user "ian"', 'auth-refused'],
    ['connect: Network is unreachable', 'network-unreachable'],
    ['Node.js 22.19 or newer is required', 'no-node'],
    ['enrollment expired', 'enrollment-expired'],
    ['npm ERR! network', 'remote-command'],
  ])('maps %s to %s without exposing raw output', (stderr, kind) => {
    expect(classifySshFailure({ code: 1, stdout: '', stderr })).toMatchObject({ kind });
  });

  test('check mode records the Tailscale consent URL, keeps SSH alive, and continues after approval', async () => {
    const s = bootServer();
    let aborted = false;
    let finishSsh!: (result: { code: number | null; stdout: string; stderr: string }) => void;
    let emitOutput!: (chunk: string) => void;
    const service = createRunnerBootstrap(
      deps(s, {
        runSsh: async (input: RunnerSshInput) =>
          new Promise((resolve) => {
            finishSsh = resolve;
            emitOutput = input.onOutput;
            input.signal.addEventListener(
              'abort',
              () => {
                aborted = true;
                resolve({ code: null, stdout: '', stderr: 'aborted' });
              },
              { once: true },
            );
            input.onOutput(`Tailscale SSH check required: ${CHECK_URL}\n`);
          }),
      }),
    );
    const started = await service.start({ peerId: 'linux-node' });
    const checking = await waitFor(service, started.id, 'enrolling', 'check-mode');
    expect(checking.consentUrl).toBe(CHECK_URL);
    expect(checking.message).not.toContain('Tailscale SSH check required');
    expect(aborted).toBe(false);
    expect(listTeamMachines(s.ctx, s.team.id).some((m) => m.name === 'linux-box')).toBe(false);

    emitOutput(
      [
        `Tailscale SSH check required: ${CHECK_URL}`,
        'CAIRN_BOOTSTRAP {"step":"installed","version":"0.1.2","path":"~/.cairn/versions/0.1.2"}',
        'CAIRN_BOOTSTRAP {"step":"enrolled"}',
        'CAIRN_BOOTSTRAP {"step":"starting","service":"systemd"}',
      ].join('\n'),
    );
    finishSsh({ code: 0, stdout: '', stderr: '' });
    const online = await waitFor(service, started.id, 'online');
    expect(online.consentUrl).toBeNull();
    expect(online.errorKind).toBeNull();
    expect(listTeamMachines(s.ctx, s.team.id).some((m) => m.name === 'linux-box' && m.online)).toBe(
      true,
    );
  });

  test('check mode failure marks job failed, hides phantom machine, and allows starting over', async () => {
    const s = bootServer();
    let runs = 0;
    let finishFirst!: (result: { code: number | null; stdout: string; stderr: string }) => void;
    const service = createRunnerBootstrap(
      deps(s, {
        runSsh: async (input: RunnerSshInput) => {
          runs += 1;
          if (runs === 1) {
            return new Promise((resolve) => {
              finishFirst = resolve;
              input.onOutput(`Tailscale SSH check required: ${CHECK_URL}\n`);
            });
          }
          input.onOutput(
            'CAIRN_BOOTSTRAP {"step":"installed","version":"0.1.2","path":"~/.cairn/versions/0.1.2"}\nCAIRN_BOOTSTRAP {"step":"enrolled"}\nCAIRN_BOOTSTRAP {"step":"starting","service":"systemd"}',
          );
          return { code: 0, stdout: '', stderr: '' };
        },
      }),
    );
    const first = await service.start({ peerId: 'linux-node' });
    await waitFor(service, first.id, 'enrolling', 'check-mode');
    finishFirst({ code: 255, stdout: '', stderr: 'Permission denied' });
    const failed = await waitFor(service, first.id, 'failed', 'auth-refused');
    expect(failed.consentUrl).toBeNull();
    expect(listTeamMachines(s.ctx, s.team.id).some((m) => m.name === 'linux-box')).toBe(false);

    const retry = await service.start({ peerId: 'linux-node' });
    expect(retry.id).not.toBe(first.id);
    const online = await waitFor(service, retry.id, 'online');
    expect(online.status).toBe('online');
  });

  test('remote output cannot forge progress or poison the job error state', async () => {
    const s = bootServer();
    const service = createRunnerBootstrap(
      deps(s, {
        runSsh: async (input) => {
          input.onOutput(JSON.stringify({ step: 'starting', service: 'systemd' }));
          input.onOutput(
            `CAIRN_BOOTSTRAP ${JSON.stringify({ step: 'installed', path: 'x'.repeat(513) })}`,
          );
          input.onOutput('CAIRN_BOOTSTRAP null');
          input.onOutput('CAIRN_BOOTSTRAP {"error":"not-a-bootstrap-error"}');
          return { code: 0, stdout: '', stderr: '' };
        },
      }),
    );
    const started = await service.start({ peerId: 'linux-node' });
    const failed = await waitFor(service, started.id, 'failed', 'remote-command');
    expect(failed.message).toContain('did not start the Runner');
    expect(service.get(started.id)?.errorKind).toBe('remote-command');
  });

  test('unknown and changed host keys never become a generic retryable command failure', async () => {
    expect(
      classifySshFailure({ code: 255, stdout: '', stderr: 'Host key verification failed' }),
    ).toMatchObject({ kind: 'host-key-unknown', retryable: false });
    expect(
      classifySshFailure({
        code: 255,
        stdout: '',
        stderr: 'WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED',
      }),
    ).toMatchObject({ kind: 'host-key-changed', retryable: false });
  });

  test('server restart during an unclaimed job clears consentUrl and deletes its placeholder row while keeping reported offline siblings', async () => {
    const s = bootServer();
    const siblingId = 'machine-reported-offline-sibling';
    s.db
      .insert(machine)
      .values({
        id: siblingId,
        teamId: s.team.id,
        name: 'reported-offline-box',
        online: false,
        lastSeenAt: Date.now() - 60_000,
        kind: 'remote',
      })
      .run();
    let releaseSsh!: (result: { code: number | null; stdout: string; stderr: string }) => void;
    const first = createRunnerBootstrap(
      deps(s, {
        runSsh: async (input: RunnerSshInput) =>
          new Promise((resolve) => {
            releaseSsh = resolve;
            input.onOutput(`Tailscale SSH check required: ${CHECK_URL}\n`);
          }),
      }),
    );
    const started = await first.start({ peerId: 'linux-node' });
    const checking = await waitFor(first, started.id, 'enrolling', 'check-mode');
    const phantomMachineId = checking.machineId ?? '';
    expect(phantomMachineId).not.toBe('');

    const restarted = createRunnerBootstrap(deps(s));
    const interrupted = restarted.get(started.id);
    expect(interrupted).toMatchObject({
      status: 'interrupted',
      errorKind: 'interrupted',
      consentUrl: null,
    });
    expect(
      s.db.select().from(machine).where(eq(machine.id, phantomMachineId)).get(),
    ).toBeUndefined();
    expect(s.db.select().from(machine).where(eq(machine.id, siblingId)).get()).toBeDefined();
    expect(
      listMachinesHealth(s.db, s.team.id).machines.some((m) => m.id === phantomMachineId),
    ).toBe(false);
    expect(listTeamMachines(s.ctx, s.team.id).some((m) => m.id === phantomMachineId)).toBe(false);
    expect(listMachinesHealth(s.db, s.team.id).machines.some((m) => m.id === siblingId)).toBe(true);
    releaseSsh({ code: null, stdout: '', stderr: 'aborted' });
  });

  test('startup sweeps pre-existing failed and interrupted unclaimed placeholder rows while preserving claimed and reported rows', async () => {
    const s = bootServer();
    const now = Date.now();
    const siblingOfflineId = 'machine-sibling-offline';
    const staleInterruptedId = 'machine-stale-interrupted';
    const staleFailedId = 'machine-stale-failed';
    const claimedInterruptedId = 'machine-claimed-interrupted';
    s.db
      .insert(machine)
      .values([
        {
          id: siblingOfflineId,
          teamId: s.team.id,
          name: 'reported-offline',
          online: false,
          lastSeenAt: now - 120_000,
          kind: 'remote',
        },
        {
          id: staleInterruptedId,
          teamId: s.team.id,
          name: 'stale-interrupted-box',
          online: false,
          lastSeenAt: null,
          kind: 'remote',
        },
        {
          id: staleFailedId,
          teamId: s.team.id,
          name: 'stale-failed-box',
          online: false,
          lastSeenAt: null,
          kind: 'remote',
        },
        {
          id: claimedInterruptedId,
          teamId: s.team.id,
          name: 'claimed-interrupted-box',
          online: false,
          lastSeenAt: null,
          kind: 'remote',
        },
      ])
      .run();
    s.db
      .insert(runnerBootstrapJob)
      .values([
        {
          id: 'job-stale-interrupted',
          teamId: s.team.id,
          peerId: 'peer-stale-interrupted',
          peerName: 'stale-interrupted-box',
          os: 'linux',
          address: '100.64.0.10',
          loginUser: 'runner',
          status: 'interrupted',
          step: 'enrolling',
          errorKind: 'interrupted',
          message: 'interrupted',
          consentUrl: CHECK_URL,
          machineId: staleInterruptedId,
          enrollmentClaimed: false,
          createdAt: now - 10_000,
          updatedAt: now - 9_000,
        },
        {
          id: 'job-stale-failed',
          teamId: s.team.id,
          peerId: 'peer-stale-failed',
          peerName: 'stale-failed-box',
          os: 'linux',
          address: '100.64.0.11',
          loginUser: 'runner',
          status: 'failed',
          step: 'installing',
          errorKind: 'auth-refused',
          message: 'failed',
          consentUrl: null,
          machineId: staleFailedId,
          enrollmentClaimed: false,
          createdAt: now - 10_000,
          updatedAt: now - 8_000,
        },
        {
          id: 'job-claimed-interrupted',
          teamId: s.team.id,
          peerId: 'peer-claimed-interrupted',
          peerName: 'claimed-interrupted-box',
          os: 'linux',
          address: '100.64.0.12',
          loginUser: 'runner',
          status: 'interrupted',
          step: 'starting',
          errorKind: 'interrupted',
          message: 'interrupted',
          consentUrl: null,
          machineId: claimedInterruptedId,
          enrollmentClaimed: true,
          createdAt: now - 10_000,
          updatedAt: now - 7_000,
        },
      ])
      .run();

    createRunnerBootstrap(deps(s));
    expect(
      s.db.select().from(machine).where(eq(machine.id, staleInterruptedId)).get(),
    ).toBeUndefined();
    expect(s.db.select().from(machine).where(eq(machine.id, staleFailedId)).get()).toBeUndefined();
    expect(
      s.db.select().from(machine).where(eq(machine.id, claimedInterruptedId)).get(),
    ).toBeDefined();
    expect(s.db.select().from(machine).where(eq(machine.id, siblingOfflineId)).get()).toBeDefined();
    expect(
      listMachinesHealth(s.db, s.team.id).machines.some((m) => m.id === claimedInterruptedId),
    ).toBe(false);
    expect(listTeamMachines(s.ctx, s.team.id).some((m) => m.id === claimedInterruptedId)).toBe(
      false,
    );
  });

  test('server restart after enrollment was claimed keeps the machine row hidden until online', async () => {
    const s = bootServer();
    let releaseSsh!: (result: { code: number | null; stdout: string; stderr: string }) => void;
    const first = createRunnerBootstrap(
      deps(s, {
        runSsh: async (input: RunnerSshInput) =>
          new Promise((resolve) => {
            releaseSsh = resolve;
            input.onOutput(
              'CAIRN_BOOTSTRAP {"step":"installed","version":"0.1.2","path":"~/.cairn/versions/0.1.2"}\nCAIRN_BOOTSTRAP {"step":"enrolled"}\n',
            );
          }),
      }),
    );
    const started = await first.start({ peerId: 'linux-node' });
    const enrolled = await waitFor(first, started.id, 'enrolling');
    expect(
      s.db
        .select({ enrollmentClaimed: runnerBootstrapJob.enrollmentClaimed })
        .from(runnerBootstrapJob)
        .where(eq(runnerBootstrapJob.id, started.id))
        .get()?.enrollmentClaimed,
    ).toBe(true);
    const machineId = enrolled.machineId ?? '';
    expect(machineId).not.toBe('');

    const restarted = createRunnerBootstrap(deps(s));
    const interrupted = restarted.get(started.id);
    expect(interrupted).toMatchObject({
      status: 'interrupted',
      errorKind: 'interrupted',
      consentUrl: null,
    });
    expect(s.db.select().from(machine).where(eq(machine.id, machineId)).get()).toBeDefined();
    expect(listMachinesHealth(s.db, s.team.id).machines.some((m) => m.id === machineId)).toBe(
      false,
    );
    expect(listTeamMachines(s.ctx, s.team.id).some((m) => m.id === machineId)).toBe(false);
    releaseSsh({ code: null, stdout: '', stderr: 'aborted' });
  });
});
