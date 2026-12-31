import type { ChiefThread } from '@cairn/shared';
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import { chiefThread } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { isValidTimezone } from '../../state/schedules/schedules.js';
import { existingCoordinatorThread } from './coordinator-rows.js';
import {
  type ChiefDeps,
  ensureChief,
  insertCoordinatorThread,
  seedCoordinatorChannelGreetingIfEmpty,
  type ThreadRow,
} from './coordinator-store.js';
import {
  getChiefThread,
  pickedProjectOf,
  rememberChiefTimeZone,
  requireUnarchivedProject,
} from './helpers.js';
import { chiefThreadView } from './status.js';

export function existingProjectChannelThread(
  deps: ChiefDeps,
  teamId: string,
  projectId: string,
): ThreadRow | null {
  const picked = pickedProjectOf(deps.db, teamId, projectId);
  if (picked === null) throw new HttpError(404, `project ${projectId}`);
  requireUnarchivedProject(deps.db, picked.id);
  const chiefRow = ensureChief(deps, teamId);
  const existing = existingCoordinatorThread(deps, chiefRow, picked.id);
  if (existing !== undefined) return existing;
  const archived = deps.db
    .select()
    .from(chiefThread)
    .where(
      and(
        eq(chiefThread.chiefId, chiefRow.id),
        eq(chiefThread.projectId, picked.id),
        isNotNull(chiefThread.archivedAt),
      ),
    )
    .orderBy(desc(chiefThread.updatedAt))
    .get();
  if (archived === undefined) return null;
  deps.db
    .update(chiefThread)
    .set({ archivedAt: null })
    .where(eq(chiefThread.id, archived.id))
    .run();
  deps.hub.publish(teamId, () => ({ type: 'chief.updated' }));
  return { ...archived, archivedAt: null };
}

function ensureProjectChannelThread(
  deps: ChiefDeps,
  teamId: string,
  projectId: string,
): {
  row: ThreadRow;
  picked: { id: string; name: string; repoKind: string | null };
  created: boolean;
} {
  const picked = pickedProjectOf(deps.db, teamId, projectId);
  if (picked === null) throw new HttpError(404, `project ${projectId}`);
  requireUnarchivedProject(deps.db, picked.id);
  const existing = existingProjectChannelThread(deps, teamId, projectId);
  if (existing !== null) return { row: existing, picked, created: false };
  const chiefRow = ensureChief(deps, teamId);
  return { row: insertCoordinatorThread(deps, chiefRow, picked).row, picked, created: true };
}

export function openProjectChannel(
  deps: ChiefDeps,
  teamId: string,
  projectId: string,
  tz?: string,
): { thread: ChiefThread; created: boolean } {
  if (tz !== undefined && !isValidTimezone(tz)) throw new HttpError(400, 'invalid time zone');
  const chiefRow = ensureChief(deps, teamId);
  rememberChiefTimeZone(deps.db, chiefRow, tz);
  const { row, picked, created } = ensureProjectChannelThread(deps, teamId, projectId);
  seedCoordinatorChannelGreetingIfEmpty(deps.db, row, deps.user.displayName, picked.name);
  const thread = getChiefThread(deps, row.id) ?? row;
  return { thread: chiefThreadView(deps, teamId, thread), created };
}
