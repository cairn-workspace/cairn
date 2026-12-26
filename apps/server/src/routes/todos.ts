import {
  type CreateTodoBody,
  conversationModelBodySchema,
  createTodoBodySchema,
  IN_PROGRESS_PHASES,
  isStartedTodo,
  needsYouQuerySchema,
  type RouteOverride,
  resumedAtBodySchema,
  runTodoOnBodySchema,
  type TodoRecord,
  taskAppActionBodySchema,
  tasksQuerySchema,
  threadMessageBodySchema,
} from '@cairn/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { AGENTS_REMOVED_MESSAGE } from '../lib/agents-removed.js';
import { conditionalGet } from '../lib/conditional-get.js';
import { conflict, HttpError, notFound } from '../lib/errors.js';
import { markArtifactNotesSent } from '../services/artifacts/artifact-notes.js';
import { attachmentIdsInUserText } from '../services/conversations/attachment-authorization.js';
import {
  setTaskModel,
  syncWorkerSessionModel,
  taskModel,
} from '../services/conversations/conversation-model.js';
import { requireCoordinatorRule } from '../services/coordinator/helpers.js';
import { handoffOarSession } from '../services/oar/oar-session-handoff.js';
import { oarHandoffDepsOf, oarStreamStoreOf } from '../services/oar/oar-worker-dispatch-context.js';
import {
  assertProjectWritable,
  assertTodoWritable,
} from '../services/projects/project-writable.js';
import { setQuotaResume } from '../services/providers/quota-wait.js';
import { assertPlatformUnlocked } from '../services/providers/routing-rules.js';
import {
  prepareStopForDone,
  stopActiveStepsAfterExit,
  stopActiveStepsForArchive,
} from '../services/tasks/builds.js';
import { listNeedsYou } from '../services/tasks/needs-you.js';
import { orchestrateTodo } from '../services/tasks/orchestrate.js';
import { PhaseTransitionError } from '../services/tasks/phase.js';
import {
  proxyTaskAppPreviewRequest,
  resolveTaskAppPreviewTarget,
} from '../services/tasks/task-app-preview.js';
import { actOnTaskApp, readTaskAppOutput } from '../services/tasks/task-apps.js';
import { moveTaskToMachine } from '../services/tasks/task-move.js';
import { listTasks } from '../services/tasks/tasks.js';
import { messageThreadAsUser } from '../services/tasks/thread-message.js';
import {
  createTodo,
  deleteTodo,
  getTodo,
  listTodos,
  setTodoArchived,
  updateTodo,
} from '../services/tasks/todos.js';
import { requireTeamTodo } from '../services/tasks/tool-guards.js';
import {
  patchTodoBodySchema,
  requireProject,
  requireTeam,
  svcOf,
  zodJson,
  zodQuery,
} from './helpers.js';

const teamOptionalQuerySchema = z.object({ teamId: z.string().optional() });
const todosQuerySchema = z.object({
  teamId: z.string().optional(),
  archived: z.string().optional(),
  section: z.enum(['active', 'needs_input', 'failed', 'up_next', 'working', 'resolved']).optional(),
});
const tasksRouteQuerySchema = z.object({
  teamId: z.string().optional(),
  sectioned: z.string().optional(),
});

function buildCreateRouteOverride(body: CreateTodoBody): RouteOverride | undefined {
  const override: RouteOverride = {};
  if (body.machineId !== undefined) override.machineId = body.machineId;
  if (body.harness !== undefined) override.harness = body.harness;
  if (body.effort !== undefined) override.effort = body.effort;
  if (body.helperPolicy !== undefined) override.helperPolicy = body.helperPolicy;
  if (body.model !== undefined) {
    const slashIdx = body.model.indexOf('/');
    const provider = slashIdx > 0 ? body.model.slice(0, slashIdx) : (body.harness ?? 'default');
    const modelId = slashIdx > 0 ? body.model.slice(slashIdx + 1) : body.model;
    override.model = {
      provider,
      modelId,
      thinkingLevel: body.effort ?? null,
    };
  }
  return Object.keys(override).length > 0 ? override : undefined;
}

export function createTodoRoutes(ctx: AppContext) {
  const svc = svcOf(ctx);

  return new Hono()
    .get('/api/todos', conditionalGet(), zodQuery(todosQuerySchema), (c) => {
      const q = c.req.valid('query');
      const teamId = requireTeam(ctx, q.teamId ?? ctx.team.id);
      return c.json(listTodos(svc, { teamId, archived: q.archived === '1', section: q.section }));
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
      assertTodoWritable(svc.db, prior);
      const body = c.req.valid('json');
      const record = getTodo(svc, id);
      if (!record) throw notFound(`todo ${id}`);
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
    .put('/api/todos/:id/model', zodJson(conversationModelBodySchema), async (c) => {
      const id = c.req.param('id');
      const body = c.req.valid('json');
      const prior = requireTeamTodo(svc.db, id, ctx.team.id);
      assertTodoWritable(svc.db, prior);
      const result = setTaskModel(svc, ctx.team.id, id, body.model);
      if (prior.latestBuildId) {
        const synced = syncWorkerSessionModel(
          { db: ctx.db, store: oarStreamStoreOf(ctx), machineHub: ctx.machineHub },
          {
            teamId: ctx.team.id,
            sessionId: prior.latestBuildId,
            choice: body.model,
          },
        );
        if (synced.rateLimited && synced.modelChanged) {
          await handoffOarSession(oarHandoffDepsOf(ctx), {
            sessionId: prior.latestBuildId,
            model: body.model,
          }).catch(() => undefined);
          return c.json(taskModel(ctx.db, ctx.team.id, id));
        }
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
      const sent = await messageThreadAsUser(svc, ctx.team.id, c.req.param('id'), body);
      markArtifactNotesSent(ctx.db, { teamId: ctx.team.id, userId: ctx.user.id }, [body.content]);
      return c.json(sent, 201);
    })
    .post('/api/projects/:id/todos', zodJson(createTodoBodySchema), (c) => {
      const row = requireProject(ctx, c.req.param('id'));
      assertProjectWritable(ctx.db, row.teamId, row.id);
      const body = c.req.valid('json');
      if (body.start === true) requireCoordinatorRule(svc, row.teamId);
      const routeOverride = buildCreateRouteOverride(body);
      const record = createTodo(svc, {
        teamId: row.teamId,
        projectId: row.id,
        title: body.title,
        spec: body.spec,
        ...(body.output !== undefined ? { output: body.output } : {}),
        ...(routeOverride !== undefined ? { routeOverride } : {}),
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
      const teamTodo = requireTeamTodo(ctx.db, id, ctx.team.id);
      const body = c.req.valid('json');
      if (body.assignment != null) throw new HttpError(410, AGENTS_REMOVED_MESSAGE);
      if (teamTodo.phase === 'closed' && body.phase !== undefined && body.phase !== 'closed') {
        if (teamTodo.projectId !== null)
          assertProjectWritable(svc.db, teamTodo.teamId, teamTodo.projectId);
      } else {
        assertTodoWritable(svc.db, teamTodo);
      }
      const prior = getTodo(svc, id);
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
      assertTodoWritable(svc.db, prior);
      await moveTaskToMachine(svc, requireTeamTodo(svc.db, id, ctx.team.id), body.machineId);
      const record = getTodo(svc, id);
      if (!record) throw notFound(`todo ${id}`);
      return c.json(record);
    })
    .post('/api/todos/:id/app', zodJson(taskAppActionBodySchema), (c) => {
      const row = requireTeamTodo(ctx.db, c.req.param('id'), ctx.team.id);
      actOnTaskApp(ctx, row.id, c.req.valid('json').action);
      return c.json({ app: getTodo(svc, row.id)?.app ?? null });
    })
    .get('/api/todos/:id/app/output', async (c) => {
      const row = requireTeamTodo(ctx.db, c.req.param('id'), ctx.team.id);
      return c.json(await readTaskAppOutput(ctx, row.id));
    })
    .get('/api/todos/:id/app/preview-target', (c) => {
      const row = requireTeamTodo(ctx.db, c.req.param('id'), ctx.team.id);
      c.header('cache-control', 'no-store');
      return c.json(
        resolveTaskAppPreviewTarget(ctx, {
          teamId: ctx.team.id,
          todoId: row.id,
          viewerMachineId: c.req.query('viewerMachineId') || undefined,
        }),
      );
    })
    .all('/api/todos/:id/app/preview', (c) => {
      const row = requireTeamTodo(ctx.db, c.req.param('id'), ctx.team.id);
      return proxyTaskAppPreviewRequest(ctx, {
        teamId: ctx.team.id,
        todoId: row.id,
        subpath: '/',
        request: c.req.raw,
      });
    })
    .all('/api/todos/:id/app/preview/*', (c) => {
      const row = requireTeamTodo(ctx.db, c.req.param('id'), ctx.team.id);
      const prefix = `/api/todos/${encodeURIComponent(row.id)}/app/preview`;
      const rawPrefix = `/api/todos/${row.id}/app/preview`;
      const pathname = new URL(c.req.url).pathname;
      const subpath = pathname.startsWith(prefix)
        ? pathname.slice(prefix.length) || '/'
        : pathname.startsWith(rawPrefix)
          ? pathname.slice(rawPrefix.length) || '/'
          : '/';
      return proxyTaskAppPreviewRequest(ctx, {
        teamId: ctx.team.id,
        todoId: row.id,
        subpath,
        request: c.req.raw,
      });
    })
    .post('/api/todos/:id/archive', (c) => {
      const id = c.req.param('id');
      const prior = requireTeamTodo(ctx.db, id, ctx.team.id);
      if (prior.projectId !== null) assertProjectWritable(svc.db, prior.teamId, prior.projectId);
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
      if (prior.projectId !== null) assertProjectWritable(svc.db, prior.teamId, prior.projectId);
      const record = setTodoArchived(svc, id, false);
      if (!record) throw notFound(`todo ${id}`);
      return c.json(record);
    })
    .post('/api/todos/:id/stop-and-done', async (c) => {
      const id = c.req.param('id');
      const teamTodo = requireTeamTodo(ctx.db, id, ctx.team.id);
      assertTodoWritable(svc.db, teamTodo);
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
    .delete('/api/todos/:id', (c) => {
      const id = c.req.param('id');
      const prior = requireTeamTodo(ctx.db, id, ctx.team.id);
      if (prior.projectId !== null) assertProjectWritable(svc.db, prior.teamId, prior.projectId);
      stopActiveStepsForArchive(svc, id, { actor: 'system', reason: 'task deleted' });
      if (!deleteTodo(svc, id)) throw notFound(`todo ${id}`);
      return c.body(null, 204);
    });
}
