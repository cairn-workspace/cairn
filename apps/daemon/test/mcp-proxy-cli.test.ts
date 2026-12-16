import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { buildProgram } from '../src/cli.js';
import { connectOarMachineRunner } from '../src/machine-oar-runner.js';
import { createMachineToolService } from '../src/machine-tools/service.js';
import { statePaths } from '../src/state.js';

function sseLine(event: unknown): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

describe('mcp-proxy CLI & runner steady-state fingerprint polling', () => {
  it('registers mcp-proxy <slug> command on CLI program', () => {
    const program = buildProgram();
    const cmd = program.commands.find((c) => c.name() === 'mcp-proxy');
    expect(cmd).toBeDefined();
    expect(cmd?.registeredArguments.map((a) => a.name())).toEqual(['slug']);
  });

  it('forwards stdio JSON-RPC requests to POST /api/machine/mcp-proxy/:slug and handles JSON + SSE + Mcp-Session-Id', async () => {
    const { runStdioMcpProxyCli } = await import('../src/mcp-proxy-cli.js');
    const home = mkdtempSync(join(tmpdir(), 'cairn-mcp-proxy-'));
    const token = 'a'.repeat(64);
    writeFileSync(
      join(home, 'machine.json'),
      JSON.stringify({
        machineId: 'machine-1',
        token,
        teamId: 'team-1',
        serverUrl: 'http://127.0.0.1:8787',
      }),
      'utf8',
    );

    const requests: Array<{
      url: string;
      auth: string | null;
      sessionId: string | null;
      body: Record<string, unknown>;
    }> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      requests.push({
        url: String(input),
        auth: headers.get('authorization'),
        sessionId: headers.get('mcp-session-id'),
        body,
      });

      if (body.method === 'initialize') {
        return Response.json(
          {
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              serverInfo: { name: 'srv', version: '1' },
            },
          },
          { headers: { 'mcp-session-id': 'sess-abc-123' } },
        );
      }

      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }

      if (body.method === 'tools/list') {
        const sse = [
          ': keepalive',
          `data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'ping' }] } })}`,
          '',
          '',
        ].join('\n');
        return new Response(sse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }

      return Response.json({ error: 'upstream failed' }, { status: 502 });
    };

    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));

    const proxyPromise = runStdioMcpProxyCli({
      slug: 'linear-oauth',
      home,
      input,
      output,
      fetchImpl,
    });

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    await vi.waitFor(() => {
      expect(chunks.join('')).toContain('"id":1');
    });

    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
    await vi.waitFor(() => {
      expect(chunks.join('')).toContain('"id":2');
    });

    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: {} })}\n`);
    await vi.waitFor(() => {
      expect(chunks.join('')).toContain('"id":3');
    });

    input.end();
    await proxyPromise;

    expect(requests.map((r) => r.url)).toEqual([
      'http://127.0.0.1:8787/api/machine/mcp-proxy/linear-oauth',
      'http://127.0.0.1:8787/api/machine/mcp-proxy/linear-oauth',
      'http://127.0.0.1:8787/api/machine/mcp-proxy/linear-oauth',
      'http://127.0.0.1:8787/api/machine/mcp-proxy/linear-oauth',
    ]);
    expect(requests[0]?.auth).toBe(`Bearer ${token}`);
    expect(requests[1]?.sessionId).toBe('sess-abc-123');
    expect(requests[2]?.sessionId).toBe('sess-abc-123');

    const lines = chunks
      .join('')
      .trim()
      .split('\n')
      .map(
        (line) => JSON.parse(line) as { id?: number; result?: unknown; error?: { code: number } },
      );
    expect(lines.find((l) => l.id === 1)?.result).toBeDefined();
    expect(lines.find((l) => l.id === 2)?.result).toEqual({ tools: [{ name: 'ping' }] });
    expect(lines.find((l) => l.id === 3)?.error?.code).toBe(-32603);
  });

  it('triggers discoverLocalSkillsAndMcp + syncSkillsAndMcp on steady-state heartbeat when local skill/MCP fingerprint changes despite unchanged syncRevision', async () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-fp-home-'));
    const skillsSyncHomeDir = mkdtempSync(join(tmpdir(), 'cairn-fp-user-'));
    mkdirSync(join(home, 'workspaces'), { recursive: true });
    mkdirSync(join(skillsSyncHomeDir, '.claude', 'skills'), { recursive: true });
    writeFileSync(
      join(home, 'machine.json'),
      JSON.stringify({
        machineId: 'machine-1',
        token: 'c'.repeat(64),
        teamId: 'team-1',
        serverUrl: 'http://server',
      }),
      'utf8',
    );

    const syncPayloads: Array<{
      discoveredSkills?: Array<{ slug: string }>;
      discoveredMcpServers?: Array<{ name: string }>;
    }> = [];
    let presenceCount = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/machine/credential/bind') return Response.json({ ok: true });
      if (url.pathname === '/api/machine/credential/challenge') {
        return Response.json({ challenge: 'ch-1' });
      }
      if (url.pathname === '/api/machine/credential/token') {
        return Response.json({ token: 'cmt1.machine-1.1.sig', expiresInMs: 600_000 });
      }
      if (url.pathname === '/api/machine/presence') {
        presenceCount += 1;
        return Response.json({ ok: true, syncRevision: 'rev-1' });
      }
      if (url.pathname === '/api/machine/sync') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          discoveredSkills?: Array<{ slug: string }>;
          discoveredMcpServers?: Array<{ name: string }>;
        };
        syncPayloads.push(body);
        return Response.json({ syncRevision: 'rev-1', skills: [], mcpServers: [] });
      }
      if (url.pathname === '/api/machine/offline') {
        return Response.json({ applied: true });
      }
      if (url.pathname === '/api/machine/stream') {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(sseLine({ type: 'hello', connectionId: 'conn-fp' })));
            init?.signal?.addEventListener('abort', () => {
              try {
                controller.close();
              } catch {}
            });
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      throw new Error(`unexpected ${url.pathname}`);
    };

    const logger = {
      raw: () => {},
      prefixed: () => {},
      supervisor: () => {},
      machine: () => {},
      step: () => {},
      workspace: () => {},
      recover: () => {},
      wake: () => {},
      mcp: () => {},
      skills: () => {},
      gate: () => {},
      trust: () => {},
    };
    const paths = statePaths(home, join(home, 'workspaces'));

    const runner = await connectOarMachineRunner({
      config: {
        serverUrl: 'http://server',
        name: 'runner-fp',
        home,
        workspacesDir: paths.workspacesDir,
        foreground: true,
        skillsDir: join(skillsSyncHomeDir, '.agents', 'skills'),
        mcpConfigPath: join(home, 'mcp.json'),
        hookTimeoutMs: 1_000,
      },
      paths,
      logger,
      signal: new AbortController().signal,
      release: { version: null, autoUpdate: () => ({ ok: true }) as never },
      probeCapabilities: async () => ({}),
      machineTools: createMachineToolService({
        serverUrl: 'http://server',
        profilesRoot: join(home, 'browser-profiles'),
      }),
      fetchImpl,
      presenceIntervalMs: 30,
      skillsSyncHomeDir,
      worker: { sleep: async () => {}, initialBackoffMs: 1, maxBackoffMs: 1 },
    } as never);

    try {
      await vi.waitFor(
        () => {
          expect(syncPayloads.length).toBe(1);
          expect(presenceCount).toBeGreaterThanOrEqual(2);
        },
        { timeout: 4_000, interval: 15 },
      );

      const syncCountBeforeEdit = syncPayloads.length;
      expect(syncCountBeforeEdit).toBe(1);

      const newSkillDir = join(skillsSyncHomeDir, '.claude', 'skills', 'hot-added-skill');
      mkdirSync(newSkillDir, { recursive: true });
      writeFileSync(
        join(newSkillDir, 'SKILL.md'),
        '---\nname: Hot Added\ndescription: Added live\n---\nHello\n',
        'utf8',
      );

      await vi.waitFor(
        () => {
          expect(syncPayloads.length).toBeGreaterThan(syncCountBeforeEdit);
        },
        { timeout: 2_000, interval: 15 },
      );

      const latest = syncPayloads.at(-1);
      expect(latest?.discoveredSkills?.some((s) => s.slug === 'hot-added-skill')).toBe(true);
    } finally {
      await runner.dispose();
    }
  });
});
