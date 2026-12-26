import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { notification, project, todo } from '../src/db/schema.js';
import { COORDINATOR_ALWAYS_LOAD_TOOL_NAMES } from '../src/services/coordinator/oar-coordinator-mcp.js';
import {
  linkWorkerTodoAndWatch,
  recordTodoWithoutStarting,
} from '../src/services/coordinator/oar-coordinator-mcp-todo-link.js';
import { listRuns } from '../src/services/oar/run-trace-list.js';
import { canDeliverNotification } from '../src/services/projects/project-visibility.js';
import { assertTodoWritable } from '../src/services/projects/project-writable.js';
import { TeamStreamHub } from '../src/services/system/events.js';
import { getTodo } from '../src/services/tasks/todo-read.js';
import { listTodos, setTodoArchived } from '../src/services/tasks/todos.js';
import { bootServer } from './helpers.js';

function makeMcpDeps(s: ReturnType<typeof bootServer>) {
  return {
    db: s.db,
    store: {} as never,
    machineHub: {
      connectionId: () => undefined,
      isConnected: () => false,
      onDisconnect: () => () => {},
      sendToMachine: () => false,
    },
    secretBox: {} as never,
    hub: new TeamStreamHub(),
    user: s.user,
    teamId: s.team.id,
    sessionId: 'coord-session-1',
    attachmentsDir: s.ctx.attachmentsDir,
  };
}

test('0-project team creates projectless coordinator tasks without auto-creating Research project', () => {
  const s = bootServer();
  const deps = makeMcpDeps(s);

  expect(s.db.select().from(project).all()).toHaveLength(0);

  const todoA = linkWorkerTodoAndWatch(deps, {
    workerSessionId: 'worker-sess-a',
    prompt: '随便来个只读的小测试',
    title: '只读测试 A',
    projectId: undefined,
  });
  expect(todoA).not.toBeNull();
  expect(todoA?.projectId).toBeNull();
  expect(todoA?.output).toBe('info');

  const savedB = recordTodoWithoutStarting(deps, {
    prompt: '待办调研 B',
    title: '调研 B',
    projectId: undefined,
  });
  expect(savedB.ok).toBe(true);
  expect(savedB.projectId).toBeNull();

  // No built-in "调研" / research-* project may ever be created silently.
  expect(s.db.select().from(project).all()).toHaveLength(0);

  const rowA = s.db.select().from(todo).where(eq(todo.id, todoA!.id)).get()!;
  const rowB = s.db.select().from(todo).where(eq(todo.id, savedB.id)).get()!;
  expect(rowA.projectId).toBeNull();
  expect(rowB.projectId).toBeNull();

  // Visible in listTodos, run-trace-list, writable guard, and notification delivery.
  const listed = listTodos(s.svc, { teamId: s.team.id });
  expect(listed.map((t) => t.id)).toEqual(expect.arrayContaining([todoA!.id, savedB.id]));
  expect(() => assertTodoWritable(s.db, rowA)).not.toThrow();
  expect(listRuns(s.db, s.team.id, { limit: 20, problems: false })).toBeDefined();

  const notifId = 'notif-projectless-a';
  s.db
    .insert(notification)
    .values({
      id: notifId,
      teamId: s.team.id,
      userId: s.user.id,
      type: 'todo_done',
      entityId: todoA!.id,
      entityRef: { title: todoA!.title, projectId: null, seqNum: todoA!.seqNum },
      agentName: 'Coordinator',
      createdAt: Date.now(),
    })
    .run();
  expect(canDeliverNotification(s.db, notifId)).toBe(true);

  // Multi-entity negative control: archiving sibling A leaves sibling B untouched.
  setTodoArchived(s.svc, todoA!.id, true);
  expect(getTodo(s.svc, todoA!.id)?.archivedAt).not.toBeNull();
  expect(getTodo(s.svc, savedB.id)?.archivedAt).toBeNull();
  expect(getTodo(s.svc, savedB.id)?.projectId).toBeNull();
  expect(s.db.select().from(project).all()).toHaveLength(0);
});

test('a task that names no project stays out of the projects the team already has', () => {
  const s = bootServer();
  const deps = makeMcpDeps(s);
  const now = Date.now();
  s.db
    .insert(project)
    .values({
      id: 'p-shop',
      teamId: s.team.id,
      name: 'Shop',
      createdAt: now,
      updatedAt: now,
    } as never)
    .run();

  const started = linkWorkerTodoAndWatch(deps, {
    workerSessionId: 'worker-sess-none',
    prompt: 'What is the weather like in Lisbon?',
    title: 'Weather',
    projectId: undefined,
  });
  const saved = recordTodoWithoutStarting(deps, {
    prompt: 'Compare two phones',
    title: 'Phones',
    projectId: undefined,
  });
  const named = linkWorkerTodoAndWatch(deps, {
    workerSessionId: 'worker-sess-shop',
    prompt: 'Fix the cart',
    title: 'Cart',
    projectId: 'p-shop',
  });

  expect(started?.projectId).toBeNull();
  expect(saved.projectId).toBeNull();
  expect(named?.projectId).toBe('p-shop');
});

test('the Coordinator sees create_project without searching for it', () => {
  expect(COORDINATOR_ALWAYS_LOAD_TOOL_NAMES.has('create_project')).toBe(true);
});
