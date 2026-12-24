import { randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BRAND,
  BROWSER_AUTH_HEADER,
  type MachineDoneBody,
  type MachineStreamEvent,
  maskApiKey,
  type PolicyUse,
  type ProjectRepoKind,
  type RequiredCapabilities,
  type RouteUse,
} from '@cairn/shared';
import type BetterSqlite from 'better-sqlite3';
import { and, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { onTestFinished } from 'vitest';
import webpush from 'web-push';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { makeTestTempDir, releaseTestTempDirs } from '../../../scripts/testing/test-tmpdir.mjs';
import { createApp } from '../src/app.js';
import type { AppContext } from '../src/context.js';
import { type Db, MIGRATIONS_FOLDER, openMemoryDb, warmMemoryDbImage } from '../src/db/client.js';
import {
  apiKey,
  build as buildTable,
  machine as machineTable,
  project as projectTable,
  routingRule,
  todo as todoTable,
  workPolicy,
} from '../src/db/schema.js';
import { seed } from '../src/db/seed.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { createEphemeralSecretBox } from '../src/lib/secret-box.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  type CapturePage,
  createPageThumbnails,
} from '../src/services/conversations/page-thumbnails.js';
import { createPreviewTokenBook } from '../src/services/conversations/preview-tokens.js';
import { newMcpOAuthState } from '../src/services/integrations/mcp-servers.js';
import { createStreamTicketBook } from '../src/services/machines/browser-session.js';
import type { MachineDeps } from '../src/services/machines/machine-deps.js';
import { MachineWakeHub } from '../src/services/machines/machine-wake-hub.js';
import { manualShellsOf } from '../src/services/machines/manual-shell-gateway.js';
import { acceptRunnerAccountChange } from '../src/services/machines/runner-account-changes.js';
import {
  type PiProviderAuthFactory,
  registerServerAccountsForDb,
  ServerAccountsManager,
} from '../src/services/machines/server-host-accounts.js';
import type { VapidKeys } from '../src/services/notifications/push.js';
import { ProviderCredentialStateMachine } from '../src/services/providers/provider-state-machine.js';
import { createProvider } from '../src/services/providers/providers.js';
import { writeTopModels } from '../src/services/providers/top-models.js';
import { ConversationStreamHub, TeamStreamHub } from '../src/services/system/events.js';
import type { BuildDeps } from '../src/services/tasks/builds.js';
import { offlineIconFetch, rejectingGithubFetch } from './network-guard.js';
import { registerServerFileHooks } from './tmpdir-cleanup-setup.js';

warmMemoryDbImage();

/**
 * `onTestFinished` only registers when bootServer is called inside a test. A
 * server booted at module scope or in beforeAll otherwise leaves its temp dirs
 * (homeDir/dataDir among them) behind, and a worker killed before its own
 * hooks run leaves them behind too. Keep a module-level safety net so every
 * allocation is released even when the per-test hook never registered or the
 * test failed.
 */
type ServerCleanup = () => void | Promise<void>;
const liveCleanups = new Set<ServerCleanup>();
const allOwnedDirs = new Set<string>();
let cleanupsAtTestStart = new Set<ServerCleanup>();

async function runCleanup(cleanup: ServerCleanup): Promise<void> {
  try {
    await cleanup();
  } catch {
    // Cleanup must never mask the original test failure.
  }
}

// OAR stream stores lazily recreate `<homeDir>/streams` after a server has
// been disposed, which re-creates the home directory itself. Once released,
// the path is no longer tracked by test-tmpdir, so sweep it directly at the
// end of the file and again at process exit.
function removeRecreatedTempDirs(): void {
  for (const dir of allOwnedDirs) {
    if (!existsSync(dir)) continue;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // A concurrent sweep may have removed it already.
    }
  }
}

if (process.env.VITEST !== undefined) {
  registerServerFileHooks({
    beforeEach: () => {
      cleanupsAtTestStart = new Set(liveCleanups);
    },
    afterEach: async () => {
      for (const cleanup of [...liveCleanups]) {
        if (!cleanupsAtTestStart.has(cleanup)) await runCleanup(cleanup);
      }
    },
    afterAll: async () => {
      for (const cleanup of [...liveCleanups]) await runCleanup(cleanup);
      liveCleanups.clear();
      removeRecreatedTempDirs();
      allOwnedDirs.clear();
    },
  });
}

process.once('exit', () => {
  removeRecreatedTempDirs();
});

export interface LegacyWorldIds {
  userId: string;
  teamId: string;
}

export function insertLegacyUserAndTeam(
  sqlite: { prepare(sql: string): { run(...args: unknown[]): unknown } },
  ids: LegacyWorldIds,
): LegacyWorldIds {
  sqlite
    .prepare('INSERT INTO user (id, displayName, avatarUrl) VALUES (?, ?, ?)')
    .run(ids.userId, 'Owner', null);
  sqlite
    .prepare('INSERT INTO team (id, name, createdAt, plan, avatarStyle) VALUES (?, ?, ?, ?, ?)')
    .run(ids.teamId, 'Legacy team', 1, 'free', 'notionist');
  return ids;
}

export function bootServer(
  opts: {
    db?: Db;
    pingIntervalMs?: number;
    offlineGraceMs?: number;
    claimHoldMs?: number;
    reposDir?: string;
    attachmentsDir?: string;
    skillsDir?: string;
    skillSourcesPath?: string;
    homeDir?: string;
    dataDir?: string;
    workspacesDir?: string;
    resolveWorkspacesDir?: () => string;
    skillImportFetch?: AppContext['skillImportFetch'];
    skillImportTimeoutMs?: number;
    skillTrash?: AppContext['skillTrash'];
    runnerPackagesDir?: string;
    githubFetch?: AppContext['githubFetch'];
    githubBaseFetch?: AppContext['githubBaseFetch'];
    githubAppTokenSocket?: AppContext['githubAppTokenSocket'];
    githubAppIdentity?: AppContext['githubAppIdentity'];
    logger?: AppContext['logger'];
    oauthClient?: AppContext['oauthClient'];
    oauthFetch?: AppContext['oauthFetch'];
    providerTestFetch?: AppContext['providerTestFetch'];
    webSearchFetch?: AppContext['webSearchFetch'];
    providerTestTimeoutMs?: number;
    authToken?: string | null;
    loopbackOwner?: boolean;
    ownerChannel?: AppContext['ownerChannel'];
    accessVerifier?: AppContext['accessVerifier'];
    clerkAuth?: AppContext['clerkAuth'];
    vapidKeys?: VapidKeys | null;
    webOrigin?: string;
    trustedProxies?: AppContext['trustedProxies'];
    pushEndpointHosts?: ReadonlySet<string>;
    mcpFetch?: AppContext['mcpFetch'];
    mcpIconFetch?: AppContext['mcpIconFetch'];
    mcpDnsLookupFn?: AppContext['mcpDnsLookupFn'];
    mcpGithubApp?: AppContext['mcpGithubApp'];
    oauthRelayFetch?: AppContext['oauthRelayFetch'];
    deployRecordPath?: string;
    hostUpdate?: AppContext['hostUpdate'];
    releaseWatcher?: AppContext['releaseWatcher'];
    capturePage?: CapturePage;
    remote?: Partial<NonNullable<AppContext['remote']>>;
    im?: AppContext['im'];
    machineHub?: MachineWakeHub;
    oarHandoffSummarize?: AppContext['oarHandoffSummarize'];
    piProviderAuthFactory?: PiProviderAuthFactory;
  } = {},
) {
  const db = opts.db ?? openMemoryDb();
  const { user, team } = seed(db);
  const hub = new TeamStreamHub();
  const machineHub = opts.machineHub ?? new MachineWakeHub(opts.offlineGraceMs);
  const convHub = new ConversationStreamHub();
  const secretBox = createEphemeralSecretBox();
  const generatedVapidKeys = webpush.generateVAPIDKeys();
  const vapidKeys =
    opts.vapidKeys === undefined
      ? {
          ...generatedVapidKeys,
          subject: 'https://cairne.org',
          webOrigin: opts.webOrigin ?? 'https://cairn.local',
        }
      : opts.vapidKeys;
  const ownedDirs: string[] = [];
  const takeDir = (prefix: string): string => {
    const dir = makeTestTempDir(prefix);
    ownedDirs.push(dir);
    allOwnedDirs.add(dir);
    return dir;
  };
  const reposDir = opts.reposDir ?? takeDir('server-repos-');
  const attachmentsDir = opts.attachmentsDir ?? takeDir('server-att-');
  const skillsDir = opts.skillsDir ?? takeDir('server-skills-');
  const skillSourcesPath =
    opts.skillSourcesPath ?? join(takeDir('skill-sources-'), 'skill-sources.json');
  const homeDir = opts.homeDir ?? takeDir('server-home-');
  const dataDir = opts.dataDir ?? takeDir('server-data-');
  const workspacesDir = opts.workspacesDir ?? takeDir('server-workspaces-');
  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    liveCleanups.delete(dispose);
    releaseTestTempDirs(ownedDirs.splice(0));
  };
  const oauthStates: AppContext['oauthStates'] = new Map();
  const mcpOAuthState = newMcpOAuthState();
  const githubConnectionDeviceStates: AppContext['githubConnectionDeviceStates'] = new Map();
  liveCleanups.add(dispose);
  try {
    let appContext!: AppContext;
    const serverAccounts = new ServerAccountsManager({
      dataDir,
      hub,
      ...(opts.piProviderAuthFactory !== undefined
        ? { piProviderAuthFactory: opts.piProviderAuthFactory }
        : {}),
      onAccountsChanged: () => {
        void appContext?.oarCoordinatorSupervisor?.disposeAll();
      },
    });
    registerServerAccountsForDb(db, serverAccounts);
    appContext = {
      serverAccounts,
      remote: {
        environmentId: '0f9d3a52-6c1e-4b7a-9d3e-5a1c2b4d6e80',
        listenHost: '127.0.0.1',
        listenPort: 8787,
        tailscaleServeStatus: async () => null,
        ...opts.remote,
      },
      db,
      hub,
      machineHub,
      convHub,
      secretBox,
      vapidKeys,
      providerCredentialStateMachine: new ProviderCredentialStateMachine(db),
      ...(opts.pushEndpointHosts !== undefined
        ? { pushEndpointHosts: opts.pushEndpointHosts }
        : {}),
      user,
      team,
      ...(opts.im !== undefined ? { im: opts.im } : {}),
      ...(opts.oarHandoffSummarize !== undefined
        ? { oarHandoffSummarize: opts.oarHandoffSummarize }
        : {}),
      pingIntervalMs: opts.pingIntervalMs ?? 3_600_000,
      claimHoldMs: opts.claimHoldMs ?? 250,
      streamTickets: createStreamTicketBook(),
      previewTokens: createPreviewTokenBook(),
      manualShells: manualShellsOf({
        db,
        machineHub,
        secretBox,
      }),
      enrollments: new Map(),
      oauthStates,
      mcpOAuthRelayFlows: new Map(),
      ...(opts.oauthRelayFetch !== undefined ? { oauthRelayFetch: opts.oauthRelayFetch } : {}),
      githubConnectionDeviceStates,
      mcpOAuthState,
      oauthClient: opts.oauthClient ?? null,
      ...(opts.oauthFetch !== undefined ? { oauthFetch: opts.oauthFetch } : {}),
      ...(opts.providerTestFetch !== undefined
        ? { providerTestFetch: opts.providerTestFetch }
        : {}),
      ...(opts.webSearchFetch !== undefined ? { webSearchFetch: opts.webSearchFetch } : {}),
      ...(opts.providerTestTimeoutMs === undefined
        ? {}
        : { providerTestTimeoutMs: opts.providerTestTimeoutMs }),
      githubFetch: opts.githubFetch ?? rejectingGithubFetch,
      ...(opts.githubBaseFetch !== undefined ? { githubBaseFetch: opts.githubBaseFetch } : {}),
      ...(opts.githubAppTokenSocket !== undefined
        ? { githubAppTokenSocket: opts.githubAppTokenSocket }
        : {}),
      ...(opts.githubAppIdentity !== undefined
        ? { githubAppIdentity: opts.githubAppIdentity }
        : {}),
      ...(opts.logger !== undefined ? { logger: opts.logger } : {}),
      ...(opts.skillImportFetch !== undefined ? { skillImportFetch: opts.skillImportFetch } : {}),
      ...(opts.skillImportTimeoutMs !== undefined
        ? { skillImportTimeoutMs: opts.skillImportTimeoutMs }
        : {}),
      ...(opts.skillTrash !== undefined ? { skillTrash: opts.skillTrash } : {}),
      reposDir,
      attachmentsDir,
      pageThumbnails: createPageThumbnails({ attachmentsDir, capture: opts.capturePage }),
      ...(opts.deployRecordPath !== undefined ? { deployRecordPath: opts.deployRecordPath } : {}),
      ...(opts.hostUpdate !== undefined ? { hostUpdate: opts.hostUpdate } : {}),
      ...(opts.releaseWatcher !== undefined ? { releaseWatcher: opts.releaseWatcher } : {}),
      skillsDir,
      skillSourcesPath,
      homeDir,
      dataDir,
      get workspacesDir() {
        return opts.resolveWorkspacesDir?.() ?? workspacesDir;
      },
      ...(opts.runnerPackagesDir !== undefined
        ? { runnerPackagesDir: opts.runnerPackagesDir }
        : {}),
      ...(opts.webOrigin !== undefined ? { webOrigin: opts.webOrigin } : {}),
      ...(opts.trustedProxies !== undefined ? { trustedProxies: opts.trustedProxies } : {}),
      authToken: opts.authToken ?? null,
      ...(opts.loopbackOwner !== undefined ? { loopbackOwner: opts.loopbackOwner } : {}),
      ownerChannel: opts.ownerChannel,
      accessVerifier: opts.accessVerifier ?? null,
      clerkAuth: opts.clerkAuth ?? null,
      ...(opts.mcpFetch !== undefined ? { mcpFetch: opts.mcpFetch } : {}),
      mcpIconFetch: opts.mcpIconFetch ?? offlineIconFetch,
      ...(opts.mcpDnsLookupFn !== undefined ? { mcpDnsLookupFn: opts.mcpDnsLookupFn } : {}),
      ...(opts.mcpGithubApp !== undefined ? { mcpGithubApp: opts.mcpGithubApp } : {}),
    };
    const app = createApp(appContext, opts.logger);
    const rawRequest = app.request.bind(app);
    app.request = ((
      input: Parameters<typeof app.request>[0],
      init?: RequestInit,
      ...rest: unknown[]
    ) => {
      const target =
        new Headers(init?.headers).get('x-cairn-raw-send') === '1' || typeof input !== 'string'
          ? input
          : stampMachineClaimPath(db, input);
      const forward = (next: RequestInit | undefined) => rawRequest(target, next, ...(rest as []));
      if (init?.method !== 'POST' || typeof init.body !== 'string' || typeof input !== 'string') {
        return forward(init);
      }
      if (new Headers(init.headers).get('x-cairn-raw-send') === '1') return forward(init);
      try {
        const parsed = JSON.parse(init.body) as unknown;
        const stamped = stampPersonSendBody(input.split('?')[0] ?? input, parsed);
        if (stamped === parsed) return forward(init);
        return forward({ ...init, body: JSON.stringify(stamped) });
      } catch {
        return forward(init);
      }
    }) as typeof app.request;
    try {
      onTestFinished(dispose);
    } catch {
      void 0;
    }
    return {
      app,
      ctx: appContext,
      db,
      hub,
      machineHub,
      convHub,
      secretBox,
      vapidKeys,
      user,
      team,
      reposDir,
      attachmentsDir,
      skillsDir,
      skillSourcesPath,
      homeDir,
      dataDir,
      workspacesDir,
      oauthStates,
      mcpOAuthRelayFlows: new Map(),
      ...(opts.oauthRelayFetch !== undefined ? { oauthRelayFetch: opts.oauthRelayFetch } : {}),
      githubConnectionDeviceStates,
      mcpOAuthState,
      discloseLocalPath: true,
      svc: {
        db,
        hub,
        machineHub,
        convHub,
        user,
        box: secretBox,
        reposDir,
        skillsDir,
        homeDir,
        dataDir,
        workspacesDir,
        vapidKeys,
        githubFetch: opts.githubFetch ?? rejectingGithubFetch,
        oarWorkers: () => oarWorkerDispatchOf(appContext),
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

export function createTestApiKey(
  deps: { db: Db },
  input: {
    teamId: string;
    name?: string | null;
    gitAccess: boolean;
    mcpAccess: boolean;
    machineAccess?: boolean;
    toolGrants: { read: string[]; write: string[] };
    plaintext?: string;
    claimGeneration?: number | null;
  },
) {
  const plaintext =
    input.plaintext ?? `${BRAND.apiKeyPrefix}${randomBytes(24).toString('base64url')}`;
  const id = newRecordId();
  const createdAt = nowMs();
  const masked = maskApiKey(plaintext);
  deps.db
    .insert(apiKey)
    .values({
      id,
      teamId: input.teamId,
      name: input.name ?? null,
      keyHash: sha256Hex(plaintext),
      masked,
      gitAccess: input.gitAccess,
      mcpAccess: input.mcpAccess,
      machineAccess: input.machineAccess ?? false,
      toolGrants: input.toolGrants,
      claimGeneration: input.claimGeneration ?? null,
      createdAt,
    })
    .run();
  return {
    id,
    teamId: input.teamId,
    name: input.name ?? null,
    masked,
    gitAccess: input.gitAccess,
    mcpAccess: input.mcpAccess,
    machineAccess: input.machineAccess ?? false,
    toolGrants: input.toolGrants,
    createdAt,
    plaintext,
  };
}

export async function issueApiKey(s: ReturnType<typeof bootServer>): Promise<string> {
  return createTestApiKey(s, {
    teamId: s.team.id,
    name: 'MACHINE_BOOTSTRAP',
    gitAccess: false,
    mcpAccess: false,
    machineAccess: true,
    toolGrants: { read: [], write: [] },
  }).plaintext;
}

export type TestServer = ReturnType<typeof bootServer>;

export function ownBuildConversation(s: TestServer, conversationId: string, seqNum = 1): void {
  const now = nowMs();
  const projectId = `proj-${conversationId}`;
  const todoId = `todo-${conversationId}`;
  s.db
    .insert(projectTable)
    .values({
      id: projectId,
      name: projectId,
      teamId: s.team.id,
      repoKind: 'github',
      githubRepo: `a/${projectId}`,
    })
    .run();
  s.db
    .insert(todoTable)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId,
      title: todoId,
      spec: '',
      phase: 'todo',
      phaseAt: now,
      seqNum,
    })
    .run();
  s.db
    .insert(buildTable)
    .values({ id: conversationId, todoId, withPlan: false, triggerSource: 'user', createdAt: now })
    .run();
}

const jsonHeaders = { 'content-type': 'application/json' };

let personSendStamp = 0;

export function stampPersonSendBody(path: string, body: unknown): unknown {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return body;
  const record = body as Record<string, unknown>;
  if (record.clientMessageId !== undefined || typeof record.queuedMessageId === 'string')
    return body;
  const bare = path.split('?')[0] ?? path;
  const send = bare.endsWith('/chief/threads') || /\/conversations\/[^/]+\/messages$/.test(bare);
  if (!send) return body;
  personSendStamp += 1;
  return { ...record, clientMessageId: `test-send-${personSendStamp}` };
}

export function req(app: Hono, method: string, path: string, body?: unknown): Promise<Response> {
  return Promise.resolve(
    app.request(path, {
      method,
      headers: body !== undefined ? jsonHeaders : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  );
}

export function redeemTestPairing(app: Hono, code: string, name: string): Promise<Response> {
  return Promise.resolve(
    app.request('/api/remote/pair', {
      method: 'POST',
      headers: { ...jsonHeaders, [BROWSER_AUTH_HEADER]: '1' },
      body: JSON.stringify({ code, name }),
    }),
  );
}

export async function postProject(
  app: Hono,
  name = 'demo',
  opts: { repoKind?: ProjectRepoKind; localPath?: string } = {},
): Promise<string> {
  const res = await req(app, 'POST', '/api/projects', {
    name,
    ...(opts.repoKind !== undefined ? { repoKind: opts.repoKind } : {}),
    ...(opts.localPath !== undefined ? { localPath: opts.localPath } : {}),
  });
  if (res.status !== 201) throw new Error(`postProject: ${res.status}`);
  const body = (await res.json()) as { id: string };
  return body.id;
}

export function insertGitApiKey(s: TestServer, secret: string): string {
  const id = newRecordId();
  s.db
    .insert(apiKey)
    .values({
      id,
      teamId: s.team.id,
      name: 'git-e2e',
      gitAccess: true,
      mcpAccess: false,
      machineAccess: false,
      toolGrants: { read: [], write: [] },
      keyHash: sha256Hex(secret),
      masked: `${secret.slice(0, 12)}…`,
      createdAt: Date.now(),
    })
    .run();
  return id;
}

export async function openStream(app: Hono, teamId: string) {
  return openSse(app, `/api/teams/${teamId}/stream`);
}

export async function openConvStream(app: Hono, conversationId: string) {
  return openSse(app, `/api/conversations/${conversationId}/stream`);
}

async function openSse(app: Hono, path: string) {
  const ctrl = new AbortController();
  const res = await app.request(path, { signal: ctrl.signal });
  if (!res.body) throw new Error('stream response has no body');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const pending: unknown[] = [];

  async function pump(deadline: number): Promise<void> {
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += decoder.decode(value, { stream: true });
      let idx = buf.indexOf('\n\n');
      while (idx >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of frame.split('\n')) {
          if (line.startsWith('data:')) pending.push(JSON.parse(line.slice(5).trim()));
        }
        idx = buf.indexOf('\n\n');
      }
      if (pending.length > 0) return;
    }
  }

  return {
    async next(
      match: (ev: Record<string, unknown>) => boolean,
      timeoutMs = 3000,
    ): Promise<Record<string, unknown>> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const hit = pending.findIndex((ev) => match(ev as Record<string, unknown>));
        if (hit >= 0) return pending.splice(hit, 1)[0] as Record<string, unknown>;
        await pump(deadline);
        if (
          pending.findIndex((ev) => match(ev as Record<string, unknown>)) < 0 &&
          Date.now() >= deadline
        ) {
          throw new Error(`stream timeout waiting for event (buffered ${pending.length})`);
        }
      }
    },
    close(): void {
      ctrl.abort();
      void reader.cancel().catch(() => {});
    },
  };
}

export const subscriptionClaudeReport = {
  installed: true,
  hostname: 'test',
  models: [],
  auth: { state: 'logged-in', method: 'claude.ai', provider: 'firstParty' },
} satisfies import('@cairn/shared').ClaudeCodeReport;

export function insertClaudeSubscription(
  s: Pick<TestServer, 'db' | 'secretBox' | 'team'> & Partial<Pick<TestServer, 'user'>>,
  opts: { label?: string; expiresAt?: number | null } = {},
): string {
  const signedIn =
    opts.expiresAt === undefined || opts.expiresAt === null || opts.expiresAt > nowMs();
  const rows = s.db.select().from(machineTable).where(eq(machineTable.teamId, s.team.id)).all();
  const accountId = `acct-${randomUUID().slice(0, 8)}`;
  if (rows.length === 0) {
    const id = `machine-claude-${randomUUID().slice(0, 8)}`;
    s.db
      .insert(machineTable)
      .values({
        id,
        teamId: s.team.id,
        name: opts.label ?? 'claude-runner',
        online: true,
        tokenHash: sha256Hex(`tok-${id}`),
        latestCliVersion: '0.2.0',
        kind: 'remote',
        claudeCodeReport: {
          installed: true,
          hostname: 'claude-runner',
          models: [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }],
        },
        capabilities: {
          mcpServers: [],
          skills: [],
          accounts: {
            claude: {
              activeAccountId: accountId,
              accounts: [
                {
                  id: accountId,
                  label: opts.label ?? 'Team subscription',
                  state: signedIn ? 'signed-in' : 'expired',
                  paused: false,
                },
              ],
            },
          },
        },
      })
      .run();
    return accountId;
  }
  for (const row of rows) {
    s.db
      .update(machineTable)
      .set({
        capabilities: {
          ...(row.capabilities ?? { mcpServers: [], skills: [] }),
          accounts: {
            ...row.capabilities?.accounts,
            claude: {
              activeAccountId: accountId,
              accounts: [
                {
                  id: accountId,
                  label: opts.label ?? 'Team subscription',
                  state: signedIn ? 'signed-in' : 'expired',
                  paused: false,
                },
              ],
            },
          },
        },
      })
      .where(eq(machineTable.id, row.id))
      .run();
  }
  return accountId;
}

export function insertDevinSubscription(
  s: Pick<TestServer, 'db' | 'secretBox' | 'team'> & Partial<Pick<TestServer, 'user'>>,
  opts: { label?: string; expiresAt?: number | null; token?: string } = {},
): string {
  return createProvider(
    { db: s.db, box: s.secretBox },
    {
      teamId: s.team.id,
      createdBy: s.user?.id ?? 'test-user',
      body: {
        providerId: 'devin',
        label: opts.label ?? 'Devin subscription',
        baseUrl: 'https://api.cognition.ai/v1',
        api: 'openai-completions',
        authHeader: true,
        models: [],
        apiKey: opts.token ?? `cog_test_${randomUUID()}`,
      },
    },
  ).id;
}

export function insertAntigravitySubscription(
  s: Pick<TestServer, 'db' | 'secretBox' | 'team'> & Partial<Pick<TestServer, 'user'>>,
  opts: { label?: string; expiresAt?: number | null; token?: string | null } = {},
): string {
  if (opts.token && !opts.token.startsWith('oauth-personal:')) {
    return createProvider(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        createdBy: s.user?.id ?? 'test-user',
        body: {
          providerId: 'google',
          label: opts.label ?? 'Gemini Key',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          api: 'openai-completions',
          authHeader: false,
          models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
          apiKey: opts.token,
        },
      },
    ).id;
  }
  return `ag-${randomUUID().slice(0, 8)}`;
}

export function deliverCodeStep(
  _deps: BuildDeps,
  _todoId: string,
  _opts: { hasChanges?: boolean; attachPr?: { prNumber: number; prUrl: string } } = {},
): { buildId: string; stepId: string } {
  throw new Error('deliverCodeStep is retired: the legacy step surface was dropped in stage 1B-2');
}

export function stampMachineClaimPath(db: Db, path: string): string {
  // The legacy `step` table is retired, so no claim generation can be read
  // back from server state; leave the path untouched.
  void db;
  return path;
}

export async function finishStepForClaim(
  _deps: MachineDeps,
  _machineId: string,
  _stepId: string,
  _body: MachineDoneBody,
): Promise<void> {
  throw new Error(
    'finishStepForClaim is retired: the legacy step surface was dropped in stage 1B-2',
  );
}

export function insertMachine(
  s: TestServer,
  opts: {
    name?: string;
    kind?: 'local' | 'remote';
    claudeCodeReport?: import('@cairn/shared').ClaudeCodeReport | null;
    capabilities?: import('@cairn/shared').MachineCapabilities | null;
  } = {},
): string {
  const id = opts.name
    ? `machine-${opts.name}`
    : `machine-${Math.random().toString(36).slice(2, 10)}`;
  s.db
    .insert(machineTable)
    .values(
      readyMachine({
        id,
        teamId: s.team.id,
        name: opts.name ?? 'test-machine',
        ...(opts.kind !== undefined ? { kind: opts.kind } : {}),
        online: true,
        claudeCodeReport: opts.claudeCodeReport ?? null,
        ...(opts.capabilities !== undefined ? { capabilities: opts.capabilities } : {}),
      }),
    )
    .run();
  return id;
}

function sqliteValue(value: unknown): unknown {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Date) return value.getTime();
  if (value !== null && typeof value === 'object') return JSON.stringify(value);
  return value;
}

export function insertMachineIntoOldSchema(sqlite: BetterSqlite.Database, teamId: string): string {
  const id = `machine-${Math.random().toString(36).slice(2, 10)}`;
  const row: Record<string, unknown> = readyMachine({
    id,
    teamId,
    name: 'test-machine',
    online: true,
    claudeCodeReport: null,
  });
  const columns = new Set(
    (sqlite.prepare('PRAGMA table_info(machine)').all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  const entries = Object.entries(row).filter(
    ([key, value]) => columns.has(key) && value !== undefined,
  );
  sqlite
    .prepare(
      `INSERT INTO machine (${entries.map(([key]) => `"${key}"`).join(', ')}) VALUES (${entries
        .map(() => '?')
        .join(', ')})`,
    )
    .run(...entries.map(([, value]) => sqliteValue(value)));
  return id;
}

export function stepRowsRaw(_sqlite: BetterSqlite.Database): Record<string, unknown>[] {
  throw new Error('stepRowsRaw is retired: the legacy step table was dropped in stage 1B-2');
}

export function insertStepIntoOldSchema(
  _sqlite: BetterSqlite.Database,
  _rows: Record<string, unknown>[],
): void {
  throw new Error(
    'insertStepIntoOldSchema is retired: the legacy step table was dropped in stage 1B-2',
  );
}

export function insertBuildIntoOldSchema(
  sqlite: BetterSqlite.Database,
  rows: Record<string, unknown>[],
): void {
  const columns = new Set(
    (sqlite.prepare('PRAGMA table_info(build)').all() as { name: string }[]).map(
      (column) => column.name,
    ),
  );
  for (const row of rows) {
    const entries = Object.entries(row).filter(
      ([key, value]) => columns.has(key) && value !== undefined,
    );
    sqlite
      .prepare(
        `INSERT INTO build (${entries.map(([key]) => `"${key}"`).join(', ')}) VALUES (${entries
          .map(() => '?')
          .join(', ')})`,
      )
      .run(...entries.map(([, value]) => sqliteValue(value)));
  }
}

export interface RouteSeed {
  id?: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string | null;
  machineId?: string | null;
  requiredCapabilities?: RequiredCapabilities | null;
}

export function seedRoute(s: TestServer, use: RouteUse, opts: RouteSeed = {}): string {
  const existing = s.db
    .select()
    .from(routingRule)
    .where(and(eq(routingRule.teamId, s.team.id), eq(routingRule.use, use)))
    .get();
  const values = {
    provider: opts.provider ?? 'claude-code',
    modelId: opts.modelId ?? 'claude-sonnet-5-5',
    thinkingLevel: opts.thinkingLevel ?? null,
    machineId: opts.machineId ?? null,
    requiredCapabilities: opts.requiredCapabilities ?? null,
    updatedAt: Date.now(),
  };
  if (existing !== undefined) {
    s.db.update(routingRule).set(values).where(eq(routingRule.id, existing.id)).run();
    return existing.id;
  }
  const id = opts.id ?? newRecordId();
  s.db
    .insert(routingRule)
    .values({ id, teamId: s.team.id, use, ...values, createdAt: Date.now() })
    .run();
  return id;
}

export interface PolicySeed {
  tools?: string[];
  skillsAllowlist?: string[] | null;
  defaultSkill?: string | null;
  secrets?: string[];
}

export function seedPolicy(s: TestServer, use: PolicyUse, opts: PolicySeed = {}): void {
  const values = {
    tools: opts.tools ?? [],
    skillsAllowlist: opts.skillsAllowlist ?? null,
    defaultSkill: opts.defaultSkill ?? null,
    secrets: opts.secrets ?? [],
    updatedAt: Date.now(),
  };
  const existing = s.db
    .select()
    .from(workPolicy)
    .where(and(eq(workPolicy.teamId, s.team.id), eq(workPolicy.use, use)))
    .get();
  if (existing !== undefined) {
    s.db.update(workPolicy).set(values).where(eq(workPolicy.id, existing.id)).run();
    return;
  }
  s.db
    .insert(workPolicy)
    .values({
      id: newRecordId(),
      teamId: s.team.id,
      use,
      ...values,
      mcpServers: [],
      createdAt: Date.now(),
    })
    .run();
}

export interface TaskModelSeed extends PolicySeed {
  provider?: string;
  modelId?: string;
}

export function seedTaskModel(s: TestServer, opts: TaskModelSeed = {}): void {
  seedPolicy(s, 'session', opts);
  writeTopModels(s.db, s.team.id, [
    {
      provider: opts.provider ?? 'claude-code',
      modelId: opts.modelId ?? 'claude-sonnet-5-5',
      thinkingLevel: null,
    },
  ]);
}

export function machineIdByName(s: TestServer, name: string): string {
  const row = s.db.select().from(machineTable).where(eq(machineTable.name, name)).get();
  if (row === undefined) throw new Error(`machineIdByName: ${name} 不在库里`);
  return row.id;
}

export function withVerification(plan: string): string {
  return `Kind: fix\n${plan}\n\n## Verification\n- \`pnpm test\` 通过\n`;
}

export async function enrollConnectorRunner(
  s: TestServer,
  name: string,
  connectors: boolean,
  localServers: string[] = [],
): Promise<{ machineId: string; token: string }> {
  const apiKey = await issueApiKey(s);
  const res = await s.app.request('/api/machine/enroll', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      teamId: s.team.id,
      name,
      cliVersion: '0.3.0',
      capabilities: {
        mcpServers: localServers,
        skills: [],
        ...(connectors ? { mcpConnectors: true } : {}),
      },
    }),
  });
  const body = (await res.json()) as { machineId: string; token: string };
  s.db
    .update(machineTable)
    .set({ online: true, latestCliVersion: '0.3.0' })
    .where(eq(machineTable.id, body.machineId))
    .run();
  return body;
}

export function queueConnectorStep(_s: TestServer, _projectId: string, _machineId: string): string {
  throw new Error('queueConnectorStep is retired: the legacy step table was dropped in stage 1B-2');
}

export function runnerConfirmingAccountChanges(
  s: Pick<TestServer, 'machineHub' | 'team'>,
  machineId: string,
): { frames: MachineStreamEvent[]; release: () => void } {
  const frames: MachineStreamEvent[] = [];
  const release = s.machineHub.subscribeMachine(s.team.id, machineId, (frame) => {
    frames.push(frame);
    if (!('requestId' in frame) || typeof frame.requestId !== 'string') return;
    if (!frame.type.startsWith('machine.account.')) return;
    const requestId = frame.requestId;
    queueMicrotask(() => {
      acceptRunnerAccountChange(s.machineHub, machineId, requestId, {
        connectionId: s.machineHub.connectionId(machineId) ?? '',
        result: { status: 'done' },
      });
    });
  });
  return { frames, release };
}

export function migrationsBefore(dir: string, tag: string): string {
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'));
  const entries = journal.entries as { tag: string }[];
  const cut = entries.findIndex((entry) => entry.tag === tag);
  if (cut <= 0) throw new Error(`no migration tagged ${tag}`);
  const kept = entries.slice(0, cut);
  const prior = join(dir, 'prior');
  mkdirSync(join(prior, 'meta'), { recursive: true });
  writeFileSync(join(prior, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: kept }));
  for (const entry of kept) {
    copyFileSync(join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), join(prior, `${entry.tag}.sql`));
  }
  return prior;
}

export function machineToken(s: TestServer, machineId: string): string {
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({ tokenHash: sha256Hex(token) })
    .where(eq(machineTable.id, machineId))
    .run();
  return token;
}

export function machineHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

export function ownerHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}
