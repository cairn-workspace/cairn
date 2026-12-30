import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Duplex } from 'node:stream';
import { agentBrowserSessionName } from '@cairn/shared/agent-browser-session';
import { afterAll, describe, expect, test } from 'vitest';
import { cleanupTestTempDirs, makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  type AgentBrowserSocket,
  connectAgentBrowserScreen,
} from '../src/machine/browser/agent-browser-stream.js';
import {
  BrowserFileChooserBridge,
  type BrowserFileChooserEvent,
  type BrowserFileChooserResultEvent,
  type PlaywrightFileChooserLike,
  type PlaywrightPageFileChooserSource,
  sanitizeFileChooserFilename,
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

class FakePage implements PlaywrightPageFileChooserSource {
  private readonly listeners = new Set<(chooser: PlaywrightFileChooserLike) => void>();
  on(_event: 'filechooser', listener: (chooser: PlaywrightFileChooserLike) => void): void {
    this.listeners.add(listener);
  }
  off(_event: 'filechooser', listener: (chooser: PlaywrightFileChooserLike) => void): void {
    this.listeners.delete(listener);
  }
  trigger(chooser: PlaywrightFileChooserLike): void {
    for (const listener of this.listeners) listener(chooser);
  }
  listenerCount(): number {
    return this.listeners.size;
  }
}

function sessionDir(scope: string, port: number): string {
  const dir = makeTestTempDir('ab-fc-');
  writeFileSync(join(dir, `${agentBrowserSessionName(scope)}.stream`), `${port}\n`);
  return dir;
}

function collectLines(stream: Duplex): string[] {
  const lines: string[] = [];
  let pending = '';
  stream.on('data', (chunk: Buffer | string) => {
    pending += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
    let nl = pending.indexOf('\n');
    while (nl >= 0) {
      const line = pending.slice(0, nl);
      pending = pending.slice(nl + 1);
      if (line !== '') lines.push(line);
      nl = pending.indexOf('\n');
    }
  });
  return lines;
}

describe('BrowserFileChooserBridge', () => {
  test('sanitizes filenames against path traversal and control characters', () => {
    expect(sanitizeFileChooserFilename('../../etc/passwd', 0)).toBe('passwd');
    expect(
      sanitizeFileChooserFilename(`C:\\Users\\alice\\report${String.fromCharCode(0)}.pdf`, 0),
    ).toBe('report.pdf');
    expect(sanitizeFileChooserFilename('..', 2)).toBe('upload-3');
    expect(sanitizeFileChooserFilename('   ', 0)).toBe('upload-1');
  });

  test('intercepts Playwright filechooser, stages uploaded file securely, invokes setFiles, and cleans up on dispose', async () => {
    const tempRoot = makeTestTempDir('fc-stage-');
    const bridge = new BrowserFileChooserBridge({ tempRoot, cleanupDelayMs: 60_000 });
    const page = new FakePage();
    const emitted: Array<BrowserFileChooserEvent | BrowserFileChooserResultEvent> = [];
    const detach = bridge.attachPage('browser:chief-1', page, (ev) => emitted.push(ev));

    let receivedFiles: string[] = [];
    let stagedContent = '';
    const chooser: PlaywrightFileChooserLike = {
      isMultiple: () => false,
      element: () => ({ getAttribute: async () => 'image/png,.pdf' }),
      setFiles: async (files) => {
        receivedFiles = Array.isArray(files) ? [...files] : [files];
        stagedContent = readFileSync(receivedFiles[0] ?? '', 'utf8');
      },
    };

    page.trigger(chooser);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(emitted).toHaveLength(1);
    const openEvent = emitted[0] as BrowserFileChooserEvent;
    expect(openEvent.type).toBe('filechooser');
    expect(openEvent.multiple).toBe(false);
    expect(openEvent.accept).toBe('image/png,.pdf');

    const result = await bridge.respond({
      scopeKey: 'browser:chief-1',
      requestId: openEvent.requestId,
      files: [
        {
          name: '../secret/hello.txt',
          mimeType: 'text/plain',
          contentBase64: Buffer.from('hello from macOS Finder').toString('base64'),
        },
      ],
    });

    expect(result).toEqual({
      type: 'filechooser_result',
      requestId: openEvent.requestId,
      ok: true,
      fileCount: 1,
    });
    expect(receivedFiles).toHaveLength(1);
    expect(basename(receivedFiles[0] ?? '')).toBe('hello.txt');
    expect(stagedContent).toBe('hello from macOS Finder');
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toEqual(result);

    detach();
    expect(page.listenerCount()).toBe(0);
    await bridge.dispose();
    expect(existsSync(receivedFiles[0] ?? '')).toBe(false);
  });

  test('rejects multiple files when input does not allow multiple and enforces scope isolation', async () => {
    const tempRoot = makeTestTempDir('fc-guard-');
    const bridge = new BrowserFileChooserBridge({ tempRoot });
    const page = new FakePage();
    const emitted: Array<BrowserFileChooserEvent | BrowserFileChooserResultEvent> = [];
    bridge.attachPage('browser:chief-a', page, (ev) => emitted.push(ev));

    let setFilesCalled = false;
    page.trigger({
      isMultiple: () => false,
      setFiles: async () => {
        setFilesCalled = true;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const openEvent = emitted[0] as BrowserFileChooserEvent;

    const wrongScope = await bridge.respond({
      scopeKey: 'browser:chief-b',
      requestId: openEvent.requestId,
      files: [{ name: 'a.txt', contentBase64: Buffer.from('a').toString('base64') }],
    });
    expect(wrongScope.ok).toBe(false);
    expect(setFilesCalled).toBe(false);

    const tooMany = await bridge.respond({
      scopeKey: 'browser:chief-a',
      requestId: openEvent.requestId,
      files: [
        { name: 'a.txt', contentBase64: Buffer.from('a').toString('base64') },
        { name: 'b.txt', contentBase64: Buffer.from('b').toString('base64') },
      ],
    });
    expect(tooMany.ok).toBe(false);
    expect(tooMany.error).toContain('single file');
    expect(setFilesCalled).toBe(false);
    await bridge.dispose();
  });

  test('control channel relays agent-browser filechooser events and completes upload, while view channel blocks them', async () => {
    const bridge = new BrowserFileChooserBridge({ tempRoot: makeTestTempDir('fc-stream-') });
    let controlSocket: FakeSocket | undefined;
    const controlConn = await connectAgentBrowserScreen(
      { scopeKey: 'browser:chief-live', kind: 'control', signal: new AbortController().signal },
      {
        socketDir: sessionDir('chief:chief-live', 4351),
        fileChooserBridge: bridge,
        open: (url) => {
          controlSocket = new FakeSocket(url);
          return controlSocket;
        },
      },
    );
    const controlLines = collectLines(controlConn.stream);

    let viewSocket: FakeSocket | undefined;
    const viewConn = await connectAgentBrowserScreen(
      { scopeKey: 'browser:chief-live', kind: 'view', signal: new AbortController().signal },
      {
        socketDir: sessionDir('chief:chief-live', 4352),
        fileChooserBridge: bridge,
        open: (url) => {
          viewSocket = new FakeSocket(url);
          return viewSocket;
        },
      },
    );
    const viewLines = collectLines(viewConn.stream);

    controlSocket?.emit('message', {
      data: JSON.stringify({
        type: 'filechooser',
        requestId: 'fc-req-1',
        multiple: true,
        accept: '.pdf,.png',
        backendNodeId: 42,
      }),
    });
    viewSocket?.emit('message', {
      data: JSON.stringify({
        type: 'filechooser',
        requestId: 'fc-req-view',
        multiple: false,
      }),
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(viewLines).toEqual([]);
    expect(controlLines.map((l) => JSON.parse(l))).toEqual([
      {
        type: 'filechooser',
        requestId: 'fc-req-1',
        multiple: true,
        accept: '.pdf,.png',
        backendNodeId: 42,
      },
    ]);

    const res = await bridge.respond({
      scopeKey: 'browser:chief-live',
      requestId: 'fc-req-1',
      files: [{ name: 'doc.pdf', contentBase64: Buffer.from('%PDF-1.7').toString('base64') }],
    });
    expect(res.ok).toBe(true);
    expect(controlSocket?.sent).toHaveLength(1);
    const forwarded = JSON.parse(controlSocket?.sent[0] ?? '{}') as {
      type: string;
      requestId: string;
      files: string[];
    };
    expect(forwarded.type).toBe('filechooser_response');
    expect(forwarded.requestId).toBe('fc-req-1');
    expect(forwarded.files).toHaveLength(1);
    expect(basename(forwarded.files[0] ?? '')).toBe('doc.pdf');

    await controlConn.close();
    await viewConn.close();
    await bridge.dispose();
  });
});
