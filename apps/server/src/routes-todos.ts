import {
  conversationModelBodySchema,
  createTodoBodySchema,
  IN_PROGRESS_PHASES,
  isStartedTodo,
  needsYouQuerySchema,
  postTodoBoardMessageBodySchema,
  resumedAtBodySchema,
  runTodoOnBodySchema,
  type TodoRecord,
  tasksQuerySchema,
  threadMessageBodySchema,
  todoBoardQuerySchema,
} from '@cairn/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from './context.js';
import { AGENTS_REMOVED_MESSAGE } from './lib/agents-removed.js';
import { conditionalGet } from './lib/conditional-get.js';
import { conflict, HttpError, notFound, taskArchived } from './lib/errors.js';
import {
  patchTodoBodySchema,
  requireProject,
  requireTeam,
  svcOf,
  zodJson,
  zodQuery,
} from './routes-helpers.js';
import { attachmentIdsInUserText } from './services/attachment-authorization.js';
import {
  prepareStopForDone,
  stopActiveStepsAfterExit,
  stopActiveStepsForArchive,
} from './services/builds.js';
import { requireCoordinatorRule } from './services/chief/helpers.js';
import { setTaskModel, syncWorkerSessionModel, taskModel } from './services/conversation-model.js';
import { listNeedsYou } from './services/needs-you.js';
import { handleOwnerBoardDoorbell } from './services/oar-peer-swarm.js';
import { oarStreamStoreOf, oarWorkerDispatchOf } from './services/oar-worker-dispatch-context.js';
import { orchestrateTodo } from './services/orchestrate.js';
import { PhaseTransitionError } from './services/phase.js';
import { assertProjectWritable } from './services/project-writable.js';
import { setQuotaResume } from './services/quota-wait.js';
import { assertPlatformUnlocked } from './services/routing-rules.js';
import { moveTaskToMachine } from './services/task-move.js';
import { listTasks } from './services/tasks.js';
import { messageThreadAsUser } from './services/thread-message.js';
import { appendTodoBoardMessage, readTodoBoard } from './services/todo-board.js';
import {
  createTodo,
  deleteTodo,
  getTodo,
  listTodos,
  setTodoArchived,
  updateTodo,
} from './services/todos.js';
import { requireTeamTodo } from './services/tool-guards.js';

const teamOptionalQuerySchema = z.object({ teamId: z.string().optional() });
const todosQuerySchema = z.object({
  teamId: z.string().optional(),
  archived: z.string().optional(),
});
const tasksRouteQuerySchema = z.object({
  teamId: z.string().optional(),
  sectioned: z.string().optional(),
});

export function createTodoRoutes(ctx: AppContext) {
  const svc = svcOf(ctx);

  return new Hono()
    .get('/api/todos', conditionalGet(), zodQuery(todosQuerySchema), (c) => {
      const q = c.req.valid('query');
      const teamId = requireTeam(ctx, q.teamId ?? ctx.team.id);
      return c.json(listTodos(svc, { teamId, archived: q.archived === '1' }));
    })
    .get('/api/tasks', conditionalGet(), zodQuery(tasksRouteQuerySchema), (c) => {
      const q = c.req.valid('query');
      const teamId = requireTeam(ctx, q.teamId ?? ctx.team.id);
      const sectionedOnly = q.sectioned === '1';
      return c.json(tasksQuerySchema.parse(listTasks(svc, teamId, { sectionedOnly })));
    })
    .get('/api/needs-you', zodQuery(teamOptionalQuerySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.valid('query').teamId ?? ctx.team.id);
      return c.json(needsYouQuerySchema.parse(listNeedsYou(svc, teamId)));
    })
    .get('/api/todos/:id', conditionalGet(), (c) => {
      const id = c.req.param('id');
      requireTeamTodo(ctx.db, id, ctx.team.id);
      const record = getTodo(svc, id);
      if (!record) throw notFound(`todo ${id}`);
      return c.json(record);
    })
    .post('/api/todos/:id/resume', zodJson(resumedAtBodySchema), (c) => {
      const id = c.req.param('id');
      const prior = requireTeamTodo(ctx.db, id, ctx.team.id);
      assertProjectWritable(svc.db, prior.teamId, prior.projectId);
      const body = c.req.valid('json');
      const record = getTodo(svc, id);
      if (!record) throw notFound(`todo ${id}`);
      if (record.archivedAt != null) throw taskArchived();
      const result =
        record.latestBuildId == null
          ? null
          : setQuotaResume(svc, record.latestBuildId, body.resume);
      if (result === null) throw conflict('This task is not waiting for quota');
      return c.json(result);
    })
    .get('/api/todos/:id/model', conditionalGet(), (c) => {
      return c.json(taskModel(ctx.db, ctx.team.id, c.req.param('id')));
    })
    .put('/api/todos/:id/model', zodJson(conversationModelBodySchema), (c) => {
      const id = c.req.param('id');
      const body = c.req.valid('json');
      const prior = requireTeamTodo(svc.db, id, ctx.team.id);
      assertProjectWritable(svc.db, prior.teamId, prior.projectId);
      const result = setTaskModel(svc, ctx.team.id, id, body.model);
      if (prior.latestBuildId) {
        syncWorkerSessionModel(
          { db: ctx.db, store: oarStreamStoreOf(ctx), machineHub: ctx.machineHub },
          {
            teamId: ctx.team.id,
            sessionId: prior.latestBuildId,
            choice: body.model,
            resolvedNext: result.next,
          },
        );
      }
      return c.json(result);
    })
    .post('/api/todos/:id/orchestrate', (c) => {
      const id = c.req.param('id');
      requireTeamTodo(ctx.db, id, ctx.team.id);
      const result = orchestrateTodo(svc, id);
      return c.json(result, 201);
    })
    .post('/api/todos/:id/messages', zodJson(threadMessageBodySchema), async (c) => {
      const body = c.req.valid('json');
      return c.json(await messageThreadAsUser(svc, ctx.team.id, c.req.param('id'), body), 201);
    })
    .post('/api/projects/:id/todos', zodJson(createTodoBodySchema), (c) => {
      const row = requireProject(ctx, c.req.param('id'));
      assertProjectWritable(ctx.db, row.teamId, row.id);
      const body = c.req.valid('json');
      if (body.start === true) requireCoordinatorRule(svc, row.teamId);
      const record = createTodo(svc, {
        teamId: row.teamId,
        projectId: row.id,
        title: body.title,
        spec: body.spec,
        ...(body.output !== undefined ? { output: body.output } : {}),
        ...(body.machineId !== undefined ? { routeOverride: { machineId: body.machineId } } : {}),
        createdBy: ctx.user.id,
        ownerId: ctx.user.id,
        userSpecAttachmentIds: attachmentIdsInUserText(body.spec, row.teamId),
        ...(body.start === true ? { publish: false } : {}),
      });
      if (body.start === true) {
        try {
          orchestrateTodo(svc, record.id);
        } catch (error) {
          svc.hub.publishTodoDoc(row.teamId, record);
          throw error;
        }
        return c.json(getTodo(svc, record.id) ?? record, 201);
      }
      return c.json(record, 201);
    })
    .patch('/api/todos/:id', zodJson(patchTodoBodySchema), (c) => {
      const id = c.req.param('id');
      requireTeamTodo(ctx.db, id, ctx.team.id);
      const body = c.req.valid('json');
      if (body.assignment != null) throw new HttpError(410, AGENTS_REMOVED_MESSAGE);
      const prior = getTodo(svc, id);
      if (prior !== null) assertProjectWritable(svc.db, prior.teamId, prior.projectId);
      if (
        prior !== null &&
        body.routeOverride !== undefined &&
        (body.routeOverride?.requiredCapabilities?.os ?? null) !==
          (prior.routeOverride?.requiredCapabilities?.os ?? null)
      ) {
        assertPlatformUnlocked(svc.db, id);
      }
      if (body.projectId !== undefined && body.projectId !== prior?.projectId) {
        assertProjectWritable(svc.db, ctx.team.id, body.projectId);
      }
      if (
        body.phase === 'todo' &&
        prior != null &&
        prior.phase !== 'todo' &&
        prior.phase !== 'closed' &&
        isStartedTodo(prior)
      ) {
        throw new HttpError(409, 'started task cannot be moved back to todo', 'already-started');
      }
      let record: TodoRecord | null;
      try {
        record = updateTodo(svc, id, body, {
          manualPhase: true,
          ...(body.spec !== undefined && prior !== null
            ? { userSpecAttachmentIds: attachmentIdsInUserText(body.spec, prior.teamId) }
            : {}),
        });
      } catch (err) {
        if (err instanceof PhaseTransitionError) throw conflict(err.message);
        throw err;
      }
      if (!record) throw notFound(`todo ${id}`);
      const closing = record.phase === 'closed' && prior?.phase !== 'closed';
      const exited =
        prior != null &&
        (IN_PROGRESS_PHASES as readonly string[]).includes(prior.phase) &&
        record.phase === 'done';
      if (closing || exited) {
        stopActiveStepsAfterExit(svc, id, {
          actor: 'person',
          reason: `${closing ? 'closed' : 'marked done'} by ${svc.user.displayName}`,
        });
      }
      return c.json(record);
    })
    .post('/api/todos/:id/runner', zodJson(runTodoOnBodySchema), async (c) => {
      const id = c.req.param('id');
      const body = c.req.valid('json');
      const prior = getTodo(svc, id);
      if (prior === null || prior.teamId !== ctx.team.id) throw notFound(`todo ${id}`);
      assertProjectWritable(svc.db, prior.teamId, prior.projectId);
      await moveTaskToMachine(svc, requireTeamTodo(svc.db, id, ctx.team.id), body.machineId);
      const record = getTodo(svc, id);
      if (!record) throw notFound(`todo ${id}`);
      return c.json(record);
    })
    .post('/api/todos/:id/archive', (c) => {
      const id = c.req.param('id');
      const prior = requireTeamTodo(ctx.db, id, ctx.team.id);
      assertProjectWritable(svc.db, prior.teamId, prior.projectId);
      const record = setTodoArchived(svc, id, true);
      if (!record) throw notFound(`todo ${id}`);
      stopActiveStepsForArchive(svc, id, {
        actor: 'person',
        reason: `archived by ${svc.user.displayName}`,
      });
      return c.json(getTodo(svc, id) ?? record);
    })
    .post('/api/todos/:id/unarchive', (c) => {
      const id = c.req.param('id');
      const prior = requireTeamTodo(ctx.db, id, ctx.team.id);
      assertProjectWritable(svc.db, prior.teamId, prior.projectId);
      const record = setTodoArchived(svc, id, false);
      if (!record) throw notFound(`todo ${id}`);
      return c.json(record);
    })
    .post('/api/todos/:id/stop-and-done', async (c) => {
      const id = c.req.param('id');
      const teamTodo = requireTeamTodo(ctx.db, id, ctx.team.id);
      assertProjectWritable(svc.db, teamTodo.teamId, teamTodo.projectId);
      const prior = getTodo(svc, id);
      if (!prior) throw notFound(`todo ${id}`);
      let prep: ReturnType<typeof prepareStopForDone>;
      try {
        prep = prepareStopForDone(svc, id, {
          actor: 'person',
          reason: `stop and mark done by ${svc.user.displayName}`,
        });
      } catch (err) {
        if (err instanceof PhaseTransitionError) throw conflict(err.message);
        throw err;
      }
      if (prep.state === 'stopping') {
        const record = getTodo(svc, id);
        if (!record) throw notFound(`todo ${id}`);
        return c.json({ state: 'stopping' as const, todo: record });
      }
      let record: TodoRecord | null;
      try {
        record = updateTodo(svc, id, { phase: 'done' }, { manualPhase: true });
      } catch (err) {
        if (err instanceof PhaseTransitionError) throw conflict(err.message);
        throw err;
      }
      if (!record) throw notFound(`todo ${id}`);
      return c.json({ state: 'done' as const, todo: record });
    })
    .get('/api/todos/:id/board', conditionalGet(), zodQuery(todoBoardQuerySchema), (c) => {
      const id = c.req.param('id');
      const teamTodo = requireTeamTodo(ctx.db, id, ctx.team.id);
      return c.json(
        readTodoBoard(
          { db: ctx.db, hub: ctx.hub, store: oarStreamStoreOf(ctx) },
          teamTodo,
          c.req.valid('query'),
        ),
      );
    })
    .post('/api/todos/:id/board', zodJson(postTodoBoardMessageBodySchema), async (c) => {
      const id = c.req.param('id');
      const teamTodo = requireTeamTodo(ctx.db, id, ctx.team.id);
      if (teamTodo.archivedAt !== null) throw taskArchived();
      assertProjectWritable(svc.db, teamTodo.teamId, teamTodo.projectId);
      const body = c.req.valid('json');
      const appended = appendTodoBoardMessage(
        {
          db: ctx.db,
          hub: ctx.hub,
          store: oarStreamStoreOf(ctx),
          readTodo: (todoId) => getTodo(svc, todoId),
        },
        {
          todoId: teamTodo.id,
          teamId: teamTodo.teamId,
          senderKind: 'owner',
          senderName: svc.user.displayName,
          sessionId: null,
          ...body,
        },
      );
      if (!appended.duplicate) {
        const record = getTodo(svc, id);
        if (record !== null) {
          await handleOwnerBoardDoorbell(
            {
              db: ctx.db,
              hub: ctx.hub,
              user: ctx.user,
              machineHub: ctx.machineHub,
              ...(ctx.convHub !== undefined ? { convHub: ctx.convHub } : {}),
              store: oarStreamStoreOf(ctx),
              dataDir: ctx.dataDir,
            },
            oarWorkerDispatchOf(ctx),
            record,
            appended.message,
          );
        }
      }
      return c.json(
        {
          message: appended.message,
          head: appended.head,
          summary: appended.summary,
          members: appended.members,
        },
        201,
      );
    })
    .delete('/api/todos/:id', (c) => {
      const id = c.req.param('id');
      const prior = requireTeamTodo(ctx.db, id, ctx.team.id);
      assertProjectWritable(svc.db, prior.teamId, prior.projectId);
      if (!deleteTodo(svc, id)) throw notFound(`todo ${id}`);
      return c.body(null, 204);
    });
}
