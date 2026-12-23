import { expect, type Page, test } from '@playwright/test';

const TEAM_ID = 'team-1';
const PROJECT_ID = 'proj-repo-1';
const HOSTED_PROJECT_ID = 'proj-repo-hosted';

const TEAM = { id: TEAM_ID, name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null };
const USER = { id: 'user-1', displayName: '我', avatarUrl: null };

interface WireProject {
  id: string;
  name: string;
  teamId: string;
  repoKind?: string;
  repoName?: string;
  githubRepo: string | null;
}

function githubProject(githubRepo: string | null): WireProject {
  return {
    id: PROJECT_ID,
    name: 'repo-source',
    teamId: TEAM_ID,
    repoKind: 'github',
    githubRepo,
  };
}

interface Stub {
  patches: { raw: string; body: Record<string, unknown> }[];
}

async function stubWorld(page: Page, initial: WireProject[]): Promise<Stub> {
  const stub: Stub = { patches: [] };
  let projects = initial;
  await page.route('{http,https}://*/api/**', (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } });
  });
  await page.route('{http,https}://*/api/instance', (route) => route.fulfill({ json: { instance: TEAM, singleUser: true } }));
  await page.route('{http,https}://*/api/user/me', (route) => route.fulfill({ json: USER }));

  await page.route('{http,https}://*/api/projects?*', (route) => route.fulfill({ json: projects }));
  await page.route('{http,https}://*/api/projects/*', (route, request) => {
    if (request.method() !== 'PATCH') return route.fallback();
    const url = new URL(request.url());
    const targetId = url.pathname.split('/').at(-1) ?? PROJECT_ID;
    const raw = request.postData() ?? '{}';
    const body = JSON.parse(raw) as Record<string, unknown>;
    stub.patches.push({ raw, body });
    const existing = projects.find((p) => p.id === targetId);
    const next =
      existing?.repoKind === 'local'
        ? { ...existing, ...body }
        : githubProject(typeof body.githubRepo === 'string' ? body.githubRepo : null);
    projects = projects.map((p) => (p.id === targetId ? next : p));
    return route.fulfill({ json: next });
  });
  return stub;
}

const FIELD = 'GitHub 仓库（owner/repo）';

test('settings: github project can retarget its repo; Enter writes githubRepo and the row shows the new value', async ({
  page,
}) => {
  const stub = await stubWorld(page, [githubProject('octo/pacman')]);
  await page.goto(`/app/project/${PROJECT_ID}/settings`);

  const input = page.getByRole('textbox', { name: FIELD });
  await expect(input).toBeVisible();
  await expect(input).toHaveValue('octo/pacman');

  await input.fill('octo/cairn');
  const refetched = page.waitForResponse(
    (r) => r.url().includes('/api/projects') && r.request().method() === 'GET',
  );
  await expect(page.getByRole('button', { name: /^保存/ })).toHaveCount(0);
  await input.press('Enter');
  await refetched;
  await expect.poll(() => stub.patches.length).toBeGreaterThanOrEqual(1);
  expect(stub.patches[0]?.body).toEqual({ githubRepo: 'octo/cairn' });

  await expect(input).toHaveValue('octo/cairn');
});

test('settings: a malformed repo shows an inline error and sends no PATCH', async ({ page }) => {
  const stub = await stubWorld(page, [githubProject('octo/pacman')]);
  await page.goto(`/app/project/${PROJECT_ID}/settings`);

  const input = page.getByRole('textbox', { name: FIELD });
  await input.fill('no-slash');
  await input.blur();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(input).toHaveValue('no-slash');
  expect(stub.patches).toHaveLength(0);
});

test('settings: hosted project keeps the read-only repo row (github-only edit)', async ({ page }) => {
  await stubWorld(page, [
    {
      id: HOSTED_PROJECT_ID,
      name: 'hosted-probe',
      teamId: TEAM_ID,
      repoKind: 'hosted',
      repoName: 'hosted-probe',
      githubRepo: null,
    },
  ]);
  await page.goto(`/app/project/${HOSTED_PROJECT_ID}/settings`);
  await expect(page.getByText('目标分支', { exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: FIELD })).toHaveCount(0);
});

test('settings: a project without a repository says so in one row and has only the 通用 and 记忆 sections', async ({
  page,
}) => {
  await stubWorld(page, [{ id: PROJECT_ID, name: 'plain-probe', teamId: TEAM_ID, githubRepo: null }]);
  await page.goto(`/app/project/${PROJECT_ID}/settings?tab=repo`);
  const nav = page.getByRole('navigation', { name: '设置分区' });
  await expect(nav.getByRole('link', { name: '通用', exact: true })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(nav.getByRole('link')).toHaveText(['通用', '记忆']);
  await expect(page.getByText('目标分支', { exact: true })).toHaveCount(0);
  await expect(page.getByText('没有仓库，可让 Coordinator 连接')).toBeVisible();
});

const RUNNERS = [
  { id: 'm-host', teamId: TEAM_ID, name: 'tw-dev', kind: 'local', online: true, lastSeenAt: 1, enabledRuntimes: ['pi'] },
  { id: 'm-mini', teamId: TEAM_ID, name: 'Ians-Mac-mini', kind: 'remote', online: true, lastSeenAt: 1, enabledRuntimes: ['pi'] },
];

function localProject(id: string, localMachineId?: string): WireProject & { localPath: string; localMachineId?: string } {
  return {
    id,
    name: `local-${id}`,
    teamId: TEAM_ID,
    repoKind: 'local',
    githubRepo: null,
    localPath: '/home/alice/Code/demo',
    ...(localMachineId !== undefined ? { localMachineId } : {}),
  };
}

test('settings: a local project names the runner its folder is on under the path and can bind or retarget it (s121, s160)', async ({
  page,
}) => {
  const stub = await stubWorld(page, [
    localProject('proj-local-host', 'm-host'),
    localProject('proj-local-gone', 'm-retired'),
    localProject('proj-local-none'),
  ]);
  await page.route(`{http,https}://*/api/teams/${TEAM_ID}/machines`, (route) => route.fulfill({ json: RUNNERS }));

  await page.goto('/app/project/proj-local-host/settings');
  await expect(page.getByText('/home/alice/Code/demo')).toBeVisible();
  const row = page.getByTestId('project-local-machine');
  await expect(row).toContainText('所在执行机');
  await expect(row).toContainText('tw-dev');

  await page.goto('/app/project/proj-local-gone/settings');
  await expect(page.getByTestId('project-local-machine')).toContainText('已不存在');

  await page.goto('/app/project/proj-local-none/settings');
  await expect(page.getByText('/home/alice/Code/demo')).toBeVisible();
  const unsetRow = page.getByTestId('project-local-machine');
  await expect(unsetRow).toContainText('选择执行机');
  await page.getByTestId('project-local-machine-select').click();
  await page.getByRole('option', { name: /Ians-Mac-mini/ }).click();
  await expect.poll(() => stub.patches.at(-1)?.body).toEqual({ localMachineId: 'm-mini' });
  await expect(unsetRow).toContainText('Ians-Mac-mini');
});
