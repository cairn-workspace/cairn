import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { buildCoordinatorSkillResources } from '../src/services/coordinator/oar-coordinator-mcp.js';
import {
  archiveSkill,
  listArchivedSkills,
  setSkillLocked,
} from '../src/services/integrations/skill-lifecycle.js';
import { scanLocalSkills } from '../src/services/integrations/skills.js';
import {
  distillReflexionCandidate,
  evaluateReflexionReplay,
  gateAndPromoteReflexion,
  isReflexionSkillContent,
  isReflexionSkillDir,
  pruneReflexionSkillsWithArchiver,
  REFLEXION_ORIGIN_MARKER,
  runReflexionCycle,
} from '../src/services/memory/reflexion.js';
import { H, registerChiefHarness } from './chief-harness.js';

registerChiefHarness();

const DAY = 24 * 60 * 60_000;
const T0 = Date.UTC(2026, 0, 1);

describe('reflexion service', () => {
  test('distillReflexionCandidate rejects ungrounded input and handles failure-only, correction-only, and long text', () => {
    expect(
      distillReflexionCandidate({ taskId: 'empty', failureTrace: '', ownerCorrection: '' }),
    ).toBeNull();
    expect(
      distillReflexionCandidate({ taskId: 'spaces', failureTrace: '   ', ownerCorrection: '\n\t' }),
    ).toBeNull();

    const fromFailureOnly = distillReflexionCandidate({
      taskId: '---Task_42!!!---',
      failureTrace: 'EACCES '.repeat(40).trim(),
      ownerCorrection: '',
    });
    expect(fromFailureOnly).not.toBeNull();
    if (!fromFailureOnly) throw new Error('expected failure-only candidate');
    expect(fromFailureOnly.id).toBe('reflexion-task-42');
    expect(fromFailureOnly.description.endsWith('…')).toBe(true);
    expect(fromFailureOnly.content).toContain('## Observed Failure Trace');
    expect(fromFailureOnly.content).not.toContain('## Owner Correction');
    expect(fromFailureOnly.content).toContain(REFLEXION_ORIGIN_MARKER);
    expect(isReflexionSkillContent(fromFailureOnly.content)).toBe(true);
    expect(isReflexionSkillContent('plain markdown')).toBe(false);

    const fromCorrectionOnly = distillReflexionCandidate({
      taskId: '!!!',
      title: 'Use TMPDIR For Builds',
      domain: 'builds',
      failureTrace: '',
      ownerCorrection: 'Always write build temp files to $TMPDIR.',
    });
    expect(fromCorrectionOnly).not.toBeNull();
    if (!fromCorrectionOnly) throw new Error('expected correction-only candidate');
    expect(fromCorrectionOnly.id).toBe('reflexion-use-tmpdir-for-builds');
    expect(fromCorrectionOnly.description).toBe(
      'Learned guardrail: Always write build temp files to $TMPDIR.',
    );
    expect(fromCorrectionOnly.content).toContain('## Owner Correction');
    expect(fromCorrectionOnly.content).not.toContain('## Observed Failure Trace');
    expect(fromCorrectionOnly.content).toContain('- Domain: builds');

    const fallbackTaskSlug = distillReflexionCandidate({
      taskId: '   ',
      title: '   ',
      failureTrace: '###',
      ownerCorrection: '!!!',
    });
    expect(fallbackTaskSlug?.id).toBe('reflexion-task');

    const fallbackLessonSlug = distillReflexionCandidate({
      taskId: '!!!',
      title: '   ',
      failureTrace: '###',
      ownerCorrection: '!!!',
    });
    expect(fallbackLessonSlug?.id).toBe('reflexion-lesson');
  });

  test('isReflexionSkillDir detects reflexion skills and returns false for missing or user skills', () => {
    expect(isReflexionSkillDir(join(H.s.skillsDir, 'does-not-exist'))).toBe(false);
    const userDir = join(H.s.skillsDir, 'user-only');
    mkdirSync(userDir, { recursive: true });
    writeFileSync(
      join(userDir, 'SKILL.md'),
      '---\nname: user-only\ndescription: manual\n---\n\nDo work.\n',
    );
    expect(isReflexionSkillDir(userDir)).toBe(false);
  });

  test('gateAndPromoteReflexion validates inputs, blocks regression/zero-lift/unprevented, and promotes verified lift', async () => {
    const invalid = await gateAndPromoteReflexion(
      H.s.db,
      H.s.skillsDir,
      { id: '../bad', content: 'body' },
      { beforePassRate: 0, afterPassRate: 1, preventedRecurrence: true },
      T0,
    );
    expect(invalid.promoted).toBe(false);
    expect(invalid.reason).toBe('invalid-candidate');

    const cand = distillReflexionCandidate({
      taskId: 'planted-1',
      failureTrace: 'Error: EACCES writing /etc/hosts',
      ownerCorrection: 'Write temp files to $TMPDIR.',
    });
    if (!cand) throw new Error('expected candidate');

    const regressed = await gateAndPromoteReflexion(
      H.s.db,
      H.s.skillsDir,
      { ...cand, id: `${cand.id}-reg` },
      { beforePassRate: 0.6, afterPassRate: 0.3, preventedRecurrence: true },
      T0,
    );
    expect(regressed.promoted).toBe(false);
    expect(regressed.reason).toBe('regressed');

    const flat = await gateAndPromoteReflexion(
      H.s.db,
      H.s.skillsDir,
      { ...cand, id: `${cand.id}-flat` },
      { beforePassRate: 0.5, afterPassRate: 0.5, preventedRecurrence: true },
      T0,
    );
    expect(flat.promoted).toBe(false);
    expect(flat.reason).toBe('no-lift');

    const notPrevented = await gateAndPromoteReflexion(
      H.s.db,
      H.s.skillsDir,
      { ...cand, id: `${cand.id}-recur` },
      { beforePassRate: 0.2, afterPassRate: 0.8, preventedRecurrence: false },
      T0,
    );
    expect(notPrevented.promoted).toBe(false);
    expect(notPrevented.reason).toBe('recurrence-not-prevented');

    const promoted = await gateAndPromoteReflexion(
      H.s.db,
      H.s.skillsDir,
      cand,
      async () => ({ beforePassRate: 0, afterPassRate: 1, preventedRecurrence: true }),
      T0,
    );
    expect(promoted.promoted).toBe(true);
    expect(promoted.lift).toBe(1);
    expect(scanLocalSkills(H.s.skillsDir).some((s) => s.id === cand.id)).toBe(true);
    expect(isReflexionSkillDir(join(H.s.skillsDir, cand.id))).toBe(true);
    expect(readFileSync(join(H.s.skillsDir, cand.id, 'SKILL.md'), 'utf8')).toContain(
      '- Replay Eval: 0% -> 100%',
    );
  });

  test('pruneReflexionSkillsWithArchiver archives stale and regressed skills while keeping locked skills', async () => {
    const stale = distillReflexionCandidate({
      taskId: 'prune-stale',
      failureTrace: 'timeout',
      ownerCorrection: 'retry',
    });
    const locked = distillReflexionCandidate({
      taskId: 'prune-locked',
      failureTrace: 'auth',
      ownerCorrection: 'add token',
    });
    if (!stale || !locked) throw new Error('expected candidates');

    await gateAndPromoteReflexion(
      H.s.db,
      H.s.skillsDir,
      stale,
      { beforePassRate: 0, afterPassRate: 1, preventedRecurrence: true },
      T0,
    );
    await gateAndPromoteReflexion(
      H.s.db,
      H.s.skillsDir,
      locked,
      { beforePassRate: 0, afterPassRate: 1, preventedRecurrence: true },
      T0,
    );
    setSkillLocked(H.s.db, H.s.skillsDir, locked.id, true, T0);

    const early = pruneReflexionSkillsWithArchiver(H.s.db, H.s.skillsDir, archiveSkill, T0 + DAY);
    expect(early.archivedIds).toEqual([]);
    expect(early.preservedLockedIds).toEqual([locked.id]);

    const late = pruneReflexionSkillsWithArchiver(
      H.s.db,
      H.s.skillsDir,
      archiveSkill,
      T0 + 35 * DAY,
    );
    expect(late.archivedIds).toEqual([stale.id]);
    expect(late.reasons[stale.id]).toBe('stale-unused');
    expect(listArchivedSkills(H.s.db, H.s.skillsDir).map((s) => s.id)).toContain(stale.id);
  });

  test('evaluateReflexionReplay and runReflexionCycle enforce grounding, anti-bloat, and verifyCases', async () => {
    const emptyCycle = await runReflexionCycle({
      db: H.s.db,
      skillsDir: H.s.skillsDir,
      taskId: 'empty-cycle',
      failureTrace: '   ',
      ownerCorrection: '',
      now: T0,
    });
    expect(emptyCycle).toEqual({ distilled: false, candidate: null, gate: null });

    const first = await runReflexionCycle({
      db: H.s.db,
      skillsDir: H.s.skillsDir,
      taskId: 'replay-cycle-unique',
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
      taskId: 'replay-cycle-dup',
      failureTrace: 'Error: SQLITE_BUSY database is locked',
      ownerCorrection: 'Use immediate transactions for write batches.',
      now: T0 + DAY,
    });
    expect(dup.gate?.promoted).toBe(false);
    expect(dup.gate?.reason).toBe('no-lift');
    expect(dup.gate?.beforePassRate).toBe(1);
    expect(dup.gate?.afterPassRate).toBe(1);

    const badCand = distillReflexionCandidate({
      taskId: 'replay-invalid',
      failureTrace: 'Bad',
      ownerCorrection: 'Fix',
    })!;

    const dupReplay = await evaluateReflexionReplay(H.s.skillsDir, first.candidate!);
    expect(dupReplay).toEqual({
      beforePassRate: 1,
      afterPassRate: 1,
      preventedRecurrence: true,
    });

    const ungroundedValidBody = await evaluateReflexionReplay(H.s.skillsDir, {
      ...badCand,
      failureTrace: '',
      ownerCorrection: '',
    });
    expect(ungroundedValidBody).toEqual({
      beforePassRate: 0,
      afterPassRate: 0,
      preventedRecurrence: false,
    });

    const partialVerify = await runReflexionCycle({
      db: H.s.db,
      skillsDir: H.s.skillsDir,
      taskId: 'replay-verify-partial',
      failureTrace: 'Unique partial failure trace',
      ownerCorrection: 'Always verify partial case handling.',
      verifyCases: [
        { name: 'pass', check: () => true },
        { name: 'fail', check: () => false },
      ],
      now: T0 + 2 * DAY,
    });
    expect(partialVerify.gate?.promoted).toBe(false);
    expect(partialVerify.gate?.reason).toBe('recurrence-not-prevented');
    expect(partialVerify.gate?.afterPassRate).toBe(0.5);

    const passVerify = await runReflexionCycle({
      db: H.s.db,
      skillsDir: H.s.skillsDir,
      taskId: 'replay-verify-pass',
      failureTrace: 'Unique passing failure trace',
      ownerCorrection: 'Always verify passing case handling.',
      verifyCases: [{ name: 'pass', check: (c) => c.content.includes('passing case') }],
      now: T0 + 3 * DAY,
    });
    expect(passVerify.gate?.promoted).toBe(true);
    expect(passVerify.gate?.afterPassRate).toBe(1);
    const invalidReplay = await evaluateReflexionReplay(H.s.skillsDir, {
      ...badCand,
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
      taskId: 'replay-failure-only',
      failureTrace: 'Unique failure trace never seen before in any skill directory',
      ownerCorrection: '',
    })!;
    const failureOnlyReplay = await evaluateReflexionReplay(H.s.skillsDir, failureOnlyCand);
    expect(failureOnlyReplay.preventedRecurrence).toBe(false);
    expect(failureOnlyReplay.afterPassRate).toBeLessThan(1);

    const genericHookCycle = await runReflexionCycle({
      db: H.s.db,
      skillsDir: H.s.skillsDir,
      taskId: 'oar-generic-failure',
      failureTrace: 'OAR worker session failed',
      now: T0 + 4 * DAY,
    });
    expect(genericHookCycle.distilled).toBe(true);
    expect(genericHookCycle.gate?.promoted).toBe(false);
    expect(genericHookCycle.gate?.preventedRecurrence).toBe(false);
    expect(
      scanLocalSkills(H.s.skillsDir).some((s) => s.id === genericHookCycle.candidate?.id),
    ).toBe(false);

    const trivialCorrectionCycle = await runReflexionCycle({
      db: H.s.db,
      skillsDir: H.s.skillsDir,
      taskId: 'trivial-correction',
      failureTrace: 'Something went wrong',
      ownerCorrection: 'fix',
      now: T0 + 5 * DAY,
    });
    expect(trivialCorrectionCycle.gate?.promoted).toBe(false);
    expect(trivialCorrectionCycle.gate?.preventedRecurrence).toBe(false);

    const actionableFailureOnly = await runReflexionCycle({
      db: H.s.db,
      skillsDir: H.s.skillsDir,
      taskId: 'actionable-failure-only',
      failureTrace:
        'Error: EADDRINUSE on port 8787 during isolated verification; fix: always bind isolated test servers to ephemeral port 0',
      ownerCorrection: '',
      now: T0 + 6 * DAY,
    });
    expect(actionableFailureOnly.gate?.promoted).toBe(true);
    expect(actionableFailureOnly.gate?.afterPassRate).toBe(1);
    expect(actionableFailureOnly.gate?.preventedRecurrence).toBe(true);

    const nextRunResources = buildCoordinatorSkillResources(H.s.skillsDir);
    const promotedUri = `skill://${actionableFailureOnly.candidate!.id}/SKILL.md`;
    const retrieved = nextRunResources.find((r) => r.uri === promotedUri);
    expect(retrieved).toBeDefined();
    expect(retrieved?.text).toContain('ephemeral port 0');
    expect(retrieved?.text).toContain(REFLEXION_ORIGIN_MARKER);
  });
});
