import { isDeepStrictEqual } from 'node:util';
import type { ChiefWakeKind, TranscriptUserOrigin, UserRecord } from '@cairn/shared';
import {
  chiefIdFormat,
  mailSharedTranscript,
  newChiefThreadId,
  redactPostContent,
  WAKE_HEADER_RE,
} from '@cairn/shared';
import { eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import type { CommitEffects } from '../../db/commit-effects.js';
import { chief, chiefMessage, chiefThread, type MessageFileSource } from '../../db/schema.js';
import { sha256Hex } from '../../lib/crypto.js';
import { HttpError } from '../../lib/errors.js';
import { newUuidv7, nowMs } from '../../lib/ids.js';
import type { MachineWakeHub } from '../machines/machine-wake-hub.js';
import { resolveFileSource } from '../projects/file-source.js';
import { chiefRemoteTools } from '../providers/routing-rules.js';
import type { ConversationStreamHub, TeamStreamHub } from '../system/events.js';
import { APPROVAL_CARD_ID_PREFIX } from './coordinator-question-store.js';
import { chiefRowOf, existingCoordinatorThread } from './coordinator-rows.js';

export interface ChiefDeps extends CommitEffects {
  sentByAgent?: boolean;
  db: Db;
  hub: TeamStreamHub;
  machineHub?: MachineWakeHub;
  user: UserRecord;
  convHub?: ConversationStreamHub;
}

export interface ChiefResourceDeps extends ChiefDeps {
  skillsDir: string;
}

export type ChiefRow = typeof chief.$inferSelect;
export type ThreadRow = typeof chiefThread.$inferSelect;

export const COORDINATOR_THREAD_TITLE = 'Coordinator';

export function parseChiefTrigger(prompt: string | null): 'user' | ChiefWakeKind | 'wake' {
  if (!prompt) return 'user';
  const m = WAKE_HEADER_RE.exec(prompt);
  if (!m) return 'user';
  const kind = m[1];
  return kind === 'settle' || kind === 'failed' || kind === 'wake' ? kind : 'wake';
}

export function isPersonTurn(turn: {
  prompt: string | null;
  ownerMessageIds: readonly string[] | null;
}): boolean {
  return parseChiefTrigger(turn.prompt) === 'user' || (turn.ownerMessageIds?.length ?? 0) > 0;
}

export function watchProvenance(todoId: string): string {
  return `watch:${todoId}`;
}

export function ensureChief(deps: ChiefDeps, teamId: string): ChiefRow {
  const existing = chiefRowOf(deps, teamId);
  if (existing) return existing;
  const id = chiefIdFormat(deps.user.id, teamId);
  deps.db
    .insert(chief)
    .values({
      id,
      userId: deps.user.id,
      teamId,
      watches: [],
      wakes: [],
      lastTurnAt: null,
      createdAt: nowMs(),
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone || null,
    })
    .run();
  const row = deps.db.select().from(chief).where(eq(chief.id, id)).get();
  if (!row) throw new Error('chief missing after insert');
  return row;
}

export function chiefToolDefHashes(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const def of chiefRemoteTools()) {
    const digest = sha256Hex(JSON.stringify(def));
    out[def.name] = Buffer.from(digest, 'hex').toString('base64url').slice(0, 12);
  }
  return out;
}

export function seedCoordinatorChannelGreetingIfEmpty(
  db: Db,
  row: Pick<ThreadRow, 'id' | 'projectId' | 'createdAt'>,
  userDisplayName: string,
  scopeName: string | null,
): boolean {
  const existing = db
    .select({ id: chiefMessage.id })
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, row.id))
    .limit(1)
    .get();
  if (existing !== undefined) return false;
  const name = userDisplayName.trim() || 'Owner';
  const content =
    scopeName !== null
      ? {
          kind: 'chief_notice' as const,
          provenance: 'system' as const,
          message: `${name}，你想在 ${scopeName} 里做什么？`,
          copy: {
            key: '{name}，你想在 {project} 里做什么？',
            vars: { name, project: scopeName },
          },
        }
      : {
          kind: 'chief_notice' as const,
          provenance: 'system' as const,
          message: `你好，${name}。你想让我做什么？`,
          copy: {
            key: '你好，{name}。你想让我做什么？',
            vars: { name },
          },
        };
  db.insert(chiefMessage)
    .values({
      id: `greeting-${row.id}`,
      threadId: row.id,
      projectId: row.projectId,
      role: 'system',
      content,
      createdAt: row.createdAt,
    })
    .onConflictDoNothing()
    .run();
  return true;
}

export function insertCoordinatorThread(
  deps: ChiefDeps,
  chiefRow: ChiefRow,
  scope: { id: string; name: string } | null,
): { row: ThreadRow; created: boolean } {
  const now = nowMs();
  const inserted = deps.db
    .insert(chiefThread)
    .values({
      id: newChiefThreadId(newUuidv7()),
      chiefId: chiefRow.id,
      userId: chiefRow.userId,
      teamId: chiefRow.teamId,
      projectId: scope?.id ?? null,
      title: scope?.name ?? COORDINATOR_THREAD_TITLE,
      createdAt: now,
      updatedAt: now,
      lastTurnAt: null,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: now,
      pendingSessionResumeAt: null,
      toolDefHashes: chiefToolDefHashes(),
      toolResultHashes: {},
      activeRun: null,
    })
    .onConflictDoNothing()
    .run();
  const row = existingCoordinatorThread(deps, chiefRow, scope?.id ?? null);
  if (!row) throw new Error('coordinator thread missing after insert');
  seedCoordinatorChannelGreetingIfEmpty(deps.db, row, deps.user.displayName, scope?.name ?? null);
  return { row, created: inserted.changes > 0 };
}

export function coordinatorThreadRow(deps: ChiefDeps, chiefRow: ChiefRow): ThreadRow {
  const row =
    existingCoordinatorThread(deps, chiefRow) ?? insertCoordinatorThread(deps, chiefRow, null).row;
  seedCoordinatorChannelGreetingIfEmpty(deps.db, row, deps.user.displayName, null);
  return row;
}

function writingTurnProjectId(db: Db, row: { id: string; threadId: string }): string | null {
  // The per-turn scope used to live on the retired step row; the thread's project is the
  // surviving attribution for messages written without an explicit project.
  return (
    db
      .select({ projectId: chiefThread.projectId })
      .from(chiefThread)
      .where(eq(chiefThread.id, row.threadId))
      .get()?.projectId ?? null
  );
}

function scrubMailFenceContent(content: unknown): unknown {
  if (typeof content === 'string') return mailSharedTranscript(content);
  if (Array.isArray(content)) return content.map(scrubMailFenceContent);
  if (content !== null && typeof content === 'object') {
    return Object.fromEntries(
      Object.entries(content).map(([key, value]) => [
        key,
        typeof value === 'string' ? mailSharedTranscript(value) : scrubMailFenceContent(value),
      ]),
    );
  }
  return content;
}

function scrubbedChiefContent(content: unknown): unknown {
  return JSON.parse(JSON.stringify(redactPostContent(scrubMailFenceContent(content)))) as unknown;
}

export function chiefMessageStored(
  db: Db,
  row: {
    id: string;
    threadId: string;
    role: 'system' | 'user' | 'assistant';
    content: unknown;
    createdAt: number;
  },
): boolean {
  const stored = db.select().from(chiefMessage).where(eq(chiefMessage.id, row.id)).get();
  return (
    stored !== undefined &&
    stored.threadId === row.threadId &&
    stored.role === row.role &&
    stored.createdAt === row.createdAt &&
    isDeepStrictEqual(stored.content, scrubbedChiefContent(row.content))
  );
}

export type ChiefMessageWrite = {
  id: string;
  threadId: string;
  role: 'system' | 'user' | 'assistant';
  content: unknown;
  createdAt: number;
  projectId?: string | null;
  origin?: TranscriptUserOrigin | null;
  fileSource?: MessageFileSource | null;
};

function storedChiefMessage(db: Db, row: ChiefMessageWrite) {
  if (row.id.startsWith(APPROVAL_CARD_ID_PREFIX)) {
    throw new HttpError(403, 'approval cards are written only by the server');
  }
  return {
    ...row,
    content: scrubbedChiefContent(row.content),
    projectId: row.projectId === undefined ? writingTurnProjectId(db, row) : row.projectId,
    origin: row.origin ?? null,
  };
}

export function insertChiefMessageOnce(db: Db, row: ChiefMessageWrite) {
  const stored = storedChiefMessage(db, row);
  if (db.insert(chiefMessage).values(stored).onConflictDoNothing().run().changes !== 1) return null;
  db.update(chiefThread).set({ updatedAt: nowMs() }).where(eq(chiefThread.id, row.threadId)).run();
  return stored;
}

export function upsertChiefMessage(db: Db, row: ChiefMessageWrite) {
  const written = storedChiefMessage(db, row);
  const existing = db
    .select({ fileSource: chiefMessage.fileSource })
    .from(chiefMessage)
    .where(eq(chiefMessage.id, row.id))
    .get();
  const fileSource = resolveFileSource(existing?.fileSource, row.fileSource);
  db.insert(chiefMessage)
    .values({ ...written, fileSource })
    .onConflictDoUpdate({
      target: chiefMessage.id,
      set: {
        role: written.role,
        content: written.content,
        createdAt: written.createdAt,
        origin: sql`coalesce(excluded.origin, ${chiefMessage.origin})`,
        fileSource,
      },
    })
    .run();
  db.update(chiefThread).set({ updatedAt: nowMs() }).where(eq(chiefThread.id, row.threadId)).run();
  const persisted = db
    .select({ fileSource: chiefMessage.fileSource })
    .from(chiefMessage)
    .where(eq(chiefMessage.id, row.id))
    .get();
  return { ...written, fileSource: persisted?.fileSource ?? null };
}
