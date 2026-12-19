import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { agentBrowserSessionName } from '@cairn/shared/agent-browser-session';
import { afterAll, describe, expect, test } from 'vitest';
import { cleanupTestTempDirs, makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  type AgentBrowserSocket,
  agentBrowserSocketDir,
  connectAgentBrowserScreen,
  openAgentBrowserSessions,
} from '../src/browser/agent-browser-stream.js';

afterAll(() => cleanupTestTempDirs());

type Listener = (event: { data?: unknown }) => void;

class FakeSocket implements AgentBrowserSocket {
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Listener[]>();
  constructor(readonly url: string) {
    queueMicrotask(() => this.emit('open', {}));
  }
  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string, event: { data?: unknown }): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.emit('close', {});
  }
}

function sessionDir(scope: string, port: number): string {
  const dir = makeTestTempDir('ab-stream-');
  writeFileSync(join(dir, `${agentBrowserSessionName(scope)}.stream`), `${port}\n`);
  return dir;
}

function readLines(stream: Duplex): Promise<string[]> {
  return new Promise((resolve) => {
    let text = '';
    stream.on('data', (chunk: Buffer) => {
      text += chunk.toString();
    });
    stream.on('end', () => resolve(text.split('\n').filter((line) => line !== '')));
  });
}

const write = (stream: Duplex, text: string) =>
  new Promise<void>((resolve) => stream.write(Buffer.from(text), () => resolve()));

describe('agent browser stream relay', () => {
  test('a view channel forwards acks but never input to the browser', async () => {
    let socket: FakeSocket | undefined;
    const connection = await connectAgentBrowserScreen(
      { scopeKey: 'browser:chief-1', kind: 'view', signal: new AbortController().signal },
      {
        socketDir: sessionDir('chief:chief-1', 4321),
        open: (url) => {
          socket = new FakeSocket(url);
          return socket;
        },
      },
    );
    expect(socket?.url).toBe('ws://127.0.0.1:4321/?pacing=ack&maxFps=10');
    await write(
      connection.stream,
      '{"type":"input_mouse","eventType":"mousePressed","x":1,"y":2}\n{"type":"ack","seq":3}\n{"type":"input_keyboard","eventType":"char","text":"a"}\n',
    );
    expect(socket?.sent).toEqual(['{"type":"ack","seq":3}']);
  });

  test('a control channel forwards input lines split across chunks', async () => {
    let socket: FakeSocket | undefined;
    const connection = await connectAgentBrowserScreen(
      { scopeKey: 'browser:chief-2', kind: 'control', signal: new AbortController().signal },
      {
        socketDir: sessionDir('chief:chief-2', 4322),
        open: (url) => {
          socket = new FakeSocket(url);
          return socket;
        },
      },
    );
    await write(connection.stream, '{"type":"input_keyboard","eventType":"ch');
    await write(connection.stream, 'ar","text":"x"}\n');
    expect(socket?.sent).toEqual(['{"type":"input_keyboard","eventType":"char","text":"x"}']);
  });

  test('frames reach the viewer as lines and a closed browser ends the stream', async () => {
    let socket: FakeSocket | undefined;
    const connection = await connectAgentBrowserScreen(
      { scopeKey: 'browser:chief-3', kind: 'view', signal: new AbortController().signal },
      {
        socketDir: sessionDir('chief:chief-3', 4323),
        open: (url) => {
          socket = new FakeSocket(url);
          return socket;
        },
      },
    );
    const lines = readLines(connection.stream);
    socket?.emit('message', { data: '{"type":"frame","seq":1,"data":"AAAA"}' });
    socket?.emit('message', { data: '{"type":"console","text":"secret"}' });
    socket?.close();
    expect(await lines).toEqual([
      '{"type":"frame","seq":1,"data":"AAAA"}',
      '{"type":"cairn","state":"closed"}',
    ]);
  });

  test('no running session answers closed without starting a browser', async () => {
    let opened = false;
    const connection = await connectAgentBrowserScreen(
      { scopeKey: 'browser:nobody', kind: 'view', signal: new AbortController().signal },
      {
        socketDir: makeTestTempDir('ab-empty-'),
        open: (url) => {
          opened = true;
          return new FakeSocket(url);
        },
      },
    );
    expect(await readLines(connection.stream)).toEqual(['{"type":"cairn","state":"closed"}']);
    expect(opened).toBe(false);
  });

  test('the socket directory follows agent-browser', () => {
    expect(agentBrowserSocketDir({ AGENT_BROWSER_SOCKET_DIR: '/s' }, '/h')).toBe('/s');
    expect(agentBrowserSocketDir({ XDG_RUNTIME_DIR: '/run/u' }, '/h')).toBe('/run/u/agent-browser');
    expect(agentBrowserSocketDir({}, '/h')).toBe('/h/.agent-browser');
  });
});

// agent-browser keeps `<session>.pid` and `<session>.stream` while its browser is open and leaves only `.target` once it
// closes (it does after an hour idle); the runner reports what is open so the server stops offering a closed browser.
describe('open agent browser sessions', () => {
  test('lists a session whose browser is running and leaves out one that closed or whose process is gone', async () => {
    const dir = makeTestTempDir('ab-open-');
    const open = agentBrowserSessionName('chief:open');
    const closed = agentBrowserSessionName('chief:closed');
    const dead = agentBrowserSessionName('chief:dead');
    writeFileSync(join(dir, `${open}.stream`), '41001\n');
    writeFileSync(join(dir, `${open}.pid`), `${process.pid}\n`);
    writeFileSync(join(dir, `${closed}.target`), 'about:blank');
    writeFileSync(join(dir, `${dead}.stream`), '41002\n');
    writeFileSync(join(dir, `${dead}.pid`), '2147483646\n');
    writeFileSync(join(dir, 'default.stream'), '41003\n');
    writeFileSync(join(dir, 'default.pid'), `${process.pid}\n`);
    expect(await openAgentBrowserSessions(dir)).toEqual([open]);
  });

  test('a computer that never opened a browser has none open', async () => {
    expect(await openAgentBrowserSessions(join(makeTestTempDir('ab-none-'), 'missing'))).toEqual(
      [],
    );
  });
});
