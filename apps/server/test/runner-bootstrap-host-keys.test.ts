import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { cleanupTestTempDirs, makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import type { TailnetPeerView } from '../src/services/machines/runner-bootstrap.js';
import {
  createRunnerBootstrap,
  type RunnerBootstrapDeps,
  type RunnerSshInput,
  spawnRunnerSsh,
} from '../src/services/machines/runner-bootstrap.js';
import { bootServer, type TestServer } from './helpers.js';

const HOST_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestHostKey';
const NEXT_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINextHostKey';

function temp(prefix: string): string {
  return makeTestTempDir(prefix);
}

afterAll(() => {
  cleanupTestTempDirs();
});

function fakeSsh(dir: string): string {
  const bin = join(dir, 'ssh');
  writeFileSync(
    bin,
    `#!/bin/sh
for arg in "$@"; do
  printf 'ARG:%s\\n' "$arg"
done
for arg in "$@"; do
  case "$arg" in
    UserKnownHostsFile=*)
      cat "\${arg#UserKnownHostsFile=}"
      ;;
  esac
done
`,
    { mode: 0o755 },
  );
  chmodSync(bin, 0o755);
  return bin;
}

function readyPeer(overrides: Partial<TailnetPeerView> = {}): TailnetPeerView {
  return {
    id: 'linux-node',
    name: 'linux-box',
    os: 'linux',
    online: true,
    lastSeen: Date.now(),
    sshHostKeys: [HOST_KEY],
    tailscaleIPs: ['100.64.0.2'],
    dnsName: 'linux-box.tail.test',
    keyExpiry: Date.now() + 600_000,
    readiness: 'ready',
    reason: 'ready',
    ...overrides,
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
    discoverPeers: async () => [readyPeer()],
    runSsh: async (input) => {
      input.onOutput('CAIRN_BOOTSTRAP {"step":"installed","version":"0.1.2","path":"~/.cairn"}');
      input.onOutput('CAIRN_BOOTSTRAP {"step":"enrolled"}');
      input.onOutput('CAIRN_BOOTSTRAP {"step":"starting","service":"systemd"}');
      return { code: 0, stdout: '', stderr: '' };
    },
    waitForOnline: async () => true,
    sleep: async () => {},
    ...overrides,
  };
}

async function waitFor(
  service: ReturnType<typeof createRunnerBootstrap>,
  id: string,
  predicate: (
    job: NonNullable<ReturnType<ReturnType<typeof createRunnerBootstrap>['get']>>,
  ) => boolean,
) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const job = service.get(id);
    if (job !== null && predicate(job)) return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`job ${id} did not settle`);
}

describe('tailnet bootstrap host keys', () => {
  test('pins the peer host keys Tailscale reported for a plain ssh install', async () => {
    const dir = temp('cairn-ssh-bin-');
    const bin = fakeSsh(dir);
    const result = await spawnRunnerSsh({
      bin,
      prefixArgs: [],
      transport: 'ssh',
      target: 'owner@100.64.0.2',
      script: 'echo hi\n',
      signal: new AbortController().signal,
      onOutput: () => {},
      hostKeys: [HOST_KEY],
    });
    expect(result.code).toBe(0);
    const lines = result.stdout.split('\n');
    const knownHosts = lines.find((line) => line.startsWith('ARG:UserKnownHostsFile='));
    expect(knownHosts).toBeDefined();
    const path = knownHosts?.slice('ARG:UserKnownHostsFile='.length) ?? '';
    expect(path).not.toBe('');
    expect(lines).toContain('ARG:GlobalKnownHostsFile=/dev/null');
    expect(lines).toContain('ARG:StrictHostKeyChecking=yes');
    expect(result.stdout).toContain(`100.64.0.2 ${HOST_KEY}`);
    expect(existsSync(path)).toBe(false);
  });

  test("keeps today's failure path when the peer reports no host keys", async () => {
    const dir = temp('cairn-ssh-bin-');
    const bin = fakeSsh(dir);
    const result = await spawnRunnerSsh({
      bin,
      prefixArgs: [],
      transport: 'ssh',
      target: 'owner@100.64.0.2',
      script: 'echo hi\n',
      signal: new AbortController().signal,
      onOutput: () => {},
      hostKeys: [],
    });
    expect(result.stdout).toContain('ARG:StrictHostKeyChecking=yes');
    expect(result.stdout).not.toContain('ARG:UserKnownHostsFile=');
  });

  test('the tailscale transport never rewrites host key options', async () => {
    const dir = temp('cairn-ssh-bin-');
    const bin = fakeSsh(dir);
    const result = await spawnRunnerSsh({
      bin,
      prefixArgs: ['--socket=/tmp/tailscaled.sock'],
      transport: 'tailscale',
      target: 'owner@100.64.0.2',
      script: 'echo hi\n',
      signal: new AbortController().signal,
      onOutput: () => {},
      hostKeys: [HOST_KEY],
    });
    expect(result.stdout).toContain('ARG:ssh');
    expect(result.stdout).not.toContain('UserKnownHostsFile=');
  });

  test('the job stores the discovered keys and hands them to the ssh transport', async () => {
    const s = bootServer();
    const received: RunnerSshInput[] = [];
    const service = createRunnerBootstrap(
      deps(s, {
        runSsh: async (input) => {
          received.push(input);
          input.onOutput(
            'CAIRN_BOOTSTRAP {"step":"installed","version":"0.1.2","path":"~/.cairn"}',
          );
          input.onOutput('CAIRN_BOOTSTRAP {"step":"enrolled"}');
          input.onOutput('CAIRN_BOOTSTRAP {"step":"starting","service":"systemd"}');
          return { code: 0, stdout: '', stderr: '' };
        },
      }),
    );
    const job = await service.start({ peerId: 'linux-node' });
    await waitFor(service, job.id, (row) => row.status === 'online');
    expect(received[0]?.hostKeys).toEqual([HOST_KEY]);
  });

  test('a retry uses refreshed keys after the peer re-keyed', async () => {
    const s = bootServer();
    const attempts: Array<readonly string[] | undefined> = [];
    let run = 0;
    const service = createRunnerBootstrap(
      deps(s, {
        peerHostKeys: async () => (run === 0 ? [HOST_KEY] : [NEXT_KEY]),
        runSsh: async (input) => {
          attempts.push(input.hostKeys);
          run += 1;
          if (run === 1) {
            input.onOutput(
              'CAIRN_BOOTSTRAP {"step":"installed","version":"0.1.2","path":"~/.cairn"}',
            );
            return { code: 1, stdout: '', stderr: 'remote command failed' };
          }
          input.onOutput(
            'CAIRN_BOOTSTRAP {"step":"installed","version":"0.1.2","path":"~/.cairn"}',
          );
          input.onOutput('CAIRN_BOOTSTRAP {"step":"enrolled"}');
          input.onOutput('CAIRN_BOOTSTRAP {"step":"starting","service":"systemd"}');
          return { code: 0, stdout: '', stderr: '' };
        },
      }),
    );
    const job = await service.start({ peerId: 'linux-node' });
    const failed = await waitFor(service, job.id, (row) => row.status === 'failed');
    expect(failed.errorKind).toBe('remote-command');
    await service.retry(job.id);
    await waitFor(service, job.id, (row) => row.status === 'online');
    expect(attempts).toEqual([[HOST_KEY], [NEXT_KEY]]);
  });

  test('a discovery failure on retry keeps the stored keys', async () => {
    const s = bootServer();
    const attempts: Array<readonly string[] | undefined> = [];
    let run = 0;
    const service = createRunnerBootstrap(
      deps(s, {
        peerHostKeys: async () => {
          if (run === 0) return [HOST_KEY];
          throw new Error('tailscale unavailable');
        },
        runSsh: async (input) => {
          attempts.push(input.hostKeys);
          run += 1;
          if (run === 1) {
            input.onOutput(
              'CAIRN_BOOTSTRAP {"step":"installed","version":"0.1.2","path":"~/.cairn"}',
            );
            return { code: 1, stdout: '', stderr: 'remote command failed' };
          }
          input.onOutput(
            'CAIRN_BOOTSTRAP {"step":"installed","version":"0.1.2","path":"~/.cairn"}',
          );
          input.onOutput('CAIRN_BOOTSTRAP {"step":"enrolled"}');
          input.onOutput('CAIRN_BOOTSTRAP {"step":"starting","service":"systemd"}');
          return { code: 0, stdout: '', stderr: '' };
        },
      }),
    );
    const job = await service.start({ peerId: 'linux-node' });
    await waitFor(service, job.id, (row) => row.status === 'failed');
    await service.retry(job.id);
    await waitFor(service, job.id, (row) => row.status === 'online');
    expect(attempts).toEqual([[HOST_KEY], [HOST_KEY]]);
  });
});
