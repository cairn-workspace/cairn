import { execFileSync } from 'node:child_process';
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadRepoInstructionBackfillPrompt } from '@cairn/oar-runtime';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { project as projectTable } from '../src/db/schema.js';
import { bootServer } from './helpers.js';

const OWNER = 'repo-instructions-owner-token-0123456789abcdef';

describe('live repo instruction files & retired memory-imports', () => {
  test('GET /api/projects/:id/repo-instructions reads live files, deduplicates symlinks, and reflects edits', async () => {
    const repoDir = makeTestTempDir('cairn-repo-instr-');
    writeFileSync(join(repoDir, 'AGENTS.md'), '# Repo Rules v1\nUse pnpm.\n', 'utf8');
    symlinkSync(join(repoDir, 'AGENTS.md'), join(repoDir, 'CLAUDE.md'));

    const s = bootServer({ authToken: OWNER });
    try {
      s.db
        .insert(projectTable)
        .values({
          id: 'proj-live',
          teamId: s.team.id,
          name: 'Live Repo',
          repoKind: 'local',
          localPath: repoDir,
        })
        .run();

      const auth = { authorization: `Bearer ${OWNER}` };

      const first = await s.app.request('/api/projects/proj-live/repo-instructions', {
        headers: auth,
      });
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({
        files: [{ path: 'AGENTS.md', bytes: expect.any(Number) }],
      });

      writeFileSync(join(repoDir, 'GEMINI.md'), '# Gemini Rules\nStay concise.\n', 'utf8');
      const second = await s.app.request('/api/projects/proj-live/repo-instructions', {
        headers: auth,
      });
      expect(second.status).toBe(200);
      expect(await second.json()).toEqual({
        files: [
          { path: 'AGENTS.md', bytes: expect.any(Number) },
          { path: 'GEMINI.md', bytes: expect.any(Number) },
        ],
      });

      unlinkSync(join(repoDir, 'GEMINI.md'));
      const third = await s.app.request('/api/projects/proj-live/repo-instructions', {
        headers: auth,
      });
      expect(third.status).toBe(200);
      expect(await third.json()).toEqual({
        files: [{ path: 'AGENTS.md', bytes: expect.any(Number) }],
      });

      const retiredCandidates = await s.app.request(
        `/api/teams/${s.team.id}/memory-imports/candidates`,
        { headers: auth },
      );
      expect(retiredCandidates.status).toBe(404);

      const retiredImport = await s.app.request(`/api/teams/${s.team.id}/memory-imports`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({ projectId: 'proj-live', file: 'AGENTS.md' }),
      });
      expect(retiredImport.status).toBe(404);
    } finally {
      s.dispose();
    }
  });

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

  test('GET /api/projects/:id/repo-instructions reads committed instruction files from a hosted git repo', async () => {
    const s = bootServer({ authToken: OWNER });
    try {
      const bareDir = join(s.reposDir, s.team.id, 'hosted-instr.git');
      const workDir = makeTestTempDir('cairn-hosted-instr-work-');
      mkdirSync(bareDir, { recursive: true });
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@cairn.local',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@cairn.local',
      };
      execFileSync('git', ['init', '--bare', bareDir], { env: gitEnv });
      execFileSync('git', ['init', workDir], { env: gitEnv });
      writeFileSync(join(workDir, 'AGENTS.md'), '# Hosted Rules\n', 'utf8');
      writeFileSync(join(workDir, 'README.md'), '# Readme\n', 'utf8');
      execFileSync('git', ['-C', workDir, 'add', '.'], { env: gitEnv });
      execFileSync('git', ['-C', workDir, 'commit', '-m', 'seed'], { env: gitEnv });
      execFileSync('git', ['-C', workDir, 'push', bareDir, 'HEAD:refs/heads/main'], {
        env: gitEnv,
      });
      execFileSync('git', ['-C', bareDir, 'symbolic-ref', 'HEAD', 'refs/heads/main'], {
        env: gitEnv,
      });

      s.db
        .insert(projectTable)
        .values({
          id: 'proj-hosted-instr',
          teamId: s.team.id,
          name: 'Hosted Repo',
          repoKind: 'hosted',
          repoName: 'hosted-instr',
        })
        .run();

      const res = await s.app.request('/api/projects/proj-hosted-instr/repo-instructions', {
        headers: { authorization: `Bearer ${OWNER}` },
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        files: [{ path: 'AGENTS.md', bytes: Buffer.byteLength('# Hosted Rules\n', 'utf8') }],
      });
    } finally {
      s.dispose();
    }
  });
});

describe('project name length validation', () => {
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
