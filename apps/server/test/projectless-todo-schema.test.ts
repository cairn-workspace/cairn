import { chiefWatchSchema, todoRecordSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { chief, project, todo } from '../src/db/schema.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import { addChiefWatch } from '../src/services/coordinator/wakes.js';
import { search } from '../src/services/memory/search.js';
import { notifyTodo } from '../src/services/notifications/notifications.js';
import { isSilencedTodoPush } from '../src/services/notifications/push.js';
import { canDeliverNotification } from '../src/services/projects/project-visibility.js';
import {
  assertProjectWritable,
  assertTodoWritable,
} from '../src/services/projects/project-writable.js';
import { createAutonomousTodo, getTodo, setTodoArchived } from '../src/services/tasks/todos.js';
import { bootServer, postProject } from './helpers.js';

test('projectless todo persists null projectId, stays writable, visible, searchable, and watchable', () => {
  const s = bootServer();
  const created = createAutonomousTodo(s.svc, {
    teamId: s.team.id,
    projectId: null,
    title: 'Projectless research check',
    spec: 'Compare latency across regions',
    createdBy: s.user.id,
    ownerId: s.user.id,
    output: 'info',
  });

  expect(created.projectId).toBeNull();
  expect(todoRecordSchema.parse(created).projectId).toBeNull();

  expect(() => assertProjectWritable(s.db, s.team.id, null)).not.toThrow();
  expect(() => assertTodoWritable(s.db, created)).not.toThrow();

  const notif = notifyTodo(s.svc, created, 'build_review');
  expect(notif).not.toBeNull();
  if (notif) {
    expect(canDeliverNotification(s.db, notif.id)).toBe(true);
  }
  expect(isSilencedTodoPush(s.db, s.team.id, `/app/todo/${created.id}`)).toBe(false);

  const searchResult = search({ db: s.db }, { teamId: s.team.id, q: 'Projectless research' });
  expect(searchResult.todos.some((row) => row.id === created.id && row.projectName === '')).toBe(
    true,
  );

  const chiefRow = ensureChief(s.svc, s.team.id);
  const threadRow = coordinatorThreadRow(s.svc, chiefRow);
  addChiefWatch(s.svc, {
    teamId: s.team.id,
    todo: created,
    projectName: '',
    threadId: threadRow.id,
  });
  const updatedChief = s.db.select().from(chief).where(eq(chief.id, chiefRow.id)).get();
  const watch = updatedChief?.watches.find((w) => w.todoId === created.id);
  expect(watch).toBeDefined();
  expect(chiefWatchSchema.parse(watch).projectId).toBeNull();

  const archived = setTodoArchived(s.svc, created.id, true);
  expect(archived?.archivedAt).not.toBeNull();
  expect(() => assertTodoWritable(s.db, archived!)).toThrow();
  if (notif) {
    expect(canDeliverNotification(s.db, notif.id)).toBe(false);
  }
  expect(isSilencedTodoPush(s.db, s.team.id, `/app/todo/${created.id}`)).toBe(true);
});

test('deleting a project sets todo.projectId to null via ON DELETE SET NULL', async () => {
  const s = bootServer();
  const projectId = await postProject(s.app);
  const created = createAutonomousTodo(s.svc, {
    teamId: s.team.id,
    projectId,
    title: 'Task before project deletion',
    spec: 'Spec text',
    createdBy: s.user.id,
    ownerId: s.user.id,
    output: 'info',
  });

  s.db.delete(project).where(eq(project.id, projectId)).run();
  const reloaded = getTodo(s.svc, created.id);
  expect(reloaded?.projectId).toBeNull();
  const raw = s.db
    .select({ projectId: todo.projectId })
    .from(todo)
    .where(eq(todo.id, created.id))
    .get();
  expect(raw?.projectId).toBeNull();
});
