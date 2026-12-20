import type { Page, Route } from '@playwright/test';
import { type MockState, mockLive, TEAM } from './chief-home-mock';

// A fake Cairn server that plays the runner accounts contract: s119 (`capabilities.accounts` on each machine, the
// `…/accounts/:vendor/{active,move-sessions,order,:accountId}` routes, the team's `accountSwitchRunningSessions`) and
// s123 (the login relay under `…/accounts/:vendor/login` and `…/accounts/logins/:loginId`, pushed as `account_login`
// team stream events). `automaticAccountSwitching` on the team record is the s125 proposal. The server is an account
// host too (s127): `serverAccounts` answers `GET …/machines/server/accounts`, and the same routes take `server` as the id.

export const NOW = Date.now();
const HOUR = 3_600_000;

type Vendor =
  | 'claude'
  | 'codex'
  | 'devin'
  | 'opencode'
  | 'antigravity'
  | 'codebuddy'
  | 'xai'
  | 'copilot'
  | 'doubao';

export interface Account {
  id: string;
  label: string;
  identity?: string;
  state: 'signed-in' | 'signed-out' | 'expired' | 'limited' | 'suspended' | 'unknown';
  appealUrl?: string;
  hostLogin?: boolean;
  plan?: string;
  usage?: {
    windows: {
      name: string;
      id?: string;
      durationMs?: number;
      scope?: { kind: 'account' } | { kind: 'model' | 'models'; name: string };
      usedPercent: number;
      resetsAt?: string;
    }[];
    updatedAt: number;
  };
  paused: boolean;
  limitedUntil?: number;
}

export interface Slot {
  activeAccountId: string | null;
  accounts: Account[];
  detected?: { identity?: string };
  canSignIn?: boolean;
}

export interface Machine {
  id: string;
  name: string;
  kind: 'remote' | 'local';
  online: boolean;
  lastSeenAt: number | null;
  hostname?: string;
  capabilities?: { accounts?: Partial<Record<Vendor, Slot>> };
}

export interface RunningSession {
  sessionId: string;
  title: string;
  busy: boolean;
  movable: boolean;
  reason?: string;
}

export interface LoginState {
  machineId: string;
  vendor: Vendor;
  loginId: string;
  state: 'starting' | 'open-url' | 'enter-code' | 'scan' | 'completed' | 'failed' | 'cancelled';
  qr?: string;
  url?: string;
  userCode?: string;
  accountId?: string;
  error?: string;
}

export interface Call {
  method: string;
  path: string;
  search: string;
  body: unknown;
}

export interface AccountsServer {
  machines: Machine[];
  /** The Coordinator's own accounts on the server (s127); absent, the route answers as an older server does. */
  serverAccounts?: Partial<Record<Vendor, Slot>>;
  team: { accountSwitchRunningSessions: 'ask' | 'restart' | 'keep'; automaticAccountSwitching?: boolean };
  /** Sessions still on the previous account when a vendor's active account changes, by `machineId:vendor`. */
  running: Record<string, RunningSession[]>;
  /** Status codes to answer with instead of success, by route name. */
  fail: Partial<Record<'active' | 'move' | 'patch' | 'order' | 'delete' | 'team' | 'login', number>>;
  refuse: Partial<Record<'delete', { error: string; reason: string }>>;
  hold: Partial<Record<'delete', Promise<void>>>;
  logins: Record<string, LoginState>;
  calls: Call[];
  onLookForLogins?: () => void;
  onLogin?: (loginId: string) => void;
}

const iso = (ms: number) => new Date(ms).toISOString();

export const omarchyClaude = (): Slot => ({
  activeAccountId: 'personal',
  accounts: [
    {
      id: 'work',
      label: '工作',
      identity: 'work@example.com',
      plan: 'Max',
      state: 'signed-in',
      paused: false,
      usage: {
        windows: [
          { name: 'five_hour', usedPercent: 45, resetsAt: iso(NOW + 2 * HOUR) },
          { name: 'seven_day', usedPercent: 82, resetsAt: iso(NOW + 72 * HOUR) },
        ],
        updatedAt: NOW - 60_000,
      },
    },
    {
      id: 'personal',
      label: '个人',
      identity: 'me@example.com',
      plan: 'Pro',
      state: 'limited',
      paused: false,
      limitedUntil: NOW + 2 * HOUR,
      usage: {
        windows: [
          { name: 'five_hour', usedPercent: 100, resetsAt: iso(NOW + 2 * HOUR) },
          { name: 'seven_day', usedPercent: 93, resetsAt: iso(NOW + 96 * HOUR) },
        ],
        updatedAt: NOW - 60_000,
      },
    },
    { id: 'old', label: '旧号', identity: 'old@example.com', state: 'expired', paused: false },
    { id: 'spare', label: '备用', state: 'signed-out', paused: false },
    {
      id: 'held',
      label: '留着',
      state: 'signed-in',
      paused: true,
      usage: { windows: [{ name: 'five_hour', usedPercent: 10 }], updatedAt: NOW - 60_000 },
    },
    { id: 'fresh', label: '新号', state: 'unknown', paused: false },
  ],
});

export const OMARCHY: Machine = {
  id: 'm-omarchy',
  name: 'omarchy',
  kind: 'remote',
  online: true,
  lastSeenAt: NOW,
  hostname: 'omarchy.tail',
  capabilities: {
    accounts: {
      claude: omarchyClaude(),
      codex: {
        activeAccountId: 'codex-main',
        accounts: [
          {
            id: 'codex-main',
            label: 'codex@example.com',
            identity: 'codex@example.com',
            state: 'signed-in',
            paused: false,
            usage: { windows: [{ name: 'five_hour', usedPercent: 20 }], updatedAt: NOW },
          },
        ],
      },
    },
  },
};

export const MINI: Machine = {
  id: 'm-mini',
  name: 'mac-mini',
  kind: 'local',
  online: false,
  lastSeenAt: NOW - 3 * HOUR,
  capabilities: {
    accounts: {
      claude: {
        activeAccountId: 'team',
        accounts: [{ id: 'team', label: '团队号', state: 'signed-in', paused: false }],
      },
    },
  },
};

export const BUILDBOX: Machine = {
  id: 'm-build',
  name: 'buildbox',
  kind: 'remote',
  online: true,
  lastSeenAt: NOW,
  hostname: 'buildbox.tail',
};

export function accountsServer(over: Partial<AccountsServer> = {}): AccountsServer {
  return {
    machines: structuredClone([OMARCHY, MINI, BUILDBOX]),
    team: { accountSwitchRunningSessions: 'ask' },
    running: {},
    fail: {},
    refuse: {},
    hold: {},
    logins: {},
    calls: [],
    ...over,
  };
}

const ACCOUNTS = /^\/api\/teams\/t1\/machines\/([^/]+)\/accounts\/(.+)$/;

function slotOf(server: AccountsServer, machineId: string, vendor: string): Slot | undefined {
  if (machineId === 'server') return server.serverAccounts?.[vendor as Vendor];
  return server.machines.find((m) => m.id === machineId)?.capabilities?.accounts?.[vendor as Vendor];
}

/** Routes the accounts contract; returns undefined for any other path so the caller's own routes run. */
export function accountsRoutes(
  server: AccountsServer,
  path: string,
  route: Route,
  json: (body: unknown, status?: number) => Promise<void>,
): Promise<void> | undefined {
  const request = route.request();
  const method = request.method();
  const body = method === 'GET' ? undefined : (request.postDataJSON() as unknown);
  const search = new URL(request.url()).search;
  if (path === '/api/instance') return json({ instance: { ...TEAM, ...server.team }, singleUser: true });
  if (path === '/api/teams/t1' && method === 'PATCH') {
    server.calls.push({ method, path, search, body });
    if (server.fail.team !== undefined) return json({ error: 'nope' }, server.fail.team);
    Object.assign(server.team, body);
    return json({ ...TEAM, ...server.team });
  }
  if (path === '/api/teams/t1/account-logins/refresh' && method === 'POST') {
    server.calls.push({ method, path, search, body });
    server.onLookForLogins?.();
    return json({ asked: server.machines.filter((m) => m.online).length }, 202);
  }
  if (path === '/api/teams/t1/machines') return json(server.machines);
  if (path === '/api/teams/t1/machines/server/accounts' && server.serverAccounts !== undefined)
    return json({ accounts: server.serverAccounts });
  const match = ACCOUNTS.exec(path);
  if (match === null) return undefined;
  const machineId = decodeURIComponent(match[1] ?? '');
  const rest = (match[2] ?? '').split('/').map(decodeURIComponent);
  server.calls.push({ method, path, search, body });
  if (rest[0] === 'logins') {
    const login = server.logins[rest[1] ?? ''];
    if (login === undefined) return json({ error: 'not found' }, 404);
    if (rest[2] === 'code') return json({ ok: true, loginId: login.loginId });
    if (rest[2] === 'cancel') {
      login.state = 'cancelled';
      return json({ ok: true, loginId: login.loginId, state: login.state });
    }
    return json(login);
  }
  const [vendor = '', action = ''] = rest;
  if (action === 'login' && method === 'POST') {
    if (server.fail.login !== undefined) return json({ error: 'Runner is offline.' }, server.fail.login);
    const loginId = `L${Object.keys(server.logins).length + 1}`;
    server.logins[loginId] = { machineId, vendor: vendor as Vendor, loginId, state: 'starting' };
    server.onLogin?.(loginId);
    return json({ loginId }, 202);
  }
  const slot = slotOf(server, machineId, vendor);
  if (slot === undefined) return json({ error: 'not found' }, 404);
  if (action === 'active' && method === 'PUT') {
    if (server.fail.active !== undefined) return json({ error: 'Runner is offline.' }, server.fail.active);
    slot.activeAccountId = (body as { accountId: string }).accountId;
    const runningSessions = server.running[`${machineId}:${vendor}`] ?? [];
    return json({ ok: true, runningSessions });
  }
  if (action === 'move-sessions' && method === 'POST') {
    if (server.fail.move !== undefined) return json({ error: 'boom' }, server.fail.move);
    const ids = (body as { sessionIds: string[] }).sessionIds;
    return json({ ok: true, moved: ids, skipped: [] });
  }
  if (action === 'order' && method === 'PUT') {
    if (server.fail.order !== undefined) return json({ error: 'boom' }, server.fail.order);
    const ids = (body as { accountIds: string[] }).accountIds;
    slot.accounts = ids.flatMap((id) => slot.accounts.find((a) => a.id === id) ?? []);
    return json({ ok: true });
  }
  if (method === 'PATCH') {
    if (server.fail.patch !== undefined) return json({ error: 'boom' }, server.fail.patch);
    const account = slot.accounts.find((a) => a.id === action);
    if (account !== undefined) Object.assign(account, body);
    return json({ ok: true });
  }
  if (method === 'DELETE') {
    return (server.hold.delete ?? Promise.resolve()).then(() => {
      if (server.fail.delete !== undefined) return json({ error: 'boom' }, server.fail.delete);
      if (server.refuse.delete !== undefined) return json(server.refuse.delete, 409);
      slot.accounts = slot.accounts.filter((a) => a.id !== action);
      if (slot.activeAccountId === action) {
        slot.activeAccountId = slot.accounts[0]?.id ?? null;
      }
      return json({ ok: true });
    });
  }
  return json({ error: 'unhandled' }, 404);
}

export async function mountAccounts(
  page: Page,
  server: AccountsServer,
  extra?: (path: string, route: Route, json: (body: unknown, status?: number) => Promise<void>) =>
    | Promise<void>
    | undefined,
  state: Partial<MockState> = {},
) {
  await mockLive(page, { threads: [], messages: [], ...state, machines: server.machines }, (path, route, json) => {
    if (path === '/api/teams/t1/providers') return json({ presets: [], providers: [] });
    return extra?.(path, route, json) ?? accountsRoutes(server, path, route, json);
  });
}

/** Pushes a team stream event, the way the server announces a login step or a presence change. */
export async function emitTeam(page: Page, event: unknown) {
  await page.waitForFunction(() => window.__es.some((es) => es.url.includes('/api/teams/t1/stream')));
  await page.evaluate((ev) => {
    for (const es of window.__es) if (es.url.includes('/api/teams/t1/stream')) es.emit(ev);
  }, event);
}

/** Moves a login to its next step on the fake server and announces it, as s123's relay does. */
export async function stepLogin(page: Page, server: AccountsServer, loginId: string, patch: Partial<LoginState>) {
  const login = server.logins[loginId];
  if (login === undefined) throw new Error(`no login ${loginId}`);
  Object.assign(login, patch);
  await emitTeam(page, { type: 'account_login', ...login });
}

export const callsTo = (server: AccountsServer, method: string, suffix: string) =>
  server.calls.filter((call) => call.method === method && call.path.endsWith(suffix));
