import type { AgentRecord, ChiefGetResponse, ChiefTurnErrorContent } from '@cairn/shared';
import {
  CHANNEL_GREETING_OPEN,
  COORDINATOR_NOT_READY,
  chiefTurnErrorContentSchema,
  redactSecrets,
  type TaskSource,
  TRANSCRIPT_PROMPT_ROW_ID_PREFIX,
  threadMessageContentSchema,
  titleAuthor,
} from '@cairn/shared';
import { and, asc, desc, eq, isNull, like, notLike, or, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chief, chiefMessage, chiefThread, coordinatorInput, project } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { tidyText } from '../../lib/tidy-text.js';
import type { ChiefDeps, ChiefRow, ThreadRow } from '../chief-store.js';
import { PICKED_PROJECT_OPEN } from '../picked-project.js';
import { listedProjects } from '../project-scope.js';
import { coordinatorProfile, type RouteProfile } from '../routing-rules.js';
import { isValidTimezone } from '../schedules.js';

export function extractText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = content
      .map((b) =>
        b !== null && typeof b === 'object' && 'text' in b && typeof b.text === 'string'
          ? b.text
          : null,
      )
      .filter((t): t is string => t !== null);
    return parts.length > 0 ? parts.join('') : null;
  }
  return null;
}

export function taskLink(todoId: string, title: string): string {
  const clean = title.replace(/[\r\n]+/g, ' ').trim();
  const label = clean !== '' ? clean : '任务';
  return `[${label.replace(/[\\[\]]/g, '\\$&')}](todo:${todoId})`;
}

export function safeTaskLink(
  row: {
    id: string;
    title: string;
    seqNum?: number | null;
  } & TaskSource,
): string {
  if (titleAuthor(row) === 'third-party') {
    return taskLink(row.id, row.seqNum != null ? `#${row.seqNum}` : '任务');
  }
  return taskLink(row.id, row.title);
}

export function promptProjectName(name: string): string {
  return name.replace(/[【】\r\n]+/g, ' ').trim();
}

export function promptWithPickedProject(
  picked: { id: string; name: string } | null,
  content: string,
): string {
  return picked === null
    ? content
    : `${PICKED_PROJECT_OPEN}${promptProjectName(picked.name)}（id: ${picked.id}）】\n${content}`;
}

export function pickedProjectOf(
  db: ChiefDeps['db'],
  teamId: string,
  projectId: string | null | undefined,
): { id: string; name: string; repoKind: string | null } | null {
  if (projectId == null) return null;
  return (
    db
      .select({ id: project.id, name: project.name, repoKind: project.repoKind })
      .from(project)
      .where(and(eq(project.id, projectId), listedProjects(teamId)))
      .get() ?? null
  );
}

export function requireUnarchivedProject(db: Db, projectId: string): void {
  const row = db
    .select({ archivedAt: project.archivedAt })
    .from(project)
    .where(eq(project.id, projectId))
    .get();
  if (row?.archivedAt != null) throw new HttpError(409, `project ${projectId} is archived`);
}

export function getChiefThread(deps: { db: Db }, threadId: string): ThreadRow | undefined {
  return deps.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
}

export function requireCoordinatorRule(deps: ChiefDeps, teamId: string): RouteProfile {
  const profile = coordinatorProfile(deps.db, teamId);
  if (profile === null) {
    throw new HttpError(
      409,
      'no coordinator routing rule (set one in routing settings: PATCH /api/teams/:id/routing-rules/coordinator)',
      COORDINATOR_NOT_READY,
    );
  }
  if (!profile.modelId) {
    throw new HttpError(
      409,
      'coordinator routing rule has no model configured',
      COORDINATOR_NOT_READY,
    );
  }
  return profile;
}

export function requireWritableThread(row: ThreadRow): void {
  if (row.archivedAt !== null) throw new HttpError(409, `chief thread ${row.id} is archived`);
}

export function rememberChiefTimeZone(db: Db, chiefRow: ChiefRow, tz: string | undefined): void {
  if (tz === undefined || !isValidTimezone(tz) || chiefRow.tz === tz) return;
  db.update(chief).set({ tz }).where(eq(chief.id, chiefRow.id)).run();
  chiefRow.tz = tz;
}

export function toChiefRecord(
  row: ChiefRow,
  profile: RouteProfile | null,
): ChiefGetResponse['chief'] {
  return {
    id: row.id,
    userId: row.userId,
    teamId: row.teamId,
    agent: profile !== null ? { agentId: profile.id } : null,
    lastTurnAt: row.lastTurnAt,
    createdAt: row.createdAt,
    tz: row.tz,
  };
}

export function coordinatorRecordOf(row: RouteProfile): AgentRecord {
  return {
    id: row.id,
    displayName: row.displayName,
    description: row.description,
    status: 'active',
    avatarUrl: null,
    provider: row.provider,
    modelId: row.modelId,
    thinkingLevel: row.thinkingLevel,
    tools: row.tools,
    secrets: row.secrets,
    defaultSkill: row.defaultSkill,
    skillsAllowlist: row.skillsAllowlist,
    machineId: row.machineId,
  };
}

export interface ThreadTurnErrorRecord {
  stepId: string;
  createdAt: number;
  ownerMessageIds: string[];
  error: ChiefTurnErrorContent;
}

export function turnErrorRecordOf(
  db: Db,
  stepId: string,
): { createdAt: number; error: ChiefTurnErrorContent } | null {
  const row = db
    .select({ content: chiefMessage.content, createdAt: chiefMessage.createdAt })
    .from(chiefMessage)
    .where(eq(chiefMessage.id, `chief-err-${stepId}`))
    .get();
  if (row === undefined) return null;
  let content: unknown = row.content;
  if (typeof content === 'string') {
    try {
      content = JSON.parse(content);
    } catch {
      return null;
    }
  }
  const parsed = chiefTurnErrorContentSchema.safeParse(content);
  return parsed.success ? { createdAt: row.createdAt, error: parsed.data } : null;
}

export function turnErrorOf(db: Db, stepId: string): string | null {
  return turnErrorRecordOf(db, stepId)?.error.message ?? null;
}

export function latestThreadTurnError(db: Db, threadId: string): ThreadTurnErrorRecord | null {
  const latestInput = db
    .select({
      stepId: coordinatorInput.stepId,
      ownerMessageIds: coordinatorInput.ownerMessageIds,
      state: coordinatorInput.state,
    })
    .from(coordinatorInput)
    .where(eq(coordinatorInput.threadId, threadId))
    .orderBy(desc(coordinatorInput.createdAt), sql`rowid desc`)
    .limit(1)
    .get();
  const candidates: Array<{ stepId: string; ownerMessageIds: string[] }> = [];
  if (latestInput !== undefined) {
    if (latestInput.state === 'pending') return null;
    candidates.push({
      stepId: latestInput.stepId,
      ownerMessageIds: latestInput.ownerMessageIds ?? [],
    });
  }
  candidates.push({ stepId: threadId, ownerMessageIds: [] });

  for (const candidate of candidates) {
    const found = turnErrorRecordOf(db, candidate.stepId);
    if (found === null) continue;
    const newerAssistant = db
      .select({ id: chiefMessage.id })
      .from(chiefMessage)
      .where(
        and(
          eq(chiefMessage.threadId, threadId),
          eq(chiefMessage.role, 'assistant'),
          sql`${chiefMessage.createdAt} > ${found.createdAt}`,
        ),
      )
      .limit(1)
      .get();
    if (newerAssistant !== undefined) return null;
    return {
      stepId: candidate.stepId,
      createdAt: found.createdAt,
      ownerMessageIds: candidate.ownerMessageIds,
      error: found.error,
    };
  }
  return null;
}

export function dropUnstartedGreeting(db: Db, threadId: string): void {
  // The greeting is queued as a coordinator input now; drop an unstarted one the same way the
  // retired pending chief step used to be dropped.
  db.delete(coordinatorInput)
    .where(
      and(
        eq(coordinatorInput.threadId, threadId),
        eq(coordinatorInput.state, 'pending'),
        sql`json_array_length(${coordinatorInput.ownerMessageIds}) = 0`,
        like(coordinatorInput.content, `${PICKED_PROJECT_OPEN}%${CHANNEL_GREETING_OPEN}%`),
      ),
    )
    .run();
}

export function directThreadMessagesSinceLastTurn(db: Db, threadId: string): string | null {
  const lastMsg = db
    .select({
      createdAt: chiefMessage.createdAt,
    })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, threadId),
        or(
          and(
            eq(chiefMessage.role, 'user'),
            or(isNull(chiefMessage.origin), eq(chiefMessage.origin, 'user')),
            notLike(chiefMessage.id, `${TRANSCRIPT_PROMPT_ROW_ID_PREFIX}%`),
          ),
          eq(chiefMessage.role, 'assistant'),
        ),
      ),
    )
    .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
    .get();
  const anchorCreatedAt = lastMsg?.createdAt ?? -1;
  const afterAnchor =
    anchorCreatedAt < 0 ? undefined : sql`${chiefMessage.createdAt} > ${anchorCreatedAt}`;
  const lines = db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, threadId),
        eq(chiefMessage.role, 'system'),
        like(chiefMessage.content, '%thread-message%'),
        afterAnchor,
      ),
    )
    .orderBy(asc(chiefMessage.createdAt), sql`rowid asc`)
    .all()
    .flatMap((row) => {
      const parsed = threadMessageContentSchema.safeParse(
        typeof row.content === 'string' ? JSON.parse(row.content) : row.content,
      );
      return parsed.success && (parsed.data.by ?? 'user') === 'user'
        ? [
            `- ${taskLink(parsed.data.todoId, '任务')}：${tidyText(redactSecrets(parsed.data.excerpt).value as string)}`,
          ]
        : [];
    });
  return lines.length === 0
    ? null
    : `【你上一轮之后，用户直接对这些 thread 说了话（已送达，不用转述）】\n${lines.join('\n')}\n\n`;
}
