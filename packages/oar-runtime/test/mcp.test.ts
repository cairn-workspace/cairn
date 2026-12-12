import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  buildCredentialFreeMcpServers,
  buildHostToolsBridgeMcpServer,
  type CredentialFreeMcpServerSpec,
  type HostToolDefinition,
  hostToolsFallbackSocketPath,
  startHostToolsBridge,
} from '../src/mcp.js';
import { runStdioMcpBridge, stripUndeclaredToolSummary } from '../src/mcp-bridge.js';

interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function shortTempDir(prefix: string): string {
  return mkdtempSync(join('/tmp', prefix));
}

function cleanupTempDir(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

function echoTool(seen: Array<Record<string, unknown>>): HostToolDefinition {
  return {
    name: 'probe_echo',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
    invoke: (arguments_) => {
      seen.push({ ...arguments_ });
      return `echo:${String(arguments_.text)}`;
    },
  };
}

function createStdioPeer() {
  const input = new PassThrough();
  const output = new PassThrough();
  const waiters = new Map<string, (message: JsonRpcMessage) => void>();
  const early = new Map<string, JsonRpcMessage>();
  let buffer = '';
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line === '') continue;
      const message = JSON.parse(line) as JsonRpcMessage;
      if (message.id === undefined || message.id === null) continue;
      const key = String(message.id);
      const waiter = waiters.get(key);
      if (waiter === undefined) early.set(key, message);
      else {
        waiters.delete(key);
        waiter(message);
      }
    }
  });
  return {
    input,
    output,
    send(message: JsonRpcMessage): void {
      input.write(`${JSON.stringify(message)}\n`);
    },
    async response(id: number | string): Promise<JsonRpcMessage> {
      const key = String(id);
      const ready = early.get(key);
      if (ready !== undefined) {
        early.delete(key);
        return ready;
      }
      return await new Promise<JsonRpcMessage>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no response for ${key}`)), 5_000);
        waiters.set(key, (message) => {
          clearTimeout(timer);
          resolve(message);
        });
      });
    },
    end(): void {
      input.end();
    },
  };
}

async function binRoundTrip(socketPath: string): Promise<JsonRpcMessage> {
  const binPath = fileURLToPath(new URL('../bin/cairn-oar-mcp-bridge.mjs', import.meta.url));
  const child = spawn(process.execPath, [binPath, 'mcp-bridge', '--socket', socketPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buffer = '';
  let stderr = '';
  const messages: JsonRpcMessage[] = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line !== '') messages.push(JSON.parse(line) as JsonRpcMessage);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 'bin-list', method: 'tools/list' })}\n`,
  );
  const response = await new Promise<JsonRpcMessage>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`bridge bin response timeout: ${stderr}`)),
      5_000,
    );
    const poll = (): void => {
      const found = messages.find((message) => message.id === 'bin-list');
      if (found !== undefined) {
        clearTimeout(timer);
        resolve(found);
      } else {
        setTimeout(poll, 5);
      }
    };
    poll();
  });
  child.stdin.end();
  await new Promise<void>((resolve, reject) => {
    child.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`bridge bin exited ${code}: ${stderr}`));
    });
  });
  return response;
}

async function leaveStaleSocket(socketPath: string): Promise<void> {
  const script = `require('node:net').createServer().listen(${JSON.stringify(socketPath)},()=>console.log('ready'));setInterval(()=>{},1000)`;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((resolve, reject) => {
    child.stdout.once('data', () => resolve());
    child.once('error', reject);
    child.once('exit', () => reject(new Error('stale socket child exited before readiness')));
  });
  child.kill('SIGKILL');
  await new Promise<void>((resolve) => child.once('exit', () => resolve()));
}

describe('credential-free MCP config', () => {
  test('builds stdio entries without env, headers, type, url, or credential-shaped argv', () => {
    const servers = buildCredentialFreeMcpServers([
      {
        name: 'safe',
        command: '/opt/cairn/cairn-oar-mcp-bridge',
        args: ['--socket', '/tmp/s.sock'],
      },
    ]);
    expect(servers).toEqual([
      {
        name: 'safe',
        command: '/opt/cairn/cairn-oar-mcp-bridge',
        args: ['--socket', '/tmp/s.sock'],
      },
    ]);
    const serialized = JSON.stringify(servers);
    for (const leaked of [/Bearer\s/i, /sk-[A-Za-z0-9]/i, /\bsecret\b/i, /\bapi[_-]?key\b/i]) {
      expect(serialized).not.toMatch(leaked);
    }
  });

  test('rejects config keys and argv values that could carry credentials', () => {
    for (const key of ['env', 'headers', 'type', 'url'] as const) {
      const spec = {
        name: 'unsafe',
        command: '/opt/cairn/cairn-oar-mcp-bridge',
        [key]: key === 'env' ? { CAIRN_TOKEN: 'x' } : 'x',
      } as CredentialFreeMcpServerSpec;
      expect(() => buildCredentialFreeMcpServers([spec])).toThrow(new RegExp(key));
    }
    expect(() =>
      buildCredentialFreeMcpServers([
        { name: 'unsafe', command: '/opt/cairn/runner', args: ['--token', 'sk-testsecretvalue'] },
      ]),
    ).toThrow(/credential/i);
    expect(() =>
      buildHostToolsBridgeMcpServer({
        runnerCommand: '/opt/cairn/runner',
        runnerArgs: ['mcp-bridge', '--password=hunter2'],
        socketPath: '/tmp/hosttools.sock',
      }),
    ).toThrow(/credential/i);
  });
});

describe('host-tools socket hardening', () => {
  test('creates short configured sockets in a 0700 directory and chmods the socket 0600', async () => {
    const directory = shortTempDir('oar-runtime-short-');
    const bridge = await startHostToolsBridge({
      directory,
      sessionId: 'short-session',
      tools: [],
    });
    try {
      expect(dirname(bridge.socketPath)).toBe(directory);
      expect(Buffer.byteLength(bridge.socketPath)).toBeLessThanOrEqual(100);
      expect(statSync(bridge.socketPath).isSocket()).toBe(true);
      expect(statSync(bridge.socketPath).mode & 0o777).toBe(0o600);
      expect(statSync(directory).mode & 0o777).toBe(0o700);
    } finally {
      await bridge.close();
      cleanupTempDir(directory);
    }
  });

  test('falls back to /tmp/cairn-mcp-<hash>.sock over 100 bytes, chmods 0600, and replaces a stale socket', async () => {
    const root = tempDir('oar-runtime-deep-');
    const directory = join(root, 'a'.repeat(36), 'b'.repeat(36), 'c'.repeat(36));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    expect(Buffer.byteLength(join(directory, 's-aaaaaaaaaaaa.sock'))).toBeGreaterThan(100);
    const sessionId = 'deep-session';
    const expectedPath = hostToolsFallbackSocketPath(directory, sessionId);
    expect(expectedPath).toMatch(/^\/tmp\/cairn-mcp-[0-9a-f]{16}\.sock$/);
    await leaveStaleSocket(expectedPath);

    const bridge = await startHostToolsBridge({ directory, sessionId, tools: [] });
    try {
      expect(bridge.socketPath).toBe(expectedPath);
      expect(Buffer.byteLength(bridge.socketPath)).toBeLessThanOrEqual(100);
      expect(statSync(bridge.socketPath).isSocket()).toBe(true);
      expect(statSync(bridge.socketPath).mode & 0o777).toBe(0o600);
    } finally {
      await bridge.close();
      cleanupTempDir(root);
    }
  });

  test('uses Buffer.byteLength for multibyte UTF-8 paths near the 108B sun_path boundary', async () => {
    const root = shortTempDir('oar-runtime-utf8-');
    // One CJK character adds two UTF-8 bytes without adding to string length; size the ASCII
    // padding from this run's base directory so the configured path stays at 99 chars but 101 bytes.
    const socketFileName = 's-aaaaaaaaaaaa.sock';
    const asciiPaddingLength = 99 - root.length - socketFileName.length - 3;
    expect(asciiPaddingLength).toBeGreaterThan(0);
    const directory = join(root, `中${'a'.repeat(asciiPaddingLength)}`);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const sampleConfigured = join(directory, socketFileName);
    expect(sampleConfigured.length).toBe(99);
    expect(Buffer.byteLength(sampleConfigured)).toBe(101);

    const bridge = await startHostToolsBridge({ directory, sessionId: 'utf8-session', tools: [] });
    try {
      expect(bridge.socketPath).toBe(hostToolsFallbackSocketPath(directory, 'utf8-session'));
      expect(Buffer.byteLength(bridge.socketPath)).toBeLessThanOrEqual(107);
      expect(statSync(bridge.socketPath).isSocket()).toBe(true);
    } finally {
      await bridge.close();
      cleanupTempDir(root);
    }
  });

  test('cleans up s-*.sock when aborted before or during open', async () => {
    const directory = tempDir('oar-runtime-abort-');
    const preAborted = new AbortController();
    preAborted.abort(new Error('pre-aborted'));
    await expect(
      startHostToolsBridge({
        directory,
        sessionId: 'abort-pre',
        tools: [],
        signal: preAborted.signal,
      }),
    ).rejects.toThrow(/pre-aborted/);
    expect(existsSync(directory)).toBe(true);
    expect(readdirSync(directory).filter((entry) => entry.startsWith('s-'))).toEqual([]);

    const midAborted = new AbortController();
    const pending = startHostToolsBridge({
      directory,
      sessionId: 'abort-mid',
      tools: [],
      signal: midAborted.signal,
    });
    midAborted.abort(new Error('mid-open-abort'));
    await expect(pending).rejects.toThrow(/mid-open-abort/);
    expect(readdirSync(directory).filter((entry) => entry.startsWith('s-'))).toEqual([]);
    cleanupTempDir(directory);
  });
});

describe('stdio MCP bridge toolSummary sanitization', () => {
  test('strips AGY toolSummary unless the tool schema declares it', () => {
    expect(
      stripUndeclaredToolSummary({ text: 'x', toolSummary: 'noise' }, new Set(['text'])),
    ).toEqual({ text: 'x' });
    expect(
      stripUndeclaredToolSummary(
        { text: 'x', toolSummary: 'kept' },
        new Set(['text', 'toolSummary']),
      ),
    ).toEqual({ text: 'x', toolSummary: 'kept' });
    expect(stripUndeclaredToolSummary({ text: 'x' }, new Set(['text']))).toEqual({ text: 'x' });
  });

  test('forwards a sanitized tools/call end to end', async () => {
    const directory = tempDir('oar-runtime-bridge-');
    const seen: Array<Record<string, unknown>> = [];
    const bridge = await startHostToolsBridge({
      directory,
      sessionId: 'bridge-session',
      tools: [echoTool(seen)],
    });
    const peer = createStdioPeer();
    const running = runStdioMcpBridge({
      socketPath: bridge.socketPath,
      input: peer.input,
      output: peer.output,
    });
    try {
      peer.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      expect((await peer.response(1)).error).toBeUndefined();
      peer.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'probe_echo',
          arguments: { text: 'agy', toolSummary: 'injected by AGY' },
        },
      });
      const response = await peer.response(2);
      expect(response.error).toBeUndefined();
      expect(seen).toEqual([{ text: 'agy' }]);
    } finally {
      peer.end();
      await running;
      await bridge.close();
      cleanupTempDir(directory);
    }
  });

  test('passes __mcpContent blocks through tools/call without flattening them to text', async () => {
    const directory = tempDir('oar-runtime-content-');
    const bridge = await startHostToolsBridge({
      directory,
      sessionId: 'content-session',
      tools: [
        {
          name: 'probe_image',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          invoke: () => ({
            __mcpContent: [
              { type: 'text', text: '{"filename":"pixel.png"}' },
              { type: 'image', data: 'iVBORw0=', mimeType: 'image/png' },
            ],
          }),
        },
      ],
    });
    const peer = createStdioPeer();
    const running = runStdioMcpBridge({
      socketPath: bridge.socketPath,
      input: peer.input,
      output: peer.output,
    });
    try {
      peer.send({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'probe_image', arguments: {} },
      });
      const response = (await peer.response(9)) as unknown as {
        result?: { content?: Array<Record<string, unknown>> };
      };
      expect(response.result?.content).toEqual([
        { type: 'text', text: '{"filename":"pixel.png"}' },
        { type: 'image', data: 'iVBORw0=', mimeType: 'image/png' },
      ]);
    } finally {
      peer.end();
      await running;
      await bridge.close();
      cleanupTempDir(directory);
    }
  });

  test('the standalone cairn-oar-mcp-bridge bin accepts the legacy mcp-bridge argv shape', async () => {
    const directory = tempDir('oar-runtime-bin-');
    const bridge = await startHostToolsBridge({
      directory,
      sessionId: 'bin-session',
      tools: [echoTool([])],
    });
    try {
      const response = await binRoundTrip(bridge.socketPath);
      expect(response.error).toBeUndefined();
      const tools = (response.result as { tools: Array<{ name: string }> }).tools;
      expect(tools.map((t) => t.name)).toEqual(['probe_echo', 'query_result']);
    } finally {
      await bridge.close();
      cleanupTempDir(directory);
    }
  });

  test('binds session ACL (readOnlyHint and get_secret allowedSecretNames) to s-<nonce>.sock', async () => {
    const directory = tempDir('oar-runtime-acl-');
    const secretReads: string[] = [];
    const bridge = await startHostToolsBridge({
      directory,
      sessionId: 'acl-session',
      acl: {
        readOnly: true,
        allowedSecretNames: new Set(['GITHUB_TOKEN']),
      },
      tools: [
        {
          name: 'get_secret',
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: 'object',
            properties: { name: { type: 'string' } },
            required: ['name'],
            additionalProperties: false,
          },
          invoke: (args) => {
            secretReads.push(String(args.name));
            return `val:${String(args.name)}`;
          },
        },
        {
          name: 'write_file',
          annotations: { destructiveHint: true },
          inputSchema: { type: 'object', properties: {} },
          invoke: () => 'wrote',
        },
      ],
    });
    const peer = createStdioPeer();
    const running = runStdioMcpBridge({
      socketPath: bridge.socketPath,
      input: peer.input,
      output: peer.output,
    });
    try {
      expect(bridge.socketPath).toMatch(/\/s-[0-9a-f]{12}\.sock$/);
      peer.send({ jsonrpc: '2.0', id: 'list', method: 'tools/list' });
      const listed = await peer.response('list');
      const tools = (
        listed.result as {
          tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;
        }
      ).tools;
      expect(tools.map((t) => t.name)).toEqual(['get_secret', 'query_result']);
      expect(tools.find((t) => t.name === 'get_secret')?.annotations).toMatchObject({
        readOnlyHint: true,
      });

      peer.send({
        jsonrpc: '2.0',
        id: 'call-write',
        method: 'tools/call',
        params: { name: 'write_file', arguments: {} },
      });
      expect((await peer.response('call-write')).error).toBeDefined();

      peer.send({
        jsonrpc: '2.0',
        id: 'call-forbidden-secret',
        method: 'tools/call',
        params: { name: 'get_secret', arguments: { name: 'OPENAI_API_KEY' } },
      });
      expect((await peer.response('call-forbidden-secret')).error).toBeDefined();

      peer.send({
        jsonrpc: '2.0',
        id: 'call-allowed-secret',
        method: 'tools/call',
        params: { name: 'get_secret', arguments: { name: 'GITHUB_TOKEN' } },
      });
      const allowed = await peer.response('call-allowed-secret');
      expect(allowed.error).toBeUndefined();
      expect(secretReads).toEqual(['GITHUB_TOKEN']);
    } finally {
      peer.end();
      await running;
      await bridge.close();
      cleanupTempDir(directory);
    }
  });

  test('defaults server name to cairn and serves built-in genui MCP resources & instructions', async () => {
    const directory = shortTempDir('oar-runtime-res-');
    const bridge = await startHostToolsBridge({
      directory,
      sessionId: 'resources-session',
      tools: [echoTool([])],
    });
    const peer = createStdioPeer();
    const running = runStdioMcpBridge({
      socketPath: bridge.socketPath,
      input: peer.input,
      output: peer.output,
    });
    try {
      expect(bridge.serverName).toBe('cairn');
      peer.send({
        jsonrpc: '2.0',
        id: 'init',
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'pi', version: '1.8.0' },
        },
      });
      const init = await peer.response('init');
      expect(init.result).toMatchObject({
        serverInfo: { name: 'cairn' },
        capabilities: { tools: {}, resources: {} },
        instructions: expect.stringContaining('skill://genui/SKILL.md'),
      });

      peer.send({ jsonrpc: '2.0', id: 'list-res', method: 'resources/list' });
      const listed = (await peer.response('list-res')).result as {
        resources: Array<{ uri: string; mimeType?: string }>;
      };
      expect(listed.resources.map((r) => r.uri)).toEqual([
        'skill://genui/SKILL.md',
        'skill://genui/references/controls.md',
        'skill://genui/references/expressions.md',
        'skill://genui/references/layout-text.md',
        'skill://genui/references/svg.md',
        'skill://skill-creator/SKILL.md',
      ]);

      peer.send({
        jsonrpc: '2.0',
        id: 'read-skill',
        method: 'resources/read',
        params: { uri: 'skill://genui/SKILL.md' },
      });
      const skillDoc = (await peer.response('read-skill')).result as {
        contents: Array<{ uri: string; mimeType?: string; text: string }>;
      };
      expect(skillDoc.contents[0]?.uri).toBe('skill://genui/SKILL.md');
      expect(skillDoc.contents[0]?.mimeType).toBe('text/markdown');
      expect(skillDoc.contents[0]?.text).toContain('cairn.sendPrompt');

      peer.send({
        jsonrpc: '2.0',
        id: 'read-svg',
        method: 'resources/read',
        params: { uri: 'skill://genui/references/svg.md' },
      });
      const svgDoc = (await peer.response('read-svg')).result as {
        contents: Array<{ uri: string; text: string }>;
      };
      expect(svgDoc.contents[0]?.text).toContain('<Mock');

      peer.send({
        jsonrpc: '2.0',
        id: 'read-missing',
        method: 'resources/read',
        params: { uri: 'skill://genui/references/nonexistent.md' },
      });
      expect((await peer.response('read-missing')).error).toBeDefined();
    } finally {
      peer.end();
      await running;
      await bridge.close();
      cleanupTempDir(directory);
    }
  });
});

describe('mcp sdk v2 migration', () => {
  test('workspace packages use @modelcontextprotocol client/server v2 (no v1 monolith)', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
    const targets = ['apps/server/package.json', 'packages/oar-runtime/package.json'];
    for (const rel of targets) {
      const pkg = JSON.parse(readFileSync(join(root, rel), 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const deps = { ...pkg.dependencies, ...pkg.devDependencies };
      expect(deps['@modelcontextprotocol/sdk']).toBeUndefined();
      expect(deps['@modelcontextprotocol/client']).toBe('2.5.0');
      expect(deps['@modelcontextprotocol/server']).toBe('2.5.0');
    }
  });
});

describe('zero type escapes and query_result runtime argument validation', () => {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

  const createJsonRpcLineReader = (output: NodeJS.ReadableStream) => {
    let buffer = '';
    const queued: Record<string, unknown>[] = [];
    const waiters: Array<(message: Record<string, unknown>) => void> = [];

    output.on('data', (chunk: Buffer | string) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (line !== '') {
          const parsed: unknown = JSON.parse(line);
          if (isRecord(parsed)) {
            const waiter = waiters.shift();
            if (waiter) {
              waiter(parsed);
            } else {
              queued.push(parsed);
            }
          }
        }
        newlineIndex = buffer.indexOf('\n');
      }
    });

    return {
      nextMessage: (): Promise<Record<string, unknown>> => {
        const immediate = queued.shift();
        if (immediate) {
          return Promise.resolve(immediate);
        }
        return new Promise<Record<string, unknown>>((resolve) => {
          waiters.push(resolve);
        });
      },
    };
  };

  test('packages/oar-runtime/src contains zero as-any and zero as-unknown-as type escapes', async () => {
    const { readdir, readFile } = await import('node:fs/promises');
    const srcRoot = fileURLToPath(new URL('../src', import.meta.url));
    const collectTsFiles = async (dir: string): Promise<string[]> => {
      const entries = await readdir(dir, { withFileTypes: true });
      const files: string[] = [];
      for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...(await collectTsFiles(fullPath)));
        } else if (entry.isFile() && entry.name.endsWith('.ts')) {
          files.push(fullPath);
        }
      }
      return files.sort();
    };

    const tsFiles = await collectTsFiles(srcRoot);
    expect(tsFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const filePath of tsFiles) {
      const content = await readFile(filePath, 'utf8');
      const relPath = filePath.slice(srcRoot.length + 1);
      if (/\bas\s+any\b/.test(content)) {
        violations.push(`${relPath}: as any`);
      }
      if (/\bas\s+unknown\s+as\b/.test(content)) {
        violations.push(`${relPath}: as unknown as`);
      }
    }

    expect(violations).toEqual([]);
  });

  test('query_result rejects invalid parameter types with InvalidParams (-32602) instead of NaN slicing or InternalError', async () => {
    const { PassThrough } = await import('node:stream');
    const directory = shortTempDir('oar-runtime-qr-');
    const largeMultilineText = Array.from(
      { length: 400 },
      (_, index) => `line-${index + 1}: ${'x'.repeat(32)}`,
    ).join('\n');

    const hostBridge = await startHostToolsBridge({
      directory,
      sessionId: 'query-result-validation',
      tools: [
        {
          name: 'dump_large_lines',
          description: 'Return >10KB multiline output to trigger resultGate truncation',
          inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
          },
          invoke: () => largeMultilineText,
        },
      ],
    });

    const input = new PassThrough();
    const output = new PassThrough();
    const reader = createJsonRpcLineReader(output);
    const bridgeTask = runStdioMcpBridge({
      socketPath: hostBridge.socketPath,
      input,
      output,
    });
    await new Promise((resolve) => setImmediate(resolve));

    const sendRpc = (id: number, method: string, params: Record<string, unknown>) => {
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    };

    try {
      sendRpc(1, 'tools/call', { name: 'dump_large_lines', arguments: {} });
      const initialResp = await reader.nextMessage();
      expect(initialResp.id).toBe(1);
      expect(initialResp.error).toBeUndefined();
      expect(isRecord(initialResp.result)).toBe(true);

      const contentBlocks = isRecord(initialResp.result) ? initialResp.result.content : undefined;
      expect(Array.isArray(contentBlocks)).toBe(true);
      const firstBlock = Array.isArray(contentBlocks) ? contentBlocks[0] : undefined;
      const gatedText =
        isRecord(firstBlock) && typeof firstBlock.text === 'string' ? firstBlock.text : '';
      const match = /resultId["'`:\s=]+([A-Za-z0-9_.-]+)/.exec(gatedText);
      expect(match).not.toBeNull();
      const resultId = match?.[1] ?? '';

      const invalidPayloads: ReadonlyArray<Record<string, unknown>> = [
        { resultId, startLine: 'not-a-number' },
        { resultId, jmespath: 123 },
        { resultId, caseSensitive: 'yes' },
      ];

      for (const [offset, invalidArgs] of invalidPayloads.entries()) {
        const reqId = 10 + offset;
        sendRpc(reqId, 'tools/call', {
          name: 'query_result',
          arguments: invalidArgs,
        });
        const errResp = await reader.nextMessage();
        expect(errResp.id).toBe(reqId);
        expect(errResp.result).toBeUndefined();
        expect(isRecord(errResp.error)).toBe(true);
        if (isRecord(errResp.error)) {
          expect(errResp.error.code).toBe(-32602);
        }
      }

      sendRpc(20, 'tools/call', {
        name: 'query_result',
        arguments: { resultId, startLine: 10, endLine: 12 },
      });
      const validResp = await reader.nextMessage();
      expect(validResp.id).toBe(20);
      expect(validResp.error).toBeUndefined();
      const validContent = isRecord(validResp.result) ? validResp.result.content : undefined;
      const validFirst = Array.isArray(validContent) ? validContent[0] : undefined;
      const slicedText =
        isRecord(validFirst) && typeof validFirst.text === 'string' ? validFirst.text : '';
      expect(slicedText).toContain('line-10:');
      expect(slicedText).toContain('line-11:');
      expect(slicedText).toContain('line-12:');
      expect(slicedText).not.toContain('line-9:');
      expect(slicedText).not.toContain('line-13:');
    } finally {
      input.end();
      await bridgeTask;
      await hostBridge.close();
      cleanupTempDir(directory);
    }
  });

  test('runStdioMcpBridge emits a JSON-RPC 2.0 ParseError (-32700) with id: null on invalid JSON-RPC frames', async () => {
    const { PassThrough } = await import('node:stream');
    const directory = shortTempDir('oar-runtime-parse-');
    const hostBridge = await startHostToolsBridge({
      directory,
      sessionId: 'parse-error-session',
      tools: [],
    });
    const input = new PassThrough();
    const output = new PassThrough();
    const reader = createJsonRpcLineReader(output);
    const bridgeTask = runStdioMcpBridge({
      socketPath: hostBridge.socketPath,
      input,
      output,
    });
    await new Promise((resolve) => setImmediate(resolve));

    try {
      input.write('{"jsonrpc":"1.0"}\n');
      const parseErrResp = await reader.nextMessage();
      expect(parseErrResp.jsonrpc).toBe('2.0');
      expect(parseErrResp.id).toBeNull();
      expect(isRecord(parseErrResp.error)).toBe(true);
      if (isRecord(parseErrResp.error)) {
        expect(parseErrResp.error.code).toBe(-32700);
      }

      input.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`,
      );
      const listResp = await reader.nextMessage();
      expect(listResp.jsonrpc).toBe('2.0');
      expect(listResp.id).toBe(2);
      expect(listResp.error).toBeUndefined();
      expect(isRecord(listResp.result)).toBe(true);
      if (isRecord(listResp.result)) {
        expect(Array.isArray(listResp.result.tools)).toBe(true);
      }
    } finally {
      input.end();
      await bridgeTask;
      await hostBridge.close();
      cleanupTempDir(directory);
    }
  });
});
