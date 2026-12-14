import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  distillReflexionCandidate,
  gateAndPromoteReflexion,
  isReflexionSkillContent,
  isReflexionSkillDir,
  pruneReflexionSkillsWithArchiver,
  REFLEXION_ORIGIN_MARKER,
} from '../src/services/reflexion.js';
import {
  archiveSkill,
  listArchivedSkills,
  setSkillLocked,
} from '../src/services/skill-lifecycle.js';
import { scanLocalSkills } from '../src/services/skills.js';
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
});
