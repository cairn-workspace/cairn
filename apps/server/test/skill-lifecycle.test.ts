import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { skillState } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import * as skillLifecycle from '../src/services/skill-lifecycle.js';
import {
  archiveSkill,
  listArchivedSkills,
  recordSkillUses,
  restoreArchivedSkill,
  setSkillLocked,
  skillLifecycles,
} from '../src/services/skill-lifecycle.js';
import {
  createLocalSkill,
  deleteLocalSkill,
  scanLocalSkills,
  updateLocalSkill,
} from '../src/services/skills.js';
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
});
