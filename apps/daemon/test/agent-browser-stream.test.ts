import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { agentBrowserSessionName } from '@cairn/shared/agent-browser-session';
import { afterAll, describe, expect, test } from 'vitest';
import { cleanupTestTempDirs, makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { runAgentBrowserTool } from '../src/machine/browser/agent-browser.js';
import {
  type AgentBrowserSocket,
  agentBrowserSocketDir,
  connectAgentBrowserScreen,
  openAgentBrowserSessions,
} from '../src/machine/browser/agent-browser-stream.js';
import {
  BrowserFileChooserBridge,
  type PlaywrightFileChooserLike,
  type PlaywrightPageFileChooserSource,
} from '../src/machine/browser/filechooser-bridge.js';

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

  test('what the agent does reaches the viewer as a place, never as text', async () => {
    let socket: FakeSocket | undefined;
    const calls: string[][] = [];
    const act = (kind: string, text?: string) =>
      runAgentBrowserTool(
        'browser_act',
        { actions: [{ kind, ref: '@e4', ...(text === undefined ? {} : { text }) }] },
        {
          install: { binary: '/ab', chrome: '/chrome', profilesRoot: '/profiles' },
          signal: new AbortController().signal,
          deadlineAt: Date.now() + 60_000,
          session: 'chief:chief-9',
          cairnOrigins: [],
          exec: async (_install, args) => {
            calls.push([...args]);
            const data = args.includes('box')
              ? { x: 100, y: 40, width: 60, height: 20 }
              : { result: { url: 'https://a.test/', title: 'A', type: 'text' } };
            return { stdout: JSON.stringify({ success: true, data }), stderr: '', exitCode: 0 };
          },
        },
      );
    await act('click');
    expect(calls.some((args) => args.includes('box'))).toBe(false);
    const connection = await connectAgentBrowserScreen(
      { scopeKey: 'browser:chief-9', kind: 'view', signal: new AbortController().signal },
      {
        socketDir: sessionDir('chief:chief-9', 4329),
        open: (url) => {
          socket = new FakeSocket(url);
          return socket;
        },
      },
    );
    const lines = readLines(connection.stream);
    await act('click');
    await act('fill', 'private words');
    socket?.emit('message', { data: '{"type":"command","action":"fill","value":"private words"}' });
    socket?.emit('close', {});
    const seen = await lines;
    expect(seen.slice(0, 2).map((line) => JSON.parse(line))).toEqual([
      { type: 'cairn', act: 'click', x: 130, y: 50 },
      { type: 'cairn', act: 'text', x: 130, y: 50 },
    ]);
    expect(seen.join()).not.toContain('private words');
    calls.length = 0;
    await act('click');
    expect(calls.some((args) => args.includes('box'))).toBe(false);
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

  test('control channel relays filechooser, supports uploadFiles selector, cancels via filechooser_cancel, and attaches page', async () => {
    const bridge = new BrowserFileChooserBridge({ tempRoot: makeTestTempDir('ab-fc-s-') });
    let socket: FakeSocket | undefined;
    const uploaded: Array<{ selector: string; paths: string[] }> = [];
    const listeners = new Set<(chooser: PlaywrightFileChooserLike) => void>();
    const page: PlaywrightPageFileChooserSource = {
      on: (_ev, fn) => listeners.add(fn),
      off: (_ev, fn) => listeners.delete(fn),
    };
    const connection = await connectAgentBrowserScreen(
      { scopeKey: 'browser:chief-fc', kind: 'control', signal: new AbortController().signal },
      {
        socketDir: sessionDir('chief:chief-fc', 4331),
        fileChooserBridge: bridge,
        page,
        uploadFiles: async (selector, paths) => {
          uploaded.push({ selector, paths });
        },
        open: (url) => {
          socket = new FakeSocket(url);
          return socket;
        },
      },
    );
    expect(listeners.size).toBe(1);
    const out: string[] = [];
    connection.stream.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line !== '') out.push(line);
      }
    });

    socket?.emit('message', {
      data: JSON.stringify({
        type: 'filechooser',
        requestId: 'req-sel',
        multiple: false,
        selector: '#avatar',
      }),
    });
    const res1 = await bridge.respond({
      scopeKey: 'browser:chief-fc',
      requestId: 'req-sel',
      files: [{ name: 'a.png', contentBase64: Buffer.from('img').toString('base64') }],
    });
    expect(res1.ok).toBe(true);
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]?.selector).toBe('#avatar');

    socket?.emit('message', {
      data: JSON.stringify({
        type: 'filechooser',
        requestId: 'req-cancel',
        multiple: false,
      }),
    });
    await write(connection.stream, '{"type":"filechooser_cancel","requestId":"req-cancel"}\n');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(socket?.sent).toEqual([
      JSON.stringify({
        type: 'filechooser_response',
        requestId: 'req-cancel',
        canceled: true,
        files: [],
      }),
    ]);

    const viewListeners = new Set<(chooser: PlaywrightFileChooserLike) => void>();
    const viewPage: PlaywrightPageFileChooserSource = {
      on: (_ev, fn) => viewListeners.add(fn),
      off: (_ev, fn) => viewListeners.delete(fn),
    };
    const viewConn = await connectAgentBrowserScreen(
      { scopeKey: 'browser:chief-fc', kind: 'view', signal: new AbortController().signal },
      {
        socketDir: sessionDir('chief:chief-fc', 4332),
        fileChooserBridge: bridge,
        page: viewPage,
        open: (url) => new FakeSocket(url),
      },
    );
    expect(viewListeners.size).toBe(0);

    await connection.close();
    await viewConn.close();
    await bridge.dispose();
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
