import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createOarHostTools } from '../src/cli.js';
import type { HostToolDefinition } from '../src/engine/oar/mcp.js';
import type { DaemonConfig } from '../src/machine/config.js';
import { statePaths } from '../src/machine/state.js';
import { testTempDir } from './test-temp-dir.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function fixture(): { config: DaemonConfig; home: string; paths: ReturnType<typeof statePaths> } {
  const home = testTempDir('worker-host-tools-');
  const paths = statePaths(home, join(home, 'workspaces'));
  mkdirSync(paths.home, { recursive: true });
  writeFileSync(
    join(paths.home, 'machine.json'),
    `${JSON.stringify({
      machineId: 'machine-1',
      token: 'a'.repeat(64),
      teamId: 'team-1',
      serverUrl: 'http://server',
    })}\n`,
  );
  const config: DaemonConfig = {
    serverUrl: 'http://server',
    name: 'runner-test',
    home,
    workspacesDir: paths.workspacesDir,
    foreground: true,
    skillsDir: join(home, 'skills'),
    hookTimeoutMs: 1_000,
  };
  return { config, home, paths };
}

function workerFor(paths: ReturnType<typeof statePaths>, runEpoch: () => number = () => 7) {
  return {
    cwd: paths.workspacesDir,
    sessionId: 'worker-session-1',
    runEpoch,
    isClosed: () => false,
    onSessionClosed: () => {},
  };
}

function mockFetch(
  impl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return vi.fn<typeof fetch>(impl);
}

function capturePosts(): {
  calls: Array<{ path: string; authorization: string | null; body: unknown }>;
} {
  const calls: Array<{ path: string; authorization: string | null; body: unknown }> = [];
  globalThis.fetch = mockFetch(async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({
      path: url.pathname,
      authorization: headers.get('authorization'),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    return Response.json({ ok: true, requestId: 'req-1', cardId: 'card-1' });
  });
  return { calls };
}

function toolOf(tools: readonly HostToolDefinition[], name: string): HostToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`missing host tool ${name}`);
  return tool;
}

describe('worker HostTools', () => {
  test('mounts ask_user, request_approval, no_action_needed, attach_file, read_attachment, read_mention, get_secret, offer_app, and unified watch', async () => {
    const { config, paths } = fixture();
    const tools = createOarHostTools(config, paths, workerFor(paths));
    expect(tools.map((tool) => tool.name)).toEqual([
      'ask_user',
      'request_approval',
      'no_action_needed',
      'web_search',
      'web_fetch',
      'message_coordinator',
      'message_task',
      'attach_file',
      'read_attachment',
      'read_mention',
      'get_secret',
      'offer_app',
      'watch',
      'search_history',
      'read_history',
    ]);
    const askUser = toolOf(tools, 'ask_user');
    expect(askUser.description).toContain('prototype');
    expect(askUser.description).toContain('keeps the task waiting');
    const noAction = toolOf(tools, 'no_action_needed');
    expect(await noAction.invoke({ reason: 'ignored_untrusted' })).toMatchObject({
      recorded: true,
      kind: 'no_action',
      reason: 'ignored_untrusted',
    });
    await expect(noAction.invoke({ reason: 'invalid' })).rejects.toThrow(/reason/);
  });

  test('watch timer and pr create post to session-bound unified watch route', async () => {
    const { config, paths } = fixture();
    const { calls } = capturePosts();
    const tools = createOarHostTools(config, paths, workerFor(paths));

    await toolOf(tools, 'watch').invoke({
      action: 'create',
      kind: 'timer',
      delaySeconds: 120,
      note: 'Check status',
    });
    await toolOf(tools, 'watch').invoke({
      action: 'create',
      kind: 'pr',
      prNumber: 42,
      repo: 'acme/cairn',
      note: 'Resume after merge',
    });

    expect(calls[0]?.path).toBe('/api/machine/oar/watch');
    expect(calls[0]?.body).toMatchObject({
      sessionId: 'worker-session-1',
      runEpoch: 7,
      action: 'create',
      kind: 'timer',
      delaySeconds: 120,
      note: 'Check status',
    });
    expect(calls[1]?.path).toBe('/api/machine/oar/watch');
    expect(calls[1]?.body).toMatchObject({
      sessionId: 'worker-session-1',
      runEpoch: 7,
      action: 'create',
      kind: 'pr',
      prNumber: 42,
      repo: 'acme/cairn',
      note: 'Resume after merge',
    });
  });

  test('offer_app posts the start command with its folder and refuses one outside the worktree', async () => {
    const { config, paths } = fixture();
    const { calls } = capturePosts();
    const worker = workerFor(paths);
    mkdirSync(worker.cwd, { recursive: true });
    const tool = toolOf(createOarHostTools(config, paths, worker), 'offer_app');

    await tool.invoke({ name: 'Shop', command: 'pnpm dev --port $PORT', setup: 'pnpm install' });
    expect(calls[0]?.path).toBe('/api/machine/oar/app');
    expect(calls[0]?.body).toMatchObject({
      sessionId: 'worker-session-1',
      runEpoch: 7,
      app: {
        name: 'Shop',
        command: 'pnpm dev --port $PORT',
        setup: 'pnpm install',
        cwd: realpathSync(worker.cwd),
      },
    });
    await expect(tool.invoke({ name: 'Shop', command: 'x', dir: '..' })).rejects.toThrow(
      'outside the task worktree',
    );
    expect(calls).toHaveLength(1);
  });

  test('watch webhook create and cancel post to session-bound unified watch route', async () => {
    const { config, paths } = fixture();
    const { calls } = capturePosts();
    const tools = createOarHostTools(config, paths, workerFor(paths));

    await toolOf(tools, 'watch').invoke({
      action: 'create',
      kind: 'webhook',
      note: 'Wait for webhook callback',
      timeoutSeconds: 300,
      filter: { all: [{ path: 'status', equals: 'ready' }] },
    });
    await toolOf(tools, 'watch').invoke({ action: 'cancel', watchId: 'sched-123' });

    expect(calls[0]?.path).toBe('/api/machine/oar/watch');
    expect(calls[0]?.body).toMatchObject({
      sessionId: 'worker-session-1',
      runEpoch: 7,
      action: 'create',
      kind: 'webhook',
      note: 'Wait for webhook callback',
      timeoutSeconds: 300,
      filter: { all: [{ path: 'status', equals: 'ready' }] },
    });
    expect(calls[1]?.path).toBe('/api/machine/oar/watch');
    expect(calls[1]?.body).toMatchObject({
      sessionId: 'worker-session-1',
      runEpoch: 7,
      action: 'cancel',
      watchId: 'sched-123',
    });
  });

  test('get_secret posts secret name to /api/machine/oar/secrets with machine auth', async () => {
    const { config, paths } = fixture();
    const { calls } = capturePosts();
    const tool = toolOf(createOarHostTools(config, paths, workerFor(paths)), 'get_secret');

    const result = await tool.invoke({
      name: 'DEPLOY_TOKEN',
      sessionId: 'other-session',
      runEpoch: 99,
    });

    expect(JSON.parse(String(result))).toEqual({ ok: true, requestId: 'req-1', cardId: 'card-1' });
    expect(calls[0]?.path).toBe('/api/machine/oar/secrets');
    expect(calls[0]?.body).toMatchObject({
      name: 'DEPLOY_TOKEN',
      sessionId: 'worker-session-1',
      runEpoch: 7,
      requestId: expect.any(String),
    });
  });

  test('host-tool posts read the live run epoch on every call', async () => {
    const { config, paths } = fixture();
    const { calls } = capturePosts();
    let epoch = 7;
    const tool = toolOf(
      createOarHostTools(
        config,
        paths,
        workerFor(paths, () => epoch),
      ),
      'get_secret',
    );

    await tool.invoke({ name: 'DEPLOY_TOKEN' });
    epoch = 8;
    await tool.invoke({ name: 'DEPLOY_TOKEN' });

    expect(calls).toHaveLength(2);
    expect(calls[0]?.body).toMatchObject({ runEpoch: 7 });
    expect(calls[1]?.body).toMatchObject({ runEpoch: 8 });
  });

  test('a session_closed response closes the local session and every later tool call refuses', async () => {
    const { config, paths } = fixture();
    let calls = 0;
    globalThis.fetch = mockFetch(async () => {
      calls += 1;
      return Response.json(
        { error: 'OAR session is closed', code: 'session_closed' },
        { status: 409 },
      );
    });
    let closed = false;
    let closedNotices = 0;
    const tool = toolOf(
      createOarHostTools(config, paths, {
        ...workerFor(paths),
        isClosed: () => closed,
        onSessionClosed: () => {
          closedNotices += 1;
          closed = true;
        },
      }),
      'get_secret',
    );

    await expect(tool.invoke({ name: 'DEPLOY_TOKEN' })).rejects.toThrow('this session is closed');
    expect(closedNotices).toBe(1);
    await expect(tool.invoke({ name: 'DEPLOY_TOKEN' })).rejects.toThrow('this session is closed');
    expect(calls).toBe(1);
    expect(closedNotices).toBe(1);
  });

  test('ask_user stays pending until the server answers, then resolves with the answer text', async () => {
    const { config, paths } = fixture();
    const calls: Array<{ path: string; authorization: string | null; body: unknown }> = [];
    let resolveFetch!: (value: Response) => void;
    globalThis.fetch = mockFetch(async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      calls.push({
        path: url.pathname,
        authorization: headers.get('authorization'),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return await new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    });

    const tool = toolOf(createOarHostTools(config, paths, workerFor(paths)), 'ask_user');
    let settled = false;
    const pending = Promise.resolve(
      tool.invoke({
        requestId: 'req-1',
        sessionId: 'other-session',
        runEpoch: 99,
        questions: [
          {
            header: 'Choice',
            question: 'Which one?',
            options: [{ label: 'A' }, { label: 'B' }],
          },
        ],
      }),
    ).then((value: unknown) => {
      settled = true;
      return value;
    });

    await new Promise((r) => setTimeout(r, 30));
    expect(settled).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      path: '/api/machine/oar/questions',
      authorization: `Bearer ${'a'.repeat(64)}`,
    });
    expect(calls[0]?.body).toMatchObject({
      sessionId: 'worker-session-1',
      runEpoch: 7,
      questions: [{ header: 'Choice', question: 'Which one?' }],
    });

    resolveFetch(Response.json({ requestId: 'req-1', answer: 'Use option A.' }));
    await expect(pending).resolves.toBe('Use option A.');
  });

  test('ask_user returns the park instruction when the server parks the pending question', async () => {
    const { config, paths } = fixture();
    globalThis.fetch = mockFetch(async () =>
      Response.json({
        requestId: 'req-parked',
        parked: true,
        reason: 'Question parked; end this turn quietly.',
      }),
    );

    const tool = toolOf(createOarHostTools(config, paths, workerFor(paths)), 'ask_user');
    const result = await tool.invoke({
      requestId: 'req-parked',
      questions: [{ header: 'Choice', question: 'Which one?', options: [{ label: 'A' }] }],
    });
    expect(result).toBe('Question parked; end this turn quietly.');
  });

  test('request_approval stays pending until the server decides, then resolves approved:false on decline', async () => {
    const { config, paths } = fixture();
    const calls: Array<{ path: string; authorization: string | null; body: unknown }> = [];
    let resolveFetch!: (value: Response) => void;
    globalThis.fetch = mockFetch(async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      calls.push({
        path: url.pathname,
        authorization: headers.get('authorization'),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return await new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    });

    const tool = toolOf(createOarHostTools(config, paths, workerFor(paths)), 'request_approval');
    let settled = false;
    const pending = Promise.resolve(
      tool.invoke({
        requestId: 'req-2',
        text: 'Deploy to production?',
        sessionId: 'other-session',
        runEpoch: 99,
      }),
    ).then((value: unknown) => {
      settled = true;
      return value;
    });

    await new Promise((r) => setTimeout(r, 30));
    expect(settled).toBe(false);
    expect(calls[0]).toMatchObject({
      path: '/api/machine/oar/approvals',
      authorization: `Bearer ${'a'.repeat(64)}`,
    });
    expect(calls[0]?.body).toMatchObject({
      requestId: 'req-2',
      text: 'Deploy to production?',
      sessionId: 'worker-session-1',
      runEpoch: 7,
    });

    resolveFetch(Response.json({ requestId: 'req-2', approved: false }));
    await expect(pending).resolves.toBe(JSON.stringify({ approved: false }));
  });

  test('attach_file prepares the file inside the worktree and submits it', async () => {
    const { config, paths } = fixture();
    const { calls } = capturePosts();
    mkdirSync(paths.workspacesDir, { recursive: true });
    writeFileSync(join(paths.workspacesDir, 'notes.md'), 'hello, cairn\n');
    const tool = toolOf(createOarHostTools(config, paths, workerFor(paths)), 'attach_file');

    const result = await tool.invoke({
      path: 'notes.md',
      caption: 'notes',
      sessionId: 'other-session',
      runEpoch: 99,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe('/api/machine/oar/attachments');
    expect(calls[0]?.body).toMatchObject({
      fileName: 'notes.md',
      caption: 'notes',
      sessionId: 'worker-session-1',
      runEpoch: 7,
      requestId: expect.any(String),
    });
    expect(calls[0]?.body).toMatchObject({ contentBase64: expect.any(String) });
    expect(JSON.parse(String(result))).toMatchObject({ ok: true });
  });

  test('attach_file rejects traversal and caller-supplied cwd before posting', async () => {
    const { config, paths } = fixture();
    const { calls } = capturePosts();
    mkdirSync(paths.workspacesDir, { recursive: true });
    writeFileSync(join(paths.workspacesDir, 'notes.md'), 'inside\n');
    writeFileSync(join(paths.home, 'secret.txt'), 'outside\n');
    const tool = toolOf(createOarHostTools(config, paths, workerFor(paths)), 'attach_file');

    expect(tool.inputSchema.properties).not.toHaveProperty('cwd');
    expect(tool.inputSchema.additionalProperties).toBe(false);
    await expect(tool.invoke({ path: '../secret.txt' })).rejects.toThrow(/outside.*worktree/i);
    await expect(tool.invoke({ path: 'notes.md', cwd: paths.home })).rejects.toThrow(
      /cwd.*pinned/i,
    );
    expect(calls).toHaveLength(0);
  });

  test('attachment reads a granted file through the session-bound machine route', async () => {
    const { config, paths } = fixture();
    const calls: Array<{ path: string; body: unknown }> = [];
    globalThis.fetch = mockFetch(async (input, init) => {
      calls.push({
        path: new URL(String(input)).pathname,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return Response.json({
        id: 'att-1',
        filename: 'notes.txt',
        mimeType: 'text/plain',
        sizeBytes: 5,
        encoding: 'utf8',
        content: 'hello',
      });
    });
    const tool = toolOf(createOarHostTools(config, paths, workerFor(paths)), 'read_attachment');

    expect(tool.alwaysLoad).toBe(true);
    const result = await tool.invoke({ attachmentId: 'att-1', sessionId: 'other', runEpoch: 99 });

    expect(calls[0]?.path).toBe('/api/machine/oar/attachments/read');
    expect(calls[0]?.body).toMatchObject({
      sessionId: 'worker-session-1',
      runEpoch: 7,
      attachmentId: 'att-1',
    });
    expect(JSON.parse(String(result))).toMatchObject({
      id: 'att-1',
      encoding: 'utf8',
      content: 'hello',
    });
  });

  test('attachment returns an MCP image block so pasted images stay viewable', async () => {
    const { config, paths } = fixture();
    globalThis.fetch = mockFetch(async () =>
      Response.json({
        id: 'img-1',
        filename: 'pixel.png',
        mimeType: 'image/png',
        sizeBytes: 4,
        encoding: 'base64',
        content: 'iVBORw0=',
      }),
    );
    const tool = toolOf(createOarHostTools(config, paths, workerFor(paths)), 'read_attachment');

    const result = await tool.invoke({ attachmentId: 'img-1' });

    expect(result).toMatchObject({
      __mcpContent: [
        { type: 'text', text: expect.stringContaining('pixel.png') },
        { type: 'image', data: 'iVBORw0=', mimeType: 'image/png' },
      ],
    });
  });

  test('read_mention resolves skill, project and machine refs for the worker', async () => {
    const { config, paths } = fixture();
    const calls: Array<{ path: string; body: unknown }> = [];
    globalThis.fetch = mockFetch(async (input, init) => {
      calls.push({
        path: new URL(String(input)).pathname,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return Response.json({ kind: 'skill', id: 'demo', name: 'demo' });
    });
    const tool = toolOf(createOarHostTools(config, paths, workerFor(paths)), 'read_mention');

    const result = await tool.invoke({ ref: 'skill:demo' });

    expect(calls[0]?.path).toBe('/api/machine/oar/mentions/read');
    expect(calls[0]?.body).toMatchObject({
      sessionId: 'worker-session-1',
      runEpoch: 7,
      ref: 'skill:demo',
    });
    expect(JSON.parse(String(result))).toMatchObject({ kind: 'skill', id: 'demo' });
  });
});
