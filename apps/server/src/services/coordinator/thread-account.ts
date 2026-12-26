import { type AccountVendor, accountVendorOfHarnessRuntime } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { session } from '../../db/schema.js';
import type { OarStreamStore } from '../oar/oar-stream-store.js';

interface CoordinatorThreadRef {
  readonly teamId: string;
  readonly threadId: string;
}

function threadSessionId(store: OarStreamStore, thread: CoordinatorThreadRef): string | undefined {
  return store.sessionByDispatchClientMessageId(thread.teamId, 'coordinator', thread.threadId)?.id;
}

function writeSessionAccount(store: OarStreamStore, sessionId: string, accountId: string): void {
  const meta = store.readSessionMetadata(sessionId) ?? {};
  if (meta.accountId === accountId) return;
  store.writeSessionMetadata(sessionId, { ...meta, accountId });
}

export function threadAccountId(
  store: OarStreamStore,
  thread: CoordinatorThreadRef,
): string | undefined {
  const sessionId = threadSessionId(store, thread);
  return sessionId === undefined ? undefined : store.readSessionMetadata(sessionId)?.accountId;
}

export function bindThreadAccount(
  store: OarStreamStore,
  thread: CoordinatorThreadRef,
  accountId: string,
  liveSessionId: string,
): void {
  const sessionId = threadSessionId(store, thread);
  for (const id of new Set([liveSessionId, sessionId ?? liveSessionId])) {
    writeSessionAccount(store, id, accountId);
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
    if (accountVendorOfHarnessRuntime(row.runtime) !== input.vendor) continue;
    if (deps.store.readSessionMetadata(row.id)?.accountId === undefined) continue;
    writeSessionAccount(deps.store, row.id, input.accountId);
  }
}
