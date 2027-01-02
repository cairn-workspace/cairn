import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { skillRecordSchema } from '@cairn/shared';
import { afterAll, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { readSkillSource } from '../src/integrations/skill-source-store.js';
import { bootServer, req } from './helpers.js';

const roots: string[] = [];
function makeRoot(): string {
  const root = makeTestTempDir('cairn-gh-skill-');
  roots.push(root);
  return root;
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function skillMd(name: string, description: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`;
}

describe('skill-import/github', () => {
  test('auto-resolves single-skill repos, rejects multi-skill roots, honors explicit subdirs, and keeps root SKILL.md', async () => {
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const shaC = 'c'.repeat(40);

    const s = bootServer({
      skillsDir: makeRoot(),
      skillSourcesPath: join(makeRoot(), 'skill-sources.json'),
      skillImportFetch: async (input) => {
        const u = String(input);
        if (u === 'https://api.github.com/repos/octo/single-skill-repo') {
          return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200 });
        }
        if (u === 'https://api.github.com/repos/octo/single-skill-repo/commits/main') {
          return new Response(shaA, { status: 200 });
        }
        if (
          u === `https://api.github.com/repos/octo/single-skill-repo/git/trees/${shaA}?recursive=1`
        ) {
          return new Response(
            JSON.stringify({
              truncated: false,
              tree: [
                { path: 'docs', type: 'tree' },
                { path: 'README.md', type: 'blob', size: 10 },
                { path: '.agents/skills/deslopify/SKILL.md', type: 'blob', size: 80 },
              ],
            }),
            { status: 200 },
          );
        }
        if (
          u ===
          `https://api.github.com/repos/octo/single-skill-repo/contents/.agents/skills/deslopify/SKILL.md?ref=${shaA}`
        ) {
          return new Response(skillMd('deslopify-gh', 'Simplify codebase'), { status: 200 });
        }

        if (u === 'https://api.github.com/repos/octo/multi-skill-repo') {
          return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200 });
        }
        if (u === 'https://api.github.com/repos/octo/multi-skill-repo/commits/main') {
          return new Response(shaB, { status: 200 });
        }
        if (
          u === `https://api.github.com/repos/octo/multi-skill-repo/git/trees/${shaB}?recursive=1`
        ) {
          return new Response(
            JSON.stringify({
              truncated: false,
              tree: [
                { path: '.agents/skills/alpha/SKILL.md', type: 'blob', size: 60 },
                { path: '.agents/skills/beta/SKILL.md', type: 'blob', size: 60 },
              ],
            }),
            { status: 200 },
          );
        }
        if (
          u ===
          `https://api.github.com/repos/octo/multi-skill-repo/contents/.agents/skills/alpha/SKILL.md?ref=${shaB}`
        ) {
          return new Response(skillMd('alpha', 'Alpha skill'), { status: 200 });
        }

        if (u === 'https://api.github.com/repos/octo/root-skill-repo') {
          return new Response(JSON.stringify({ default_branch: 'main' }), { status: 200 });
        }
        if (u === 'https://api.github.com/repos/octo/root-skill-repo/commits/main') {
          return new Response(shaC, { status: 200 });
        }
        if (
          u === `https://api.github.com/repos/octo/root-skill-repo/git/trees/${shaC}?recursive=1`
        ) {
          return new Response(
            JSON.stringify({
              truncated: false,
              tree: [
                { path: 'SKILL.md', type: 'blob', size: 80 },
                { path: 'examples/demo/SKILL.md', type: 'blob', size: 60 },
              ],
            }),
            { status: 200 },
          );
        }
        if (
          u === `https://api.github.com/repos/octo/root-skill-repo/contents/SKILL.md?ref=${shaC}`
        ) {
          return new Response(skillMd('root-skill', 'Root skill'), { status: 200 });
        }
        if (
          u ===
          `https://api.github.com/repos/octo/root-skill-repo/contents/examples/demo/SKILL.md?ref=${shaC}`
        ) {
          return new Response(skillMd('demo', 'Nested example skill'), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });

    try {
      const singleRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://github.com/octo/single-skill-repo',
      });
      expect(singleRes.status).toBe(201);
      const singleSkill = skillRecordSchema.parse(await singleRes.json());
      expect(singleSkill.id).toBe('deslopify-gh');
      expect(readSkillSource(s.skillSourcesPath, 'deslopify-gh')?.ref).toBe(
        'https://github.com/octo/single-skill-repo/tree/main/.agents/skills/deslopify',
      );

      const multiRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://github.com/octo/multi-skill-repo',
      });
      expect(multiRes.status).toBe(400);
      expect(String(((await multiRes.json()) as { error?: string }).error)).toContain(
        'multiple skills found',
      );

      const explicitRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://github.com/octo/multi-skill-repo/tree/main/.agents/skills/alpha',
      });
      expect(explicitRes.status).toBe(201);
      expect(skillRecordSchema.parse(await explicitRes.json()).id).toBe('alpha');

      const rootRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/skills/import`, {
        url: 'https://github.com/octo/root-skill-repo',
      });
      expect(rootRes.status).toBe(201);
      const rootSkill = skillRecordSchema.parse(await rootRes.json());
      expect(rootSkill.id).toBe('root-skill');
      expect(readSkillSource(s.skillSourcesPath, 'root-skill')?.ref).toBe(
        'https://github.com/octo/root-skill-repo',
      );
    } finally {
      s.dispose();
    }
  });
});
