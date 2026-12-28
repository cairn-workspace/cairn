import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { skillState } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import * as skillLifecycle from '../src/services/integrations/skill-lifecycle.js';
import {
  archiveSkill,
  listArchivedSkills,
  pruneReflexionSkills,
  recordSkillUses,
  restoreArchivedSkill,
  runReflexionCycle,
  setSkillLocked,
  skillLifecycles,
} from '../src/services/integrations/skill-lifecycle.js';
import {
  createLocalSkill,
  deleteLocalSkill,
  scanLocalSkills,
  updateLocalSkill,
} from '../src/services/integrations/skills.js';
import {
  distillReflexionCandidate,
  evaluateReflexionReplay,
  gateAndPromoteReflexion,
} from '../src/services/memory/reflexion.js';
import { H, registerChiefHarness } from './chief-harness.js';

registerChiefHarness();

const DAY = 24 * 60 * 60_000;
const T0 = Date.UTC(2026, 0, 1);

function entry(id: string, body = '1. First step.\n2. Second step.\n'): string {
  return `---\nname: ${id}\ndescription: ${id} procedure\n---\n\n${body}`;
}

function writeSkill(id: string, body?: string): void {
  mkdirSync(join(H.s.skillsDir, id), { recursive: true });
  writeFileSync(join(H.s.skillsDir, id, 'SKILL.md'), entry(id, body));
}

function ids(): string[] {
  return scanLocalSkills(H.s.skillsDir).map((skill) => skill.id);
}

function life(id: string, now: number) {
  return skillLifecycles(H.s.db, scanLocalSkills(H.s.skillsDir), now).get(id);
}

const member = { type: 'member' as const, id: 'u' };

describe('skill lifecycle', () => {
  test('user-authored skills report unmanaged lifecycle without background sweep', () => {
    writeSkill('old-deploy');
    expect(ids()).toContain('old-deploy');
    const info = life('old-deploy', T0 + 200 * DAY);
    expect(info).toEqual({
      useCount: 0,
      lastUsedAt: null,
      locked: false,
      managed: false,
      staleSince: null,
      archivesAt: null,
    });
  });

  test('dead skill lifecycle sweep exports are removed', () => {
    expect('sweepSkillLifecycle' in skillLifecycle).toBe(false);
    expect('SKILL_LIFECYCLE_SWEEP_INTERVAL_MS' in skillLifecycle).toBe(false);
  });

  test('recordSkillUses increments useCount and updates lastUsedAt', () => {
    writeSkill('used-skill');
    recordSkillUses(H.s.db, ['used-skill'], T0 + 10 * DAY);
    const info = life('used-skill', T0 + 10 * DAY);
    expect(info?.useCount).toBe(1);
    expect(info?.lastUsedAt).toBe(T0 + 10 * DAY);
  });

  test('setSkillLocked toggles locked state and rejects missing skills', () => {
    writeSkill('locked-skill');
    setSkillLocked(H.s.db, H.s.skillsDir, 'locked-skill', true, T0);
    expect(life('locked-skill', T0)?.locked).toBe(true);
    setSkillLocked(H.s.db, H.s.skillsDir, 'locked-skill', false, T0 + DAY);
    expect(life('locked-skill', T0 + DAY)?.locked).toBe(false);
    expect(() => setSkillLocked(H.s.db, H.s.skillsDir, 'missing', true, T0)).toThrow();
  });

  test('archiveSkill and restoreArchivedSkill round-trip and guard name collisions', async () => {
    writeSkill('deploy-notes');
    archiveSkill(
      H.s.db,
      H.s.skillsDir,
      { id: 'deploy-notes', dir: join(H.s.skillsDir, 'deploy-notes'), dirName: 'deploy-notes' },
      T0 + DAY,
    );
    expect(ids()).not.toContain('deploy-notes');
    expect(listArchivedSkills(H.s.db, H.s.skillsDir)).toEqual([
      expect.objectContaining({ id: 'deploy-notes', archivedAt: T0 + DAY }),
    ]);

    writeSkill('deploy-notes');
    expect(() => restoreArchivedSkill(H.s.db, H.s.skillsDir, 'deploy-notes', T0 + 2 * DAY)).toThrow(
      HttpError,
    );

    // Deleting the active copy via deleteLocalSkill leaves the archived copy reachable
    const deleted = await deleteLocalSkill(
      {
        db: H.s.db,
        skillsDir: H.s.skillsDir,
        skillSourcesPath: H.s.skillSourcesPath,
        teamId: H.s.team.id,
        actor: member,
        trash: (p) => p,
      },
      'deploy-notes',
    );
    expect(deleted.id).toBe('deploy-notes');
    expect(existsSync(join(H.s.skillsDir, '.archive', 'deploy-notes', 'SKILL.md'))).toBe(true);
  });

  test('archiveSkill rolls back skill_state row when moving directory fails', () => {
    expect(() =>
      archiveSkill(
        H.s.db,
        H.s.skillsDir,
        {
          id: 'missing-skill',
          dir: join(H.s.skillsDir, 'missing-skill'),
          dirName: 'missing-skill',
        },
        T0,
      ),
    ).toThrow();
    expect(
      H.s.db
        .select()
        .from(skillState)
        .all()
        .find((r) => r.skillId === 'missing-skill'),
    ).toBeUndefined();
  });

  test('updateLocalSkill blocks agent edits on locked skills but allows member edits', () => {
    createLocalSkill(
      { db: H.s.db, skillsDir: H.s.skillsDir, teamId: H.s.team.id, actor: member },
      {
        name: 'guarded',
        description: 'guarded procedure',
        files: [{ path: 'SKILL.md', content: entry('guarded') }],
      },
    );
    setSkillLocked(H.s.db, H.s.skillsDir, 'guarded', true, T0);
    expect(() =>
      updateLocalSkill(
        {
          db: H.s.db,
          skillsDir: H.s.skillsDir,
          teamId: H.s.team.id,
          actor: { type: 'agent', id: 'chief' },
        },
        'guarded',
        {
          name: 'guarded',
          description: 'guarded procedure',
          files: [{ path: 'SKILL.md', content: entry('guarded', 'edited by agent') }],
        },
      ),
    ).toThrow(HttpError);

    updateLocalSkill(
      { db: H.s.db, skillsDir: H.s.skillsDir, teamId: H.s.team.id, actor: member },
      'guarded',
      {
        name: 'guarded',
        description: 'guarded procedure',
        files: [{ path: 'SKILL.md', content: entry('guarded', 'edited by member') }],
      },
    );
    expect(readFileSync(join(H.s.skillsDir, 'guarded', 'SKILL.md'), 'utf8')).toContain(
      'edited by member',
    );
    expect(
      H.s.db
        .select()
        .from(skillState)
        .all()
        .find((r) => r.skillId === 'guarded')?.locked,
    ).toBe(true);
  });

  test('reflexion closed loop distills grounded failure, gates on replay lift, and prevents recurrence', async () => {
    expect(
      distillReflexionCandidate({
        taskId: 'empty-task',
        failureTrace: '   ',
        ownerCorrection: '',
      }),
    ).toBeNull();

    const candidate = distillReflexionCandidate({
      taskId: 'build-tmp-write',
      failureTrace: 'Error: EACCES permission denied writing /etc/hosts during build',
      ownerCorrection: 'Always write temporary build outputs under $TMPDIR, never /etc.',
    });
    expect(candidate).not.toBeNull();
    if (!candidate) throw new Error('expected candidate');

    const runPlantedTask = (activeSkillContents: string[]): { ok: boolean } => {
      const hasGuardrail = activeSkillContents.some((text) => text.includes('$TMPDIR'));
      return { ok: hasGuardrail };
    };

    const beforeRun = runPlantedTask([]);
    expect(beforeRun.ok).toBe(false);

    const regressive = await gateAndPromoteReflexion(
      H.s.db,
      H.s.skillsDir,
      { ...candidate, id: `${candidate.id}-bad` },
      async () => ({ beforePassRate: 0.5, afterPassRate: 0.25, preventedRecurrence: false }),
      T0,
    );
    expect(regressive.promoted).toBe(false);
    expect(regressive.reason).toBe('regressed');
    expect(ids()).not.toContain(`${candidate.id}-bad`);

    const zeroLift = await gateAndPromoteReflexion(
      H.s.db,
      H.s.skillsDir,
      { ...candidate, id: `${candidate.id}-flat` },
      async () => ({ beforePassRate: 0.5, afterPassRate: 0.5, preventedRecurrence: true }),
      T0,
    );
    expect(zeroLift.promoted).toBe(false);
    expect(zeroLift.reason).toBe('no-lift');
    expect(ids()).not.toContain(`${candidate.id}-flat`);

    const promoted = await gateAndPromoteReflexion(
      H.s.db,
      H.s.skillsDir,
      candidate,
      async (cand) => {
        const after = runPlantedTask([cand.content]);
        return {
          beforePassRate: beforeRun.ok ? 1 : 0,
          afterPassRate: after.ok ? 1 : 0,
          preventedRecurrence: !beforeRun.ok && after.ok,
        };
      },
      T0,
    );
    expect(promoted.promoted).toBe(true);
    expect(promoted.lift).toBe(1);
    expect(ids()).toContain(candidate.id);
    expect(life(candidate.id, T0)?.managed).toBe(true);

    const activeContents = scanLocalSkills(H.s.skillsDir).map((s) =>
      readFileSync(join(s.dir, 'SKILL.md'), 'utf8'),
    );
    expect(runPlantedTask(activeContents).ok).toBe(true);
  });

  test('pruneReflexionSkills auto-archives stale and regressed learned skills while preserving locked and user skills', async () => {
    writeSkill('manual-user-skill');

    const staleCand = distillReflexionCandidate({
      taskId: 'stale-lesson',
      failureTrace: 'Timeout connecting to legacy endpoint',
      ownerCorrection: 'Use retry with exponential backoff.',
    });
    const lockedCand = distillReflexionCandidate({
      taskId: 'locked-lesson',
      failureTrace: 'Missing auth header on webhook',
      ownerCorrection: 'Always attach X-Webhook-Token.',
    });
    const regressedCand = distillReflexionCandidate({
      taskId: 'regressed-lesson',
      failureTrace: 'Flaky cache invalidation',
      ownerCorrection: 'Bypass cache on write.',
    });
    if (!staleCand || !lockedCand || !regressedCand) throw new Error('expected candidates');

    for (const cand of [staleCand, lockedCand, regressedCand]) {
      const res = await gateAndPromoteReflexion(
        H.s.db,
        H.s.skillsDir,
        cand,
        async () => ({ beforePassRate: 0, afterPassRate: 1, preventedRecurrence: true }),
        T0,
      );
      expect(res.promoted).toBe(true);
    }

    setSkillLocked(H.s.db, H.s.skillsDir, lockedCand.id, true, T0);

    const regressedPrune = pruneReflexionSkills(H.s.db, H.s.skillsDir, T0 + 2 * DAY, {
      evalResults: {
        [regressedCand.id]: {
          beforePassRate: 0.9,
          afterPassRate: 0.4,
          preventedRecurrence: false,
        },
      },
    });
    expect(regressedPrune.archivedIds).toEqual([regressedCand.id]);
    expect(regressedPrune.reasons[regressedCand.id]).toBe('regressed');

    const stalePrune = pruneReflexionSkills(H.s.db, H.s.skillsDir, T0 + 35 * DAY);
    expect(stalePrune.archivedIds).toEqual([staleCand.id]);
    expect(stalePrune.reasons[staleCand.id]).toBe('stale-unused');
    expect(stalePrune.preservedLockedIds).toContain(lockedCand.id);
    expect(ids()).toContain('manual-user-skill');
    expect(ids()).toContain(lockedCand.id);
    expect(ids()).not.toContain(staleCand.id);
    expect(listArchivedSkills(H.s.db, H.s.skillsDir).map((s) => s.id)).toEqual(
      expect.arrayContaining([staleCand.id, regressedCand.id]),
    );
  });

  test('runReflexionCycle promotes new grounded lessons and rejects duplicate bloat or failing verifyCases', async () => {
    const first = await runReflexionCycle({
      db: H.s.db,
      skillsDir: H.s.skillsDir,
      taskId: 'cycle-unique',
      failureTrace: 'Error: SQLITE_BUSY database is locked',
      ownerCorrection: 'Use immediate transactions for write batches.',
      now: T0,
    });
    expect(first.distilled).toBe(true);
    expect(first.gate?.promoted).toBe(true);
    expect(first.gate?.lift).toBe(1);

    const dup = await runReflexionCycle({
      db: H.s.db,
      skillsDir: H.s.skillsDir,
      taskId: 'cycle-dup',
      failureTrace: 'Error: SQLITE_BUSY database is locked',
      ownerCorrection: 'Use immediate transactions for write batches.',
      now: T0 + DAY,
    });
    expect(dup.distilled).toBe(true);
    expect(dup.gate?.promoted).toBe(false);
    expect(dup.gate?.reason).toBe('no-lift');
    expect(dup.gate?.beforePassRate).toBe(1);
    expect(dup.gate?.afterPassRate).toBe(1);

    const failedVerify = await runReflexionCycle({
      db: H.s.db,
      skillsDir: H.s.skillsDir,
      taskId: 'cycle-verify-fail',
      failureTrace: 'Port 8787 already in use during isolated test',
      ownerCorrection: 'Bind isolated test servers to port 0.',
      verifyCases: [
        { name: 'must-mention-random', check: (c) => c.content.includes('nonexistent') },
      ],
      now: T0 + 2 * DAY,
    });
    expect(failedVerify.gate?.promoted).toBe(false);
    expect(failedVerify.gate?.reason).toBe('no-lift');

    const replay = await evaluateReflexionReplay(H.s.skillsDir, first.candidate!);
    expect(replay.beforePassRate).toBe(1);
    expect(replay.afterPassRate).toBe(1);

    const invalidReplay = await evaluateReflexionReplay(H.s.skillsDir, {
      ...first.candidate!,
      id: 'reflexion-invalid',
      failureTrace: '',
      ownerCorrection: '',
      content: '---\nname: reflexion-invalid\n---\nshort',
    });
    expect(invalidReplay).toEqual({
      beforePassRate: 0,
      afterPassRate: 0,
      preventedRecurrence: false,
    });

    const failureOnlyCand = distillReflexionCandidate({
      taskId: 'failure-only',
      failureTrace: 'Unique failure trace never seen before in any skill directory',
      ownerCorrection: '',
    })!;
    const failureOnlyReplay = await evaluateReflexionReplay(H.s.skillsDir, failureOnlyCand);
    expect(failureOnlyReplay.preventedRecurrence).toBe(false);
    expect(failureOnlyReplay.afterPassRate).toBeLessThan(1);
  });
});
