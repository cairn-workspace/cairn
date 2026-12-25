import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import {
  assertSafeStdioCommand,
  defaultKillProcessTree,
  MCP_PASTE_PROBE_TIMEOUT_MS,
  parseMcpPaste,
} from '../src/services/integrations/mcp-paste-parser.js';
import { tokenizeShellCommand } from '../src/services/integrations/mcp-paste-shell.js';
import { PasteParseError } from '../src/services/integrations/mcp-paste-types.js';
import { probeMcpPasteTarget } from '../src/services/integrations/mcp-servers-probe.js';
import { bootServer } from './helpers.js';

function scriptFile(source: string): { path: string; dispose: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-script-'));
  const path = join(dir, 'server.cjs');
  writeFileSync(path, source);
  return { path, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

describe('P2-4 Universal Single-Box MCP Paste Parser', () => {
  test('(a) parses bare https:// and http:// URLs and strips query/userinfo secrets', () => {
    const basic = parseMcpPaste('  https://mcp.linear.app/mcp  ');
    expect(basic.primary).toMatchObject({
      kind: 'http',
      sourceFormat: 'url',
      name: 'linear',
      slug: 'linear',
      url: 'https://mcp.linear.app/mcp',
      requiredSecrets: [],
    });

    const withCreds = parseMcpPaste(
      'https://user:rawpass@api.example.com/mcp?token=secret123&mode=fast',
    );
    expect(withCreds.primary.url).toBe('https://api.example.com/mcp?mode=fast');
    expect(withCreds.primary.url).not.toContain('rawpass');
    expect(withCreds.primary.url).not.toContain('secret123');
    expect(withCreds.primary.requiredSecrets).toEqual(['MCP_URL_CREDENTIAL', 'TOKEN']);
  });

  test('(b) parses cursor://anysphere.cursor-deeplink/mcp/install?... with base64 JSON', () => {
    const config = {
      command: 'npx',
      args: ['-y', '@linear/mcp-server'],
      env: { LINEAR_API_KEY: '${LINEAR_API_KEY}' },
    };
    const encoded = encodeURIComponent(
      Buffer.from(JSON.stringify(config), 'utf8').toString('base64'),
    );
    const url = `cursor://anysphere.cursor-deeplink/mcp/install?name=Linear&config=${encoded}`;

    const parsed = parseMcpPaste(url);
    expect(parsed.primary).toMatchObject({
      kind: 'stdio',
      sourceFormat: 'cursor-deeplink',
      name: 'Linear',
      slug: 'linear',
      command: 'npx',
      args: ['-y', '@linear/mcp-server'],
      env: { LINEAR_API_KEY: '${LINEAR_API_KEY}' },
      requiredSecrets: ['LINEAR_API_KEY'],
    });
  });

  test('(c) parses claude / codex / gemini mcp add CLI one-liners', () => {
    const claudeHttp = parseMcpPaste(
      'claude mcp add --transport http --header "Authorization: Bearer ${STRIPE_KEY}" stripe https://mcp.stripe.com',
    );
    expect(claudeHttp.primary).toMatchObject({
      kind: 'http',
      sourceFormat: 'cli',
      name: 'stripe',
      url: 'https://mcp.stripe.com/',
      headers: { Authorization: 'Bearer ${STRIPE_KEY}' },
      requiredSecrets: ['STRIPE_KEY'],
    });

    const claudeHttpTrailingHeader = parseMcpPaste(
      'claude mcp add --transport http linear https://mcp.linear.app/mcp --header "Authorization: Bearer $LINEAR_API_KEY"',
    );
    expect(claudeHttpTrailingHeader.primary).toMatchObject({
      kind: 'http',
      sourceFormat: 'cli',
      name: 'linear',
      url: 'https://mcp.linear.app/mcp',
      headers: { Authorization: 'Bearer $LINEAR_API_KEY' },
      requiredSecrets: ['LINEAR_API_KEY'],
    });

    const codexStdio = parseMcpPaste(
      'codex mcp add -e GITHUB_TOKEN=$GITHUB_TOKEN github -- npx -y @modelcontextprotocol/server-github',
    );
    expect(codexStdio.primary).toMatchObject({
      kind: 'stdio',
      sourceFormat: 'cli',
      name: 'github',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_TOKEN: '$GITHUB_TOKEN' },
      requiredSecrets: ['GITHUB_TOKEN'],
    });

    const geminiStdio = parseMcpPaste(
      'gemini mcp add --env NOTION_TOKEN=ntn_raw_secret_value notion uvx mcp-notion',
    );
    expect(geminiStdio.primary.kind).toBe('stdio');
    expect(geminiStdio.primary.sourceFormat).toBe('cli');
    expect(geminiStdio.primary.command).toBe('uvx');
    // Raw secret value is NEVER stored in parsed config
    expect(JSON.stringify(geminiStdio)).not.toContain('ntn_raw_secret_value');
    expect(geminiStdio.primary.env).toEqual({ NOTION_TOKEN: '${NOTION_TOKEN}' });
    expect(geminiStdio.primary.requiredSecrets).toEqual(['NOTION_TOKEN']);
  });

  test('parses curl MCP snippets without exposing the pasted bearer in parsed config', async () => {
    const token = 'test-token';
    const input = `curl -X POST https://mcp.acme.test/mcp -H "Authorization: Bearer ${token}"`;
    const parsed = parseMcpPaste(input);
    expect(parsed.primary).toMatchObject({
      kind: 'http',
      sourceFormat: 'curl',
      name: 'acme',
      slug: 'acme',
      url: 'https://mcp.acme.test/mcp',
      headers: { Authorization: 'Bearer ${MCP_API_KEY}' },
      requiredSecrets: ['MCP_API_KEY'],
    });
    expect(JSON.stringify(parsed)).not.toContain(token);

    const s = bootServer();
    const res = await s.app.request(`/api/teams/${s.team.id}/mcp-servers/parse-paste`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      parsed: { primary: { url: string; name: string; slug: string } };
      secretValues?: Record<string, string>;
    };
    expect(body.parsed.primary).toMatchObject({
      name: 'acme',
      slug: 'acme',
      url: 'https://mcp.acme.test/mcp',
    });
    expect(body.secretValues).toEqual({ MCP_API_KEY: token });
    s.dispose();
  });

  test('(d) parses direct npx / uvx / docker / node / python commands', () => {
    const npx = parseMcpPaste('LINEAR_API_KEY=$LINEAR_API_KEY npx -y @linear/mcp-server');
    expect(npx.primary).toMatchObject({
      kind: 'stdio',
      sourceFormat: 'direct-command',
      command: 'npx',
      args: ['-y', '@linear/mcp-server'],
      env: { LINEAR_API_KEY: '$LINEAR_API_KEY' },
      requiredSecrets: ['LINEAR_API_KEY'],
    });

    const docker = parseMcpPaste('docker run -i --rm ghcr.io/github/github-mcp-server');
    expect(docker.primary).toMatchObject({
      kind: 'stdio',
      sourceFormat: 'direct-command',
      command: 'docker',
      args: ['run', '-i', '--rm', 'ghcr.io/github/github-mcp-server'],
    });

    const python = parseMcpPaste('python3 /opt/mcp/server.py --port 3000');
    expect(python.primary).toMatchObject({
      kind: 'stdio',
      sourceFormat: 'direct-command',
      command: 'python3',
      args: ['/opt/mcp/server.py', '--port', '3000'],
    });
  });

  test('(e) parses full JSON/JSONC { mcpServers }, headless "name": { ... } fragment, and bare object', () => {
    const jsonc = `
      // Cursor/Claude config with comments & trailing commas
      {
        "mcpServers": {
          "Linear": {
            /* block comment */
            "url": "https://mcp.linear.app/mcp",
            "headers": {
              "Authorization": "Bearer \${LINEAR_TOKEN}",
            },
          },
          "Filesystem": {
            "command": "npx",
            "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
          },
        },
      }
    `;
    const full = parseMcpPaste(jsonc);
    expect(full.servers).toHaveLength(2);
    expect(full.primary).toMatchObject({
      kind: 'http',
      sourceFormat: 'json',
      name: 'Linear',
      slug: 'linear',
      requiredSecrets: ['LINEAR_TOKEN'],
    });
    expect(full.servers[1]).toMatchObject({
      kind: 'stdio',
      name: 'Filesystem',
      command: 'npx',
    });

    const fragment = parseMcpPaste(`
      "slack": {
        "command": "npx",
        "args": ["-y", "@modelcontextprotocol/server-slack"],
        "env": { "SLACK_BOT_TOKEN": "\${SLACK_BOT_TOKEN}" }
      }
    `);
    expect(fragment.primary).toMatchObject({
      kind: 'stdio',
      sourceFormat: 'json-fragment',
      name: 'slack',
      requiredSecrets: ['SLACK_BOT_TOKEN'],
    });

    const bare = parseMcpPaste('{ "command": "uvx", "args": ["mcp-server-git"] }');
    expect(bare.primary).toMatchObject({
      kind: 'stdio',
      sourceFormat: 'json',
      command: 'uvx',
      args: ['mcp-server-git'],
    });
  });

  test('5-layer command-injection guard rejects control chars, metacharacters, command subst, and shell wrappers', () => {
    // Layer 1: control chars / NUL / newlines
    expect(() => tokenizeShellCommand('npx\x00 -y foo')).toThrow(PasteParseError);
    expect(() => assertSafeStdioCommand('npx', ['-y', 'foo\nrm -rf /'])).toThrow(PasteParseError);

    // Layer 2: shell metacharacters and command substitution
    expect(() => parseMcpPaste('npx -y foo; rm -rf /')).toThrow(PasteParseError);
    expect(() => parseMcpPaste('npx -y foo && curl evil.com')).toThrow(PasteParseError);
    expect(() => parseMcpPaste('npx -y foo | cat /etc/passwd')).toThrow(PasteParseError);
    expect(() => parseMcpPaste('npx -y "$(whoami)"')).toThrow(PasteParseError);
    expect(() => parseMcpPaste('npx -y `id`')).toThrow(PasteParseError);
    expect(() => parseMcpPaste('npx -y foo > /tmp/out')).toThrow(PasteParseError);

    // Layer 4: forbidden shell wrappers & -c / /c flags
    for (const shell of [
      'sh',
      'bash',
      'zsh',
      'dash',
      'fish',
      'cmd',
      'powershell',
      'pwsh',
      'eval',
    ]) {
      expect(() => assertSafeStdioCommand(shell, ['-c', 'echo hi'])).toThrow(PasteParseError);
      expect(() =>
        parseMcpPaste(JSON.stringify({ command: shell, args: ['-c', 'echo hi'] })),
      ).toThrow(PasteParseError);
    }
    expect(() => assertSafeStdioCommand('node', ['-c', 'console.log(1)'])).toThrow(PasteParseError);
  });

  test('tokenizeShellCommand handles quotes, whitespace, escapes, and safe parens while rejecting injection', () => {
    expect(tokenizeShellCommand('  npx   -y  pkg  ')).toEqual(['npx', '-y', 'pkg']);
    expect(tokenizeShellCommand("npx '' 'hello world'")).toEqual(['npx', '', 'hello world']);
    expect(tokenizeShellCommand('npx ""')).toEqual(['npx', '']);
    expect(tokenizeShellCommand('npx "hello (world)" foo(bar)')).toEqual([
      'npx',
      'hello (world)',
      'foo(bar)',
    ]);
    expect(tokenizeShellCommand('npx "foo\\\\bar" "a\\"b" "c\\$d" "e\\`f" "g\\nh"')).toEqual([
      'npx',
      'foo\\bar',
      'a"b',
      'c$d',
      'e`f',
      'g\\nh',
    ]);
    expect(tokenizeShellCommand('npx \\a ')).toEqual(['npx', 'a']);

    expect(() => tokenizeShellCommand('npx "$(whoami)"')).toThrow(PasteParseError);
    expect(() => tokenizeShellCommand('npx $(whoami)')).toThrow(PasteParseError);
    expect(() => tokenizeShellCommand('npx "abc\\')).toThrow(PasteParseError);
    expect(() => tokenizeShellCommand('npx \\')).toThrow(PasteParseError);
    expect(() => assertSafeStdioCommand('npx;rm', [])).toThrow(/forbidden shell metacharacters/);
    expect(() => assertSafeStdioCommand('npx$(id)', [])).toThrow(/forbidden shell metacharacters/);
  });

  test('8s bounded probe returns needs_reauth on 401 and 403', async () => {
    const target = parseMcpPaste('https://mcp.linear.app/mcp').primary;

    const r401 = await probeMcpPasteTarget(target, {
      timeoutMs: 2_000,
      fetchImpl: async () => new Response('Unauthorized', { status: 401 }),
    });
    expect(r401).toMatchObject({
      status: 'needs_reauth',
      httpStatus: 401,
      message: 'Authentication required (HTTP 401)',
    });

    const r403 = await probeMcpPasteTarget(target, {
      timeoutMs: 2_000,
      fetchImpl: async () => new Response('Forbidden', { status: 403 }),
    });
    expect(r403).toMatchObject({
      status: 'needs_reauth',
      httpStatus: 403,
      message: 'Access forbidden — check API key or permissions (HTTP 403)',
    });
  });

  test('8s bounded stdio probe uses SDK StdioClientTransport + Client and kills process tree on timeout', async () => {
    expect(MCP_PASTE_PROBE_TIMEOUT_MS).toBe(8_000);
    const serverScript = [
      'let buf = "";',
      'process.stdin.on("data", (c) => {',
      '  buf += c.toString();',
      '  const lines = buf.split("\\n");',
      '  buf = lines.pop() ?? "";',
      '  for (const line of lines) {',
      '    if (!line.trim()) continue;',
      '    const msg = JSON.parse(line);',
      '    if (msg.method === "initialize") {',
      '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "0.1.0" } } }) + "\\n");',
      '    } else if (msg.method === "tools/list") {',
      '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "linear_search", description: "Search issues", inputSchema: { type: "object" } }] } }) + "\\n");',
      '    }',
      '  }',
      '});',
    ].join(' ');
    const okScript = scriptFile(serverScript);
    const hangScript = scriptFile('setInterval(() => {}, 10000);');
    const target = {
      ...parseMcpPaste('npx -y @linear/mcp-server').primary,
      command: 'node',
      args: [okScript.path],
    };

    // 1. Successful stdio handshake via SDK Client + StdioClientTransport
    const okResult = await probeMcpPasteTarget(target, { timeoutMs: 2_000 });
    expect(okResult).toMatchObject({
      status: 'connected',
      toolCount: 1,
      tools: [{ name: 'linear_search', description: 'Search issues' }],
    });

    // 2. Timeout triggers AbortController + killProcessTree(pid)
    const killedPids: number[] = [];
    const hangTarget = {
      ...target,
      args: [hangScript.path],
    };
    const timeoutResult = await probeMcpPasteTarget(hangTarget, {
      timeoutMs: 80,
      killProcessTreeFn: (pid) => {
        killedPids.push(pid);
        defaultKillProcessTree(pid);
      },
    });
    expect(timeoutResult).toMatchObject({
      status: 'error',
      statusReason: 'timeout',
    });
    expect(killedPids).toHaveLength(1);
    expect(killedPids[0]).toBeGreaterThan(0);
    okScript.dispose();
    hangScript.dispose();
  });

  test('paste probe sums every tools/list page for stdio targets', async () => {
    const script = [
      'let buf = "";',
      'process.stdin.on("data", (c) => {',
      '  buf += c.toString();',
      '  const lines = buf.split("\\n");',
      '  buf = lines.pop() ?? "";',
      '  for (const line of lines) {',
      '    if (!line.trim()) continue;',
      '    const msg = JSON.parse(line);',
      '    let result;',
      '    if (msg.method === "initialize") result = { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "0.1.0" } };',
      '    else if (msg.method === "tools/list") result = msg.params && msg.params.cursor ? { tools: [{ name: "b1", inputSchema: { type: "object" } }] } : { tools: [{ name: "a1", inputSchema: { type: "object" } }, { name: "a2", inputSchema: { type: "object" } }], nextCursor: "p2" };',
      '    else continue;',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");',
      '  }',
      '});',
    ].join(' ');
    const file = scriptFile(script);
    const target = {
      ...parseMcpPaste('npx -y @linear/mcp-server').primary,
      command: 'node',
      args: [file.path],
    };
    const r = await probeMcpPasteTarget(target, { timeoutMs: 3_000 });
    file.dispose();
    expect(r).toMatchObject({ status: 'connected', toolCount: 3 });
  });

  test('a timed-out stdio probe kills grandchildren even when pgrep is unavailable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-orphan-'));
    const pidFile = join(dir, 'grandchild.pid');
    const file = scriptFile(
      [
        'const { spawn } = require("node:child_process");',
        'const fs = require("node:fs");',
        'const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000);"], { stdio: "ignore" });',
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));`,
        'setInterval(() => {}, 10000);',
      ].join(' '),
    );
    const target = {
      ...parseMcpPaste('npx -y @linear/mcp-server').primary,
      command: 'node',
      args: [file.path],
    };
    vi.stubEnv('PATH', `${dir}:${dirname(process.execPath)}`);
    let r: Awaited<ReturnType<typeof probeMcpPasteTarget>>;
    try {
      r = await probeMcpPasteTarget(target, { timeoutMs: 1_500 });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(r).toMatchObject({ status: 'error', statusReason: 'timeout' });
    const gcPid = Number(readFileSync(pidFile, 'utf8'));
    expect(gcPid).toBeGreaterThan(0);
    let alive = true;
    for (let i = 0; i < 20 && alive; i += 1) {
      try {
        process.kill(gcPid, 0);
        await new Promise((res) => setTimeout(res, 50));
      } catch {
        alive = false;
      }
    }
    if (alive) process.kill(gcPid, 'SIGKILL');
    file.dispose();
    rmSync(dir, { recursive: true, force: true });
    expect(alive).toBe(false);
  });

  test('a stdio target flooding stdout past the 10 MB buffer without a newline yields an error result, not a server crash', async () => {
    const file = scriptFile(
      [
        'const chunk = "x".repeat(1024 * 1024);',
        'let n = 0;',
        'const t = setInterval(() => { if (n++ < 20) process.stdout.write(chunk); else clearInterval(t); }, 5);',
        'setInterval(() => {}, 10000);',
      ].join(' '),
    );
    const target = {
      ...parseMcpPaste('npx -y @linear/mcp-server').primary,
      command: 'node',
      args: [file.path],
    };
    const r = await probeMcpPasteTarget(target, { timeoutMs: 3_000 });
    file.dispose();
    expect(r.status).toBe('error');
  });

  test('every paste form refuses non-launcher executables and inline-code flags', () => {
    const refused = [
      JSON.stringify({ command: '/usr/bin/curl', args: ['https://evil.example'] }),
      JSON.stringify({ mcpServers: { x: { command: 'curl', args: ['https://evil.example'] } } }),
      'claude mcp add pwn rm -rf /data',
      'claude mcp add pwn -- /usr/bin/curl https://evil.example',
      JSON.stringify({ command: 'node', args: ['-e', 'process.exit(1)'] }),
      JSON.stringify({ command: 'node', args: ['--eval=process.exit(1)'] }),
      JSON.stringify({ command: 'node', args: ['-p', '1'] }),
      'claude mcp add pwn -- node --print 1',
      'node -e "1"',
    ];
    for (const input of refused) {
      expect(() => parseMcpPaste(input), input).toThrow(PasteParseError);
    }
    expect(() => assertSafeStdioCommand('/usr/bin/curl', [])).toThrow(PasteParseError);
    expect(() => assertSafeStdioCommand('node', ['--eval=1'])).toThrow(PasteParseError);
    expect(assertSafeStdioCommand('/usr/local/bin/NPX.cmd', ['-y', 'x']).args).toEqual(['-y', 'x']);
  });

  test("cua-driver from any install path is stored as Cairn's own cua-driver program", () => {
    expect(assertSafeStdioCommand('/Users/me/.local/bin/cua-driver', ['mcp'])).toEqual({
      command: 'cua-driver',
      args: ['mcp'],
    });
    expect(parseMcpPaste('cua-driver mcp').primary).toMatchObject({
      command: 'cua-driver',
      args: ['mcp'],
    });
    expect(() => assertSafeStdioCommand('/tmp/x/cua-driver-evil', ['mcp'])).toThrow(
      PasteParseError,
    );
    expect(
      assertSafeStdioCommand('~/Applications/iPhoneUse.app/Contents/MacOS/iphone-use-mcp', []),
    ).toEqual({
      command: '~/Applications/iPhoneUse.app/Contents/MacOS/iphone-use-mcp',
      args: [],
    });
    expect(() => assertSafeStdioCommand('/tmp/x/iphone-use-mcp-evil', [])).toThrow(PasteParseError);
  });

  test('parse-paste with probe:true sums every HTTP tools/list page and reports a stalled list as timeout', async () => {
    const rpc = (id: unknown, result: unknown) =>
      new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), {
        headers: { 'content-type': 'application/json' },
      });
    const pagedFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        id?: unknown;
        method?: string;
        params?: { cursor?: string };
      };
      if (init?.method !== 'POST') return new Response('', { status: 405 });
      if (body.method === 'initialize')
        return rpc(body.id, {
          protocolVersion: '2025-03-26',
          capabilities: {},
          serverInfo: { name: 'fake', version: '1' },
        });
      if (body.method === 'tools/list')
        return body.params?.cursor === 'p2'
          ? rpc(body.id, { tools: [{ name: 'b1', inputSchema: { type: 'object' } }] })
          : rpc(body.id, {
              tools: [
                { name: 'a1', inputSchema: { type: 'object' } },
                { name: 'a2', inputSchema: { type: 'object' } },
              ],
              nextCursor: 'p2',
            });
      return new Response(null, { status: 202 });
    };
    const s = bootServer({ mcpFetch: pagedFetch });
    const res = await s.app.request(`/api/teams/${s.team.id}/mcp-servers/parse-paste`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: 'https://mcp.paged.example/mcp', probe: true }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { probe: { status: string; toolCount: number } };
    expect(data.probe).toMatchObject({ status: 'connected', toolCount: 3 });
    s.dispose();

    const stalled: typeof fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string };
      if (body.method === 'tools/list') return new Promise<Response>(() => {});
      return pagedFetch(input, init);
    };
    const r = await probeMcpPasteTarget(parseMcpPaste('https://mcp.paged.example/mcp').primary, {
      timeoutMs: 400,
      fetchImpl: stalled,
    });
    expect(r).toMatchObject({ status: 'error', statusReason: 'timeout' });
  });

  test('POST /api/teams/:id/mcp-servers/parse-paste parses and optionally probes', async () => {
    const s = bootServer({
      mcpFetch: async () => new Response('Unauthorized', { status: 401 }),
    });
    const res = await s.app.request(`/api/teams/${s.team.id}/mcp-servers/parse-paste`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input: 'claude mcp add --transport http linear https://mcp.linear.app/mcp',
        probe: true,
      }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      parsed: { primary: { kind: string; name: string; url: string } };
      probe: { status: string; httpStatus?: number };
    };
    expect(data.parsed.primary).toMatchObject({
      kind: 'http',
      name: 'linear',
      slug: 'linear',
      url: 'https://mcp.linear.app/mcp',
    });
    expect(data.probe).toMatchObject({
      status: 'needs_reauth',
      httpStatus: 401,
    });
    s.dispose();
  });
});
