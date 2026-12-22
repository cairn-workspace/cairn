import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { skillState } from '../src/db/schema.js';
import * as skills from '../src/services/integrations/skills.js';
import {
  createLocalSkill,
  deleteLocalSkill,
  rollbackLocalSkillCreate,
  updateLocalSkill,
} from '../src/services/integrations/skills-crud.js';
import { bootServer } from './helpers.js';

const integrationsDir = resolve(import.meta.dirname, '../src/services/integrations');
const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function countLines(filePath: string): number {
  const text = readFileSync(filePath, 'utf8');
  if (text === '') return 0;
  const breaks = text.split('\n').length - 1;
  return text.endsWith('\n') ? breaks : breaks + 1;
}

function makeTempSkillsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-skills-crud-'));
  disposables.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function skillMd(name: string, description: string, body = 'Instructions.') {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
}

describe('skills split contract & skills-crud (#6219)', () => {
  test('keeps skills.ts as a thin facade and preserves all public runtime exports', () => {
    expect(countLines(join(integrationsDir, 'skills.ts'))).toBeLessThanOrEqual(150);
    for (const file of ['skills-discovery.ts', 'skills-integrity.ts', 'skills-crud.ts']) {
      expect(countLines(join(integrationsDir, file)), file).toBeLessThanOrEqual(750);
    }

    const expectedExports = [
      'invalidateSkillScanCache',
      'invalidateSkillHashCache',
      'invalidateSkillHashCacheUnder',
      'scanLocalSkillsWithMeta',
      'scanLocalSkills',
      'scanSkillsRoot',
      'sharedAgentSkillRoots',
      'pathsOverlap',
      'assertCairnWritable',
      'resolveLocalSkill',
      'listSkillFiles',
      'readSkillFile',
      'hashSkillDirForSync',
      'hashSkillDir',
      'verifySkillIntegrity',
      'SKILL_ARCHIVE_DIR',
      'createLocalSkill',
      'rollbackLocalSkillCreate',
      'updateLocalSkill',
      'deleteLocalSkill',
      'scanTeamSkills',
      'scanTeamSkillsWithMeta',
      'resolveTeamSkill',
      'filterKnownSkillIds',
    ] as const;
    for (const key of expectedExports) {
      expect(key in skills, `missing export: ${key}`).toBe(true);
    }
  });

  test('validates file paths, frontmatter coherence, nested file writes, clashes, and rollback', () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const skillsDir = makeTempSkillsDir();
    const actor = { type: 'member' as const, id: 'u1' };

    for (const badPath of [
      '',
      '/abs.md',
      'a\\b.md',
      'a\0b.md',
      '../escape.md',
      './dot.md',
      'a//b.md',
    ]) {
      expect(() =>
        createLocalSkill(
          { db: s.db, skillsDir, teamId: s.team.id, actor },
          {
            name: 'bad-path-skill',
            description: 'desc',
            files: [
              { path: 'SKILL.md', content: skillMd('bad-path-skill', 'desc') },
              { path: badPath, content: 'x' },
            ],
          },
        ),
      ).toThrow();
    }

    expect(() =>
      createLocalSkill(
        { db: s.db, skillsDir, teamId: s.team.id, actor },
        {
          name: 'mismatch-name',
          description: 'desc',
          files: [{ path: 'SKILL.md', content: skillMd('other-name', 'desc') }],
        },
      ),
    ).toThrow();

    expect(() =>
      createLocalSkill(
        { db: s.db, skillsDir, teamId: s.team.id, actor },
        {
          name: 'mismatch-desc',
          description: 'expected desc',
          files: [{ path: 'SKILL.md', content: skillMd('mismatch-desc', 'different desc') }],
        },
      ),
    ).toThrow();

    expect(() =>
      createLocalSkill(
        { db: s.db, skillsDir, teamId: s.team.id, actor },
        {
          name: 'no-entry',
          description: 'desc',
          files: [{ path: 'notes.md', content: 'hi' }],
        },
      ),
    ).toThrow();

    const created = createLocalSkill(
      { db: s.db, skillsDir, teamId: s.team.id, actor },
      {
        name: 'demo-skill',
        description: 'Demo description',
        files: [
          { path: 'SKILL.md', content: skillMd('demo-skill', 'Demo description') },
          { path: 'refs/guide.md', content: '# Guide\n' },
        ],
      },
    );
    expect(created.id).toBe('demo-skill');
    expect(existsSync(join(skillsDir, 'demo-skill', 'refs', 'guide.md'))).toBe(true);

    expect(() =>
      createLocalSkill(
        { db: s.db, skillsDir, teamId: s.team.id, actor },
        {
          name: 'demo-skill',
          description: 'Demo description',
          files: [{ path: 'SKILL.md', content: skillMd('demo-skill', 'Demo description') }],
        },
      ),
    ).toThrow();

    rollbackLocalSkillCreate({ db: s.db, skillsDir }, 'demo-skill');
    expect(existsSync(join(skillsDir, 'demo-skill'))).toBe(false);
  });

  test('enforces agent lock, supports updateLocalSkill, and deletes to trash', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const skillsDir = makeTempSkillsDir();
    const trashHome = makeTempSkillsDir();
    const actor = { type: 'member' as const, id: 'u1' };

    createLocalSkill(
      { db: s.db, skillsDir, teamId: s.team.id, actor },
      {
        name: 'lockable-skill',
        description: 'Initial',
        files: [{ path: 'SKILL.md', content: skillMd('lockable-skill', 'Initial') }],
      },
    );

    s.db
      .insert(skillState)
      .values({
        skillId: 'lockable-skill',
        locked: true,
        trackedSince: Date.now(),
      })
      .run();

    expect(() =>
      updateLocalSkill(
        {
          db: s.db,
          skillsDir,
          teamId: s.team.id,
          actor: { type: 'agent' as const, id: 'worker-1' },
        },
        'lockable-skill',
        {
          name: 'lockable-skill',
          description: 'Blocked',
          files: [{ path: 'SKILL.md', content: skillMd('lockable-skill', 'Blocked') }],
        },
      ),
    ).toThrow();

    const updated = updateLocalSkill(
      { db: s.db, skillsDir, teamId: s.team.id, actor },
      'lockable-skill',
      {
        name: 'lockable-skill',
        description: 'Updated',
        files: [{ path: 'SKILL.md', content: skillMd('lockable-skill', 'Updated') }],
      },
    );
    expect(updated.description).toBe('Updated');

    mkdirSync(join(trashHome, 'trash'), { recursive: true });
    const deleted = await deleteLocalSkill(
      {
        db: s.db,
        skillsDir,
        teamId: s.team.id,
        actor,
        cairnHome: trashHome,
        skillSourcesPath: join(trashHome, 'skill-sources.json'),
      },
      'lockable-skill',
    );
    expect(deleted.id).toBe('lockable-skill');
    expect(existsSync(join(skillsDir, 'lockable-skill'))).toBe(false);
  });
});
