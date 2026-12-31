import {
  type AccountVendor,
  accountVendorOfHarnessRuntime,
  type HarnessRuntime,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { session } from '../../db/schema.js';
import type { OarStreamStore } from '../../runtime/oar/oar-stream-store.js';
import { forgetLeftSessions, harnessAccountId } from './left-harness-sessions.js';

interface CoordinatorThreadRef {
  readonly teamId: string;
  readonly threadId: string;
}

export function threadSessionId(
  store: OarStreamStore,
  thread: CoordinatorThreadRef,
): string | undefined {
  return store.sessionByDispatchClientMessageId(thread.teamId, 'coordinator', thread.threadId)?.id;
}

function writeSessionAccount(
  store: OarStreamStore,
  sessionId: string,
  bound: { readonly accountId: string; readonly model?: string | undefined },
): void {
  const meta = store.readSessionMetadata(sessionId) ?? {};
  const next = { ...meta, ...bound };
  if (meta.accountId === next.accountId && meta.model === next.model) return;
  store.writeSessionMetadata(sessionId, next);
}

export function boundThreadAccount(
  store: OarStreamStore,
  thread: CoordinatorThreadRef,
): { readonly accountId?: string | undefined; readonly model?: string | undefined } {
  const sessionId = threadSessionId(store, thread);
  return (sessionId === undefined ? null : store.readSessionMetadata(sessionId)) ?? {};
}

export function threadAccountId(
  store: OarStreamStore,
  thread: CoordinatorThreadRef,
  harnessKey: string,
): string | undefined {
  const sessionId = threadSessionId(store, thread);
  return sessionId === undefined
    ? undefined
    : harnessAccountId(store.readSessionMetadata(sessionId), harnessKey);
}

export function bindThreadAccount(
  store: OarStreamStore,
  thread: CoordinatorThreadRef,
  bound: { readonly accountId: string; readonly model: string | undefined },
  liveSessionId: string,
): void {
  const sessionId = threadSessionId(store, thread);
  for (const id of new Set([liveSessionId, sessionId ?? liveSessionId])) {
    writeSessionAccount(store, id, bound);
  }
}

export function bindTeamThreadsToAccount(
  deps: { readonly db: Pick<Db, 'select'>; readonly store: OarStreamStore },
  input: { readonly teamId: string; readonly vendor: AccountVendor; readonly accountId: string },
): void {
  const rows = deps.db
    .select({ id: session.id, runtime: session.runtime })
    .from(session)
    .where(
      and(
        eq(session.teamId, input.teamId),
        eq(session.kind, 'coordinator'),
        eq(session.dispatchClientMessageId, session.parentChiefThreadId),
      ),
    )
    .all();
  for (const row of rows) {
    forgetLeftSessions(
      deps.store,
      row.id,
      (runtime) => accountVendorOfHarnessRuntime(runtime as HarnessRuntime) === input.vendor,
    );
    if (accountVendorOfHarnessRuntime(row.runtime) !== input.vendor) continue;
    const meta = deps.store.readSessionMetadata(row.id);
    if (meta?.accountId === undefined || meta.accountId === input.accountId) continue;
    deps.store.writeSessionMetadata(row.id, {
      ...meta,
      nativeSessionAccountId: meta.nativeSessionAccountId ?? meta.accountId,
      accountId: input.accountId,
    });
  }
}

export function recordNativeSessionAccount(
  store: OarStreamStore,
  sessionId: string,
  accountId: string | undefined,
): void {
  const meta = store.readSessionMetadata(sessionId) ?? {};
  if (meta.nativeSessionAccountId === accountId) return;
  if (accountId === undefined) {
    const { nativeSessionAccountId: _removed, ...rest } = meta;
    store.writeSessionMetadata(sessionId, rest);
    return;
  }
  store.writeSessionMetadata(sessionId, { ...meta, nativeSessionAccountId: accountId });
}

export function owedHandoff(
  store: OarStreamStore,
  sessionId: string,
): { readonly since: number | null } | null {
  const meta = store.readSessionMetadata(sessionId);
  return meta?.handoffOwed === true ? { since: meta.handoffSince ?? null } : null;
}

export function noteHandoffOwed(store: OarStreamStore, sessionId: string, owed: boolean): void {
  const meta = store.readSessionMetadata(sessionId) ?? {};
  if (!owed && meta.handoffOwed !== true) return;
  const { handoffOwed: _owed, handoffSince: _since, ...rest } = meta;
  store.writeSessionMetadata(sessionId, owed ? { ...rest, handoffOwed: true } : rest);
}
