import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { ComputerScreenRequest, MachineStreamEvent } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import WebSocket from 'ws';
import { computer, machine } from '../src/db/schema.js';
import { hashCredential } from '../src/lib/hash.js';
import { BrowserScreenGateway } from '../src/services/machines/browser-screen.js';
import { markPresence } from '../src/services/machines/machines.js';
import { bootServer, req, type TestServer } from './helpers.js';

const TOKEN = 'desktop-screen-machine-token';
let s: TestServer;
let gateway: BrowserScreenGateway;
let http: Server | undefined;
let unsubscribe: (() => void) | undefined;
const sockets: WebSocket[] = [];

function boot(desktop: { ready: boolean; reason?: string } | undefined) {
  s = bootServer();
  s.db
    .insert(machine)
    .values({
      id: 'desk-machine',
      teamId: s.team.id,
      name: 'desk',
      tokenHash: hashCredential(TOKEN),
      capabilities: { mcpServers: [], skills: [] },
    })
    .run();
  const requests: ComputerScreenRequest[] = [];
  unsubscribe = s.machineHub.subscribeMachine(
    s.team.id,
    'desk-machine',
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
    'desk-machine',
    { capabilities: { mcpServers: [], skills: [], ...(desktop ? { desktop } : {}) } },
  );
  gateway = new BrowserScreenGateway({
    db: s.db,
    machineHub: s.machineHub,
    secretBox: s.secretBox,
  });
  return requests;
}

const desktopRow = () =>
  s.db.select().from(computer).where(eq(computer.machineId, 'desk-machine')).get();

async function listen() {
  http = createServer();
  gateway.attach(http);
  await new Promise<void>((resolve) => http?.listen(0, '127.0.0.1', resolve));
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('missing test port');
  return `ws://127.0.0.1:${address.port}`;
}

async function connect(url: string, token?: string, protocols: string[] = []) {
  const socket = new WebSocket(url, protocols, {
    headers: token
      ? { authorization: `Bearer ${token}` }
      : { origin: new URL(url.replace(/^ws/, 'http')).origin },
  });
  sockets.push(socket);
  await once(socket, 'open');
  return socket;
}

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  gateway?.close();
  if (http) await new Promise<void>((resolve) => http?.close(() => resolve()));
  http = undefined;
  unsubscribe?.();
  s?.dispose();
});

describe('remote desktop stream', () => {
  test('a runner that serves its desktop is listed and its stream is a desktop surface', async () => {
    const requests = boot({ ready: true });
    const row = desktopRow();
    expect(row?.kind).toBe('desktop');
    const list = (await (await req(s.app, 'GET', '/api/computers')).json()) as {
      computers: { id: string; kind: string }[];
    };
    expect(list.computers.map((c) => [c.id, c.kind])).toEqual([[row?.id, 'desktop']]);
    gateway.open(s.team.id, s.user.id, row?.id ?? '', { kind: 'view' });
    expect(requests[0]?.surface).toBe('desktop');
  });

  test('a runner that cannot serve its desktop is listed with a typed reason and refuses streams', () => {
    boot({ ready: false, reason: 'no-display' });
    const row = desktopRow();
    expect(row?.kind).toBe('desktop');
    expect(() => gateway.open(s.team.id, s.user.id, row?.id ?? '', { kind: 'view' })).toThrow(
      /no-display/,
    );
  });

  test('a runner that reports no desktop gets no desktop computer', () => {
    boot(undefined);
    expect(desktopRow()).toBeUndefined();
  });

  test('what the agent does on a desktop travels beside the picture, without a lease or a direct route', () => {
    const requests = boot({ ready: true });
    gateway.open(s.team.id, s.user.id, desktopRow()?.id ?? '', { kind: 'acts' });
    expect(requests[0]).toMatchObject({ kind: 'acts', surface: 'desktop', controlLeaseId: null });
    expect(requests[0]?.directToken).toBeUndefined();
  });

  test('takeover is released when its viewer disconnects', async () => {
    const requests = boot({ ready: true });
    const base = await listen();
    const id = desktopRow()?.id ?? '';
    const lease = gateway.acquireControl(s.team.id, s.user.id, id);
    const cap = gateway.open(s.team.id, s.user.id, id, { kind: 'control', leaseId: lease.leaseId });
    const daemon = await connect(`${base}/api/machine/computer-screen/${requests[0]?.id}`, TOKEN);
    const viewer = await connect(base + cap.path, undefined, cap.wsProtocols);
    expect(desktopRow()?.controlHolder).toBe('user');
    const closed = once(daemon, 'close');
    viewer.close();
    await closed;
    expect(desktopRow()?.controlHolder).toBe('none');
    expect(desktopRow()?.controlLeaseId).toBeNull();
  });
});
