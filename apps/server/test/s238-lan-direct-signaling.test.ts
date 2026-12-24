import {
  type ComputerScreenRequest,
  lanDirectEndpointSchema,
  type MachineStreamEvent,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { computer, machine } from '../src/db/schema.js';
import { hashCredential } from '../src/lib/hash.js';
import { BrowserScreenGateway } from '../src/services/machines/browser-screen.js';
import { markPresence } from '../src/services/machines/machines.js';
import { bootServer, type TestServer } from './helpers.js';

const TOKEN = 's238-lan-direct-machine-token';
let s: TestServer;
let gateway: BrowserScreenGateway;
let unsubscribe: (() => void) | undefined;

function bootWithDesktop(desktop: {
  ready: boolean;
  reason?: string;
  lanDirect?: { hosts: string[]; port: number; protocol: 'ws' | 'wss' };
}) {
  s = bootServer();
  s.db
    .insert(machine)
    .values({
      id: 'macmini-lan',
      teamId: s.team.id,
      name: 'macmini',
      tokenHash: hashCredential(TOKEN),
      capabilities: { mcpServers: [], skills: [] },
    })
    .run();

  const requests: ComputerScreenRequest[] = [];
  unsubscribe = s.machineHub.subscribeMachine(
    s.team.id,
    'macmini-lan',
    (event: MachineStreamEvent) => {
      if (event.type === 'computer.screen') requests.push(event.channel);
    },
  );

  markPresence(
    {
      db: s.db,
      box: s.secretBox,
      hub: s.hub,
      machineHub: s.machineHub,
      user: s.user,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      skillsDir: s.skillsDir,
    },
    'macmini-lan',
    { capabilities: { mcpServers: [], skills: [], desktop } },
  );

  gateway = new BrowserScreenGateway({
    db: s.db,
    machineHub: s.machineHub,
    secretBox: s.secretBox,
  });

  const row = s.db.select().from(computer).where(eq(computer.machineId, 'macmini-lan')).get();
  if (!row) throw new Error('expected desktop computer row');
  return { requests, desktopComputer: row };
}

afterEach(() => {
  unsubscribe?.();
  unsubscribe = undefined;
  gateway?.close();
  s?.dispose();
});

describe('s238 LAN direct signaling & relay fallback', () => {
  test('issues channel-bound one-time LAN direct endpoint when runner advertises lanDirect', () => {
    const { requests, desktopComputer } = bootWithDesktop({
      ready: true,
      lanDirect: { hosts: ['192.168.1.42', 'macmini.local'], port: 49210, protocol: 'ws' },
    });

    const opened = gateway.open(s.team.id, s.user.id, desktopComputer.id, { kind: 'view' });

    expect(opened.lanDirect).toBeDefined();
    const parsed = lanDirectEndpointSchema.parse(opened.lanDirect);
    expect(parsed.hosts).toEqual(['192.168.1.42', 'macmini.local']);
    expect(parsed.port).toBe(49210);
    expect(parsed.protocol).toBe('ws');
    expect(parsed.path).toMatch(/^\/cairn-lan-screen\//);

    expect(parsed.token.length).toBeGreaterThanOrEqual(32);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.directToken).toBe(parsed.token);
    expect(opened.path).toContain('/api/computer-screen/');
  });

  test('omits lanDirect and directToken when runner does not advertise lanDirect (relay fallback)', () => {
    const { requests, desktopComputer } = bootWithDesktop({
      ready: true,
    });

    const opened = gateway.open(s.team.id, s.user.id, desktopComputer.id, { kind: 'view' });

    expect(opened.lanDirect).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.directToken).toBeUndefined();
    expect(opened.path).toContain('/api/computer-screen/');
  });

  test('preserves wss protocol and Tailscale + LAN hosts for HTTPS clients (s294)', () => {
    const { desktopComputer } = bootWithDesktop({
      ready: true,
      lanDirect: {
        hosts: ['mac-mini.tailac09a9.ts.net', '192.168.1.42', 'macmini.local'],
        port: 49210,
        protocol: 'wss',
      },
    });

    const opened = gateway.open(s.team.id, s.user.id, desktopComputer.id, { kind: 'view' });
    const parsed = lanDirectEndpointSchema.parse(opened.lanDirect);
    expect(parsed.protocol).toBe('wss');
    expect(parsed.hosts).toEqual(['mac-mini.tailac09a9.ts.net', '192.168.1.42', 'macmini.local']);
    expect(parsed.port).toBe(49210);
  });
});
