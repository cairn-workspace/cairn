import { describe, expect, it } from 'vitest';
import {
  assertNoServerFilesystemPathInRemoteDispatch,
  machineOarWorkerCredentialResponseSchema,
  machineOarWorkerEventSchema,
  oarWorkerShipSpecSchema,
} from '../src/protocol/machine-wire-oar.js';
import {
  findDuplicateProjectRepository,
  gitBranchNameSchema,
  type ProjectRepository,
  projectRepositoryKey,
  projectRepositoryLabel,
  projectRepositorySchema,
  projectRepositoryShortName,
  projectRepositorySlug,
  selectTaskRepositories,
} from '../src/records/project.js';
import {
  formatGitReceiptLine,
  type GitReceipt,
  gitReceiptDelivered,
  gitReceiptSchema,
} from '../src/records/stream.js';

describe('gitBranchNameSchema', () => {
  it('accepts valid git branch names and trims whitespace', () => {
    expect(gitBranchNameSchema.parse('  main  ')).toBe('main');
    expect(gitBranchNameSchema.parse('feat/6369-multi-repo')).toBe('feat/6369-multi-repo');
    expect(gitBranchNameSchema.parse('release/v1.2.3')).toBe('release/v1.2.3');
  });

  it('rejects invalid git branch names across all rules', () => {
    const invalid = [
      '',
      '   ',
      'HEAD',
      '@',
      '-leading-dash',
      'trailing.',
      'foo..bar',
      'foo@{0}',
      'foo~1',
      'foo^2',
      'foo:bar',
      'foo?bar',
      'foo*bar',
      'foo[bar',
      'foo\\bar',
      'foo bar',
      'foo\x1fbar',
      'foo\x7fbar',
      '/leading-slash',
      'trailing-slash/',
      'a//b',
      'a/.hidden',
      'a/branch.lock',
    ];
    for (const branch of invalid) {
      expect(gitBranchNameSchema.safeParse(branch).success, `expected invalid: ${branch}`).toBe(
        false,
      );
    }
  });
});

describe('projectRepository helpers', () => {
  it('validates projectRepositorySchema strictly', () => {
    expect(
      projectRepositorySchema.parse({
        repoKind: 'github',
        githubRepo: 'acme/web',
        baseBranch: 'main',
      }),
    ).toEqual({
      repoKind: 'github',
      githubRepo: 'acme/web',
      baseBranch: 'main',
    });
    expect(
      projectRepositorySchema.safeParse({
        repoKind: 'github',
        githubRepo: 'acme/web',
        extraField: true,
      }).success,
    ).toBe(false);
  });

  it('computes label, key, shortName, and slug for github and local repositories', () => {
    const gh: ProjectRepository = { repoKind: 'github', githubRepo: '  Acme/Web-App  ' };
    expect(projectRepositoryLabel(gh)).toBe('Acme/Web-App');
    expect(projectRepositoryKey(gh)).toBe('acme/web-app');
    expect(projectRepositoryShortName(gh)).toBe('Web-App');
    expect(projectRepositorySlug(gh)).toBe('web-app');

    expect(projectRepositoryLabel({ repoKind: 'github', githubRepo: null })).toBe('');
    expect(projectRepositoryShortName({ repoKind: 'github', githubRepo: 'solo-repo' })).toBe(
      'solo-repo',
    );
    expect(projectRepositoryShortName({ repoKind: 'github', githubRepo: '/leading' })).toBe(
      'leading',
    );

    const local: ProjectRepository = {
      repoKind: 'local',
      localPath: '  /work/projects/my-api/  ',
      localMachineId: 'mach_000001',
    };
    expect(projectRepositoryLabel(local)).toBe('/work/projects/my-api/');
    expect(projectRepositoryKey(local)).toBe('mach_000001:/work/projects/my-api/');
    expect(projectRepositoryShortName(local)).toBe('my-api');
    expect(projectRepositorySlug(local)).toBe('my-api');

    const winLocal: ProjectRepository = {
      repoKind: 'local',
      localPath: 'C:\\code\\Billing Service\\',
    };
    expect(projectRepositoryKey(winLocal)).toBe(':C:\\code\\Billing Service\\');
    expect(projectRepositoryShortName(winLocal)).toBe('Billing Service');
    expect(projectRepositorySlug(winLocal)).toBe('billing-service');
    expect(projectRepositoryShortName({ repoKind: 'local', localPath: '///' })).toBe('///');
    expect(projectRepositorySlug({ repoKind: 'github', githubRepo: 'acme/---!!!---' })).toBe(
      'repo',
    );
    expect(
      projectRepositorySlug({ repoKind: 'github', githubRepo: `acme/${'a'.repeat(55)}` }),
    ).toBe('a'.repeat(40));
  });

  it('finds duplicate repositories while skipping blank entries', () => {
    const emptyGh: ProjectRepository = { repoKind: 'github', githubRepo: '   ' };
    const emptyLocal: ProjectRepository = { repoKind: 'local', localPath: '' };
    const ghA: ProjectRepository = { repoKind: 'github', githubRepo: 'Acme/API' };
    const ghADup: ProjectRepository = { repoKind: 'github', githubRepo: 'acme/api' };
    const localM1: ProjectRepository = {
      repoKind: 'local',
      localMachineId: 'mach_000001',
      localPath: '/srv/app',
    };
    const localM2: ProjectRepository = {
      repoKind: 'local',
      localMachineId: 'mach_000002',
      localPath: '/srv/app',
    };

    expect(findDuplicateProjectRepository([emptyGh, emptyGh, emptyLocal, emptyLocal])).toBeNull();
    expect(findDuplicateProjectRepository([ghA, localM1, localM2])).toBeNull();
    expect(findDuplicateProjectRepository([ghA, localM1, ghADup])).toEqual(ghADup);
    expect(findDuplicateProjectRepository([localM1, { ...localM1 }])).toEqual(localM1);
  });

  it('selects primary and matching secondary repositories for a task', () => {
    const primary: ProjectRepository = { repoKind: 'github', githubRepo: 'acme/core' };
    const billing: ProjectRepository = { repoKind: 'github', githubRepo: 'acme/billing' };
    const shortTwo: ProjectRepository = { repoKind: 'github', githubRepo: 'acme/ui' };
    const dupA: ProjectRepository = { repoKind: 'github', githubRepo: 'org-a/shared' };
    const dupB: ProjectRepository = { repoKind: 'github', githubRepo: 'org-b/shared' };
    const localRepo: ProjectRepository = {
      repoKind: 'local',
      localMachineId: 'mach_000001',
      localPath: '/home/dev/tools-cli',
    };

    expect(selectTaskRepositories([], 'fix billing')).toBeNull();
    expect(selectTaskRepositories([primary], 'fix billing')).toEqual({ primary, secondary: [] });
    expect(selectTaskRepositories([primary, billing], '   ')).toEqual({ primary, secondary: [] });

    expect(
      selectTaskRepositories(
        [primary, billing, shortTwo, dupA, dupB, localRepo],
        'Update billing webhook and org-b/shared plus /home/dev/tools-cli',
      ),
    ).toEqual({
      primary,
      secondary: [billing, dupB, localRepo],
    });

    expect(
      selectTaskRepositories(
        [primary, billing, shortTwo, dupA, dupB],
        'Touch ui and shared and super-billing-v2 without exact matches',
      ),
    ).toEqual({
      primary,
      secondary: [],
    });

    expect(
      selectTaskRepositories([primary, shortTwo], 'Coordinate with acme/ui for release'),
    ).toEqual({
      primary,
      secondary: [shortTwo],
    });
  });
});

describe('multi-repo wire contracts and git receipts', () => {
  it('checks additionalWorkspaces for leaked server paths and parses ship/credential extensions', () => {
    const leaked = machineOarWorkerEventSchema.parse({
      type: 'oar.worker',
      sessionId: 'sess_123456',
      runtime: 'codex',
      prompt: 'multi-repo run',
      runEpoch: 1,
      additionalWorkspaces: [
        {
          repoKind: 'github',
          projectId: 'proj_123456',
          cloneUrl: 'https://github.com/acme/billing.git',
          repoKey: 'acme/billing',
          slug: 'billing',
        },
        {
          repoKind: 'local',
          projectId: 'proj_123456',
          localPath: '/srv/cairn/data/secondary',
          repoKey: 'mach_1:/srv/cairn/data/secondary',
          slug: 'secondary',
        },
      ],
    });
    expect(() => assertNoServerFilesystemPathInRemoteDispatch(leaked, ['/srv/cairn'])).toThrow(
      /additionalWorkspaces\.1\.localPath/,
    );

    const clean = machineOarWorkerEventSchema.parse({
      type: 'oar.worker',
      sessionId: 'sess_123456',
      runtime: 'codex',
      prompt: 'multi-repo run',
      runEpoch: 1,
      additionalWorkspaces: [
        {
          repoKind: 'local',
          projectId: 'proj_123456',
          localPath: '/home/runner/secondary',
          repoKey: 'mach_1:/home/runner/secondary',
          slug: 'secondary',
        },
      ],
    });
    expect(() => assertNoServerFilesystemPathInRemoteDispatch(clean, ['/srv/cairn'])).not.toThrow();

    expect(
      oarWorkerShipSpecSchema.parse({
        shipId: 'ship_1',
        targetBranch: 'main',
        customInstruction: false,
        additionalTargets: [{ repoKey: 'acme/billing', targetBranch: 'release' }],
      }).additionalTargets,
    ).toEqual([{ repoKey: 'acme/billing', targetBranch: 'release' }]);

    expect(
      machineOarWorkerCredentialResponseSchema.parse({
        env: {},
        additionalGit: [
          {
            username: 'x-access-token',
            password: 'tok',
            url: 'https://github.com/acme/billing.git',
          },
        ],
      }).additionalGit,
    ).toHaveLength(1);
  });

  it('formats and checks delivery for multi-repo git receipts', () => {
    const sha = 'a'.repeat(40);
    const base: GitReceipt = gitReceiptSchema.parse({
      repo: 'acme/core',
      branch: 'feat/multi',
      headSha: sha,
      ahead: 1,
      files: ['a.ts'],
      pushed: true,
      reason: null,
      additionalReceipts: [
        {
          repo: 'acme/billing',
          branch: 'feat/multi',
          headSha: sha,
          ahead: 1,
          files: ['b.ts'],
          pushed: true,
          reason: null,
          ship: {
            state: 'shipped',
            at: 1700000000000,
            prUrl: 'https://github.com/acme/billing/pull/12',
          },
        },
        {
          repo: 'acme/docs',
          branch: 'feat/multi',
          headSha: null,
          ahead: 0,
          files: [],
          pushed: false,
          reason: 'no_changes',
        },
      ],
    });

    const line = formatGitReceiptLine(base);
    expect(line).toContain('Git receipt: repo=acme/core branch=feat/multi');
    expect(line).toContain(
      'additional=[acme/billing:feat/multi(pushed=true,ship=shipped);acme/docs:feat/multi(pushed=false,reason=no_changes)]',
    );
    expect(gitReceiptDelivered(base)).toBe(true);

    const noExtras: GitReceipt = { ...base, repo: undefined, additionalReceipts: undefined };
    expect(formatGitReceiptLine(noExtras)).not.toContain('repo=');
    expect(formatGitReceiptLine(noExtras)).not.toContain('additional=');
    expect(gitReceiptDelivered(noExtras)).toBe(true);

    const emptyExtras: GitReceipt = { ...base, additionalReceipts: [] };
    expect(formatGitReceiptLine(emptyExtras)).not.toContain('additional=');
    expect(gitReceiptDelivered(emptyExtras)).toBe(true);

    expect(gitReceiptDelivered({ ...base, pushed: false, reason: 'push_refused' })).toBe(false);
    expect(
      gitReceiptDelivered({
        ...base,
        additionalReceipts: [
          {
            repo: 'acme/billing',
            branch: 'feat/multi',
            headSha: sha,
            ahead: 1,
            files: ['b.ts'],
            pushed: false,
            reason: 'push_refused',
          },
        ],
      }),
    ).toBe(false);
    expect(
      gitReceiptDelivered({
        ...base,
        additionalReceipts: [
          {
            repo: 'acme/billing',
            branch: 'feat/multi',
            headSha: sha,
            ahead: 1,
            files: ['b.ts'],
            pushed: true,
            reason: 'commit_failed',
          },
        ],
      }),
    ).toBe(false);
  });
});
