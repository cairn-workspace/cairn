import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { createDaemonLogger } from '../src/machine/log.js';
import { commitEnv, runGit } from '../src/workspace/git/index.js';
import { WorkspaceManager } from '../src/workspace/index.js';
import { testTempDir } from './test-temp-dir.js';

const IDENTITY = { name: 'it-agent', email: 'it@cairn.local' };

async function git(cwd: string, args: string[]): Promise<string> {
  const r = await runGit(args, { cwd, env: commitEnv(IDENTITY) });
  if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

async function commitFile(dir: string, name: string): Promise<void> {
  writeFileSync(join(dir, name), name);
  await git(dir, ['add', name]);
  await git(dir, ['commit', '-m', name]);
}

async function seed() {
  const root = testTempDir('cairn-lbs-');
  const remote = join(root, 'remote.git');
  const local = join(root, 'local');
  const peer = join(root, 'peer');
  await git(root, ['init', '--bare', '-b', 'main', remote]);
  await git(root, ['init', '-b', 'main', local]);
  await commitFile(local, 'seed.txt');
  await git(local, ['remote', 'add', 'origin', remote]);
  await git(local, ['push', '-u', 'origin', 'main']);
  await git(root, ['clone', remote, peer]);
  return { root, local, peer };
}

function prepare(local: string, root: string, conversationId: string) {
  return new WorkspaceManager({ logger: createDaemonLogger({ level: 'info' }) }).prepare({
    projectId: 'proj-lbs',
    conversationId,
    cloneUrl: local,
    repoKind: 'local',
    baseBranch: 'main',
    workspacesRoot: join(root, 'ws'),
    credentials: null,
  });
}

describe('local base checkout sync on prepare', () => {
  test('behind-only checkout is fast-forwarded and reports no failure', async () => {
    const { root, local, peer } = await seed();
    await commitFile(peer, 'next.txt');
    await git(peer, ['push', 'origin', 'main']);
    const prepared = await prepare(local, root, '11111111-1111-4111-8111-111111111111');
    expect(prepared.localBaseSyncFailure).toBeUndefined();
    expect(await git(local, ['rev-list', '--count', 'main..origin/main'])).toBe('0');
  });

  test('diverged checkout surfaces the cause and the task starts from origin, not the stale base', async () => {
    const { root, local, peer } = await seed();
    await commitFile(peer, 'remote.txt');
    await git(peer, ['push', 'origin', 'main']);
    await commitFile(local, 'local-only.txt');
    const prepared = await prepare(local, root, '22222222-2222-4222-8222-222222222222');
    expect(prepared.localBaseSyncFailure).toMatch(/main .*cannot fast-forward to origin\/main/);
    expect(await git(prepared.cwd, ['ls-files'])).toContain('remote.txt');
    expect(await git(prepared.cwd, ['ls-files'])).not.toContain('local-only.txt');
  });
});
