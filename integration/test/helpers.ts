import { readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { ProjectRepoKind, Scheduler } from '@cairn/shared';
import { serve } from '@hono/node-server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { type Page, expect as pexpect } from '@playwright/test';
import { and, eq, isNull } from 'drizzle-orm';
import { afterAll, onTestFinished } from 'vitest';
import { z } from 'zod';
import { createApp } from '../../apps/server/src/app.js';
import type { AppContext } from '../../apps/server/src/context.js';
import { openDbWithHandle, openMemoryDb } from '../../apps/server/src/db/client.js';
import {
  provider as providerTable,
  routingRule as routingRuleTable,
  team as teamTable,
  todo as todoTable,
  workPolicy as workPolicyTable,
} from '../../apps/server/src/db/schema.js';
import { seed } from '../../apps/server/src/db/seed.js';
import { createEphemeralSecretBox } from '../../apps/server/src/lib/secret-box.js';
import { attachTeamStreamSockets } from '../../apps/server/src/services/conversations/team-stream-socket.js';
import { newMcpOAuthState } from '../../apps/server/src/services/integrations/mcp-servers.js';
import { createStreamTicketBook } from '../../apps/server/src/services/machines/browser-session.js';
import { MachineWakeHub } from '../../apps/server/src/services/machines/machine-wake-hub.js';
import { ProviderCredentialStateMachine } from '../../apps/server/src/services/providers/provider-state-machine.js';
import { writeTopModels } from '../../apps/server/src/services/providers/top-models.js';
import { createScheduler } from '../../apps/server/src/services/schedules/scheduler.js';
import {
  ConversationStreamHub,
  TeamStreamHub,
} from '../../apps/server/src/services/system/events.js';
import type { BuildDeps } from '../../apps/server/src/services/tasks/builds.js';
import { createTestApiKey, stampPersonSendBody } from '../../apps/server/test/helpers.js';
import { makeTestTempDir, releaseTestTempDirs } from '../../scripts/testing/test-tmpdir.mjs';

export const AGENT_ID = 'agent-it-1';

const liveServers = new Set<() => Promise<void>>();

const pendingReleases = new Set<() => void>();

function releasePending(): void {
  for (const release of [...pendingReleases]) release();
}

process.once('exit', releasePending);

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    releasePending();
    process.kill(process.pid, signal);
  });
}

let sweepRegistered = false;

function registerSweep(): void {
  if (sweepRegistered) return;
  sweepRegistered = true;
  try {
    afterAll(async () => {
      sweepRegistered = false;
      await Promise.allSettled([...liveServers].map((close) => close()));
    });
  } catch {
    sweepRegistered = false;
  }
}

export interface RealServer {
  url: string;
  teamId: string;
  apiKey: string;
  db: ReturnType<typeof openMemoryDb>;
  svc: BuildDeps;
  reposDir: string;
  discloseLocalPath: boolean;
  attachmentsDir: string;
  skillsDir: string;
  skillSourcesPath: string;
  mcpConfigPath: string;
  todoPhase(todoId: string): string;
  scheduler: Scheduler | null;
  close(): Promise<void>;
}

const defaultProviderTestFetch: typeof fetch = async (input, init) => {
  const url =
    typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const auth = new Headers(init?.headers).get('authorization') ?? '';
  const valid = /^Bearer sk-ant-oat01-[A-Za-z0-9._~-]+$/.test(auth);
  if (url.startsWith('https://api.anthropic.com/v1/models') && valid) {
    return Response.json({
      data: [{ id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5' }],
      has_more: false,
    });
  }
  if (url === 'https://api.anthropic.com/v1/messages' && valid) {
    return Response.json({
      id: 'msg_stub',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-5-5',
      content: [{ type: 'text', text: 'OK' }],
      stop_reason: 'max_tokens',
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  }
  return new Response('{"error":{"type":"authentication_error"}}', { status: 401 });
};

export async function bootRealServer(opts: {
  providerBaseUrl: string;
  bare?: boolean;
  claimHoldMs?: number;
  agentDescription?: string;
  webDir?: string;
  scheduler?: boolean;
  mcpConfigPath?: string;
  dbPath?: string;
  homeDir?: string;
  port?: number;
  providerTestFetch?: typeof fetch;
}): Promise<RealServer> {
  const ownedDirs: string[] = [];
  const takeDir = (prefix: string): string => {
    const dir = makeTestTempDir(prefix);
    ownedDirs.push(dir);
    return dir;
  };
  const openedDb = opts.dbPath !== undefined ? openDbWithHandle(opts.dbPath) : null;
  const db = openedDb?.db ?? openMemoryDb();
  const { user, team } = seed(db);
  const hub = new TeamStreamHub();
  const machineHub = new MachineWakeHub();
  const convHub = new ConversationStreamHub();
  const secretBox = createEphemeralSecretBox();
  const reposDir = takeDir('it-repos-');
  const attachmentsDir = takeDir('it-att-');
  const skillsDir = takeDir('it-skills-');
  const dataDir = takeDir('it-data-');
  const skillSourcesPath = join(takeDir('it-skill-sources-'), 'skill-sources.json');
  const homeDir = opts.homeDir ?? takeDir('it-home-');
  const ownMcpConfig = opts.mcpConfigPath === undefined;
  const mcpConfigPath = opts.mcpConfigPath ?? join(takeDir('it-mcp-'), 'mcp.json');
  if (ownMcpConfig) writeFileSync(mcpConfigPath, '{}\n');
  let closed = false;
  const releaseOwned = (): void => {
    pendingReleases.delete(releaseOwned);
    releaseTestTempDirs(ownedDirs.splice(0));
  };
  pendingReleases.add(releaseOwned);
  try {
    const ctx: AppContext = {
      db,
      hub,
      machineHub,
      convHub,
      secretBox,
      user,
      team,
      pingIntervalMs: 15_000,
      claimHoldMs: opts.claimHoldMs ?? 1_000,
      streamTickets: createStreamTicketBook(),
      enrollments: new Map(),
      oauthStates: new Map(),
      githubConnectionDeviceStates: new Map(),
      mcpOAuthState: newMcpOAuthState(),
      oauthClient: null,
      reposDir,
      attachmentsDir,
      skillsDir,
      dataDir,
      skillSourcesPath,
      homeDir,
      webDir: opts.webDir ?? null,
      authToken: null,
      mcpConfigPath,
      providerTestFetch: opts.providerTestFetch ?? defaultProviderTestFetch,
      providerCredentialStateMachine: new ProviderCredentialStateMachine(db),
    };
    const app = createApp(ctx);
    const scheduler = opts.scheduler
      ? createScheduler({ db, hub, user, convHub }, { tickMs: 60_000 })
      : null;
    const issuedKey = createTestApiKey(
      { db },
      {
        teamId: team.id,
        name: 'machine-bootstrap',
        gitAccess: false,
        mcpAccess: false,
        machineAccess: true,
        toolGrants: { read: [], write: [] },
      },
    );

    const fetchImpl: typeof app.fetch = async (input, init) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as Request).url;
      if (
        url.includes('/api/machine/enroll') &&
        ((init as RequestInit | undefined)?.method ?? 'POST') === 'POST'
      ) {
        const res = await app.fetch(input as never, init);
        if (res.status === 200) {
          const copy = res.clone();
          const encoding = copy.headers.get('content-encoding');
          const decoded =
            encoding === 'gzip' || encoding === 'deflate'
              ? new Response(copy.body?.pipeThrough(new DecompressionStream(encoding)))
              : copy;
          const body = (await decoded.json().catch(() => null)) as {
            machineId?: string;
          } | null;
          if (typeof body?.machineId === 'string') {
            db.update(routingRuleTable)
              .set({ machineId: body.machineId })
              .where(and(eq(routingRuleTable.teamId, team.id), isNull(routingRuleTable.machineId)))
              .run();
          }
        }
        return res;
      }
      return app.fetch(input as never, init);
    };

    const server = serve({ fetch: fetchImpl, port: opts.port ?? 0 });
    const closeTeamStreams = attachTeamStreamSockets(server, ctx);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const port = (server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}`;

    if (
      opts.bare !== true &&
      db.select().from(providerTable).where(eq(providerTable.id, 'prov-it')).get() === undefined
    ) {
      db.insert(providerTable)
        .values({
          id: 'prov-it',
          teamId: team.id,
          kind: 'custom',
          providerId: 'stub-gw',
          label: 'Stub Gateway',
          baseUrl: opts.providerBaseUrl,
          api: 'openai-completions',
          authHeader: true,
          compat: { supportsDeveloperRole: false },
          models: [{ id: 'stub-model', name: 'stub-model' }],
          createdBy: user.id,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        })
        .run();
    }
    if (
      opts.bare !== true &&
      db
        .select()
        .from(workPolicyTable)
        .where(eq(workPolicyTable.id, `${AGENT_ID}-policy`))
        .get() === undefined
    ) {
      const now = Date.now();
      writeTopModels(db, team.id, [
        { provider: 'stub-gw', modelId: 'stub-model', thinkingLevel: null },
      ]);
      db.insert(workPolicyTable)
        .values({
          id: `${AGENT_ID}-policy`,
          teamId: team.id,
          use: 'session',
          tools: ['合并分支', '推送分支'],
          mcpServers: [],
          secrets: [],
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }

    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      scheduler?.stop();
      liveServers.delete(close);
      try {
        closeTeamStreams();
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        });
      } finally {
        try {
          openedDb?.close();
        } finally {
          releaseOwned();
        }
      }
    };
    liveServers.add(close);
    registerSweep();
    try {
      onTestFinished(close);
    } catch {
      void 0;
    }

    return {
      url,
      teamId: team.id,
      apiKey: issuedKey.plaintext,
      db,
      svc: { db, hub, machineHub, convHub, user },
      reposDir,
      discloseLocalPath: true,
      attachmentsDir,
      skillsDir,
      skillSourcesPath,
      mcpConfigPath,
      todoPhase(todoId: string) {
        return db.select().from(todoTable).where(eq(todoTable.id, todoId)).get()?.phase ?? '';
      },
      scheduler,
      close,
    };
  } catch (error) {
    try {
      openedDb?.close();
    } finally {
      releaseOwned();
    }
    throw error;
  }
}

export async function api(
  url: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const stamped = method === 'POST' ? stampPersonSendBody(path, body) : body;
  const res = await fetch(`${url}${path}`, {
    method,
    headers: stamped !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: stamped !== undefined ? JSON.stringify(stamped) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text === '' ? null : (JSON.parse(text) as unknown) };
}

export interface WorldIds {
  projectId: string;
  todoId: string;
}

export async function seedWorld(
  url: string,
  teamId: string,
  todo: { title: string; spec: string },
  opts: {
    repoKind?: ProjectRepoKind;
    projectName?: string;
    localPath?: string;
  } = {},
): Promise<WorldIds> {
  const name = opts.projectName ?? 'it-project';
  const project = await api(url, 'POST', '/api/projects', {
    name,
    teamId,
    ...(opts.repoKind !== undefined ? { repoKind: opts.repoKind } : {}),
    ...(opts.localPath !== undefined ? { localPath: opts.localPath } : {}),
  });
  const projectId = (project.body as { id: string }).id;
  const res = await api(url, 'POST', `/api/projects/${projectId}/todos`, todo);
  const todoId = (res.body as { id: string }).id;
  return { projectId, todoId };
}

export function daemonLogLines(daemonLog: string): string[] {
  try {
    return readFileSync(daemonLog, 'utf8')
      .split('\n')
      .map((l) => l.replace(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} /, ''));
  } catch {
    return [];
  }
}

export async function startExternalMcp(): Promise<{
  url: string;
  calls: { name: string; args: Record<string, unknown> }[];
  close(): Promise<void>;
}> {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const http: Server = createServer((req, res) => {
    void (async () => {
      const server = new McpServer({ name: 'external-fixture', version: '0.0.1' });
      server.registerTool(
        'echo',
        { description: 'Echo text back.', inputSchema: { text: z.string() } },
        async (args) => {
          calls.push({ name: 'echo', args: args as Record<string, unknown> });
          return { content: [{ type: 'text', text: `external-echo:${args.text}` }] };
        },
      );
      server.resource(
        'note',
        'demo://note',
        { description: 'A demo note resource (#930).' },
        async () => ({ contents: [{ uri: 'demo://note', text: 'demo-note-content' }] }),
      );
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await server.connect(transport);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body =
        chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      await transport.handleRequest(req, res, body);
    })();
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const addr = http.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  return {
    url: `http://127.0.0.1:${addr.port}/mcp`,
    calls,
    close: () =>
      new Promise<void>((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}

export async function waitFor(
  fn: () => boolean | Promise<boolean>,
  timeoutMs = 60_000,
  intervalMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export function projectTasksUrl(serverUrl: string, projectId: string): string {
  return `${serverUrl}/app?project=${projectId}&chat=1&pane=tasks`;
}

export async function openPanelTask(page: Page, title: string): Promise<void> {
  const row = page.locator('[data-slot="task-row"]').filter({ hasText: title });
  await pexpect(async () => {
    if (await row.isVisible()) return;
    const panel = page.locator('aside.side-panel').first();
    if (!(await panel.isVisible())) {
      const toggle = page.getByTestId('drawer-toggle');
      if ((await toggle.isVisible()) && (await toggle.getAttribute('aria-expanded')) !== 'true') {
        await toggle.click();
      }
    }
    const collapsedFolds = page.locator('[data-testid^="details-fold-"][aria-expanded="false"]');
    const foldCount = await collapsedFolds.count();
    for (let i = 0; i < foldCount; i += 1) {
      await collapsedFolds.nth(i).click();
      if (await row.isVisible()) return;
    }
    if (await row.isVisible()) return;
    throw new Error(`no Tasks panel row for ${title}`);
  }).toPass({ timeout: 30_000 });
  await row.click();
}

export function updateSessionPolicy(
  server: RealServer,
  set: Partial<Pick<typeof workPolicyTable.$inferInsert, 'skillsAllowlist' | 'secrets'>>,
): void {
  server.db
    .update(workPolicyTable)
    .set(set)
    .where(and(eq(workPolicyTable.teamId, server.teamId), eq(workPolicyTable.use, 'session')))
    .run();
}

export function setDefaultRunner(server: RealServer, machineId: string): void {
  server.db
    .update(teamTable)
    .set({ defaultMachineId: machineId })
    .where(eq(teamTable.id, server.teamId))
    .run();
}
