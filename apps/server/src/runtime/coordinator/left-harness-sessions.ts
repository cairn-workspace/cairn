import { ANTHROPIC_LONG_TTL_MS, parseAcpWireModel } from '@cairn/shared';
import { and, desc, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage } from '../../db/schema.js';
import type { OarStreamStore } from '../../runtime/oar/oar-stream-store.js';

export function coordinatorHarnessKey(runtime: string, model: string | undefined): string {
  return runtime === 'acp' ? `acp:${parseAcpWireModel(model)?.agentId ?? ''}` : runtime;
}

export interface HarnessChange {
  readonly key: string;
  readonly switched: boolean;
  readonly accountChanged: boolean;
  readonly left: { readonly key: string; readonly session: LeftHarnessSession } | null;
  readonly returnTo: LeftHarnessSession | null;
}

interface LeftHarnessSession {
  readonly nativeSessionId: string;
  readonly accountId?: string | undefined;
  readonly seenUntil: number;
}

function lastReplyAt(db: Db, threadId: string): number {
  return (
    db
      .select({ at: chiefMessage.createdAt })
      .from(chiefMessage)
      .where(and(eq(chiefMessage.threadId, threadId), eq(chiefMessage.role, 'assistant')))
      .orderBy(desc(chiefMessage.createdAt))
      .limit(1)
      .get()?.at ?? 0
  );
}

function isWarm(session: LeftHarnessSession, now: number): boolean {
  return now - session.seenUntil < ANTHROPIC_LONG_TTL_MS;
}

export function hasWarmLeftSession(
  meta: ReturnType<OarStreamStore['readSessionMetadata']>,
  key: string,
  now: number,
): boolean {
  const left = meta?.leftHarnessSessions?.[key];
  return left !== undefined && isWarm(left, now);
}

export function planHarnessChange(
  deps: { readonly db: Db; readonly store: OarStreamStore; readonly now: number },
  input: {
    readonly sessionId: string;
    readonly threadId: string;
    readonly storedRuntime: string;
    readonly runtime: string;
    readonly model: string | undefined;
    readonly accountId: string | undefined;
    readonly nativeSessionId: string | undefined;
  },
): HarnessChange {
  const key = coordinatorHarnessKey(input.runtime, input.model);
  const meta = deps.store.readSessionMetadata(input.sessionId) ?? {};
  const nativeOwnerAccountId = meta.nativeSessionAccountId ?? meta.accountId;
  const accountChanged =
    input.nativeSessionId !== undefined && nativeOwnerAccountId !== input.accountId;
  const previous = meta.harnessKey ?? input.storedRuntime;
  const switched =
    meta.harnessKey === undefined ? input.storedRuntime !== input.runtime : previous !== key;
  if (!switched) return { key, switched, accountChanged, left: null, returnTo: null };
  const seenUntil =
    meta.handoffOwed === true ? meta.handoffSince : lastReplyAt(deps.db, input.threadId);
  const left =
    input.nativeSessionId === undefined || seenUntil === undefined
      ? null
      : {
          key: previous,
          session: {
            nativeSessionId: input.nativeSessionId,
            ...(nativeOwnerAccountId !== undefined ? { accountId: nativeOwnerAccountId } : {}),
            seenUntil,
          },
        };
  const known = meta.leftHarnessSessions?.[key];
  const usable =
    known !== undefined && known.accountId === input.accountId && isWarm(known, deps.now);
  return { key, switched, accountChanged, left, returnTo: usable ? known : null };
}

export function recordHarnessOpened(
  store: OarStreamStore,
  sessionId: string,
  change: HarnessChange,
  handoffSince: number | null,
): void {
  const {
    leftHarnessSessions,
    handoffSince: _,
    ...meta
  } = store.readSessionMetadata(sessionId) ?? {};
  const { [change.key]: _current, ...others } = leftHarnessSessions ?? {};
  const left = {
    ...others,
    ...(change.left !== null ? { [change.left.key]: change.left.session } : {}),
  };
  store.writeSessionMetadata(sessionId, {
    ...meta,
    harnessKey: change.key,
    ...(Object.keys(left).length > 0 ? { leftHarnessSessions: left } : {}),
    ...(handoffSince !== null ? { handoffOwed: true, handoffSince } : {}),
  });
}

export function harnessAccountId(
  meta: ReturnType<OarStreamStore['readSessionMetadata']>,
  key: string,
): string | undefined {
  if (meta?.harnessKey === undefined || meta.harnessKey === key) return meta?.accountId;
  return meta.leftHarnessSessions?.[key]?.accountId;
}

export function forgetLeftSessions(
  store: OarStreamStore,
  sessionId: string,
  matches: (runtime: string) => boolean,
): void {
  const meta = store.readSessionMetadata(sessionId);
  if (meta?.leftHarnessSessions === undefined) return;
  const kept = Object.entries(meta.leftHarnessSessions).filter(
    ([key]) => !matches(key.startsWith('acp:') ? 'acp' : key),
  );
  store.writeSessionMetadata(sessionId, { ...meta, leftHarnessSessions: Object.fromEntries(kept) });
}

export function carryHarnessSessions(store: OarStreamStore, fromId: string, toId: string): void {
  const from = store.readSessionMetadata(fromId);
  if (from?.harnessKey === undefined) return;
  store.writeSessionMetadata(toId, {
    ...store.readSessionMetadata(toId),
    harnessKey: from.harnessKey,
    ...(from.leftHarnessSessions !== undefined
      ? { leftHarnessSessions: from.leftHarnessSessions }
      : {}),
  });
}
