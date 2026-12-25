import {
  createSkillBodySchema,
  importSkillBodySchema,
  lockSkillBodySchema,
  nonBlankText,
  patchSkillStateBodySchema,
  refreshSkillBodySchema,
  resolveGlobalInstructionsConflictBodySchema,
  SKILL_ENTRY_FILE,
  skillRecordSchema,
  updateGlobalInstructionsBodySchema,
} from '@cairn/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { conditionalGet } from '../../lib/conditional-get.js';
import { HttpError, notFound, parseWith } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import {
  checkSkillUpdates,
  importSkill,
  listGithubSkillCandidates,
  refreshSkill,
  SKILL_UPDATE_CHECK_MIN_INTERVAL_MS,
  type SkillImportOpts,
  skillImportOptsOf,
} from '../../services/integrations/skill-import.js';
import {
  listArchivedSkills,
  pruneReflexionSkills,
  restoreArchivedSkill,
  runReflexionCycle,
  setSkillLocked,
  setSkillState,
} from '../../services/integrations/skill-lifecycle.js';
import {
  createLocalSkill,
  deleteLocalSkill,
  listLocalSkillVersions,
  listSkillFiles,
  readSkillFile,
  resolveTeamSkill,
  rollbackLocalSkill,
  updateLocalSkill,
} from '../../services/integrations/skills.js';
import {
  getTeamGlobalInstructions,
  resolveTeamGlobalInstructionsConflict,
  updateTeamGlobalInstructions,
} from '../../services/integrations/skills-sync.js';
import {
  loadLockedHoldoutCases,
  runHoldoutGatedPrune,
} from '../../services/memory/reflexion-holdout-prune.js';
import { listTeamSkills, withSkillSource } from '../../services/system/bootstrap.js';
import { jsonBody, optionalJsonBody, requireTeam, zodJson, zodQuery } from '../helpers.js';

const reflexionBodySchema = z.object({
  taskId: nonBlankText,
  title: z.string().optional(),
  domain: z.string().optional(),
  failureTrace: z.string().optional(),
  ownerCorrection: z.string().optional(),
  replay: z
    .object({
      beforePassRate: z.number().min(0).max(1),
      afterPassRate: z.number().min(0).max(1),
      preventedRecurrence: z.boolean(),
    })
    .optional(),
});

export function createSkillResourceRoutes(ctx: AppContext) {
  const importOpts = (teamId: string): SkillImportOpts => skillImportOptsOf(ctx, teamId);

  return new Hono()
    .get(
      '/api/skills',
      conditionalGet(),
      zodQuery(z.object({ teamId: z.string().optional() })),
      (c) => {
        const teamId = requireTeam(ctx, c.req.valid('query').teamId ?? ctx.team.id);
        return c.json(listTeamSkills(ctx, teamId));
      },
    )

    .get(
      '/api/teams/:id/skills/github-candidates',
      zodQuery(z.object({ repo: z.string().optional() })),
      async (c) => {
        const teamId = requireTeam(ctx, c.req.param('id'));
        const repo = c.req.valid('query').repo ?? '';
        return c.json(await listGithubSkillCandidates(importOpts(teamId), repo));
      },
    )

    .post(
      '/api/skills',
      zodQuery(z.object({ teamId: z.string().optional() })),
      zodJson(createSkillBodySchema),
      (c) => {
        const teamId = requireTeam(ctx, c.req.valid('query').teamId ?? ctx.team.id);
        const body = c.req.valid('json');
        const record = createLocalSkill(
          {
            db: ctx.db,
            skillsDir: ctx.skillsDir,
            teamId,
            actor: { type: 'member', id: ctx.user.id },
          },
          body,
        );
        return c.json(record, 201);
      },
    )

    .put('/api/teams/:id/skills/:sid', zodJson(createSkillBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      const record = updateLocalSkill(
        {
          db: ctx.db,
          skillsDir: ctx.skillsDir,
          skillSourcesPath: ctx.skillSourcesPath,
          teamId,
          actor: { type: 'member', id: ctx.user.id },
        },
        c.req.param('sid'),
        body,
      );
      return c.json(record);
    })

    .delete('/api/teams/:id/skills/:sid', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const deleted = await deleteLocalSkill(
        {
          db: ctx.db,
          skillsDir: ctx.skillsDir,
          skillSourcesPath: ctx.skillSourcesPath,
          teamId,
          actor: { type: 'member', id: ctx.user.id },
          cairnHome: ctx.homeDir,
          trash: ctx.skillTrash,
          logger: ctx.logger,
        },
        c.req.param('sid'),
      );
      return c.json(deleted);
    })

    .patch('/api/teams/:id/skills/:sid/state', zodJson(patchSkillStateBodySchema), async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      setSkillState(ctx.db, ctx.skillsDir, teamId, c.req.param('sid'), body, nowMs());
      return c.json({ ok: true });
    })

    .put('/api/teams/:id/skills/:sid/lock', async (c) => {
      requireTeam(ctx, c.req.param('id'));
      const body = parseWith(lockSkillBodySchema, await jsonBody(c), 'body');
      setSkillLocked(ctx.db, ctx.skillsDir, c.req.param('sid'), body.locked, nowMs());
      return c.json({ id: c.req.param('sid'), locked: body.locked });
    })

    .get('/api/teams/:id/archived-skills', conditionalGet(), (c) => {
      requireTeam(ctx, c.req.param('id'));
      return c.json(listArchivedSkills(ctx.db, ctx.skillsDir));
    })

    .post('/api/teams/:id/archived-skills/:sid/restore', (c) => {
      requireTeam(ctx, c.req.param('id'));
      restoreArchivedSkill(ctx.db, ctx.skillsDir, c.req.param('sid'), nowMs());
      return c.json({ id: c.req.param('sid') });
    })

    .post('/api/teams/:id/skills/reflexion', async (c) => {
      requireTeam(ctx, c.req.param('id'));
      const body = parseWith(reflexionBodySchema, await jsonBody(c), 'body');
      const outcome = await runReflexionCycle({
        db: ctx.db,
        skillsDir: ctx.skillsDir,
        taskId: body.taskId,
        title: body.title,
        domain: body.domain,
        failureTrace: body.failureTrace,
        ownerCorrection: body.ownerCorrection,
        replayEvaluator: body.replay,
        now: nowMs(),
      });
      return c.json(outcome, outcome.gate?.promoted ? 201 : 200);
    })

    .post('/api/teams/:id/skills/prune', async (c) => {
      requireTeam(ctx, c.req.param('id'));
      const rawBody = await optionalJsonBody(c);
      const body =
        rawBody !== undefined
          ? parseWith(
              z.object({
                staleAfterMs: z.number().int().positive().optional(),
                holdoutAudit: z.boolean().optional(),
                repoRoot: nonBlankText.optional(),
                evalResults: z
                  .record(
                    z.string(),
                    z.object({
                      beforePassRate: z.number().min(0).max(1),
                      afterPassRate: z.number().min(0).max(1),
                      preventedRecurrence: z.boolean(),
                    }),
                  )
                  .optional(),
              }),
              rawBody,
              'body',
            )
          : {};
      if (body.holdoutAudit === true) {
        if (body.repoRoot !== undefined) {
          try {
            loadLockedHoldoutCases(body.repoRoot);
          } catch (error) {
            throw new HttpError(
              400,
              `invalid body at repoRoot: ${error instanceof Error ? error.message : 'holdout cases unreadable'}`,
            );
          }
        }
        const report = runHoldoutGatedPrune({
          db: ctx.db,
          skillsDir: ctx.skillsDir,
          repoRoot: body.repoRoot,
          now: nowMs(),
          staleAfterMs: body.staleAfterMs,
        });
        return c.json({
          holdoutCaseCount: report.holdoutCaseCount,
          evaluatedSkillCount: report.evaluatedSkillCount,
          regressiveSkillIds: report.regressiveSkillIds,
          ...report.outcome,
        });
      }
      const outcome = pruneReflexionSkills(ctx.db, ctx.skillsDir, nowMs(), {
        staleAfterMs: body.staleAfterMs,
        evalResults: body.evalResults,
      });
      return c.json(outcome);
    })

    .get('/api/teams/:id/skills/:sid', conditionalGet(), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const resolved = resolveTeamSkill(ctx, c.req.param('sid'));
      if (!resolved) throw notFound(`skill ${c.req.param('sid')}`);
      return c.json({
        ...skillRecordSchema.parse({
          id: resolved.skill.id,
          teamId,
          name: resolved.skill.name,
          description: resolved.skill.description,
          ...(resolved.skill.computerName !== undefined
            ? { computerName: resolved.skill.computerName }
            : {}),
          ...withSkillSource(ctx, teamId, resolved.skill),
        }),
        fileNames: listSkillFiles(resolved.dir),
      });
    })

    .get('/api/teams/:id/skills/:sid/versions', conditionalGet(), (c) => {
      requireTeam(ctx, c.req.param('id'));
      const sid = c.req.param('sid');
      const resolved = resolveTeamSkill(ctx, sid);
      if (!resolved) throw notFound(`skill ${sid}`);
      return c.json({
        skillId: resolved.skill.id,
        versions: listLocalSkillVersions(ctx.skillsDir, resolved.skill.id),
      });
    })

    .post('/api/teams/:id/skills/:sid/rollback', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const rawBody = await optionalJsonBody(c);
      const body =
        rawBody !== undefined
          ? parseWith(z.object({ versionId: z.string().min(1).optional() }), rawBody, 'body')
          : {};
      const result = rollbackLocalSkill(
        {
          db: ctx.db,
          skillsDir: ctx.skillsDir,
          teamId,
          actor: { type: 'member', id: ctx.user.id },
        },
        c.req.param('sid'),
        body.versionId,
      );
      return c.json(result);
    })

    .get('/api/teams/:id/skills/:sid/file', conditionalGet(), (c) => {
      requireTeam(ctx, c.req.param('id'));
      const resolved = resolveTeamSkill(ctx, c.req.param('sid'));
      if (!resolved) throw notFound(`skill ${c.req.param('sid')}`);
      const fileName = c.req.query('fileName') ?? SKILL_ENTRY_FILE;
      const content = readSkillFile(resolved.dir, fileName);
      if (content === null) throw notFound(`file ${fileName}`);
      return c.json({ fileName, content });
    })

    .post('/api/teams/:id/skills/import', zodJson(importSkillBodySchema), async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      const record = await importSkill(importOpts(teamId), body);
      return c.json(record, 201);
    })

    .post('/api/teams/:id/skills/:sid/refresh', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(refreshSkillBodySchema, (await jsonBody(c)) ?? {}, 'body');
      const record = await refreshSkill(importOpts(teamId), c.req.param('sid'), body);
      return c.json(record);
    })

    .post('/api/teams/:id/skills/check-updates', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      await checkSkillUpdates(importOpts(teamId), {
        minIntervalMs: SKILL_UPDATE_CHECK_MIN_INTERVAL_MS,
      });
      return c.json(listTeamSkills(ctx, teamId));
    })

    .get('/api/teams/:id/global-instructions', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(getTeamGlobalInstructions(ctx.db, teamId));
    })

    .put('/api/teams/:id/global-instructions', zodJson(updateGlobalInstructionsBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      return c.json(updateTeamGlobalInstructions(ctx.db, teamId, body.content));
    })

    .post(
      '/api/teams/:id/global-instructions/resolve',
      zodJson(resolveGlobalInstructionsConflictBodySchema),
      (c) => {
        const teamId = requireTeam(ctx, c.req.param('id'));
        const body = c.req.valid('json');
        return c.json(resolveTeamGlobalInstructionsConflict(ctx.db, teamId, body));
      },
    );
}
