import type {
  AccountLoginMode,
  AccountLoginPayload,
  AccountVendor,
  MachineAccountLoginEventBody,
} from '@cairn/shared';
import { ACCOUNT_LOGIN_RATE_WINDOW_MS, ACCOUNT_LOGIN_TERMINAL_RETENTION_MS } from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import type { TeamStreamHub } from '../system/events.js';
import type { MachineWakeHub } from './machine-wake-hub.js';
import { isServerHostMachineId, type ServerAccountsManager } from './server-host-accounts.js';

const SESSION_TTL_MS = 300_000;
const RATE_MAX_STARTS = 10;

interface LoginSessionRecord {
  readonly loginId: string;
  readonly teamId: string;
  readonly machineId: string;
  readonly vendor: AccountVendor;
  state: AccountLoginPayload['state'];
  url?: string;
  userCode?: string;
  qr?: string;
  accountId?: string;
  identity?: string;
  error?: string;
  ttlTimer: ReturnType<typeof setTimeout>;
}

interface HubLoginBook {
  readonly sessionsById: Map<string, LoginSessionRecord>;
  readonly rateWindows: Map<string, number[]>;
}

const booksByHub = new WeakMap<MachineWakeHub, HubLoginBook>();

function isTerminal(state: AccountLoginPayload['state']): boolean {
  return state === 'completed' || state === 'failed' || state === 'cancelled';
}

function toPayload(s: LoginSessionRecord): AccountLoginPayload {
  return {
    machineId: s.machineId,
    vendor: s.vendor,
    loginId: s.loginId,
    state: s.state,
    ...(s.url !== undefined ? { url: s.url } : {}),
    ...(s.userCode !== undefined ? { userCode: s.userCode } : {}),
    ...(s.qr !== undefined ? { qr: s.qr } : {}),
    ...(s.accountId !== undefined ? { accountId: s.accountId } : {}),
    ...(s.identity !== undefined ? { identity: s.identity } : {}),
    ...(s.error !== undefined ? { error: s.error } : {}),
  };
}

function publishState(hub: TeamStreamHub | undefined, s: LoginSessionRecord): void {
  if (hub === undefined) return;
  const payload = toPayload(s);
  hub.publish(s.teamId, () => ({
    type: 'account_login',
    ...payload,
  }));
}

function scheduleCleanup(book: HubLoginBook, session: LoginSessionRecord, ms: number): void {
  clearTimeout(session.ttlTimer);
  session.ttlTimer = setTimeout(() => {
    if (book.sessionsById.get(session.loginId) === session) {
      book.sessionsById.delete(session.loginId);
    }
  }, ms);
  session.ttlTimer.unref?.();
}

function bookOf(hub: MachineWakeHub, teamHub?: TeamStreamHub): HubLoginBook {
  let book = booksByHub.get(hub);
  if (book === undefined) {
    const created: HubLoginBook = {
      sessionsById: new Map(),
      rateWindows: new Map(),
    };
    book = created;
    booksByHub.set(hub, created);
    hub.onDisconnect((disconnectedMachineId) => {
      for (const session of created.sessionsById.values()) {
        if (session.machineId !== disconnectedMachineId || isTerminal(session.state)) continue;
        session.state = 'failed';
        session.error = 'Runner disconnected';
        publishState(teamHub, session);
        scheduleCleanup(created, session, ACCOUNT_LOGIN_TERMINAL_RETENTION_MS);
      }
    });
  }
  return book;
}

function requireTeamRunner(db: Pick<Db, 'select'>, teamId: string, machineId: string) {
  const row = db
    .select({ id: machine.id, online: machine.online, capabilities: machine.capabilities })
    .from(machine)
    .where(and(eq(machine.teamId, teamId), eq(machine.id, machineId), isNull(machine.retiredAt)))
    .get();
  if (row === undefined) throw notFound('Runner');
  return row;
}

function claimStartRateWindow(book: HubLoginBook, key: string, now: number): void {
  const fresh = (book.rateWindows.get(key) ?? []).filter(
    (ts) => now - ts < ACCOUNT_LOGIN_RATE_WINDOW_MS,
  );
  if (fresh.length >= RATE_MAX_STARTS) {
    book.rateWindows.set(key, fresh);
    throw new HttpError(429, 'Too many account login attempts; try again in a minute.');
  }
  fresh.push(now);
  book.rateWindows.set(key, fresh);
}

export function startMachineAccountLogin(
  deps: {
    db: Pick<Db, 'select'>;
    machineHub: MachineWakeHub;
    hub?: TeamStreamHub;
    serverAccounts?: ServerAccountsManager;
  },
  params: {
    teamId: string;
    machineId: string;
    vendor: AccountVendor;
    label?: string;
    accountId?: string;
    mode?: AccountLoginMode;
    sessionTtlMs?: number;
  },
): { loginId: string } {
  if (isServerHostMachineId(params.machineId)) {
    if (deps.serverAccounts === undefined) throw notFound('Server accounts manager');
    return deps.serverAccounts.startLogin({
      teamId: params.teamId,
      vendor: params.vendor,
      ...(params.label !== undefined ? { label: params.label } : {}),
      ...(params.accountId !== undefined ? { accountId: params.accountId } : {}),
      ...(params.mode !== undefined ? { mode: params.mode } : {}),
      ...(params.sessionTtlMs !== undefined ? { sessionTtlMs: params.sessionTtlMs } : {}),
    });
  }
  const runner = requireTeamRunner(deps.db, params.teamId, params.machineId);
  if (!runner.online || !deps.machineHub.isConnected(params.machineId)) {
    throw new HttpError(409, 'Runner is offline.');
  }
  const book = bookOf(deps.machineHub, deps.hub);
  claimStartRateWindow(book, `${params.teamId}:${params.machineId}`, nowMs());

  const loginId = newRecordId();
  const ttlTimer = setTimeout(() => {
    const active = book.sessionsById.get(loginId);
    if (active === undefined || isTerminal(active.state)) return;
    active.state = 'failed';
    active.error = 'Login timed out';
    deps.machineHub.pushAccountLoginCancel(params.machineId, loginId);
    publishState(deps.hub, active);
    scheduleCleanup(book, active, ACCOUNT_LOGIN_TERMINAL_RETENTION_MS);
  }, params.sessionTtlMs ?? SESSION_TTL_MS);
  ttlTimer.unref?.();

  const session: LoginSessionRecord = {
    loginId,
    teamId: params.teamId,
    machineId: params.machineId,
    vendor: params.vendor,
    state: 'starting',
    ttlTimer,
  };
  book.sessionsById.set(loginId, session);
  publishState(deps.hub, session);

  const pushed = deps.machineHub.pushAccountLoginStart(params.machineId, {
    loginId,
    vendor: params.vendor,
    ...(params.label !== undefined ? { label: params.label } : {}),
    ...(params.accountId !== undefined ? { accountId: params.accountId } : {}),
    ...(params.mode !== undefined ? { mode: params.mode } : {}),
  });
  if (!pushed) {
    session.state = 'failed';
    session.error = 'Runner is offline.';
    publishState(deps.hub, session);
    scheduleCleanup(book, session, ACCOUNT_LOGIN_TERMINAL_RETENTION_MS);
    throw new HttpError(409, 'Runner is offline.');
  }

  return { loginId };
}

export function getMachineAccountLogin(
  deps: {
    db: Pick<Db, 'select'>;
    machineHub: MachineWakeHub;
    serverAccounts?: ServerAccountsManager;
  },
  params: { teamId: string; machineId: string; loginId: string },
): AccountLoginPayload {
  if (isServerHostMachineId(params.machineId)) {
    if (deps.serverAccounts === undefined) throw notFound('Server accounts manager');
    return deps.serverAccounts.getLogin({
      teamId: params.teamId,
      loginId: params.loginId,
    });
  }
  requireTeamRunner(deps.db, params.teamId, params.machineId);
  const book = bookOf(deps.machineHub);
  const session = book.sessionsById.get(params.loginId);
  if (
    session === undefined ||
    session.teamId !== params.teamId ||
    session.machineId !== params.machineId
  ) {
    throw notFound('Account login session');
  }
  return toPayload(session);
}

export function submitMachineAccountLoginCode(
  deps: {
    db: Pick<Db, 'select'>;
    machineHub: MachineWakeHub;
    serverAccounts?: ServerAccountsManager;
  },
  params: { teamId: string; machineId: string; loginId: string; code: string },
): { ok: true; loginId: string } {
  if (isServerHostMachineId(params.machineId)) {
    if (deps.serverAccounts === undefined) throw notFound('Server accounts manager');
    return deps.serverAccounts.submitLoginCode({
      teamId: params.teamId,
      loginId: params.loginId,
      code: params.code,
    });
  }
  requireTeamRunner(deps.db, params.teamId, params.machineId);
  const book = bookOf(deps.machineHub);
  const session = book.sessionsById.get(params.loginId);
  if (
    session === undefined ||
    session.teamId !== params.teamId ||
    session.machineId !== params.machineId
  ) {
    throw notFound('Account login session');
  }
  if (isTerminal(session.state)) {
    throw new HttpError(409, `Account login session already ${session.state}.`);
  }
  if (!deps.machineHub.pushAccountLoginCode(params.machineId, params.loginId, params.code)) {
    throw new HttpError(409, 'Runner is offline.');
  }
  return { ok: true, loginId: params.loginId };
}

export function cancelMachineAccountLogin(
  deps: {
    db: Pick<Db, 'select'>;
    machineHub: MachineWakeHub;
    hub?: TeamStreamHub;
    serverAccounts?: ServerAccountsManager;
  },
  params: { teamId: string; machineId: string; loginId: string },
): { ok: true; loginId: string; state: AccountLoginPayload['state'] } {
  if (isServerHostMachineId(params.machineId)) {
    if (deps.serverAccounts === undefined) throw notFound('Server accounts manager');
    return deps.serverAccounts.cancelLogin({
      teamId: params.teamId,
      loginId: params.loginId,
    });
  }
  requireTeamRunner(deps.db, params.teamId, params.machineId);
  const book = bookOf(deps.machineHub, deps.hub);
  const session = book.sessionsById.get(params.loginId);
  if (
    session === undefined ||
    session.teamId !== params.teamId ||
    session.machineId !== params.machineId
  ) {
    throw notFound('Account login session');
  }
  deps.machineHub.pushAccountLoginCancel(params.machineId, params.loginId);
  if (!isTerminal(session.state)) {
    session.state = 'cancelled';
    publishState(deps.hub, session);
    scheduleCleanup(book, session, ACCOUNT_LOGIN_TERMINAL_RETENTION_MS);
  }
  return { ok: true, loginId: params.loginId, state: session.state };
}

export function receiveMachineAccountLoginEvent(
  deps: { machineHub: MachineWakeHub; hub?: TeamStreamHub },
  machineId: string,
  event: MachineAccountLoginEventBody,
): boolean {
  const book = bookOf(deps.machineHub, deps.hub);
  const session = book.sessionsById.get(event.loginId);
  if (session === undefined || session.machineId !== machineId) return false;
  if (isTerminal(session.state)) return false;

  // Avoid emitting a duplicate 'starting' event since startMachineAccountLogin already emitted it.
  if (event.state === 'starting' && session.state === 'starting') {
    return true;
  }

  session.state = event.state;
  if (event.url !== undefined) session.url = event.url;
  if (event.userCode !== undefined) session.userCode = event.userCode;
  if (event.qr !== undefined) session.qr = event.qr;
  if (event.accountId !== undefined) session.accountId = event.accountId;
  if (event.identity !== undefined) session.identity = event.identity;
  if (event.error !== undefined) session.error = event.error;

  publishState(deps.hub, session);
  if (isTerminal(session.state)) {
    scheduleCleanup(book, session, ACCOUNT_LOGIN_TERMINAL_RETENTION_MS);
  }
  return true;
}
