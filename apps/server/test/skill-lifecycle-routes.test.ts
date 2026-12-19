import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { machine, skillState, team } from '../src/db/schema.js';
import {
  archiveSkill,
  distillReflexionCandidate,
  gateAndPromoteReflexion,
  pruneReflexionSkills,
} from '../src/services/integrations/skill-lifecycle.js';
import { updateLocalSkill } from '../src/services/integrations/skills.js';
import { bootServer, req, type TestServer } from './helpers.js';

const DAY = 24 * 60 * 60_000;
let s: TestServer;

afterEach(() => s?.dispose());

function skillMd(id: string, body: string): string {
  return `---\nname: ${id}\ndescription: ${id} procedure\n---\n\n${body}\n`;
}

function writeSkill(id: string, body = '1. One.\n2. Two.'): void {
  mkdirSync(join(s.skillsDir, id), { recursive: true });
  writeFileSync(join(s.skillsDir, id, 'SKILL.md'), skillMd(id, body));
}

describe('skill lifecycle routes', () => {
  test('lock shows on the skill list, does not stop a person editing, and 404s for an unknown skill', async () => {
    s = bootServer();
    writeSkill('tuned');
    const missing = await req(s.app, 'PUT', `/api/teams/${s.team.id}/skills/nope/lock`, {
      locked: true,
    });
    expect(missing.status).toBe(404);

    const locked = await req(s.app, 'PUT', `/api/teams/${s.team.id}/skills/tuned/lock`, {
      locked: true,
    });
    expect(locked.status).toBe(200);
    const list = (await (await req(s.app, 'GET', '/api/skills')).json()) as {
      id: string;
      lifecycle?: { locked: boolean };
    }[];
    expect(list.find((skill) => skill.id === 'tuned')?.lifecycle?.locked).toBe(true);

    updateLocalSkill(
      {
        db: s.db,
        skillsDir: s.skillsDir,
        teamId: s.team.id,
        actor: { type: 'member', id: s.user.id },
      },
      'tuned',
      {
        name: 'tuned',
        description: 'tuned procedure',
        files: [{ path: 'SKILL.md', content: skillMd('tuned', 'edited by owner') }],
      },
    );
    expect(readFileSync(join(s.skillsDir, 'tuned', 'SKILL.md'), 'utf8')).toContain(
      'edited by owner',
    );
  });

  test('archived skills are listed and restore refuses while an active skill has the same name', async () => {
    s = bootServer();
    const t0 = Date.now() - 200 * DAY;
    writeSkill('old-notes');
    archiveSkill(
      s.db,
      s.skillsDir,
      { id: 'old-notes', dir: join(s.skillsDir, 'old-notes'), dirName: 'old-notes' },
      t0 + DAY,
    );

    const archived = (await (
      await req(s.app, 'GET', `/api/teams/${s.team.id}/archived-skills`)
    ).json()) as { id: string; description: string | null }[];
    expect(archived).toEqual([
      expect.objectContaining({ id: 'old-notes', description: 'old-notes procedure' }),
    ]);

    writeSkill('old-notes');
    const conflict = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/archived-skills/old-notes/restore`,
    );
    expect(conflict.status).toBe(409);

    const del = await req(s.app, 'DELETE', `/api/teams/${s.team.id}/skills/old-notes`);
    expect(del.status).toBe(200);
    expect(existsSync(join(s.skillsDir, '.archive', 'old-notes', 'SKILL.md'))).toBe(true);

    const restored = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/archived-skills/old-notes/restore`,
    );
    expect(restored.status).toBe(200);
    expect(existsSync(join(s.skillsDir, 'old-notes', 'SKILL.md'))).toBe(true);
    expect(
      s.db
        .select()
        .from(skillState)
        .all()
        .find((r) => r.skillId === 'old-notes')?.archivedAt,
    ).toBeNull();
  });

  test('promoted reflexion skills appear transparently in /api/skills and archive/restore via existing routes', async () => {
    s = bootServer();
    const t0 = Date.now() - 40 * DAY;
    const cand = distillReflexionCandidate({
      taskId: 'route-surface-check',
      failureTrace: 'Error: EACCES writing /etc/hosts',
      ownerCorrection: 'Write temporary files to $TMPDIR only.',
    });
    expect(cand).not.toBeNull();
    if (!cand) throw new Error('expected candidate');

    const promoted = await gateAndPromoteReflexion(
      s.db,
      s.skillsDir,
      cand,
      async () => ({ beforePassRate: 0, afterPassRate: 1, preventedRecurrence: true }),
      t0,
    );
    expect(promoted.promoted).toBe(true);

    const list = (await (await req(s.app, 'GET', '/api/skills')).json()) as {
      id: string;
      lifecycle?: { managed: boolean; locked: boolean };
    }[];
    const entry = list.find((skill) => skill.id === cand.id);
    expect(entry?.lifecycle?.managed).toBe(true);
    expect(entry?.lifecycle?.locked).toBe(false);

    const pruned = pruneReflexionSkills(s.db, s.skillsDir, t0 + 35 * DAY);
    expect(pruned.archivedIds).toContain(cand.id);

    const archived = (await (
      await req(s.app, 'GET', `/api/teams/${s.team.id}/archived-skills`)
    ).json()) as { id: string }[];
    expect(archived.some((item) => item.id === cand.id)).toBe(true);

    const restored = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/archived-skills/${cand.id}/restore`,
    );
    expect(restored.status).toBe(200);
  });

  test('POST /api/teams/:id/skills/reflexion and /prune drive the production reflexion cycle end to end', async () => {
    s = bootServer();

    const emptyRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/reflexion`, {
      taskId: 'empty-check',
      failureTrace: '   ',
      ownerCorrection: '',
    });
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({
      distilled: false,
      candidate: null,
      gate: null,
    });

    const regressedRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/reflexion`, {
      taskId: 'regressed-check',
      failureTrace: 'Timeout calling /api/foo',
      ownerCorrection: 'Skip retries on 504.',
      replay: {
        beforePassRate: 0.8,
        afterPassRate: 0.4,
        preventedRecurrence: false,
      },
    });
    expect(regressedRes.status).toBe(200);
    const regressedBody = (await regressedRes.json()) as {
      distilled: boolean;
      gate: { promoted: boolean; reason: string };
    };
    expect(regressedBody.distilled).toBe(true);
    expect(regressedBody.gate.promoted).toBe(false);
    expect(regressedBody.gate.reason).toBe('regressed');

    const promotedRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/reflexion`, {
      taskId: 'prod-port-guard',
      title: 'Prod Port Guard',
      domain: 'ops',
      failureTrace: 'EADDRINUSE on port 8787 during verification',
      ownerCorrection: 'Always run isolated verification against ephemeral port 0.',
    });
    expect(promotedRes.status).toBe(201);
    const promotedBody = (await promotedRes.json()) as {
      distilled: boolean;
      candidate: { id: string; content: string };
      gate: { promoted: boolean; lift: number };
    };
    expect(promotedBody.distilled).toBe(true);
    expect(promotedBody.candidate.id).toBe('reflexion-prod-port-guard');
    expect(promotedBody.candidate.content).toContain('ops');
    expect(promotedBody.gate.promoted).toBe(true);
    expect(promotedBody.gate.lift).toBe(1);

    const list = (await (await req(s.app, 'GET', '/api/skills')).json()) as {
      id: string;
      lifecycle?: { managed: boolean };
    }[];
    expect(list.find((item) => item.id === promotedBody.candidate.id)?.lifecycle?.managed).toBe(
      true,
    );

    const emptyPruneRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/prune`);
    expect(emptyPruneRes.status).toBe(200);
    expect((await emptyPruneRes.json()) as { archivedIds: string[] }).toEqual(
      expect.objectContaining({ archivedIds: [] }),
    );

    const pruneRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/prune`, {
      staleAfterMs: 30 * DAY,
      evalResults: {
        [promotedBody.candidate.id]: {
          beforePassRate: 0.9,
          afterPassRate: 0.4,
          preventedRecurrence: false,
        },
      },
    });
    expect(pruneRes.status).toBe(200);
    const pruneBody = (await pruneRes.json()) as { archivedIds: string[] };
    expect(pruneBody.archivedIds).toContain(promotedBody.candidate.id);
  });

  test('PATCH /skills/:sid/state rejects unknown, path-traversal, deleted, and archived skills without creating ghost rows', async () => {
    s = bootServer();
    writeSkill('real-skill');

    const missing = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/skills/nope/state`, {
      enabled: false,
    });
    expect(missing.status).toBe(404);

    const traversal = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/skills/..%2Fescape/state`,
      { enabled: false },
    );
    expect(traversal.status).toBe(404);
    expect(s.db.select().from(skillState).all()).toEqual([]);

    const ok = await req(s.app, 'PATCH', `/api/teams/${s.team.id}/skills/real-skill/state`, {
      enabled: false,
    });
    expect(ok.status).toBe(200);

    const del = await req(s.app, 'DELETE', `/api/teams/${s.team.id}/skills/real-skill`);
    expect(del.status).toBe(200);

    const afterDelete = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/skills/real-skill/state`,
      { enabled: true },
    );
    expect(afterDelete.status).toBe(404);
    expect(s.db.select().from(skillState).all()).toEqual([]);

    writeSkill('archived-skill');
    archiveSkill(
      s.db,
      s.skillsDir,
      {
        id: 'archived-skill',
        dir: join(s.skillsDir, 'archived-skill'),
        dirName: 'archived-skill',
      },
      Date.now(),
    );
    const afterArchive = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/skills/archived-skill/state`,
      { enabled: false },
    );
    expect(afterArchive.status).toBe(404);
  });

  test('skill state and mcp server routes validate machineIds against active machines in the team', async () => {
    s = bootServer();
    writeSkill('scoped-skill');
    const now = Date.now();
    s.db.insert(team).values({ id: 'other-team', name: 'Other Team', createdAt: now }).run();
    s.db
      .insert(machine)
      .values([
        {
          id: 'm-active',
          teamId: s.team.id,
          name: 'Active',
          online: true,
        },
        {
          id: 'm-retired',
          teamId: s.team.id,
          name: 'Retired',
          online: false,
          retiredAt: now,
        },
        {
          id: 'm-foreign',
          teamId: 'other-team',
          name: 'Foreign',
          online: true,
        },
      ])
      .run();

    for (const badIds of [['m-missing'], ['m-retired'], ['m-foreign']]) {
      const skillRes = await req(
        s.app,
        'PATCH',
        `/api/teams/${s.team.id}/skills/scoped-skill/state`,
        { machineIds: badIds },
      );
      expect(skillRes.status).toBe(400);

      const mcpCreateRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/mcp-connectors`, {
        kind: 'stdio',
        slug: 'bad-mcp',
        label: 'Bad MCP',
        command: 'npx',
        args: ['-y', '@example/mcp'],
        scope: 'global',
        machineIds: badIds,
      });
      expect(mcpCreateRes.status).toBe(400);
    }

    const dedupSkill = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/skills/scoped-skill/state`,
      { machineIds: ['m-active', 'm-active'] },
    );
    expect(dedupSkill.status).toBe(200);
    expect(
      s.db
        .select()
        .from(skillState)
        .all()
        .find((r) => r.skillId === 'scoped-skill')?.machineIds,
    ).toEqual(['m-active']);

    const emptySkill = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/skills/scoped-skill/state`,
      { machineIds: [] },
    );
    expect(emptySkill.status).toBe(200);
    expect(
      s.db
        .select()
        .from(skillState)
        .all()
        .find((r) => r.skillId === 'scoped-skill')?.machineIds,
    ).toBeNull();

    const createdMcp = await req(s.app, 'POST', `/api/teams/${s.team.id}/mcp-connectors`, {
      kind: 'stdio',
      slug: 'good-mcp',
      label: 'Good MCP',
      command: 'npx',
      args: ['-y', '@example/mcp'],
      scope: 'global',
      machineIds: ['m-active', 'm-active'],
    });
    expect(createdMcp.status).toBe(201);
    const mcpBody = (await createdMcp.json()) as { id: string; machineIds: string[] | null };
    expect(mcpBody.machineIds).toEqual(['m-active']);

    const badPatchMcp = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/mcp-connectors/${mcpBody.id}`,
      { machineIds: ['m-foreign'] },
    );
    expect(badPatchMcp.status).toBe(400);

    const clearPatchMcp = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/mcp-connectors/${mcpBody.id}`,
      { machineIds: [] },
    );
    expect(clearPatchMcp.status).toBe(200);
    expect(((await clearPatchMcp.json()) as { machineIds: string[] | null }).machineIds).toBeNull();
  });
});
