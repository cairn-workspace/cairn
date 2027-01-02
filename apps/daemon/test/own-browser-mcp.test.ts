import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { OWN_BROWSER_TOOL } from '@cairn/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  classifyOwnBrowserAnswer,
  createOwnBrowserController,
  parseBrowserListSummary,
  parseBrowserMcpLogExtensionState,
  probeOwnBrowserPassive,
} from '../src/machine/browser/own-browser-mcp.js';
import { createMachineToolService } from '../src/machine/tools/service.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-own-browser-test-'));
  tempDirs.push(dir);
  return dir;
}

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function decodeWsTextFrames(chunk: Buffer): { frames: string[]; rest: Buffer } {
  const frames: string[] = [];
  let offset = 0;
  while (offset + 2 <= chunk.length) {
    const opcode = chunk[offset]! & 0x0f;
    const masked = (chunk[offset + 1]! & 0x80) !== 0;
    let len = chunk[offset + 1]! & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (pos + 2 > chunk.length) break;
      len = chunk.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (pos + 8 > chunk.length) break;
      len = Number(chunk.readBigUInt64BE(pos));
      pos += 8;
    }
    const maskBytes = masked ? 4 : 0;
    if (pos + maskBytes + len > chunk.length) break;
    const mask = masked ? chunk.subarray(pos, pos + 4) : null;
    pos += maskBytes;
    const payload = Buffer.from(chunk.subarray(pos, pos + len));
    if (mask) {
      for (let i = 0; i < payload.length; i += 1) {
        payload[i] = payload[i]! ^ mask[i % 4]!;
      }
    }
    offset = pos + len;
    if (opcode === 0x01) {
      frames.push(payload.toString('utf8'));
    }
  }
  return { frames, rest: chunk.subarray(offset) };
}

async function startMockBrowserMcpDaemon(options: {
  readonly mcpHome: string;
  readonly token: string;
  readonly version?: string;
  readonly onCommands: (commands: string) => { text: string; isError?: boolean };
}): Promise<{
  readonly port: number;
  readonly pid: number;
  readonly sessionCount: () => number;
  readonly receivedTokens: string[];
}> {
  const version = options.version ?? '2.5.0';
  const pid = process.pid;
  let sessions = 0;
  const receivedTokens: string[] = [];
  const sockets = new Set<Duplex>();
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/browsermcp/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ product: 'browsermcp', version, protocol: 1, minProtocol: 1, pid }));
      return;
    }
    res.writeHead(404).end();
  });
  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/client') {
      socket.destroy();
      return;
    }
    const tok = url.searchParams.get('token') ?? '';
    receivedTokens.push(tok);
    if (tok !== options.token) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = String(req.headers['sec-websocket-key'] ?? '');
    const accept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    sessions += 1;
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const parsed = decodeWsTextFrames(buf);
      buf = Buffer.from(parsed.rest);
      for (const raw of parsed.frames) {
        const msg = JSON.parse(raw) as Record<string, unknown>;
        if (msg.type === 'hello') {
          socket.write(
            encodeWsTextFrame(
              JSON.stringify({ type: 'welcome', protocol: 1, version, sessionId: `s-${sessions}` }),
            ),
          );
          continue;
        }
        if (msg.method === 'tools/call') {
          const params = msg.params as { name?: string; arguments?: { commands?: string } };
          const result = options.onCommands(params.arguments?.commands ?? '');
          socket.write(
            encodeWsTextFrame(
              JSON.stringify({
                id: msg.id,
                result: {
                  content: [{ type: 'text', text: result.text }],
                  isError: result.isError === true,
                },
              }),
            ),
          );
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  writeFileSync(
    join(options.mcpHome, 'daemon.json'),
    JSON.stringify({ port, pid, version, token: options.token }),
  );
  writeFileSync(join(options.mcpHome, 'identity.json'), JSON.stringify({ publicKey: 'k' }));
  closers.push(async () => {
    for (const sock of sockets) sock.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port, pid, sessionCount: () => sessions, receivedTokens };
}

afterEach(async () => {
  while (closers.length > 0) {
    await closers.pop()?.();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() ?? '', { recursive: true, force: true });
  }
});

describe('own-browser-mcp', () => {
  it('parses extension state from daemon.log scoped to daemon pid and parses browser list summary', () => {
    const log = [
      '2027-01-01T10:00:00.000Z [999] Extension 2.2.3 connected from Chrome 159 as b1 (protocol 1, pairing paired)',
      '2027-01-01T11:00:00.000Z [42] Extension 2.2.3 connected from Chrome 159 as b1 (protocol 1, pairing pending)',
      '2027-01-01T11:01:00.000Z [42] Extension disconnected from b1 (1006)',
      '2027-01-01T11:02:00.000Z [42] Extension 2.2.3 connected from Edge 140 as b2 (protocol 1, pairing paired)',
    ].join('\n');
    expect(parseBrowserMcpLogExtensionState(log, 42)).toMatchObject({
      connected: true,
      browserLabel: 'Edge',
    });
    expect(parseBrowserMcpLogExtensionState(log, 777)).toMatchObject({
      state: 'unknown',
      connected: false,
    });
    expect(
      parseBrowserMcpLogExtensionState(
        '2027-01-01T11:01:00.000Z [777] Extension disconnected from b1 (1006)',
        777,
      ),
    ).toMatchObject({
      state: 'disconnected',
      connected: false,
    });
    expect(
      parseBrowserListSummary('✓ browser list\n* b1 "Chrome" — 23 tabs\n  b2 "Edge" — 5 tabs'),
    ).toEqual({
      browserCount: 2,
      tabCount: 28,
      browserLabel: 'Chrome',
    });
  });

  it('classifies connected, pairing with code, paused, and not-connected answers', () => {
    expect(
      classifyOwnBrowserAnswer({ text: '✓ browser list\n* b1 "Chrome" — 3 tabs', isError: false }),
    ).toEqual({
      kind: 'done',
      text: '✓ browser list\n* b1 "Chrome" — 3 tabs',
    });
    expect(
      classifyOwnBrowserAnswer({
        text: "Chrome: Click Allow in the Browser MCP extension's popup. The code is 482 910",
        isError: true,
      }),
    ).toEqual({ kind: 'setup', setup: { state: 'pairing', code: '482 910' } });
    expect(
      classifyOwnBrowserAnswer({
        text: 'The user paused Browser MCP. Ask them to click Resume in its popup',
        isError: true,
      }),
    ).toEqual({ kind: 'setup', setup: { state: 'paused' } });
    expect(
      classifyOwnBrowserAnswer({
        text: 'No browser is connected. Install the Browser MCP extension',
        isError: true,
      }),
    ).toEqual({ kind: 'setup', setup: { state: 'not-connected' } });
  });

  it('runs passive probe without starting a daemon or opening websocket sessions, and reports stopped states', async () => {
    const mcpHome = makeTempDir();
    const env = { BROWSER_MCP_HOME: mcpHome };
    const missing = await probeOwnBrowserPassive({ env });
    expect(missing.daemonRunning).toBe(false);
    expect(missing.configured).toBe(false);

    writeFileSync(join(mcpHome, 'identity.json'), JSON.stringify({ publicKey: 'k' }));
    const controller = createOwnBrowserController({ env, allowNpxBootstrap: false });
    const status = await controller.refresh({ authoritative: false });
    expect(status).toMatchObject({
      state: 'not-connected',
      layer: 'passive',
      daemonRunning: false,
      reason: 'daemon-stopped',
    });
  });

  it('caches authoritative WS probe per passive fingerprint, updates on disconnect, handles pairing/paused, and never leaks token', async () => {
    const mcpHome = makeTempDir();
    const secretToken = 'super-secret-browsermcp-token-xyz123';
    let reply = { text: '✓ browser list\n* b1 "Chrome" — 23 tabs', isError: false };
    const daemon = await startMockBrowserMcpDaemon({
      mcpHome,
      token: secretToken,
      onCommands: () => reply,
    });
    writeFileSync(
      join(mcpHome, 'daemon.log'),
      `2027-01-02T00:00:00.000Z [${daemon.pid}] Extension 2.2.3 connected from Chrome 159 as b1 (protocol 1, pairing paired)\n`,
    );
    const onStateChange = vi.fn();
    const controller = createOwnBrowserController({
      env: { BROWSER_MCP_HOME: mcpHome },
      allowNpxBootstrap: false,
      onStateChange,
    });

    const first = await controller.refresh({ authoritative: false });
    expect(first).toMatchObject({
      state: 'connected',
      layer: 'authoritative',
      daemonRunning: true,
      daemonVersion: '2.5.0',
      browserCount: 1,
      tabCount: 23,
      browserLabel: 'Chrome',
    });
    expect(daemon.sessionCount()).toBe(1);
    expect(daemon.receivedTokens).toEqual([secretToken]);

    // Second passive refresh with unchanged fingerprint reuses cache with zero extra WS session.
    const second = await controller.refresh({ authoritative: false });
    expect(second.state).toBe('connected');
    expect(daemon.sessionCount()).toBe(1);

    // Authoritative checkNow detects pairing code.
    reply = {
      text: "Chrome: Click Allow in the Browser MCP extension's popup. The code is 482 910",
      isError: true,
    };
    const pairing = await controller.checkNow();
    expect(pairing).toMatchObject({
      state: 'pairing',
      layer: 'authoritative',
      daemonRunning: true,
      pairingCode: '482 910',
    });
    expect(daemon.sessionCount()).toBe(2);
    expect(onStateChange).toHaveBeenCalled();

    // Paused state.
    reply = {
      text: 'The user paused Browser MCP. Ask them to click Resume in its popup',
      isError: true,
    };
    const paused = await controller.checkNow();
    expect(paused).toMatchObject({ state: 'paused', layer: 'authoritative', daemonRunning: true });

    // Disconnect in daemon.log drops straight to passive not-connected without opening a WS session.
    writeFileSync(
      join(mcpHome, 'daemon.log'),
      [
        `2027-01-02T00:00:00.000Z [${daemon.pid}] Extension 2.2.3 connected from Chrome 159 as b1 (protocol 1, pairing paired)`,
        `2027-01-02T00:05:00.000Z [${daemon.pid}] Extension disconnected from b1 (1006)`,
      ].join('\n'),
    );
    const disconnected = await controller.refresh({ authoritative: false });
    expect(disconnected).toMatchObject({
      state: 'not-connected',
      layer: 'passive',
      daemonRunning: true,
      reason: 'no-extension',
    });
    expect(daemon.sessionCount()).toBe(3);

    // Errors never expose daemon token.
    reply = { text: `failed using token ${secretToken}`, isError: true };
    const failed = await controller.runCommands('goto https://example.com', {
      signal: new AbortController().signal,
    });
    expect(failed.kind).toBe('failed');
    if (failed.kind === 'failed') {
      expect(failed.text).not.toContain(secretToken);
      expect(failed.text).toContain('<REDACTED>');
    }
  });

  it('exposes user_computer_browser via MachineToolService and emits setup marker when unpaired', async () => {
    const mcpHome = makeTempDir();
    let mode: 'connected' | 'pairing' = 'connected';
    const daemon = await startMockBrowserMcpDaemon({
      mcpHome,
      token: 'tok-abc',
      onCommands: (commands) => {
        if (commands === 'browser list') {
          return { text: '✓ browser list\n* b1 "Chrome" — 5 tabs' };
        }
        if (mode === 'pairing') {
          return {
            text: "Click Allow in the Browser MCP extension's popup. The code is 123 456",
            isError: true,
          };
        }
        return { text: `✓ ran ${commands}` };
      },
    });
    writeFileSync(
      join(mcpHome, 'daemon.log'),
      `2027-01-02T00:00:00.000Z [${daemon.pid}] Extension 2.2.3 connected from Chrome 159 as b1 (protocol 1, pairing paired)\n`,
    );
    const ownBrowser = createOwnBrowserController({
      env: { BROWSER_MCP_HOME: mcpHome },
      allowNpxBootstrap: false,
    });
    await ownBrowser.refresh({ authoritative: false });

    const service = createMachineToolService({
      serverUrl: 'http://127.0.0.1:4000',
      profilesRoot: makeTempDir(),
      ownBrowser,
      resolveInstall: () => ({ install: null, unavailableReason: 'not installed' }),
      resolveDesktop: () => ({
        binary: null,
        platform: process.platform,
        unavailableReason: 'no desktop',
      }),
    });

    const listed = service.list().find((t) => t.name === OWN_BROWSER_TOOL);
    expect(listed?.ready).toBe(true);

    const okRes = await service.call(
      OWN_BROWSER_TOOL,
      { commands: 'goto https://example.com' },
      { scopeKey: 's1', signal: new AbortController().signal },
    );
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.text).toContain('✓ ran goto https://example.com');
    }

    mode = 'pairing';
    const setupRes = await service.call(
      OWN_BROWSER_TOOL,
      { commands: 'snapshot -i' },
      { scopeKey: 's1', signal: new AbortController().signal },
    );
    expect(setupRes.ok).toBe(true);
    if (setupRes.ok) {
      expect(setupRes.text).toContain('[own-browser-setup: pairing 123 456]');
    }
    expect(service.list().find((t) => t.name === OWN_BROWSER_TOOL)?.ready).toBe(false);
  });

  it('probes authoritatively once and caches when daemon.log has no extension entry for the running pid (log rotation)', async () => {
    const mcpHome = makeTempDir();
    const daemon = await startMockBrowserMcpDaemon({
      mcpHome,
      token: 'tok-rotated',
      onCommands: () => ({ text: '✓ browser list\n* b1 "Chrome" — 12 tabs' }),
    });
    // Empty daemon.log simulates rotation where the connect line is no longer in the tail.
    writeFileSync(join(mcpHome, 'daemon.log'), '');
    const controller = createOwnBrowserController({
      env: { BROWSER_MCP_HOME: mcpHome },
      allowNpxBootstrap: false,
    });

    const first = await controller.refresh({ authoritative: false });
    expect(first).toMatchObject({
      state: 'connected',
      layer: 'authoritative',
      daemonRunning: true,
      browserCount: 1,
      tabCount: 12,
      browserLabel: 'Chrome',
    });
    expect(daemon.sessionCount()).toBe(1);

    const second = await controller.refresh({ authoritative: false });
    expect(second.state).toBe('connected');
    expect(daemon.sessionCount()).toBe(1);
  });
});
