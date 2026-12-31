import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  buildCombinedGitReceipt,
  prepareAdditionalWorkspaces,
} from '../src/engine/machine-oar-runner/multi-repo.js';
import type { OarSessionGitCredential } from '../src/workspace/git-credential.js';
import { WorkspaceManager } from '../src/workspace/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function initBareAndSeed(name: string): string {
  const root = mkdtempSync(join(tmpdir(), `cairn-mr-${name}-`));
  tempDirs.push(root);
  const remote = join(root, 'remote.git');
  const work = join(root, 'seed');
  execFileSync('git', ['init', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['clone', remote, work]);
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: work });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: work });
  writeFileSync(join(work, 'README.md'), `# ${name}\n`);
  execFileSync('git', ['add', 'README.md'], { cwd: work });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: work });
  execFileSync('git', ['push', 'origin', 'main'], { cwd: work });
  return work;
}

describe('daemon multi-repo preparation and receipts (#6369)', () => {
  test('prepares secondary repository beside default repository on its own branch and emits combined receipt', async () => {
    const primarySource = initBareAndSeed('server');
    const secondarySource = initBareAndSeed('website');
    const workspacesRoot = mkdtempSync(join(tmpdir(), 'cairn-mr-ws-'));
    tempDirs.push(workspacesRoot);
    const workspaces = new WorkspaceManager({
      logger: { workspace: () => {}, machine: () => {} } as never,
    });
    const sessionId = 'sess-multi-1';
    const primary = await workspaces.prepare({
      projectId: 'proj-1',
      conversationId: sessionId,
      cloneUrl: primarySource,
      repoKind: 'local',
      workspacesRoot,
      credentials: null,
      baseBranch: 'main',
      branch: `cairn/task-${sessionId}`,
    });
    const steps: string[] = [];
    const preparedExtras = await prepareAdditionalWorkspaces({
      workspaces,
      workspacesRoot,
      sessionId,
      primaryBranch: primary.branch,
      extras: [
        {
          repoKind: 'local',
          projectId: 'proj-1',
          localPath: secondarySource,
          baseBranch: 'main',
          branch: `cairn/task-${sessionId}-website`,
          repoKey: `m1:${secondarySource}`,
          slug: 'website',
        },
      ],
      prompt: 'Update both server and website',
      commitIdentity: { name: 'Test', email: 'test@example.com' },
      additionalGitCreds: [],
      onPreparingStep: (step) => steps.push(step),
    });
    expect(preparedExtras.landings).toHaveLength(1);
    const extraLanding = preparedExtras.landings[0]!;
    expect(extraLanding.branch).toBe(`cairn/task-${sessionId}-website`);
    expect(extraLanding.cwd).not.toBe(primary.cwd);
    expect(extraLanding.cwd).toContain(`${sessionId}--repos--website`);
    expect(steps.length).toBeGreaterThan(0);

    writeFileSync(join(primary.cwd, 'server.txt'), 'server change\n');
    writeFileSync(join(extraLanding.cwd, 'site.txt'), 'site change\n');

    const sessionCred = {
      username: 'x-access-token',
      password: 'ghs_session_secret',
      url: 'https://github.com/cairn-workspace/cairn.git',
      kind: 'app' as const,
    };
    const refreshIfNeeded = vi.fn(async () => sessionCred);
    const activeCred = {
      current: () => sessionCred,
      refresh: vi.fn(async () => sessionCred),
      refreshIfNeeded,
    } as unknown as OarSessionGitCredential;
    const receipt = await buildCombinedGitReceipt({
      primary: {
        repoLabel: primarySource,
        cwd: primary.cwd,
        branch: primary.branch,
        baseBranch: primary.defaultBranch,
        projectId: 'proj-1',
        localPath: primarySource,
        landingMode: 'branch',
        prompt: 'Update both',
        commitIdentity: { name: 'Test', email: 'test@example.com' },
      },
      extras: preparedExtras.landings,
      sessionId,
      workspaces,
      activeCred,
      activeShip: undefined,
    });
    expect(refreshIfNeeded).toHaveBeenCalledTimes(1);
    expect(receipt.repo).toBe(primarySource);
    expect(receipt.pushed).toBe(true);
    expect(receipt.files).toContain('server.txt');
    expect(receipt.additionalReceipts).toHaveLength(1);
    expect(receipt.additionalReceipts?.[0]?.branch).toBe(`cairn/task-${sessionId}-website`);
    expect(receipt.additionalReceipts?.[0]?.pushed).toBe(true);
    expect(receipt.additionalReceipts?.[0]?.files).toContain('site.txt');
  });
});
