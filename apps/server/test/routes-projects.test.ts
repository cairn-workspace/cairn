import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadRepoInstructionBackfillPrompt } from '@cairn/oar-runtime';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { bootServer } from './helpers.js';

const OWNER = 'repo-instructions-owner-token-0123456789abcdef';

describe('live repo instruction files & retired memory-imports', () => {
  test('live edits to AGENTS.md immediately propagate to cross-harness backfill without import', () => {
    const repoDir = makeTestTempDir('cairn-repo-live-sync-');
    writeFileSync(join(repoDir, 'AGENTS.md'), 'RULE_V1: always run unit tests\n', 'utf8');
    writeFileSync(join(repoDir, 'CLAUDE.md'), 'CLAUDE_V1: prefer small patches\n', 'utf8');

    const claudeV1 = loadRepoInstructionBackfillPrompt('claude', repoDir);
    expect(claudeV1.prompt).toContain('RULE_V1');
    expect(claudeV1.prompt).not.toContain('CLAUDE_V1');

    const codexV1 = loadRepoInstructionBackfillPrompt('codex', repoDir);
    expect(codexV1.prompt).not.toContain('RULE_V1');
    expect(codexV1.prompt).toContain('CLAUDE_V1');

    expect(loadRepoInstructionBackfillPrompt('pi', repoDir).prompt).toBeNull();

    writeFileSync(join(repoDir, 'AGENTS.md'), 'RULE_V2: run biome before commit\n', 'utf8');
    const claudeV2 = loadRepoInstructionBackfillPrompt('claude', repoDir);
    expect(claudeV2.prompt).toContain('RULE_V2');
    expect(claudeV2.prompt).not.toContain('RULE_V1');
  });

  test('POST /api/projects, POST /api/teams/:id/projects, and PATCH /api/projects/:id reject overlong names with 400', async () => {
    const s = bootServer({ authToken: OWNER });
    try {
      const headers = {
        authorization: `Bearer ${OWNER}`,
        'content-type': 'application/json',
      };
      const overlong = 'a'.repeat(5000);
      const exactLimit = 'b'.repeat(120);

      const postGlobal = await s.app.request('/api/projects', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: overlong, teamId: s.team.id }),
      });
      expect(postGlobal.status).toBe(400);

      const postScoped = await s.app.request(`/api/teams/${s.team.id}/projects`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'a'.repeat(121) }),
      });
      expect(postScoped.status).toBe(400);

      const created = await s.app.request('/api/projects', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: exactLimit, teamId: s.team.id }),
      });
      expect(created.status).toBe(201);
      const { id } = (await created.json()) as { id: string };

      const patchOverlong = await s.app.request(`/api/projects/${id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ name: 'c'.repeat(121) }),
      });
      expect(patchOverlong.status).toBe(400);

      const patchExact = await s.app.request(`/api/projects/${id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ name: `  ${'d'.repeat(120)}  ` }),
      });
      expect(patchExact.status).toBe(200);
    } finally {
      s.dispose();
    }
  });
});
