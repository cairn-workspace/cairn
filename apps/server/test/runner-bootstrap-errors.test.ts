import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { machine } from '../src/db/schema.js';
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

  test('setup goes on over the same connection once the owner approved it in Tailscale', async () => {
    const s = bootServer();
    let approve: () => void = () => {};
    const service = createRunnerBootstrap(
      deps(s, {
        runSsh: async (input: RunnerSshInput) =>
          new Promise((resolve) => {
            input.signal.addEventListener('abort', () =>
              resolve({ code: null, stdout: '', stderr: 'aborted' }),
            );
            const asked = `Tailscale SSH check required: ${CHECK_URL}\n`;
            input.onOutput(asked);
            approve = () => {
              input.onOutput(
                `${asked}CAIRN_BOOTSTRAP ${JSON.stringify({ step: 'installed', path: '/opt/cairn', version: '1.0.0' })}\n`,
              );
              afterApproval.push(service.get(started.id)?.consentUrl ?? null);
              input.onOutput(
                `${asked}CAIRN_BOOTSTRAP ${JSON.stringify({ step: 'starting', service: 'systemd' })}\n`,
              );
              resolve({ code: 0, stdout: '', stderr: '' });
            };
          }),
      }),
    );
    const afterApproval: (string | null)[] = [];
    const started = await service.start({ peerId: 'linux-node' });
    const checking = await waitFor(service, started.id, 'enrolling', 'check-mode');
    expect(checking.consentUrl).toBe(CHECK_URL);
    expect(checking.message).not.toContain('Tailscale SSH check required');
    approve();
    expect(await waitFor(service, started.id, 'online')).toMatchObject({
      consentUrl: null,
      errorKind: null,
    });
    expect(afterApproval).toEqual([null]);
  });

  test('a request nobody approved ends as failed, and pressing again starts over', async () => {
    const s = bootServer();
    let runs = 0;
    const service = createRunnerBootstrap(
      deps(s, {
        runSsh: async (input: RunnerSshInput) => {
          runs += 1;
          input.onOutput(`Tailscale SSH check required: ${CHECK_URL}\n`);
          return { code: null, stdout: '', stderr: '' };
        },
      }),
    );
    const first = await service.start({ peerId: 'linux-node' });
    await waitFor(service, first.id, 'failed', 'check-mode');
    expect(service.get(first.id)?.consentUrl).toBeNull();
    const second = await service.start({ peerId: 'linux-node' });
    expect(second.id).not.toBe(first.id);
    await waitFor(service, second.id, 'failed', 'check-mode');
    expect(runs).toBe(2);
  });

  test('a computer is listed once its runner has reported, not while it is being set up', async () => {
    const s = bootServer();
    let reported: () => void = () => {};
    const service = createRunnerBootstrap(
      deps(s, {
        runSsh: async (input: RunnerSshInput) => {
          input.onOutput(
            `CAIRN_BOOTSTRAP ${JSON.stringify({ step: 'starting', service: 'systemd' })}\n`,
          );
          return { code: 0, stdout: '', stderr: '' };
        },
        waitForOnline: (machineId) =>
          new Promise((resolve) => {
            reported = () => {
              s.db
                .update(machine)
                .set({ online: true, lastSeenAt: Date.now() })
                .where(eq(machine.id, machineId))
                .run();
              resolve(true);
            };
          }),
      }),
    );
    const listed = () => listTeamMachines(s.ctx, s.team.id).map((row) => row.name);
    const started = await service.start({ peerId: 'linux-node' });
    await waitFor(service, started.id, 'starting');
    expect(listed()).not.toContain('linux-box');
    reported();
    await waitFor(service, started.id, 'online');
    expect(listed()).toContain('linux-box');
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
});
