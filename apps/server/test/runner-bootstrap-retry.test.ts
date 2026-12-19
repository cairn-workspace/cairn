import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { machine } from '../src/db/schema.js';
import type { TailnetPeerView } from '../src/services/machines/runner-bootstrap.js';
import {
  createRunnerBootstrap,
  type RunnerBootstrapDeps,
} from '../src/services/machines/runner-bootstrap.js';
import { bootServer, type TestServer } from './helpers.js';

function readyPeer(): TailnetPeerView {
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

function phantomMachine(s: TestServer, lastSeenAt: number | null): void {
  s.db
    .insert(machine)
    .values({
      id: 'machine-phantom',
      teamId: s.team.id,
      name: 'linux-box',
      online: false,
      lastSeenAt,
      kind: 'remote',
    })
    .run();
}

async function waitForOnline(
  service: ReturnType<typeof createRunnerBootstrap>,
  id: string,
): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (service.get(id)?.status === 'online') return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`job ${id} did not come online`);
}

describe('tailnet bootstrap after a failed first install', () => {
  test('a machine that never connected does not mark the peer as enrolled', async () => {
    const s = bootServer();
    phantomMachine(s, null);
    const service = createRunnerBootstrap(deps(s));
    const discovery = await service.discover();
    expect(discovery.peers[0]?.enrolledMachineId).toBeNull();
  });

  test('the peer can be installed again and ends with one machine row', async () => {
    const s = bootServer();
    phantomMachine(s, null);
    const service = createRunnerBootstrap(deps(s));
    const job = await service.start({ peerId: 'linux-node' });
    expect(job.status).toBe('installing');
    await waitForOnline(service, job.id);
    const rows = s.db.select().from(machine).where(eq(machine.name, 'linux-box')).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).not.toBe('machine-phantom');
  });

  test('a machine that connected before stays marked as enrolled', async () => {
    const s = bootServer();
    phantomMachine(s, Date.now() - 60_000);
    const service = createRunnerBootstrap(deps(s));
    const discovery = await service.discover();
    expect(discovery.peers[0]?.enrolledMachineId).toBe('machine-phantom');
    await expect(service.start({ peerId: 'linux-node' })).rejects.toThrow(
      /already has a Cairn Runner/,
    );
  });
});
