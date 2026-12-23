import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionNotFoundError } from '@botiverse/oar';
import { UnsupportedOptionError } from '@cairn/oar-runtime';
import {
  AcpSessionRuntime,
  acpPresenceReport,
  createAcpOarClient,
  createAcpOarRuntime,
  createHomeAcpRuntime,
  probeAcpAgent,
} from '@cairn/oar-runtime/acp';
import { afterEach, describe, expect, test } from 'vitest';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function setupUpgradeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-acp-upgrade-'));
  tempDirs.push(dir);
  const logPath = join(dir, 'agent-log.jsonl');
  const scriptPath = join(dir, 'upgrade-acp-agent.mjs');
  const pngPath = join(dir, 'pixel.png');
  writeFileSync(pngPath, TINY_PNG);

  const lines = [
    "import { appendFileSync } from 'node:fs';",
    "import { createInterface } from 'node:readline';",
    `const LOG = ${JSON.stringify(logPath)};`,
    "const FAIL_MODE = process.env.FAKE_FAIL_MODE ?? '';",
    "const LOAD_SUPPORTED = process.env.FAKE_LOAD_SESSION !== '0';",
    "const HTTP_SUPPORTED = process.env.FAKE_HTTP_MCP !== '0';",
    "const IMAGE_SUPPORTED = process.env.FAKE_IMAGE !== '0';",
    "const EMIT_STREAM_USAGE = process.env.FAKE_STREAM_USAGE !== '0';",
    'const PROMPT_USAGE = process.env.FAKE_PROMPT_USAGE ? JSON.parse(process.env.FAKE_PROMPT_USAGE) : null;',
    "const KNOWN_SESSION = 'sess-known-1';",
    "let activeModel = 'doubao-seed-2.0';",
    "let activeEffort = 'medium';",
    'let seq = 0;',
    'const log = (entry) => appendFileSync(LOG, JSON.stringify(entry) + "\\n");',
    'const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");',
    'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'rl.on("line", (raw) => {',
    '  if (!raw.trim()) return;',
    '  const msg = JSON.parse(raw);',
    '  log({ method: msg.method, params: msg.params });',
    '  if (msg.method === "initialize") {',
    '    send({',
    '      jsonrpc: "2.0",',
    '      id: msg.id,',
    '      result: {',
    '        protocolVersion: 1,',
    '        agentInfo: { name: "doubao", version: "2.4.0" },',
    '        authMethods: [{ id: "login", name: "Doubao Login" }],',
    '        agentCapabilities: {',
    '          loadSession: LOAD_SUPPORTED,',
    '          promptCapabilities: { image: IMAGE_SUPPORTED },',
    '          mcpCapabilities: { http: HTTP_SUPPORTED },',
    '        },',
    '      },',
    '    });',
    '    return;',
    '  }',
    '  if (msg.method === "session/new") {',
    '    if (FAIL_MODE === "not_logged_in") {',
    '      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "not logged in, please run doubao login" } });',
    '      return;',
    '    }',
    '    if (FAIL_MODE === "kiro_not_logged_in") {',
    '      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "please run kiro-cli login first" } });',
    '      return;',
    '    }',
    '    if (FAIL_MODE === "keychain_locked") {',
    '      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "keychain locked on macOS" } });',
    '      return;',
    '    }',
    '    const sid = "sess-" + (++seq);',
    '    send({',
    '      jsonrpc: "2.0",',
    '      id: msg.id,',
    '      result: {',
    '        sessionId: sid,',
    '        models: {',
    '          currentModelId: activeModel,',
    '          availableModels: [',
    '            { id: "doubao-seed-2.0", name: "Doubao Seed 2.0" },',
    '            { id: "doubao-pro", name: "Doubao Pro" },',
    '          ],',
    '        },',
    '        configOptions: [',
    '          {',
    '            id: "thought-opt",',
    '            name: "Thinking",',
    '            type: "select",',
    '            category: "thought_level",',
    '            currentValue: activeEffort,',
    '            options: [',
    '              { value: "low", name: "Low" },',
    '              { value: "medium", name: "Medium" },',
    '              { value: "high", name: "High" },',
    '            ],',
    '          },',
    '        ],',
    '      },',
    '    });',
    '    return;',
    '  }',
    '  if (msg.method === "session/load") {',
    '    if (msg.params?.sessionId !== KNOWN_SESSION) {',
    '      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "session not found" } });',
    '      return;',
    '    }',
    '    send({',
    '      jsonrpc: "2.0",',
    '      id: msg.id,',
    '      result: {',
    '        sessionId: KNOWN_SESSION,',
    '        models: {',
    '          currentModelId: activeModel,',
    '          availableModels: [{ id: "doubao-seed-2.0", name: "Doubao Seed 2.0" }],',
    '        },',
    '        configOptions: [',
    '          {',
    '            id: "thought-opt",',
    '            name: "Thinking",',
    '            type: "select",',
    '            category: "thought_level",',
    '            currentValue: activeEffort,',
    '            options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],',
    '          },',
    '        ],',
    '      },',
    '    });',
    '    return;',
    '  }',
    '  if (msg.method === "session/set_model") {',
    '    activeModel = msg.params?.modelId ?? activeModel;',
    '    send({ jsonrpc: "2.0", id: msg.id, result: {} });',
    '    return;',
    '  }',
    '  if (msg.method === "session/set_config_option") {',
    '    activeEffort = msg.params?.value ?? activeEffort;',
    '    send({ jsonrpc: "2.0", id: msg.id, result: {} });',
    '    return;',
    '  }',
    '  if (msg.method === "session/prompt") {',
    '    const sid = msg.params?.sessionId;',
    '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "model=" + activeModel + ";effort=" + activeEffort } } } });',
    '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "shell", rawInput: { cmd: "pwd" } } } });',
    '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "/tmp" } }] } } });',
    '    if (EMIT_STREAM_USAGE) send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 500, size: 2000, tokens: { input: 300, output: 200 } } } });',
    '    send({ jsonrpc: "2.0", id: msg.id, result: PROMPT_USAGE ? { stopReason: "end_turn", usage: PROMPT_USAGE } : { stopReason: "end_turn" } });',
    '    return;',
    '  }',
    '});',
  ];
  writeFileSync(scriptPath, lines.join('\n'));
  return { dir, logPath, scriptPath, pngPath };
}

test.skipIf(process.platform === 'win32')(
  'uses the Doubao account list including per-model efforts and keeps ACP discovery when the list command fails',
  async () => {
    const { dir, scriptPath } = setupUpgradeFixture();
    const command = join(dir, 'doubao');
    const list = {
      type: 'result',
      subtype: 'success',
      result: {
        type: 'model_list',
        models: [
          {
            id: 'doubao-seed-2.0',
            name: '豆包',
            efforts: ['low', 'medium', 'high'],
            default_effort: 'high',
          },
          {
            id: 'person-glm-5-4',
            name: 'GLM 5.4',
            efforts: ['low', 'high', 'max'],
            default_effort: 'high',
          },
        ],
      },
    };
    writeFileSync(
      command,
      `#!/bin/sh
if [ "$*" = "model list --json" ]; then
  [ -z "$FAIL_LIST" ] || exit 1
  echo '${JSON.stringify(list)}'
else
  exec "${process.execPath}" "${scriptPath}"
fi
`,
    );
    chmodSync(command, 0o755);
    const agent = { id: 'doubao', name: '豆包', command, args: ['acp', 'serve'] };
    const report = await probeAcpAgent(agent, { cwd: dir });
    expect(report).toMatchObject({
      status: 'available',
      models: expect.arrayContaining([
        {
          id: 'doubao-seed-2.0',
          name: '豆包',
          thinkingLevels: ['low', 'medium', 'high'],
          thinkingDefault: 'high',
        },
        {
          id: 'person-glm-5-4',
          name: 'GLM 5.4',
          thinkingLevels: ['low', 'high', 'max'],
          thinkingDefault: 'high',
        },
      ]),
    });
    const fallback = await probeAcpAgent({ ...agent, env: { FAIL_LIST: '1' } }, { cwd: dir });
    expect(fallback).toMatchObject({
      status: 'available',
      models: expect.arrayContaining([expect.objectContaining({ id: 'doubao-pro' })]),
    });
  },
);

describe('ACP protocol upgrades and OAR runtime integration', () => {
  test('reads configOption value, availableModels, thought_level thinking, and classifies auth states', async () => {
    const { dir, scriptPath } = setupUpgradeFixture();
    const okEntry = await probeAcpAgent(
      {
        id: 'doubao',
        name: '豆包 (Doubao)',
        command: process.execPath,
        args: [scriptPath],
        source: 'auto',
      },
      { cwd: dir },
    );
    expect(okEntry.status).toBe('available');
    if (okEntry.status === 'available') {
      expect(okEntry.source).toBe('auto');
      expect(okEntry.agentInfo).toEqual({ name: 'doubao', version: '2.4.0' });
      expect(okEntry.capabilities).toEqual({
        loadSession: true,
        imagePrompt: true,
        httpMcp: true,
      });
      expect(okEntry.configOptions[0]?.choices).toEqual([
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
      ]);
      expect(okEntry.models).toEqual([
        {
          id: 'doubao-seed-2.0',
          name: 'Doubao Seed 2.0',
          thinkingLevels: ['low', 'medium', 'high'],
          thinkingDefault: 'medium',
        },
        {
          id: 'doubao-pro',
          name: 'Doubao Pro',
          thinkingLevels: ['low', 'medium', 'high'],
          thinkingDefault: 'medium',
        },
      ]);
    }
    const report = acpPresenceReport([okEntry]);
    expect(report.agents[0]).toMatchObject({
      id: 'doubao',
      status: 'available',
      source: 'auto',
      version: '2.4.0',
    });

    const loginFail = await probeAcpAgent(
      {
        id: 'doubao',
        name: '豆包 (Doubao)',
        command: process.execPath,
        args: [scriptPath],
        env: { FAKE_FAIL_MODE: 'not_logged_in' },
      },
      { cwd: dir },
    );
    expect(loginFail).toMatchObject({
      status: 'unavailable',
      authState: 'not_logged_in',
      version: '2.4.0',
    });

    const kiroLoginFail = await probeAcpAgent(
      {
        id: 'kiro',
        name: 'Kiro CLI',
        command: process.execPath,
        args: [scriptPath],
        env: { FAKE_FAIL_MODE: 'kiro_not_logged_in' },
      },
      { cwd: dir },
    );
    expect(kiroLoginFail).toMatchObject({
      status: 'unavailable',
      authState: 'not_logged_in',
    });

    const keychainFail = await probeAcpAgent(
      {
        id: 'doubao',
        name: '豆包 (Doubao)',
        command: process.execPath,
        args: [scriptPath],
        env: { FAKE_FAIL_MODE: 'keychain_locked' },
      },
      { cwd: dir },
    );
    expect(keychainFail).toMatchObject({
      status: 'unavailable',
      authState: 'keychain_locked',
    });
  }, 20_000);

  test('supports MCP stdio/http gating, session/load resume, hot setModel/setEffort, images, and refused options', async () => {
    const { dir, logPath, scriptPath, pngPath } = setupUpgradeFixture();
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, 'acp.json'),
      JSON.stringify({
        agents: [
          {
            id: 'doubao',
            name: '豆包 (Doubao)',
            command: process.execPath,
            args: [scriptPath],
          },
          {
            id: 'other',
            name: 'Other ACP',
            command: process.execPath,
            args: [scriptPath],
          },
        ],
      }),
    );

    const homeRuntime = createHomeAcpRuntime(home, { autoDetect: false });
    const oarRuntime = createAcpOarRuntime(homeRuntime);
    expect(oarRuntime.id).toBe('acp');
    expect(oarRuntime.refusedSessionOptions?.appendSystemPrompt).toBeDefined();
    expect(oarRuntime.refusedSessionOptions?.disallowedTools).toBeDefined();

    const client = createAcpOarClient(homeRuntime);
    const installation = await client.probeInstallation();
    expect(installation.kind).toBe('available');
    if (installation.kind !== 'available') return;

    await expect(
      client.openSession(installation, {
        cwd: dir,
        model: 'doubao/doubao-seed-2.0',
        appendSystemPrompt: 'should refuse',
      }),
    ).rejects.toBeInstanceOf(UnsupportedOptionError);

    await expect(
      client.openSession(installation, {
        cwd: dir,
        model: 'doubao/doubao-seed-2.0',
        disallowedTools: ['bash'],
      }),
    ).rejects.toBeInstanceOf(UnsupportedOptionError);

    const live = await client.openSession(installation, {
      cwd: dir,
      model: 'doubao/doubao-seed-2.0',
      effort: 'low',
      mcpServers: [
        { name: 'stdio-srv', command: 'node', args: ['srv.js'], env: { FOO: 'bar' } },
        {
          name: 'http-srv',
          type: 'http',
          url: 'https://mcp.example.invalid/mcp',
          headers: { Authorization: 'Bearer x' },
        },
      ],
    });
    const events: unknown[] = [];
    live.rawEvents((rec) => events.push(rec), { sessionId: live.id, afterSeq: -1 });
    try {
      expect(live.capabilities?.images).toBe(true);
      await live.setModel?.('doubao/doubao-pro');
      await live.setEffort?.('high');
      const crossAgentSwitch = await live.setModel?.('other/doubao-pro');
      expect(crossAgentSwitch?.kind).toBe('rejected');

      const promptRes = await live.prompt('describe', { images: [{ path: pngPath }] });
      expect(promptRes.kind).toBe('accepted');
      await new Promise((r) => setTimeout(r, 150));

      const frameEvents = events.flatMap((rec) => {
        const entry = rec as { kind?: string; body?: { events?: unknown[] } };
        return entry.kind === 'frame' ? (entry.body?.events ?? []) : [];
      });
      expect(frameEvents).toContainEqual({
        kind: 'text_delta',
        text: 'model=doubao-pro;effort=high',
      });
      expect(frameEvents).toContainEqual(
        expect.objectContaining({
          kind: 'tool_call_ended',
          callId: 't1',
          content: [{ type: 'text', text: '/tmp' }],
        }),
      );
      expect(frameEvents).toContainEqual(
        expect.objectContaining({
          kind: 'usage',
          usage: {
            context: { tokens: 500, contextWindow: 2000, percent: 25 },
            tokens: { input: 300, output: 200 },
          },
        }),
      );
    } finally {
      await live.dispose();
    }

    const resumed = await client.openSession(installation, {
      cwd: dir,
      model: 'doubao/doubao-seed-2.0',
      resume: 'sess-known-1',
    });
    await resumed.dispose();

    await expect(
      client.openSession(installation, {
        cwd: dir,
        model: 'doubao/doubao-seed-2.0',
        resume: 'sess-missing',
      }),
    ).rejects.toBeInstanceOf(SessionNotFoundError);

    const noLoadRuntime = new AcpSessionRuntime({
      agents: [
        {
          id: 'doubao',
          name: 'Doubao',
          command: process.execPath,
          args: [scriptPath],
          env: { FAKE_LOAD_SESSION: '0', FAKE_HTTP_MCP: '0' },
          source: 'config',
        },
      ],
    });
    await expect(
      noLoadRuntime.openSession({
        agentId: 'doubao',
        cwd: dir,
        resume: 'sess-known-1',
        mcpServers: [{ name: 'stdio-srv', command: 'node', args: [] }],
        events: { onRecord: () => {} },
      }),
    ).rejects.toBeInstanceOf(SessionNotFoundError);

    await expect(
      noLoadRuntime.openSession({
        agentId: 'doubao',
        cwd: dir,
        mcpServers: [
          { name: 'stdio-srv', command: 'node', args: [] },
          { name: 'http-srv', type: 'http', url: 'https://mcp.example.invalid/mcp' },
        ],
        events: { onRecord: () => {} },
      }),
    ).rejects.toBeInstanceOf(UnsupportedOptionError);

    await noLoadRuntime
      .openSession({
        agentId: 'doubao',
        cwd: dir,
        mcpServers: [{ name: 'stdio-srv', command: 'node', args: [] }],
        events: { onRecord: () => {} },
      })
      .then((s) => s.dispose());

    const logText = await import('node:fs').then((fs) => fs.readFileSync(logPath, 'utf8'));
    const logged = logText
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> });
    const sessionNewCalls = logged.filter((entry) => entry.method === 'session/new');
    const openSessionNew = sessionNewCalls[2];
    expect(openSessionNew?.params.mcpServers).toEqual([
      {
        name: 'stdio-srv',
        command: 'node',
        args: ['srv.js'],
        env: [{ name: 'FOO', value: 'bar' }],
      },
      {
        type: 'http',
        name: 'http-srv',
        url: 'https://mcp.example.invalid/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer x' }],
      },
    ]);
    const gatedSessionNew = sessionNewCalls.at(-1);
    expect(gatedSessionNew?.params.mcpServers).toEqual([
      { name: 'stdio-srv', command: 'node', args: [], env: [] },
    ]);
    const promptCall = logged.find((entry) => entry.method === 'session/prompt');
    const promptBlocks = promptCall?.params.prompt;
    expect(Array.isArray(promptBlocks)).toBe(true);
    expect(
      (promptBlocks as Array<{ type: string }> | undefined)?.some((b) => b.type === 'image'),
    ).toBe(true);
  }, 25_000);
});

test.skipIf(process.platform === 'win32')(
  'emits usage from session/prompt result.usage when stream omitted usage_update, without double-counting when streamed',
  async () => {
    const { dir, scriptPath } = setupUpgradeFixture();

    const fallbackRuntime = new AcpSessionRuntime({
      agents: [
        {
          id: 'doubao',
          name: '豆包',
          command: process.execPath,
          args: [scriptPath],
          env: {
            FAKE_STREAM_USAGE: '0',
            FAKE_PROMPT_USAGE: JSON.stringify({
              inputTokens: 1200,
              outputTokens: 340,
              cachedReadTokens: 800,
              cachedWriteTokens: 100,
            }),
          },
          source: 'config',
        },
      ],
    });

    const fallbackRecords: Array<{ kind: string; payload?: unknown }> = [];
    const fallbackSession = await fallbackRuntime.openSession({
      agentId: 'doubao',
      cwd: dir,
      events: { onRecord: (part) => fallbackRecords.push(part) },
    });
    const fallbackTurn = await fallbackSession.prompt('hello');
    await fallbackSession.dispose();

    expect(fallbackTurn).toEqual({ status: 'completed', stopReason: 'end_turn' });
    const fallbackUsage = fallbackRecords.filter((r) => r.kind === 'usage');
    expect(fallbackUsage).toHaveLength(1);
    expect(fallbackUsage[0]?.payload).toMatchObject({
      tokens: {
        input: 1200,
        output: 340,
        cacheRead: 800,
        cacheWrite: 100,
      },
    });

    const dedupRuntime = new AcpSessionRuntime({
      agents: [
        {
          id: 'doubao',
          name: '豆包',
          command: process.execPath,
          args: [scriptPath],
          env: {
            FAKE_STREAM_USAGE: '1',
            FAKE_PROMPT_USAGE: JSON.stringify({
              inputTokens: 300,
              outputTokens: 200,
            }),
          },
          source: 'config',
        },
      ],
    });
    const dedupRecords: Array<{ kind: string; payload?: unknown }> = [];
    const dedupSession = await dedupRuntime.openSession({
      agentId: 'doubao',
      cwd: dir,
      events: { onRecord: (part) => dedupRecords.push(part) },
    });
    await dedupSession.prompt('hello again');
    await dedupSession.dispose();

    expect(dedupRecords.filter((r) => r.kind === 'usage')).toHaveLength(1);
  },
  25_000,
);
