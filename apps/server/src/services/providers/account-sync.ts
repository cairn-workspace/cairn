import {
  ACCOUNT_COPY_MODE,
  ACCOUNT_SYNC_MIN_RUNNER_PROTOCOL,
  type AccountCopyFailure,
  type AccountSync,
  type AccountSyncTarget,
  type AccountVendor,
  accountIdentityKey,
  accountNeedsSignIn,
  accountSyncFit,
  accountWithIdentity,
  type MachineAccountSyncEventBody,
  runnerProtocolOf,
  type StartAccountSyncBody,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { accountSync, machine } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import type { MachineWakeHub } from '../machines/machine-wake-hub.js';
import { isServerHostMachineId } from '../machines/server-host-accounts.js';
import type { TeamStreamHub } from '../system/events.js';

const STAGE_TIMEOUT_MS = 120_000;
const AUTHORIZE_TIMEOUT_MS = 600_000;

export interface AccountSyncDeps {
  readonly db: Db;
  readonly machineHub: MachineWakeHub;
  readonly hub: TeamStreamHub;
  readonly stageTimeoutMs?: number;
}

type SyncRow = typeof accountSync.$inferSelect;
type MachineRow = typeof machine.$inferSelect;

interface Holder {
  readonly machineId: string;
  readonly accountId: string;
}

interface Transfer {
  readonly id: string;
  readonly teamId: string;
  readonly syncId: string;
  readonly vendor: AccountVendor;
  readonly targetMachineId: string;
  readonly accountId: string;
  readonly holder: Holder;
  stage: 'key' | 'sealed' | 'import';
  timer?: ReturnType<typeof setTimeout>;
}

interface Authorization {
  readonly id: string;
  readonly teamId: string;
  readonly syncId: string;
  readonly holder: Holder;
  url?: string;
  timer?: ReturnType<typeof setTimeout>;
}

interface SyncBook {
  readonly transfers: Map<string, Transfer>;
  readonly authorizations: Map<string, Authorization>;
}

const books = new WeakMap<MachineWakeHub, SyncBook>();

function bookOf(deps: AccountSyncDeps): SyncBook {
  const known = books.get(deps.machineHub);
  if (known !== undefined) return known;
  const book: SyncBook = { transfers: new Map(), authorizations: new Map() };
  books.set(deps.machineHub, book);
  deps.machineHub.onDisconnect((machineId) => {
    for (const transfer of [...book.transfers.values()]) {
      if (transfer.targetMachineId === machineId || transfer.holder.machineId === machineId) {
        endTransfer(deps, book, transfer, { state: 'failed', failure: 'offline' });
      }
    }
    for (const authorization of [...book.authorizations.values()]) {
      if (authorization.holder.machineId !== machineId) continue;
      endAuthorization(deps, book, authorization, 'offline');
    }
  });
  return book;
}

function publish(deps: AccountSyncDeps, teamId: string): void {
  deps.hub.publish(teamId, () => ({ type: 'account_sync' }));
}

function readSync(db: Db, syncId: string): SyncRow | undefined {
  return db.select().from(accountSync).where(eq(accountSync.id, syncId)).get();
}

function requireTeamSync(db: Db, teamId: string, syncId: string): SyncRow {
  const row = readSync(db, syncId);
  if (row === undefined || row.teamId !== teamId) throw notFound('Account sync');
  return row;
}

function requireRunner(db: Db, teamId: string, machineId: string): MachineRow {
  if (isServerHostMachineId(machineId)) throw notFound('Runner');
  const row = db
    .select()
    .from(machine)
    .where(and(eq(machine.id, machineId), eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .get();
  if (row === undefined) throw notFound('Runner');
  return row;
}

function teamRunners(db: Db, teamId: string): MachineRow[] {
  return db
    .select()
    .from(machine)
    .where(and(eq(machine.teamId, teamId), isNull(machine.retiredAt)))
    .all()
    .filter((row) => !isServerHostMachineId(row.id));
}

function reachable(deps: AccountSyncDeps, row: MachineRow): boolean {
  return row.online && deps.machineHub.isConnected(row.id);
}

function speaksSync(row: MachineRow): boolean {
  return runnerProtocolOf(row.capabilities) >= ACCOUNT_SYNC_MIN_RUNNER_PROTOCOL;
}

function setTarget(
  deps: AccountSyncDeps,
  syncId: string,
  machineId: string,
  next: Omit<AccountSyncTarget, 'hostId'> | null,
): void {
  const row = readSync(deps.db, syncId);
  if (row === undefined) return;
  const others = row.targets.filter((target) => target.hostId !== machineId);
  const targets: AccountSyncTarget[] =
    next === null
      ? others
      : row.targets.some((target) => target.hostId === machineId)
        ? row.targets.map((target) =>
            target.hostId === machineId ? { hostId: machineId, ...next } : target,
          )
        : [...row.targets, { hostId: machineId, ...next }];
  deps.db
    .update(accountSync)
    .set({ targets, updatedAt: nowMs() })
    .where(eq(accountSync.id, syncId))
    .run();
  publish(deps, row.teamId);
}

function inFlight(book: SyncBook, syncId: string, machineId: string): boolean {
  for (const transfer of book.transfers.values()) {
    if (transfer.syncId === syncId && transfer.targetMachineId === machineId) return true;
  }
  return false;
}

function authorizationOf(book: SyncBook, syncId: string): Authorization | undefined {
  for (const authorization of book.authorizations.values()) {
    if (authorization.syncId === syncId) return authorization;
  }
  return undefined;
}

function sharesToken(sync: SyncRow, machineId: string): boolean {
  if (ACCOUNT_COPY_MODE[sync.vendor] !== 'authorize-once') return true;
  if (machineId === sync.sourceMachineId && sync.sourceHoldsToken) return true;
  return sync.targets.some((target) => target.hostId === machineId && target.state === 'completed');
}

function anyoneSharesToken(sync: SyncRow): boolean {
  return (
    ACCOUNT_COPY_MODE[sync.vendor] !== 'authorize-once' ||
    sync.sourceHoldsToken ||
    sync.targets.some((target) => target.state === 'completed')
  );
}

function holdersOf(deps: AccountSyncDeps, sync: SyncRow, exceptMachineId: string): Holder[] {
  return teamRunners(deps.db, sync.teamId)
    .filter((row) => row.id !== exceptMachineId && reachable(deps, row) && speaksSync(row))
    .filter((row) => sharesToken(sync, row.id))
    .flatMap((row) => {
      const held = accountWithIdentity(row.capabilities?.accounts, sync.vendor, sync.identityKey);
      return held === undefined || accountNeedsSignIn(held)
        ? []
        : [{ machineId: row.id, accountId: held.id }];
    })
    .sort((a, b) =>
      a.machineId === sync.sourceMachineId ? -1 : b.machineId === sync.sourceMachineId ? 1 : 0,
    );
}

function endTransfer(
  deps: AccountSyncDeps,
  book: SyncBook,
  transfer: Transfer,
  outcome: { state: 'completed' } | { state: 'failed'; failure: AccountCopyFailure },
): void {
  clearTimeout(transfer.timer);
  if (book.transfers.get(transfer.id) !== transfer) return;
  book.transfers.delete(transfer.id);
  setTarget(deps, transfer.syncId, transfer.targetMachineId, outcome);
}

function dropAuthorization(deps: AccountSyncDeps, book: SyncBook, authorization: Authorization) {
  clearTimeout(authorization.timer);
  book.authorizations.delete(authorization.id);
  deps.machineHub.sendToMachine(authorization.holder.machineId, {
    type: 'machine.account.sync.authorize.cancel',
    authorizeId: authorization.id,
  });
}

function endAuthorization(
  deps: AccountSyncDeps,
  book: SyncBook,
  authorization: Authorization,
  failure: AccountCopyFailure,
): void {
  dropAuthorization(deps, book, authorization);
  const row = readSync(deps.db, authorization.syncId);
  if (row === undefined) return;
  for (const target of row.targets) {
    if (target.state === 'copying' && !inFlight(book, row.id, target.hostId)) {
      setTarget(deps, row.id, target.hostId, { state: 'failed', failure });
    }
  }
}

function armTimer(deps: AccountSyncDeps, book: SyncBook, transfer: Transfer) {
  clearTimeout(transfer.timer);
  transfer.timer = setTimeout(
    () => endTransfer(deps, book, transfer, { state: 'failed', failure: 'offline' }),
    deps.stageTimeoutMs ?? STAGE_TIMEOUT_MS,
  );
  transfer.timer.unref?.();
}

function startTransfer(
  deps: AccountSyncDeps,
  book: SyncBook,
  sync: SyncRow,
  target: MachineRow,
  chosen?: Holder,
): void {
  if (inFlight(book, sync.id, target.id)) return;
  if (!speaksSync(target)) {
    setTarget(deps, sync.id, target.id, { state: 'failed', failure: 'runner-outdated' });
    return;
  }
  if (!reachable(deps, target)) {
    setTarget(deps, sync.id, target.id, { state: 'failed', failure: 'offline' });
    return;
  }
  const holder = chosen ?? holdersOf(deps, sync, target.id)[0];
  if (holder === undefined) {
    setTarget(
      deps,
      sync.id,
      target.id,
      anyoneSharesToken(sync)
        ? { state: 'waiting' }
        : { state: 'failed', failure: 'needs-authorize' },
    );
    return;
  }
  const transfer: Transfer = {
    id: newRecordId(24),
    teamId: sync.teamId,
    syncId: sync.id,
    vendor: sync.vendor,
    targetMachineId: target.id,
    accountId:
      accountWithIdentity(target.capabilities?.accounts, sync.vendor, sync.identityKey)?.id ??
      sync.accountId,
    holder,
    stage: 'key',
  };
  book.transfers.set(transfer.id, transfer);
  armTimer(deps, book, transfer);
  setTarget(deps, sync.id, target.id, { state: 'copying' });
  const sent = deps.machineHub.sendToMachine(target.id, {
    type: 'machine.account.sync.prepare',
    transferId: transfer.id,
    vendor: sync.vendor,
  });
  if (!sent) endTransfer(deps, book, transfer, { state: 'failed', failure: 'offline' });
}

function copyAuthorizeOnce(
  deps: AccountSyncDeps,
  book: SyncBook,
  sync: SyncRow,
  targets: readonly MachineRow[],
): boolean {
  const orphaned: MachineRow[] = [];
  for (const target of targets) {
    const servable =
      !speaksSync(target) ||
      !reachable(deps, target) ||
      holdersOf(deps, sync, target.id).length > 0 ||
      (anyoneSharesToken(sync) && authorizationOf(book, sync.id) === undefined);
    if (servable) startTransfer(deps, book, sync, target);
    else orphaned.push(target);
  }
  if (orphaned.length === 0) return false;
  const authorizer = requireRunner(deps.db, sync.teamId, sync.sourceMachineId);
  if (!reachable(deps, authorizer)) throw new HttpError(409, 'Runner is offline.');
  startAuthorization(
    deps,
    book,
    sync,
    { machineId: authorizer.id, accountId: sync.accountId },
    orphaned,
  );
  return true;
}

function startAuthorization(
  deps: AccountSyncDeps,
  book: SyncBook,
  sync: SyncRow,
  holder: Holder,
  targets: readonly MachineRow[],
): void {
  for (const target of targets) {
    setTarget(deps, sync.id, target.id, { state: 'copying' });
  }
  if (authorizationOf(book, sync.id) !== undefined) return;
  const authorization: Authorization = {
    id: newRecordId(24),
    teamId: sync.teamId,
    syncId: sync.id,
    holder,
  };
  authorization.timer = setTimeout(
    () => endAuthorization(deps, book, authorization, 'needs-authorize'),
    AUTHORIZE_TIMEOUT_MS,
  );
  authorization.timer.unref?.();
  book.authorizations.set(authorization.id, authorization);
  const sent = deps.machineHub.sendToMachine(holder.machineId, {
    type: 'machine.account.sync.authorize.start',
    authorizeId: authorization.id,
    vendor: 'claude',
    accountId: holder.accountId,
  });
  if (!sent) endAuthorization(deps, book, authorization, 'offline');
  publish(deps, sync.teamId);
}

function toRecord(row: SyncRow, book: SyncBook): AccountSync {
  const authorization = authorizationOf(book, row.id);
  return {
    id: row.id,
    vendor: row.vendor,
    identityKey: row.identityKey,
    sourceHostId: row.sourceMachineId,
    accountId: row.accountId,
    auto: row.auto,
    targets: row.targets,
    ...(authorization !== undefined
      ? { authorize: authorization.url !== undefined ? { url: authorization.url } : {} }
      : {}),
  };
}

export function listAccountSyncs(deps: AccountSyncDeps, teamId: string): AccountSync[] {
  const book = bookOf(deps);
  return deps.db
    .select()
    .from(accountSync)
    .where(eq(accountSync.teamId, teamId))
    .all()
    .map((row) => toRecord(row, book));
}

export function startAccountSync(
  deps: AccountSyncDeps,
  teamId: string,
  body: StartAccountSyncBody,
): { syncId: string } {
  const mode = ACCOUNT_COPY_MODE[body.vendor];
  if (mode === 'sign-in') {
    throw new HttpError(400, 'This vendor signs in on each runner; its login cannot be synced.');
  }
  const source = requireRunner(deps.db, teamId, body.sourceMachineId);
  const entry = source.capabilities?.accounts?.[body.vendor]?.accounts.find(
    (account) => account.id === body.accountId,
  );
  if (entry === undefined) throw notFound('Account');
  if (accountNeedsSignIn(entry)) {
    throw new HttpError(409, 'The account needs sign-in on its runner first.');
  }
  const identityKey = accountIdentityKey(entry);
  const chosen = [...new Set(body.targetMachineIds)]
    .filter((id) => id !== source.id)
    .map((id) => requireRunner(deps.db, teamId, id));
  const copyTo = chosen.filter(
    (row) => accountSyncFit(row.capabilities, body.vendor, identityKey) !== 'has',
  );
  const chosenIds = new Set(chosen.map((row) => row.id));
  const leftOut = teamRunners(deps.db, teamId)
    .filter((row) => row.id !== source.id && !chosenIds.has(row.id) && reachable(deps, row))
    .filter((row) => {
      const fit = accountSyncFit(row.capabilities, body.vendor, identityKey);
      return fit === 'ready' || fit === 'stale';
    })
    .map((row) => row.id);

  const now = nowMs();
  const existing = deps.db
    .select()
    .from(accountSync)
    .where(
      and(
        eq(accountSync.teamId, teamId),
        eq(accountSync.vendor, body.vendor),
        eq(accountSync.identityKey, identityKey),
      ),
    )
    .get();
  const excluded = [
    ...new Set(
      [...(existing?.excludedMachineIds ?? []), ...leftOut].filter((id) => !chosenIds.has(id)),
    ),
  ];
  const syncId = existing?.id ?? newRecordId();
  if (existing === undefined) {
    deps.db
      .insert(accountSync)
      .values({
        id: syncId,
        teamId,
        vendor: body.vendor,
        identityKey,
        sourceMachineId: source.id,
        accountId: entry.id,
        auto: body.auto,
        targets: [],
        excludedMachineIds: excluded,
        createdAt: now,
        updatedAt: now,
      })
      .run();
  } else {
    deps.db
      .update(accountSync)
      .set({
        sourceMachineId: source.id,
        accountId: entry.id,
        auto: body.auto,
        excludedMachineIds: excluded,
        updatedAt: now,
      })
      .where(eq(accountSync.id, syncId))
      .run();
  }
  const sync = readSync(deps.db, syncId);
  if (sync === undefined) throw notFound('Account sync');
  const book = bookOf(deps);
  if (mode === 'authorize-once') copyAuthorizeOnce(deps, book, sync, copyTo);
  else {
    const holder = { machineId: source.id, accountId: entry.id };
    for (const target of copyTo) startTransfer(deps, book, sync, target, holder);
  }
  publish(deps, teamId);
  return { syncId };
}

export function retryAccountSync(
  deps: AccountSyncDeps,
  teamId: string,
  syncId: string,
  machineIds: readonly string[],
): { ok: true; authorizing: boolean } {
  const sync = requireTeamSync(deps.db, teamId, syncId);
  const book = bookOf(deps);
  const again = [...new Set(machineIds)]
    .filter((id) =>
      sync.targets.some(
        (target) =>
          target.hostId === id && (target.state === 'failed' || target.state === 'waiting'),
      ),
    )
    .map((id) => requireRunner(deps.db, teamId, id));
  if (ACCOUNT_COPY_MODE[sync.vendor] === 'authorize-once') {
    return { ok: true, authorizing: copyAuthorizeOnce(deps, book, sync, again) };
  }
  for (const target of again) startTransfer(deps, book, sync, target);
  return { ok: true, authorizing: false };
}

export function patchAccountSync(
  deps: AccountSyncDeps,
  teamId: string,
  syncId: string,
  patch: { auto: boolean },
): { ok: true } {
  requireTeamSync(deps.db, teamId, syncId);
  deps.db
    .update(accountSync)
    .set({ auto: patch.auto, updatedAt: nowMs() })
    .where(eq(accountSync.id, syncId))
    .run();
  publish(deps, teamId);
  if (patch.auto) {
    for (const row of teamRunners(deps.db, teamId)) reconcileAccountSyncsForRunner(deps, row.id);
  }
  return { ok: true };
}

export function submitAccountSyncCode(
  deps: AccountSyncDeps,
  teamId: string,
  syncId: string,
  code: string,
): { ok: true } {
  requireTeamSync(deps.db, teamId, syncId);
  const authorization = authorizationOf(bookOf(deps), syncId);
  if (authorization === undefined) {
    throw new HttpError(409, 'No authorization is waiting for a code.');
  }
  const sent = deps.machineHub.sendToMachine(authorization.holder.machineId, {
    type: 'machine.account.sync.authorize.code',
    authorizeId: authorization.id,
    code,
  });
  if (!sent) throw new HttpError(409, 'Runner is offline.');
  return { ok: true };
}

export function cancelAccountSyncAuthorization(
  deps: AccountSyncDeps,
  teamId: string,
  syncId: string,
): { ok: true } {
  const row = requireTeamSync(deps.db, teamId, syncId);
  const book = bookOf(deps);
  const authorization = authorizationOf(book, syncId);
  if (authorization !== undefined) {
    endAuthorization(deps, book, authorization, 'needs-authorize');
    publish(deps, row.teamId);
  }
  return { ok: true };
}

export function noteAccountRemovedFromRunner(
  deps: AccountSyncDeps,
  teamId: string,
  machineId: string,
  vendor: AccountVendor,
  identityKey: string,
): void {
  const sync = deps.db
    .select()
    .from(accountSync)
    .where(
      and(
        eq(accountSync.teamId, teamId),
        eq(accountSync.vendor, vendor),
        eq(accountSync.identityKey, identityKey),
      ),
    )
    .get();
  if (sync === undefined) return;
  const book = bookOf(deps);
  for (const transfer of [...book.transfers.values()]) {
    if (transfer.syncId === sync.id && transfer.targetMachineId === machineId) {
      clearTimeout(transfer.timer);
      book.transfers.delete(transfer.id);
    }
  }
  const keeper = teamRunners(deps.db, teamId)
    .filter((row) => row.id !== machineId)
    .flatMap((row) => {
      const held = accountWithIdentity(row.capabilities?.accounts, vendor, identityKey);
      return held === undefined ? [] : [{ machineId: row.id, accountId: held.id }];
    })
    .sort((a, b) =>
      a.machineId === sync.sourceMachineId ? -1 : b.machineId === sync.sourceMachineId ? 1 : 0,
    )[0];
  if (keeper === undefined) {
    deps.db.delete(accountSync).where(eq(accountSync.id, sync.id)).run();
    publish(deps, teamId);
    return;
  }
  const sourceLeft = sync.sourceMachineId === machineId;
  deps.db
    .update(accountSync)
    .set({
      sourceMachineId: keeper.machineId,
      accountId: sourceLeft ? keeper.accountId : sync.accountId,
      sourceHoldsToken: sourceLeft
        ? sync.targets.some(
            (target) => target.hostId === keeper.machineId && target.state === 'completed',
          )
        : sync.sourceHoldsToken,
      targets: sync.targets.filter((target) => target.hostId !== machineId),
      excludedMachineIds: [...new Set([...sync.excludedMachineIds, machineId])],
      updatedAt: nowMs(),
    })
    .where(eq(accountSync.id, sync.id))
    .run();
  publish(deps, teamId);
}

export function reconcileAccountSyncsForRunner(deps: AccountSyncDeps, machineId: string): void {
  if (isServerHostMachineId(machineId)) return;
  const runner = deps.db.select().from(machine).where(eq(machine.id, machineId)).get();
  if (runner === undefined || runner.retiredAt !== null || !reachable(deps, runner)) return;
  const book = bookOf(deps);
  const syncs = deps.db
    .select()
    .from(accountSync)
    .where(eq(accountSync.teamId, runner.teamId))
    .all();
  for (const sync of syncs) {
    const mode = ACCOUNT_COPY_MODE[sync.vendor];
    if (mode === 'sign-in') continue;
    const fit = accountSyncFit(runner.capabilities, sync.vendor, sync.identityKey);
    const here = sync.targets.find((target) => target.hostId === runner.id);
    if (here !== undefined && here.state !== 'completed' && fit === 'has') {
      if (!inFlight(book, sync.id, runner.id)) {
        setTarget(deps, sync.id, runner.id, { state: 'completed' });
      }
    } else if (here !== undefined && resumable(book, sync, here, runner)) {
      startTransfer(deps, book, sync, runner);
    } else if (
      here === undefined &&
      sync.auto &&
      runner.id !== sync.sourceMachineId &&
      !sync.excludedMachineIds.includes(runner.id) &&
      (fit === 'ready' || fit === 'stale')
    ) {
      startTransfer(deps, book, sync, runner);
    }
    const holds = fit === 'has' && sharesToken(sync, runner.id) && speaksSync(runner);
    if (!holds) continue;
    for (const target of sync.targets) {
      if (target.state !== 'waiting' || target.hostId === runner.id) continue;
      const row = deps.db.select().from(machine).where(eq(machine.id, target.hostId)).get();
      if (row === undefined || row.retiredAt !== null || !reachable(deps, row)) continue;
      const fresh = readSync(deps.db, sync.id);
      if (fresh === undefined) break;
      startTransfer(deps, book, fresh, row, {
        machineId: runner.id,
        accountId:
          accountWithIdentity(runner.capabilities?.accounts, sync.vendor, sync.identityKey)?.id ??
          sync.accountId,
      });
    }
  }
}

function resumable(book: SyncBook, sync: SyncRow, here: AccountSyncTarget, runner: MachineRow) {
  if (inFlight(book, sync.id, runner.id)) return false;
  if (here.state === 'waiting') return true;
  if (here.state === 'copying') return authorizationOf(book, sync.id) === undefined;
  return here.state === 'failed' && here.failure === 'runner-outdated' && speaksSync(runner);
}

export function receiveMachineAccountSyncEvent(
  deps: AccountSyncDeps,
  machineId: string,
  body: MachineAccountSyncEventBody,
): boolean {
  const book = bookOf(deps);
  switch (body.kind) {
    case 'key': {
      const transfer = book.transfers.get(body.transferId);
      if (transfer?.targetMachineId !== machineId || transfer.stage !== 'key') return false;
      transfer.stage = 'sealed';
      armTimer(deps, book, transfer);
      const sent = deps.machineHub.sendToMachine(transfer.holder.machineId, {
        type: 'machine.account.sync.export',
        transferId: transfer.id,
        vendor: transfer.vendor,
        accountId: transfer.holder.accountId,
        targetMachineId: transfer.targetMachineId,
        targetKey: body.publicKey,
      });
      if (!sent) endTransfer(deps, book, transfer, { state: 'failed', failure: 'offline' });
      return true;
    }
    case 'sealed': {
      const transfer = book.transfers.get(body.transferId);
      if (transfer?.holder.machineId !== machineId || transfer.stage !== 'sealed') return false;
      transfer.stage = 'import';
      armTimer(deps, book, transfer);
      const sent = deps.machineHub.sendToMachine(transfer.targetMachineId, {
        type: 'machine.account.sync.import',
        transferId: transfer.id,
        vendor: transfer.vendor,
        accountId: transfer.accountId,
        sealed: body.sealed,
      });
      if (!sent) endTransfer(deps, book, transfer, { state: 'failed', failure: 'offline' });
      return true;
    }
    case 'imported': {
      const transfer = book.transfers.get(body.transferId);
      if (transfer?.targetMachineId !== machineId || transfer.stage !== 'import') return false;
      endTransfer(deps, book, transfer, { state: 'completed' });
      return true;
    }
    case 'failed': {
      const transfer = book.transfers.get(body.transferId);
      if (
        transfer === undefined ||
        (transfer.targetMachineId !== machineId && transfer.holder.machineId !== machineId)
      ) {
        return false;
      }
      endTransfer(deps, book, transfer, { state: 'failed', failure: body.failure });
      return true;
    }
    case 'authorize-url': {
      const authorization = book.authorizations.get(body.authorizeId);
      if (authorization?.holder.machineId !== machineId) return false;
      authorization.url = body.url;
      publish(deps, authorization.teamId);
      return true;
    }
    case 'authorized': {
      const authorization = book.authorizations.get(body.authorizeId);
      if (authorization?.holder.machineId !== machineId) return false;
      clearTimeout(authorization.timer);
      book.authorizations.delete(authorization.id);
      const sync = readSync(deps.db, authorization.syncId);
      if (sync === undefined) return true;
      if (sync.sourceMachineId === machineId) {
        deps.db
          .update(accountSync)
          .set({ sourceHoldsToken: true, updatedAt: nowMs() })
          .where(eq(accountSync.id, sync.id))
          .run();
      }
      const fresh = readSync(deps.db, sync.id) ?? sync;
      for (const target of fresh.targets) {
        if (target.state !== 'copying' || inFlight(book, fresh.id, target.hostId)) continue;
        const row = deps.db.select().from(machine).where(eq(machine.id, target.hostId)).get();
        if (row === undefined || row.retiredAt !== null) continue;
        startTransfer(deps, book, fresh, row, authorization.holder);
      }
      publish(deps, authorization.teamId);
      return true;
    }
    case 'authorize-failed': {
      const authorization = book.authorizations.get(body.authorizeId);
      if (authorization?.holder.machineId !== machineId) return false;
      endAuthorization(deps, book, authorization, 'needs-authorize');
      return true;
    }
  }
}
