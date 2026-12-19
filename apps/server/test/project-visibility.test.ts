import { chiefIdFormat } from '@cairn/shared';
import { afterAll, describe, expect, test } from 'vitest';
import {
  chief as chiefTable,
  chiefThread as chiefThreadTable,
  notification as notificationTable,
  project as projectTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { newRecordId } from '../src/lib/ids.js';
import { canDeliverNotification } from '../src/services/projects/project-visibility.js';
import { bootServer } from './helpers.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const d of disposables) d();
});

describe('project-visibility service', () => {
  test('delivers notifications only when their thread and project are not archived', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());

    const now = Date.now();
    const activeProjectId = newRecordId();
    const archivedProjectId = newRecordId();
    const activeTodoId = newRecordId();
    const archivedProjectTodoId = newRecordId();
    const chiefId = chiefIdFormat(s.user.id, s.team.id);
    const activeThreadId = `chief-${newRecordId()}`;
    const archivedThreadId = `chief-${newRecordId()}`;
    const archivedProjectThreadId = `chief-${newRecordId()}`;

    s.db
      .insert(projectTable)
      .values([
        { id: activeProjectId, name: 'active-proj', teamId: s.team.id },
        { id: archivedProjectId, name: 'archived-proj', teamId: s.team.id, archivedAt: now },
      ])
      .run();

    s.db
      .insert(todoTable)
      .values([
        {
          id: activeTodoId,
          teamId: s.team.id,
          projectId: activeProjectId,
          title: 'active todo',
          spec: '',
          phaseAt: now,
          seqNum: 1,
        },
        {
          id: archivedProjectTodoId,
          teamId: s.team.id,
          projectId: archivedProjectId,
          title: 'archived proj todo',
          spec: '',
          phaseAt: now,
          seqNum: 2,
        },
      ])
      .run();

    s.db
      .insert(chiefTable)
      .values({ id: chiefId, userId: s.user.id, teamId: s.team.id, createdAt: now })
      .onConflictDoNothing()
      .run();

    s.db
      .insert(chiefThreadTable)
      .values([
        {
          id: activeThreadId,
          chiefId,
          userId: s.user.id,
          teamId: s.team.id,
          projectId: activeProjectId,
          title: 'active thread',
          sessionId: newRecordId(),
          sessionOpenedAt: now,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: archivedThreadId,
          chiefId,
          userId: s.user.id,
          teamId: s.team.id,
          projectId: activeProjectId,
          title: 'archived thread',
          sessionId: newRecordId(),
          sessionOpenedAt: now,
          archivedAt: now,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: archivedProjectThreadId,
          chiefId,
          userId: s.user.id,
          teamId: s.team.id,
          projectId: archivedProjectId,
          title: 'archived proj thread',
          sessionId: newRecordId(),
          sessionOpenedAt: now,
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    const makeNotif = (id: string, entityId: string, projectId: string | null) => {
      s.db
        .insert(notificationTable)
        .values({
          id,
          teamId: s.team.id,
          userId: s.user.id,
          type: 'todo_done',
          entityId,
          entityRef: { title: id, projectId, seqNum: null },
          agentName: 'Cairn',
          createdAt: now,
        })
        .run();
    };

    const activeTodoNotif = newRecordId();
    const archivedTodoNotif = newRecordId();
    const archivedRefNotif = newRecordId();
    const activeThreadNotif = newRecordId();
    const archivedThreadNotif = newRecordId();
    const archivedProjThreadNotif = newRecordId();

    makeNotif(activeTodoNotif, activeTodoId, activeProjectId);
    makeNotif(archivedTodoNotif, archivedProjectTodoId, null);
    makeNotif(archivedRefNotif, newRecordId(), archivedProjectId);
    makeNotif(activeThreadNotif, activeThreadId, null);
    makeNotif(archivedThreadNotif, archivedThreadId, null);
    makeNotif(archivedProjThreadNotif, archivedProjectThreadId, null);

    expect(canDeliverNotification(s.db, activeTodoNotif)).toBe(true);
    expect(canDeliverNotification(s.db, activeThreadNotif)).toBe(true);
    expect(canDeliverNotification(s.db, archivedTodoNotif)).toBe(false);
    expect(canDeliverNotification(s.db, archivedRefNotif)).toBe(false);
    expect(canDeliverNotification(s.db, archivedThreadNotif)).toBe(false);
    expect(canDeliverNotification(s.db, archivedProjThreadNotif)).toBe(false);
    expect(canDeliverNotification(s.db, 'missing-notif')).toBe(false);
  });
});
