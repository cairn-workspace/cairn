import { todoSectionSchema } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { chief, chiefThread, project, schedule, todo } from '../src/db/schema.js';
import { listTasks } from '../src/runtime/tasks/tasks.js';
import { listTodos } from '../src/runtime/tasks/todos.js';
import { listSchedules } from '../src/state/schedules/schedules.js';
import { listTeamProjects } from '../src/system/bootstrap.js';
import { bootServer, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

describe('server recency ordering contracts', () => {
  test('listTodos sorts archived by archivedAt DESC and resolved by recency DESC', () => {
    const s = bootServer();
    servers.push(s);
    const now = Date.parse('2026-12-28T10:00:00.000Z');
    const hour = 3_600_000;

    s.db
      .insert(project)
      .values({
        id: 'proj-1',
        name: 'cairn',
        teamId: s.team.id,
        evidenceStore: 'attachments',
        archivedAt: null,
      })
      .run();

    s.db
      .insert(todo)
      .values([
        {
          id: 'res-old',
          seqNum: 1,
          teamId: s.team.id,
          projectId: 'proj-1',
          title: 'Older resolved',
          spec: '',
          phase: 'done',
          phaseAt: now - 48 * hour,
          lastRunAt: now - 48 * hour,
          ownerId: s.user.id,
          createdBy: s.user.id,
        },
        {
          id: 'res-new',
          seqNum: 2,
          teamId: s.team.id,
          projectId: 'proj-1',
          title: 'Newer resolved',
          spec: '',
          phase: 'done',
          phaseAt: now - 7 * hour,
          lastRunAt: now - 7 * hour,
          ownerId: s.user.id,
          createdBy: s.user.id,
        },
        {
          id: 'arch-old',
          seqNum: 3,
          teamId: s.team.id,
          projectId: 'proj-1',
          title: 'Older archived',
          spec: '',
          phase: 'closed',
          phaseAt: now - 1 * hour,
          lastRunAt: now - 1 * hour,
          archivedAt: now - 48 * hour,
          ownerId: s.user.id,
          createdBy: s.user.id,
        },
        {
          id: 'arch-new',
          seqNum: 4,
          teamId: s.team.id,
          projectId: 'proj-1',
          title: 'Newer archived',
          spec: '',
          phase: 'closed',
          phaseAt: now - 30 * hour,
          lastRunAt: now - 30 * hour,
          archivedAt: now - 2 * hour,
          ownerId: s.user.id,
          createdBy: s.user.id,
        },
      ])
      .run();

    const resolved = listTodos(s.svc, { teamId: s.team.id, section: 'resolved' });
    expect(resolved.map((row) => row.id)).toEqual(['res-new', 'res-old']);

    const archived = listTodos(s.svc, { teamId: s.team.id, archived: true });
    expect(archived.map((row) => row.id)).toEqual(['arch-new', 'arch-old']);
  });

  test('listTeamProjects keeps active projects ahead and sorts archived projects by archivedAt DESC', () => {
    const s = bootServer();
    servers.push(s);
    const now = Date.parse('2026-12-28T10:00:00.000Z');
    const hour = 3_600_000;

    s.db
      .insert(project)
      .values([
        {
          id: 'proj-arch-old',
          name: 'Archive Old',
          teamId: s.team.id,
          evidenceStore: 'attachments',
          archivedAt: now - 48 * hour,
        },
        {
          id: 'proj-active',
          name: 'Active One',
          teamId: s.team.id,
          evidenceStore: 'attachments',
          archivedAt: null,
        },
        {
          id: 'proj-arch-new',
          name: 'Archive New',
          teamId: s.team.id,
          evidenceStore: 'attachments',
          archivedAt: now - 2 * hour,
        },
      ])
      .run();

    const listed = listTeamProjects(s.ctx, s.team.id, 'http://localhost', {
      includeArchived: true,
    });
    expect(listed.map((row) => row.id)).toEqual(['proj-active', 'proj-arch-new', 'proj-arch-old']);
  });

  test('listSchedules orders by lastRunAt DESC, createdAt DESC, id ASC', () => {
    const s = bootServer();
    servers.push(s);
    const now = Date.parse('2026-12-28T10:00:00.000Z');
    const hour = 3_600_000;

    s.db
      .insert(chief)
      .values({
        id: 'chief-recency',
        teamId: s.team.id,
        userId: s.user.id,
        wakes: [],
        lastTurnAt: null,
        createdAt: now,
        tz: null,
      })
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: 'thread-recency',
        chiefId: 'chief-recency',
        userId: s.user.id,
        teamId: s.team.id,
        sessionId: 'sess-recency',
        sessionOpenedAt: now,
        projectId: null,
        title: 'Coordinator',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(schedule)
      .values([
        {
          id: 'sched-never-old',
          teamId: s.team.id,
          projectId: null,
          todoId: null,
          chiefThreadId: 'thread-recency',
          kind: 'cron',
          cron: '0 9 * * *',
          prompt: 'never old',
          enabled: true,
          tz: 'Asia/Shanghai',
          lastRunAt: null,
          createdAt: now - 20 * hour,
          createdBy: s.user.id,
        },
        {
          id: 'sched-old-run',
          teamId: s.team.id,
          projectId: null,
          todoId: null,
          chiefThreadId: 'thread-recency',
          kind: 'cron',
          cron: '0 9 * * *',
          prompt: 'old run',
          enabled: true,
          tz: 'Asia/Shanghai',
          lastRunAt: now - 12 * hour,
          createdAt: now - 30 * hour,
          createdBy: s.user.id,
        },
        {
          id: 'sched-new-run-b',
          teamId: s.team.id,
          projectId: null,
          todoId: null,
          chiefThreadId: 'thread-recency',
          kind: 'cron',
          cron: '0 9 * * *',
          prompt: 'new run b',
          enabled: true,
          tz: 'Asia/Shanghai',
          lastRunAt: now - 1 * hour,
          createdAt: now - 10 * hour,
          createdBy: s.user.id,
        },
        {
          id: 'sched-new-run-a',
          teamId: s.team.id,
          projectId: null,
          todoId: null,
          chiefThreadId: 'thread-recency',
          kind: 'cron',
          cron: '0 9 * * *',
          prompt: 'new run a',
          enabled: true,
          tz: 'Asia/Shanghai',
          lastRunAt: now - 1 * hour,
          createdAt: now - 10 * hour,
          createdBy: s.user.id,
        },
        {
          id: 'sched-never-new',
          teamId: s.team.id,
          projectId: null,
          todoId: null,
          chiefThreadId: 'thread-recency',
          kind: 'cron',
          cron: '0 9 * * *',
          prompt: 'never new',
          enabled: true,
          tz: 'Asia/Shanghai',
          lastRunAt: null,
          createdAt: now - 5 * hour,
          createdBy: s.user.id,
        },
      ])
      .run();

    const listed = listSchedules(s.svc, s.team.id);
    expect(listed.map((row) => row.id)).toEqual([
      'sched-new-run-a',
      'sched-new-run-b',
      'sched-old-run',
      'sched-never-new',
      'sched-never-old',
    ]);
  });

  test('listTodos and listTasks follow recency DESC across all TodoSection values with up_next as queue-order exception', () => {
    const s = bootServer();
    servers.push(s);
    const now = Date.now();
    const hour = 3_600_000;
    const sevenHoursAgo = now - 7 * hour;
    const twoDaysAgo = now - 48 * hour;

    s.db
      .insert(project)
      .values({
        id: 'proj-sections',
        name: 'cairn',
        teamId: s.team.id,
        evidenceStore: 'attachments',
        archivedAt: null,
      })
      .run();

    const phaseForSection = {
      needs_input: 'needs_input',
      failed: 'failed',
      up_next: 'todo',
      working: 'building',
      resolved: 'done',
      stopped: 'stopped',
    } as const;

    let seq = 1;
    for (const section of todoSectionSchema.options) {
      const phase = phaseForSection[section];
      s.db
        .insert(todo)
        .values([
          {
            id: `${section}-old`,
            seqNum: seq++,
            orderIndex: section === 'up_next' ? 1 : 2,
            teamId: s.team.id,
            projectId: 'proj-sections',
            title: `${section} old`,
            spec: '',
            phase,
            phaseAt: twoDaysAgo,
            lastRunAt: twoDaysAgo,
            ownerId: s.user.id,
            createdBy: s.user.id,
          },
          {
            id: `${section}-new`,
            seqNum: seq++,
            orderIndex: section === 'up_next' ? 2 : 1,
            teamId: s.team.id,
            projectId: 'proj-sections',
            title: `${section} new`,
            spec: '',
            phase,
            phaseAt: sevenHoursAgo,
            lastRunAt: sevenHoursAgo,
            ownerId: s.user.id,
            createdBy: s.user.id,
          },
        ])
        .run();
    }
    s.db
      .insert(todo)
      .values([
        {
          id: 'archived-old',
          seqNum: seq++,
          teamId: s.team.id,
          projectId: 'proj-sections',
          title: 'archived old',
          spec: '',
          phase: 'closed',
          phaseAt: now - hour,
          lastRunAt: now - hour,
          archivedAt: twoDaysAgo,
          ownerId: s.user.id,
          createdBy: s.user.id,
        },
        {
          id: 'archived-new',
          seqNum: seq++,
          teamId: s.team.id,
          projectId: 'proj-sections',
          title: 'archived new',
          spec: '',
          phase: 'closed',
          phaseAt: twoDaysAgo,
          lastRunAt: twoDaysAgo,
          archivedAt: sevenHoursAgo,
          ownerId: s.user.id,
          createdBy: s.user.id,
        },
      ])
      .run();

    const tasks = listTasks(s.svc, s.team.id, { sectionedOnly: true, now }).entries.filter(
      (entry) => entry.kind === 'todo',
    );
    for (const section of todoSectionSchema.options) {
      const expected =
        section === 'up_next'
          ? [`${section}-old`, `${section}-new`]
          : [`${section}-new`, `${section}-old`];
      expect(listTodos(s.svc, { teamId: s.team.id, section }).map((row) => row.id)).toEqual(
        expected,
      );
      const expectedTasks =
        section === 'resolved'
          ? ['archived-old', 'resolved-new', 'archived-new', 'resolved-old']
          : expected;
      expect(tasks.filter((entry) => entry.section === section).map((entry) => entry.id)).toEqual(
        expectedTasks,
      );
    }
    expect(listTodos(s.svc, { teamId: s.team.id, archived: true }).map((row) => row.id)).toEqual([
      'archived-new',
      'archived-old',
    ]);
  });
});
