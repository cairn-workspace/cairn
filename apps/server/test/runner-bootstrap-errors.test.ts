import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { machine } from '../src/db/schema.js';
import type { TailnetPeerView } from '../src/services/machines/runner-bootstrap.js';
import {
  classifySshFailure,
  createRunnerBootstrap,
  type RunnerBootstrapDeps,
  type RunnerSshInput,
} from '../src/services/machines/runner-bootstrap.js';
import { bootServer, type TestServer } from './helpers.js';

const CHECK_URL = 'https://login.tailscale.com/f/ssh?node=linux-box.test';

function bootstrapEvent(value: Record<string, unknown>): string {
  return `CAIRN_BOOTSTRAP ${JSON.stringify(value)}`;
}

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
      mcpConfigPath: s.ctx.mcpConfigPath,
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

  test('check mode is a resumable state with the Tailscale URL', async () => {
    const s = bootServer();
    let run = 0;
    const service = createRunnerBootstrap(
      deps(s, {
        runSsh: async (input: RunnerSshInput) => {
          run += 1;
          if (run === 1) {
            return new Promise((resolve) => {
              input.signal.addEventListener(
                'abort',
                () => resolve({ code: null, stdout: '', stderr: 'aborted' }),
                {
                  once: true,
                },
              );
              input.onOutput(`Tailscale SSH check required: ${CHECK_URL}\n`);
            });
          }
          input.onOutput(bootstrapEvent({ step: 'installed', version: '0.1.2' }));
          input.onOutput(bootstrapEvent({ step: 'enrolled' }));
          input.onOutput(bootstrapEvent({ step: 'starting', service: 'systemd' }));
          return { code: 0, stdout: '', stderr: '' };
        },
      }),
    );
    const started = await service.start({ peerId: 'linux-node' });
    const checking = await waitFor(service, started.id, 'enrolling', 'check-mode');
    expect(checking.consentUrl).toBe(CHECK_URL);
    expect(checking.message).not.toContain('Tailscale SSH check required');
    await service.retry(started.id);
    await waitFor(service, started.id, 'online');
    expect(run).toBe(2);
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

  test('auth refusal accepts a different login user on retry', async () => {
    const s = bootServer();
    const targets: string[] = [];
    let run = 0;
    const service = createRunnerBootstrap(
      deps(s, {
        runSsh: async (input) => {
          run += 1;
          targets.push(input.target);
          if (run === 1) return { code: 255, stdout: '', stderr: 'Permission denied (publickey)' };
          input.onOutput(bootstrapEvent({ step: 'installed', version: '0.1.2' }));
          input.onOutput(bootstrapEvent({ step: 'enrolled' }));
          input.onOutput(bootstrapEvent({ step: 'starting', service: 'systemd' }));
          return { code: 0, stdout: '', stderr: '' };
        },
      }),
    );
    const started = await service.start({ peerId: 'linux-node', loginUser: 'owner' });
    await waitFor(service, started.id, 'failed', 'auth-refused');
    await service.retry(started.id, { loginUser: 'runner' });
    await waitFor(service, started.id, 'online');
    expect(targets[0]).not.toContain('runner@');
    expect(targets[1]).toContain('runner@');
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
