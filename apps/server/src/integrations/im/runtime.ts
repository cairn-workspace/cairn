import type { AskUserQuestion, NotificationRecord } from '@cairn/shared';
import type { Db } from '../../db/client.js';
import type { CommitEffects } from '../../db/commit-effects.js';
import { databaseIdentity } from '../../db/identity.js';

// The legacy worker `step` table is retired. IM callbacks only need the turn identity and
// lifecycle facts that survived on the record, so keep a structural shape instead of the
// dropped table's inferred row type.
export interface ImStepRow {
  id: string;
  buildId: string;
  kind: string;
  status: string;
  claimedAt: number | null;
  createdAt: number;
}

export interface ImAwayNoticeInput {
  teamId: string;
  entityId: string;
  type: NotificationRecord['type'];
  notificationId: string;
  subjectId?: string;
  title: string;
  body: string;
  href: string;
  deliveryId: string;
  question?: { requestId: string; questions: AskUserQuestion[]; owned: string[] };
  effects?: CommitEffects;
}

export interface ImRuntimeHooks {
  notice(
    threadId: string,
    text: string,
    card?: { requestId: string },
    opts?: { final?: boolean },
  ): void;
  turnFinished(stepRow: ImStepRow): void;
  hasActiveOrigin?(threadId: string): boolean;
  sendAwayNotice?(input: ImAwayNoticeInput): { sent: boolean; connectionId?: string };
}

let current: ImRuntimeHooks | null = null;
const hooksByDb = new WeakMap<Db, ImRuntimeHooks>();

export function setImRuntime(hooks: ImRuntimeHooks | null, db?: Db): void {
  if (db !== undefined) {
    const root = databaseIdentity(db);
    if (hooks === null) hooksByDb.delete(root);
    else hooksByDb.set(root, hooks);
    return;
  }
  current = hooks;
}

function resolveHooks(db?: Db): ImRuntimeHooks | null {
  if (db !== undefined) {
    const found = hooksByDb.get(databaseIdentity(db));
    if (found !== undefined) return found;
  }
  return current;
}

export function imNotice(
  threadId: string,
  text: string,
  card?: { requestId: string },
  db?: Db,
  opts?: { final?: boolean },
): void {
  resolveHooks(db)?.notice(threadId, text, card, opts);
}

export function imTurnFinished(stepRow: ImStepRow, db?: Db): void {
  resolveHooks(db)?.turnFinished(stepRow);
}

export function imHasActiveOrigin(threadId: string, db?: Db): boolean {
  return resolveHooks(db)?.hasActiveOrigin?.(threadId) ?? false;
}

export function imSendAwayNotice(
  input: ImAwayNoticeInput,
  db?: Db,
): { sent: boolean; connectionId?: string } {
  return resolveHooks(db)?.sendAwayNotice?.(input) ?? { sent: false };
}
