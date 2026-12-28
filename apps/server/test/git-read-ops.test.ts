import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repositoryCacheRefPrefix } from '@cairn/shared/repo-cache';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { project } from '../src/db/schema.js';
import { readFiles } from '../src/services/projects/git-read-ops.js';
import { bootServer, postProject } from './helpers.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('git-read-ops', () => {
  test('readFiles supports plain local folders and limit truncation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-git-plain-'));
    tempDirs.push(dir);
    writeFileSync(join(dir, 'a.txt'), 'alpha\n', 'utf8');
    writeFileSync(join(dir, 'b.txt'), 'beta\n', 'utf8');

    const srv = bootServer();
    try {
      const projectId = await postProject(srv.app, 'plain-proj', {
        repoKind: 'local',
        localPath: dir,
      });

      const all = await readFiles(srv.ctx, projectId);
      expect(all.commit).toBe('workspace');
      expect(all.files.map((f) => f.path).sort()).toEqual(['a.txt', 'b.txt']);
      expect(all.truncated).toBe(false);

      const limited = await readFiles(srv.ctx, projectId, undefined, '1');
      expect(limited.files).toHaveLength(1);
      expect(limited.truncated).toBe(true);
    } finally {
      srv.dispose();
    }
  });

  test('readFiles reads committed git blobs and enforces limit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-git-repo-'));
    tempDirs.push(dir);
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
    writeFileSync(join(dir, 'README.md'), 'hello world\n', 'utf8');
    writeFileSync(join(dir, 'notes.md'), 'second file\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });

    const srv = bootServer();
    try {
      const projectId = await postProject(srv.app, 'git-proj', {
        repoKind: 'local',
        localPath: dir,
      });

      const listed = await readFiles(srv.ctx, projectId, 'HEAD', '1');
      expect(listed.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(listed.files).toHaveLength(1);
      expect(listed.truncated).toBe(true);
    } finally {
      srv.dispose();
    }
  });

  test('readFiles reads cached github repositories and returns 404 on unknown refs', async () => {
    const srv = bootServer();
    try {
      const projectId = await postProject(srv.app, 'gh-cache-proj');
      srv.db
        .update(project)
        .set({ repoKind: 'github', githubRepo: 'acme/demo', baseBranch: 'main' })
        .where(eq(project.id, projectId))
        .run();
      const cacheDir = join(srv.ctx.workspacesDir ?? '', projectId, 'repo');
      mkdirSync(cacheDir, { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: cacheDir });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: cacheDir });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: cacheDir });
      execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/demo.git'], {
        cwd: cacheDir,
      });
      writeFileSync(join(cacheDir, 'index.ts'), 'export const ok = 1;\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: cacheDir });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: cacheDir });
      const prefix = repositoryCacheRefPrefix('https://github.com/acme/demo.git');
      execFileSync('git', ['update-ref', `${prefix}/main`, 'HEAD'], { cwd: cacheDir });
      execFileSync('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: cacheDir });

      const listed = await readFiles(srv.ctx, projectId, 'HEAD');
      expect(listed.files.map((f) => f.path)).toEqual(['index.ts']);

      await expect(readFiles(srv.ctx, projectId, 'no-such-ref')).rejects.toMatchObject({
        status: 404,
      });
    } finally {
      srv.dispose();
    }
  });
});
