import { join } from 'node:path';
import { inspectRepoInstructionFiles } from '@cairn/oar-runtime';
import {
  codeRequestAnswerSchema,
  createProjectBodySchema,
  type FsListResult,
  type FsPickResult,
  type ProjectRepoInstructionFile,
  patchProjectBodySchema,
  projectCreateAnswerSchema,
  REPO_INSTRUCTION_FILENAMES,
} from '@cairn/shared';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { actionJournal, actionProposal, build, project, todo } from '../db/schema.js';
import { conditionalGet } from '../lib/conditional-get.js';
import { HttpError, notFound } from '../lib/errors.js';
import { pairedDeviceIdOf, sameOriginPageWrite } from '../lib/token-auth.js';
import { answerProposal } from '../services/actions/action-proposals.js';
import { executeAction, undoJournalEntry } from '../services/actions/action-registry.js';
import { PREVIEW_CSP } from '../services/conversations/preview-tokens.js';
import { answerCodeCard } from '../services/coordinator/code-cards.js';
import { installMissingCoordinatorRuntime } from '../services/coordinator/host-runtime-block.js';
import { answerProjectCreateCard } from '../services/coordinator/project-create-cards.js';
import { OarStreamStore } from '../services/oar/oar-stream-store.js';
import { oarWorkerDispatchOf } from '../services/oar/oar-worker-dispatch-context.js';
import { listDir } from '../services/projects/fs-list.js';
import { pickFolder } from '../services/projects/fs-pick.js';
import { readBranches, readFiles, toProjectRecord } from '../services/projects/git.js';
import {
  backfillLocalProjectMachineIds,
  backfillWorkerSessionProjectIds,
  createProject,
  updateProject,
} from '../services/projects/projects.js';
import { listTeamProjects } from '../services/system/bootstrap.js';
import { runDataMigrationOnce } from '../services/system/data-migrations.js';
import { requireProjectDesignVersion } from '../services/tasks/artifact-versions.js';
import { toBuildRecord } from '../services/tasks/builds.js';
import { listTodos } from '../services/tasks/todos.js';
import {
  githubAppOf,
  jsonBody,
  requestOrigin,
  requireProject,
  requireTeam,
  svcOf,
  zodJson,
  zodQuery,
} from './helpers.js';

const projectsQuerySchema = z.object({
  teamId: z.string().optional(),
  includeArchived: z.string().optional(),
});
const projectFilesQuerySchema = z.object({
  ref: z.string().optional(),
  limit: z.string().optional(),
});
const fsListQuerySchema = z.object({ dir: z.string().optional() });
const answerProposalBodySchema = z.object({
  decision: z.enum(['refuse', 'allow-once', 'always']),
});

function projectPatchDepsOf(ctx: AppContext) {
  return {
    ...githubAppOf(ctx),
    db: ctx.db,
    box: ctx.secretBox,
    oauthClient: ctx.oauthClient,
    ...(ctx.githubFetch !== undefined ? { githubFetch: ctx.githubFetch } : {}),
    ...(ctx.githubBaseFetch !== undefined ? { githubBaseFetch: ctx.githubBaseFetch } : {}),
    ...(ctx.convHub !== undefined ? { convHub: ctx.convHub } : {}),
    skillsDir: ctx.skillsDir,
    homeDir: ctx.homeDir,
    dataDir: ctx.dataDir,
    reposDir: ctx.reposDir,
    attachmentsDir: ctx.attachmentsDir,
    // Lazy on purpose: the workspace-root getter re-resolves (and can
    // fail) on every read, and only a github→local conversion validates
    // a local path — ordinary patches must never touch it.
    resolveWorkspacesDir: () => ctx.workspacesDir,
    ...(ctx.logger !== undefined ? { logger: ctx.logger } : {}),
  };
}

export function createProjectRoutes(ctx: AppContext) {
  const svc = svcOf(ctx);
  try {
    const streamStore = () =>
      ctx.oarStreamStore ??
      new OarStreamStore({
        db: ctx.db,
        streamsDir: join(ctx.homeDir, 'streams'),
      });
    backfillLocalProjectMachineIds(ctx.db, streamStore);
    runDataMigrationOnce(ctx.db, 'worker-session-project-id-backfill', () =>
      backfillWorkerSessionProjectIds(ctx.db, streamStore),
    );
  } catch (error) {
    ctx.logger?.warn({ err: error }, 'project relational backfill skipped');
  }

  const journalListLimit = (raw: string | undefined): number => {
    const parsed = raw === undefined ? Number.NaN : Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) return 100;
    return Math.min(parsed, 500);
  };

  const setProjectArchive = (c: Context, actionId: 'project.archive' | 'project.unarchive') => {
    const row = requireProject(ctx, c.req.param('id') ?? '');
    if (row.teamId !== ctx.team.id) throw notFound(`project ${row.id}`);
    executeAction(
      {
        db: ctx.db,
        reposDir: ctx.reposDir,
        hub: ctx.hub,
        machineHub: ctx.machineHub,
        convHub: ctx.convHub,
      },
      {
        id: actionId,
        input: { projectId: row.id },
        actor: 'user',
        surface: 'web',
        teamId: ctx.team.id,
      },
    );
    const updated = ctx.db.select().from(project).where(eq(project.id, row.id)).get();
    if (updated === undefined) throw notFound(`project ${row.id}`);
    return c.json(toProjectRecord(updated, requestOrigin(c)));
  };

  return new Hono()
    .get('/api/projects', conditionalGet(), zodQuery(projectsQuerySchema), (c) => {
      const q = c.req.valid('query');
      const teamId = requireTeam(ctx, q.teamId ?? ctx.team.id);
      const origin = requestOrigin(c);
      const includeArchived = q.includeArchived === '1';
      return c.json(listTeamProjects(ctx, teamId, origin, { includeArchived }));
    })
    .get('/api/teams/:id/projects', conditionalGet(), zodQuery(projectsQuerySchema), (c) => {
      const q = c.req.valid('query');
      const teamId = requireTeam(ctx, c.req.param('id'));
      const origin = requestOrigin(c);
      const includeArchived = q.includeArchived === '1';
      return c.json(listTeamProjects(ctx, teamId, origin, { includeArchived }));
    })
    .get('/api/projects/:id/todos', conditionalGet(), (c) => {
      const row = requireProject(ctx, c.req.param('id'));
      return c.json(listTodos(svc, { projectId: row.id }));
    })
    .get('/api/projects/:id/builds', conditionalGet(), (c) => {
      const row = requireProject(ctx, c.req.param('id'));
      const todoIds = ctx.db
        .select({ id: todo.id })
        .from(todo)
        .where(and(eq(todo.projectId, row.id), isNull(todo.archivedAt)))
        .all()
        .map((r) => r.id);
      if (todoIds.length === 0) return c.json([]);
      const builds = ctx.db.select().from(build).where(inArray(build.todoId, todoIds)).all();
      return c.json(builds.map(toBuildRecord));
    })
    .get('/api/projects/:id/files', zodQuery(projectFilesQuerySchema), async (c) => {
      const row = requireProject(ctx, c.req.param('id'));
      const q = c.req.valid('query');
      return c.json(
        await readFiles(
          {
            ...ctx,
            box: ctx.secretBox,
            githubApp: ctx.mcpGithubApp,
          },
          row.id,
          q.ref,
          q.limit,
        ),
      );
    })
    .get('/api/projects/:id/repo-instructions', async (c) => {
      const row = requireProject(ctx, c.req.param('id'));
      if (row.repoKind === 'local' && row.localPath !== null && row.localPath.trim() !== '') {
        const seenRealPaths = new Set<string>();
        const files: ProjectRepoInstructionFile[] = [];
        for (const file of inspectRepoInstructionFiles(row.localPath)) {
          if (file.realPath !== undefined) {
            if (seenRealPaths.has(file.realPath)) continue;
            seenRealPaths.add(file.realPath);
          }
          files.push({ path: file.path, bytes: file.bytes });
        }
        return c.json({ files });
      }
      if (row.repoKind === null || row.repoKind === 'local') {
        return c.json({ files: [] as ProjectRepoInstructionFile[] });
      }
      try {
        const listed = await readFiles(
          {
            ...ctx,
            box: ctx.secretBox,
            githubApp: ctx.mcpGithubApp,
          },
          row.id,
          undefined,
          '500',
        );
        const byPath = new Map(listed.files.map((entry) => [entry.path, entry]));
        const files: ProjectRepoInstructionFile[] = [];
        for (const filename of REPO_INSTRUCTION_FILENAMES) {
          const entry = byPath.get(filename);
          if (entry !== undefined) {
            files.push({ path: filename, bytes: entry.size ?? 0 });
          }
        }
        return c.json({ files });
      } catch {
        return c.json({ files: [] as ProjectRepoInstructionFile[] });
      }
    })
    .get('/api/projects/:id/branches', async (c) => {
      const row = requireProject(ctx, c.req.param('id'));
      return c.json(
        await readBranches(
          {
            ...ctx,
            box: ctx.secretBox,
            githubApp: ctx.mcpGithubApp,
          },
          row.id,
        ),
      );
    })
    .post('/api/projects', zodJson(createProjectBodySchema), async (c) => {
      const body = c.req.valid('json');
      const teamId = requireTeam(ctx, body.teamId ?? ctx.team.id);
      const local = (body.kind ?? body.repoKind) === 'local';
      const row = await createProject(
        {
          ...svc,
          githubBaseFetch: ctx.githubBaseFetch,
          skillsDir: ctx.skillsDir,
          homeDir: ctx.homeDir,
          dataDir: ctx.dataDir,
          ...(local ? { workspacesDir: ctx.workspacesDir } : {}),
          logger: ctx.logger,
        },
        { ...body, teamId },
        pairedDeviceIdOf(c),
      );
      return c.json(toProjectRecord(row, requestOrigin(c)), 201);
    })
    .post('/api/teams/:id/projects', zodJson(createProjectBodySchema), async (c) => {
      const body = c.req.valid('json');
      const teamId = requireTeam(ctx, c.req.param('id'));
      const local = (body.kind ?? body.repoKind) === 'local';
      const row = await createProject(
        {
          ...svc,
          githubBaseFetch: ctx.githubBaseFetch,
          skillsDir: ctx.skillsDir,
          homeDir: ctx.homeDir,
          dataDir: ctx.dataDir,
          ...(local ? { workspacesDir: ctx.workspacesDir } : {}),
          logger: ctx.logger,
        },
        { ...body, teamId },
        pairedDeviceIdOf(c),
      );
      return c.json(toProjectRecord(row, requestOrigin(c)), 201);
    })
    .patch('/api/projects/:id', zodJson(patchProjectBodySchema), async (c) => {
      const row = requireProject(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      const updated = await updateProject(
        projectPatchDepsOf(ctx),
        row.id,
        body,
        pairedDeviceIdOf(c),
      );
      if (updated === null) throw notFound(`project ${row.id}`);
      if (body.modelOverrides?.coordinator != null) {
        installMissingCoordinatorRuntime(
          ctx,
          updated.teamId,
          body.modelOverrides.coordinator.provider,
        );
      }
      return c.json(toProjectRecord(updated, requestOrigin(c)));
    })
    .post('/api/teams/:id/code-requests', zodJson(codeRequestAnswerSchema), async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const card = await answerCodeCard(
        { ...svcOf(ctx), ...projectPatchDepsOf(ctx) },
        teamId,
        c.req.valid('json'),
        pairedDeviceIdOf(c),
      );
      return c.json({ card });
    })
    .post(
      '/api/teams/:id/project-create-requests',
      zodJson(projectCreateAnswerSchema),
      async (c) => {
        const teamId = requireTeam(ctx, c.req.param('id'));
        const card = await answerProjectCreateCard(
          { ...svcOf(ctx), ...projectPatchDepsOf(ctx), hub: ctx.hub },
          teamId,
          c.req.valid('json'),
          pairedDeviceIdOf(c),
        );
        return c.json({ card });
      },
    )
    .post('/api/fs/pick', async (c) => {
      const path = await pickFolder(ctx.user.locale ?? 'zh');
      return c.json({ path } satisfies FsPickResult);
    })
    .get('/api/fs/list', zodQuery(fsListQuerySchema), (c) => {
      const result = listDir(c.req.valid('query').dir);
      return c.json(result satisfies FsListResult);
    })
    .post('/api/projects/:id/archive', (c) => setProjectArchive(c, 'project.archive'))
    .post('/api/projects/:id/unarchive', (c) => setProjectArchive(c, 'project.unarchive'))
    .delete('/api/projects/:id', (c) => {
      const id = c.req.param('id');
      const row = requireProject(ctx, id);
      if (row.teamId !== ctx.team.id) throw notFound(`project ${id}`);
      executeAction(
        {
          db: ctx.db,
          reposDir: ctx.reposDir,
          dataDir: ctx.dataDir,
          hub: ctx.hub,
          machineHub: ctx.machineHub,
          convHub: ctx.convHub,
        },
        {
          id: 'project.delete',
          input: { projectId: id },
          actor: 'user',
          surface: 'web',
          teamId: ctx.team.id,
        },
      );
      return c.body(null, 204);
    })
    .post('/api/projects/:id/preview-token', async (c) => {
      const row = requireProject(ctx, c.req.param('id'));
      if (!ctx.previewTokens) {
        throw new HttpError(503, 'Preview token service unavailable');
      }
      const raw = (await jsonBody(c).catch(() => null)) as Record<string, unknown> | null;
      const versionId =
        typeof raw?.versionId === 'string' && raw.versionId.trim() !== ''
          ? raw.versionId.trim()
          : undefined;
      const ref =
        typeof raw?.ref === 'string' && raw.ref.trim() !== '' ? raw.ref.trim() : undefined;
      if (versionId !== undefined) {
        requireProjectDesignVersion(ctx.db, ctx.team.id, row.id, versionId);
      }
      const ttlMs =
        typeof raw?.ttlMs === 'number' && Number.isFinite(raw.ttlMs) && raw.ttlMs > 0
          ? Math.min(raw.ttlMs, 15 * 60_000)
          : undefined;
      const minted = ctx.previewTokens.issue(
        {
          teamId: ctx.team.id,
          projectId: row.id,
          ...(versionId !== undefined ? { versionId } : {}),
          ...(ref !== undefined ? { ref } : {}),
        },
        ttlMs !== undefined ? { ttlMs } : undefined,
      );
      const basePath =
        versionId !== undefined
          ? `/preview/projects/${encodeURIComponent(row.id)}/versions/${encodeURIComponent(versionId)}`
          : `/preview/projects/${encodeURIComponent(row.id)}`;
      const previewPath = `${basePath}?token=${encodeURIComponent(minted.token)}`;
      const origin = requestOrigin(c);
      return c.json(
        {
          token: minted.token,
          expiresAt: minted.expiresAt,
          previewPath,
          previewUrl: origin ? `${origin}${previewPath}` : previewPath,
          csp: PREVIEW_CSP,
        },
        201,
      );
    })
    .get('/api/projects/:id/preview-token', (c) => {
      const row = requireProject(ctx, c.req.param('id'));
      if (!ctx.previewTokens) {
        throw new HttpError(503, 'Preview token service unavailable');
      }
      const versionId = c.req.query('versionId')?.trim() || undefined;
      if (versionId !== undefined) {
        requireProjectDesignVersion(ctx.db, ctx.team.id, row.id, versionId);
      }
      const ref = c.req.query('ref')?.trim() || undefined;
      const minted = ctx.previewTokens.issue({
        teamId: ctx.team.id,
        projectId: row.id,
        ...(versionId !== undefined ? { versionId } : {}),
        ...(ref !== undefined ? { ref } : {}),
      });
      const basePath =
        versionId !== undefined
          ? `/preview/projects/${encodeURIComponent(row.id)}/versions/${encodeURIComponent(versionId)}`
          : `/preview/projects/${encodeURIComponent(row.id)}`;
      const previewPath = `${basePath}?token=${encodeURIComponent(minted.token)}`;
      const origin = requestOrigin(c);
      return c.json({
        token: minted.token,
        expiresAt: minted.expiresAt,
        previewPath,
        previewUrl: origin ? `${origin}${previewPath}` : previewPath,
        csp: PREVIEW_CSP,
      });
    })
    .post('/api/actions/proposals/:id/answer', zodJson(answerProposalBodySchema), async (c) => {
      const raw = await jsonBody(c).catch(() => null);
      if (raw !== null && typeof raw === 'object' && 'input' in raw) {
        throw new HttpError(400, 'answer must not include input');
      }
      const { decision } = c.req.valid('json');
      const deviceId = pairedDeviceIdOf(c);
      return c.json(
        answerProposal(
          {
            db: ctx.db,
            reposDir: ctx.reposDir,
            dataDir: ctx.dataDir,
            hub: ctx.hub,
            user: ctx.user,
            oarWorkers: () => oarWorkerDispatchOf(ctx),
          },
          {
            proposalId: c.req.param('id'),
            teamId: ctx.team.id,
            decision,
            decidedBy: deviceId === null ? ctx.user.id : `device:${deviceId}`,
            interactive: sameOriginPageWrite(c, ctx.webOrigin, ctx.trustedProxies)
              ? 'page'
              : undefined,
          },
        ),
      );
    })
    .get('/api/actions/journal', (c) => {
      const rows = ctx.db
        .select()
        .from(actionJournal)
        .where(eq(actionJournal.teamId, ctx.team.id))
        .orderBy(desc(actionJournal.createdAt), desc(sql`rowid`))
        .limit(journalListLimit(c.req.query('limit')))
        .all();
      return c.json(rows);
    })
    .get('/api/actions/proposals', (c) => {
      const rows = ctx.db
        .select()
        .from(actionProposal)
        .where(and(eq(actionProposal.teamId, ctx.team.id), eq(actionProposal.status, 'pending')))
        .orderBy(desc(actionProposal.createdAt))
        .all();
      return c.json(rows);
    })
    .post('/api/actions/journal/:id/undo', (c) => {
      return c.json(
        undoJournalEntry(
          { db: ctx.db, hub: ctx.hub, machineHub: ctx.machineHub, convHub: ctx.convHub },
          {
            journalId: c.req.param('id'),
            teamId: ctx.team.id,
            actor: 'user',
            surface: 'web',
          },
        ),
      );
    });
}
