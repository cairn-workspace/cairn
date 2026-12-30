import { EventEmitter, once } from 'node:events';
import { createServer, IncomingMessage, type Server } from 'node:http';
import { Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import { type ComputerScreenRequest, chiefIdFormat, type MachineStreamEvent } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import WebSocket from 'ws';
import { chief, computer, machine } from '../src/db/schema.js';
import { hashCredential } from '../src/lib/hash.js';
import { closeUnclaimedUpgrades } from '../src/lib/upgrade-claims.js';
import { BrowserScreenGateway as ComputerScreenGateway } from '../src/machines/browser-screen.js';
import { bootServer, type TestServer } from './helpers.js';

const MACHINE_TOKEN = 'upgrade-ownership-machine-token';
let s: TestServer;
let computerGateway: ComputerScreenGateway;
let http: Server | undefined;
let disconnect: (() => void) | undefined;
const sockets: WebSocket[] = [];

function boot() {
  s = bootServer();
  s.db
    .insert(chief)
    .values({
      id: chiefIdFormat(s.user.id, s.team.id),
      userId: s.user.id,
      teamId: s.team.id,
      createdAt: 1,
    })
    .run();
  s.db
    .insert(machine)
    .values({
      id: 'screen-machine',
      teamId: s.team.id,
      name: 'screen',
      tokenHash: hashCredential(MACHINE_TOKEN),
      capabilities: { mcpServers: [], skills: [] },
    })
    .run();
  s.db
    .insert(computer)
    .values({
      id: 'computer-screen',
      teamId: s.team.id,
      machineId: 'screen-machine',
      scopeKey: `chief:${chiefIdFormat(s.user.id, s.team.id)}`,
      providerRef: 'test-computer',
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  computerGateway = new ComputerScreenGateway({
    db: s.db,
    machineHub: s.machineHub,
    secretBox: s.secretBox,
  });
  const requests: ComputerScreenRequest[] = [];
  disconnect = s.machineHub.subscribeMachine(
    s.team.id,
    'screen-machine',
    (event: MachineStreamEvent) => {
      if (event.type === 'computer.screen') requests.push(event.channel);
    },
  );
  return requests;
}

function fakeSocket() {
  const socket = new PassThrough();
  const destroy = vi.spyOn(socket, 'destroy').mockReturnValue(socket);
  const end = vi.spyOn(socket, 'end').mockReturnValue(socket);
  return { socket, destroy, end };
}

function upgrade(server: EventEmitter, url: string, socket: PassThrough) {
  const request = Object.assign(new IncomingMessage(new Socket()), {
    url,
    headers: {},
    method: 'GET',
  });
  server.emit('upgrade', request, socket, Buffer.alloc(0));
}

const ID = 'a'.repeat(64);
const SCREEN_PATHS = [`/api/computer-screen/${ID}`, `/api/machine/computer-screen/${ID}`];
const STRAY_PATHS = [
  '/api/not-a-screen',
  `/api/engine-screen/${ID}`,
  `/api/machine/engine-screen/${ID}`,
];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const socket of sockets.splice(0)) socket.terminate();
  computerGateway?.close();
  if (http) await new Promise<void>((resolve) => http?.close(() => resolve()));
  http = undefined;
  disconnect?.();
  s?.dispose();
});

describe('screen upgrade ownership', () => {
  test('screen upgrades reach their gateway and unclaimed upgrades close', () => {
    boot();
    const server = new EventEmitter();
    computerGateway.attach(server);
    closeUnclaimedUpgrades(server);
    for (const path of SCREEN_PATHS) {
      const probe = fakeSocket();
      upgrade(server, path, probe.socket);
      expect(probe.destroy, path).not.toHaveBeenCalled();
      expect(probe.end, path).toHaveBeenCalledWith(expect.stringContaining('401'));
    }
    for (const path of STRAY_PATHS) {
      const stray = fakeSocket();
      upgrade(server, path, stray.socket);
      expect(stray.destroy, path).toHaveBeenCalled();
    }
  });
});

async function listen() {
  http = createServer();
  computerGateway.attach(http);
  await new Promise<void>((resolve) => http?.listen(0, '127.0.0.1', resolve));
  const address = http.address();
  if (!address || typeof address === 'string') throw new Error('missing test port');
  return `ws://127.0.0.1:${address.port}`;
}

async function connect(
  url: string,
  token?: string,
  protocols: string[] = [],
  originOverride?: string | null,
) {
  const headers: Record<string, string> = token
    ? { authorization: `Bearer ${token}` }
    : originOverride === null
      ? {}
      : { origin: originOverride ?? new URL(url.replace(/^ws/, 'http')).origin };
  const socket = new WebSocket(url, protocols, { headers });
  sockets.push(socket);
  await once(socket, 'open');
  return socket;
}

function connectExpectRejected(url: string, protocols: string[], origin?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, protocols, {
      headers: origin !== undefined ? { origin } : {},
    });
    sockets.push(socket);
    socket.once('open', () => reject(new Error('expected upgrade rejection')));
    socket.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    socket.once('error', () => {});
  });
}

describe('computer screen channel', () => {
  test('pairs the machine and viewer sides on one server', async () => {
    const requests = boot();
    const base = await listen();
    const cap = computerGateway.open(s.team.id, s.user.id, 'computer-screen', { kind: 'view' });
    const daemon = await connect(
      `${base}/api/machine/computer-screen/${requests[0]?.id}`,
      MACHINE_TOKEN,
    );
    const viewer = await connect(base + cap.path, undefined, cap.wsProtocols);
    const output = once(viewer, 'message');
    daemon.send(Buffer.from('computer-bytes'));
    expect((await output)[0]).toEqual(Buffer.from('computer-bytes'));
  });

  test('allows macOS WKWebView Origin: null and absent Origin with a valid capability token', async () => {
    const requests = boot();
    const base = await listen();

    const capNullOrigin = computerGateway.open(s.team.id, s.user.id, 'computer-screen', {
      kind: 'view',
    });
    const daemon1 = await connect(
      `${base}/api/machine/computer-screen/${requests[0]?.id}`,
      MACHINE_TOKEN,
    );
    const viewer1 = await connect(
      base + capNullOrigin.path,
      undefined,
      capNullOrigin.wsProtocols,
      'null',
    );
    const out1 = once(viewer1, 'message');
    daemon1.send(Buffer.from('wkwebview-null-origin'));
    expect((await out1)[0]).toEqual(Buffer.from('wkwebview-null-origin'));

    const capNoOrigin = computerGateway.open(s.team.id, s.user.id, 'computer-screen', {
      kind: 'view',
    });
    const daemon2 = await connect(
      `${base}/api/machine/computer-screen/${requests[1]?.id}`,
      MACHINE_TOKEN,
    );
    const viewer2 = await connect(
      base + capNoOrigin.path,
      undefined,
      capNoOrigin.wsProtocols,
      null,
    );
    const out2 = once(viewer2, 'message');
    daemon2.send(Buffer.from('native-no-origin'));
    expect((await out2)[0]).toEqual(Buffer.from('native-no-origin'));

    expect(
      await connectExpectRejected(base + capNoOrigin.path, capNoOrigin.wsProtocols, 'null'),
    ).toBe(401);
  });

  test('still rejects cross-site web Origins even with a valid capability token', async () => {
    boot();
    const base = await listen();
    const cap = computerGateway.open(s.team.id, s.user.id, 'computer-screen', { kind: 'view' });
    expect(
      await connectExpectRejected(base + cap.path, cap.wsProtocols, 'https://evil.example'),
    ).toBe(401);
  });
});
