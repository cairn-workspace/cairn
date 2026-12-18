import { expect, type Page, test } from '@playwright/test';

const SKILLS = '/app/resources/skills';

async function stubBoot(page: Page) {
  await page.route('{http,https}://*/api/**', (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } });
  });
  await page.route('{http,https}://*/api/instance', (route) =>
    route.fulfill({
      json: { instance: { id: 'team-1', name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null }, singleUser: true },
    }),
  );
  await page.route('{http,https}://*/api/user/me', (route) =>
    route.fulfill({ json: { id: 'user-1', displayName: '我', avatarUrl: null } }),
  );
}

interface SkillRow {
  id: string;
  teamId: string;
  name: string;
  description: string | null;
  computerName?: string;
}

async function stubImport(page: Page, seed: SkillRow[] = []) {
  const store = [...seed];
  const importCalls: { url: string; body?: unknown }[] = [];
  let importStatus = 201;
  let importError = 'skill directory deploy already exists';
  const failures = new Map<string, { status: number; error: string }>();
  await page.route('{http,https}://*/api/skills*', (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    return route.fulfill({ json: store });
  });

  await page.route('{http,https}://*/api/teams/*/skills/import', (route, request) => {
    importCalls.push({ url: request.url(), body: request.postDataJSON() });
    const body = request.postDataJSON() as {
      localPath?: string;
      url?: string;
      computerSkillId?: string;
    };
    const failing = failures.get(body.localPath ?? '');
    if (failing !== undefined) {
      return route.fulfill({ status: failing.status, json: { error: failing.error } });
    }
    if (importStatus === 201) {
      if (body.computerSkillId !== undefined) {
        const idx = store.findIndex((s) => s.id === body.computerSkillId);
        const rec: SkillRow = {
          id: body.computerSkillId,
          teamId: 'team-1',
          name: body.computerSkillId,
          description: idx !== -1 ? store[idx]!.description : '从执行机导入的技能',
        };
        if (idx !== -1) store[idx] = rec;
        else store.push(rec);
        return route.fulfill({ status: 201, json: rec });
      }
      const name = body.localPath !== undefined ? 'from-path' : 'from-url';
      const rec: SkillRow = {
        id: name,
        teamId: 'team-1',
        name,
        description: '导入的技能',
      };
      store.push(rec);
      return route.fulfill({ status: 201, json: rec });
    }
    return route.fulfill({ status: importStatus, json: { error: importError } });
  });
  return {
    store,
    importCalls,
    setImportError: (status: number, error: string) => {
      importStatus = status;
      importError = error;
    },
    failFor: (localPath: string, status: number, error: string) =>
      failures.set(localPath, { status, error }),
  };
}

test('fixture import dialog: unified source input gates empty and closes on submit', async ({ page }) => {
  await page.goto(`${SKILLS}?scenario=01`);

  await page.getByTestId('resource-import').click();
  const dialog = page.getByRole('dialog', { name: '导入技能' });
  await expect(dialog).toHaveAccessibleName('导入技能');
  const input = dialog.locator('#dlg-skill-import-source');
  await expect(input).toBeVisible();

  const submit = dialog.getByRole('button', { name: '导入', exact: true });
  await expect(submit).toBeDisabled();
  await input.fill('https://github.com/acme/repo');
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(page.getByRole('dialog', { name: '导入技能' })).toBeHidden();
});

test('live import: dialog closes after 201, list appears immediately, request body = the trimmed local path', async ({ page }) => {
  await stubBoot(page);
  const { importCalls } = await stubImport(page);
  await page.goto(SKILLS);
  await expect(page.getByTestId('resource-empty')).toBeVisible();
  await page.getByTestId('resource-import').click();
  const dialog = page.getByRole('dialog', { name: '导入技能' });
  await dialog.locator('#dlg-skill-import-source').fill('  /Users/you/skills/deploy-to-prod  ');
  await dialog.getByRole('button', { name: '导入', exact: true }).click();

  await expect(dialog).toBeHidden();
  await expect(page.getByTestId('resource-row')).toHaveCount(1);
  await expect(page.getByTestId('resource-row').first()).toContainText('from-path');

  expect(importCalls).toHaveLength(1);
  expect(importCalls[0].url).toContain('/api/teams/team-1/skills/import');
  expect(importCalls[0].body).toEqual({ localPath: '/Users/you/skills/deploy-to-prod' });
});

test('live import 400: dialog stays open, error row headline + server verbatim detail', async ({ page }) => {
  await stubBoot(page);
  const { setImportError } = await stubImport(page);
  setImportError(400, 'invalid source: no SKILL.md found in directory /Users/you/skills/broken');
  await page.goto(SKILLS);
  await page.getByTestId('resource-import').click();
  const dialog = page.getByRole('dialog', { name: '导入技能' });
  await dialog.locator('#dlg-skill-import-source').fill('/Users/you/skills/broken');
  await dialog.getByRole('button', { name: '导入', exact: true }).click();

  await expect(dialog).toBeVisible();
  const error = dialog.getByRole('alert');
  await expect(error).toContainText('来源未通过校验');
  await expect(error).toHaveAttribute('title', /no SKILL\.md found/);
  await expect(error).not.toContainText('no SKILL.md found');
  await expect(page.getByTestId('resource-row')).toHaveCount(0);
});

test('live import 409 same name: headline translated readably', async ({ page }) => {
  await stubBoot(page);
  const { setImportError } = await stubImport(page);
  setImportError(409, 'skill directory deploy already exists');
  await page.goto(SKILLS);
  await page.getByTestId('resource-import').click();
  const dialog = page.getByRole('dialog', { name: '导入技能' });
  await dialog.locator('#dlg-skill-import-source').fill('https://github.com/acme/repo');
  await dialog.getByRole('button', { name: '导入', exact: true }).click();

  await expect(dialog).toBeVisible();
  const error = dialog.getByRole('alert');
  await expect(error).toContainText('同名技能已存在');
  await expect(error).toHaveAttribute('title', /already exists/);
  await expect(error).not.toContainText('already exists');
});

test('computer-origin skills stay collapsed below the main list, open read-only in 3rd-level view, and copy to Cairn', async ({ page }) => {
  await stubBoot(page);
  const { importCalls, store } = await stubImport(page, [
    { id: 'review', teamId: 'team-1', name: 'review', description: '评审' },
    {
      id: 'deploy-notes',
      teamId: 'team-1',
      name: 'deploy-notes',
      description: '部署',
      computerName: 'macbook',
    },
  ]);
  await page.route('{http,https}://*/api/teams/*/skills/deploy-notes', (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    const rec = store.find((s) => s.id === 'deploy-notes');
    return route.fulfill({ json: { ...rec, fileNames: ['SKILL.md'] } });
  });
  await page.route('{http,https}://*/api/teams/*/skills/deploy-notes/file*', (route) =>
    route.fulfill({
      json: {
        fileName: 'SKILL.md',
        content: '---\nname: deploy-notes\ndescription: 部署\n---\n先备份再发布\n',
      },
    }),
  );
  await page.goto(SKILLS);
  const mainGroup = page.getByTestId('resource-group');
  await expect(mainGroup.getByTestId('resource-row')).toHaveCount(1);
  await expect(mainGroup).toContainText('review');
  await expect(mainGroup).not.toContainText('deploy-notes');

  const toggle = page.getByTestId('computer-skills-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toContainText('来自执行机（1）');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');

  const hostSection = page.getByTestId('computer-skills-section');
  const remote = hostSection.getByTestId('resource-row').filter({ hasText: 'deploy-notes' });
  await expect(remote).toBeVisible();
  await expect(remote).toContainText('来自 macbook');
  await expect(page.getByTestId('skill-row-menu')).toHaveCount(1);

  const rowBox = await remote.boundingBox();
  const metaBox = await remote.getByText('来自 macbook').boundingBox();
  expect(rowBox).not.toBeNull();
  expect(metaBox).not.toBeNull();
  expect((rowBox!.x + rowBox!.width) - (metaBox!.x + metaBox!.width)).toBeLessThan(72);

  await remote.click();
  await expect(page.getByRole('dialog', { name: '技能' })).toHaveCount(0);
  await expect(page.getByTestId('settings-breadcrumb-section')).toHaveText('技能');
  await expect(page.getByTestId('settings-head')).toHaveText('deploy-notes');
  const detail = page.getByTestId('skill-detail-view');
  await expect(detail).toContainText('先备份再发布');
  await expect(detail).toContainText('macbook');
  await expect(page.getByTestId('skill-detail-edit')).toHaveCount(0);

  await page.getByTestId('skill-copy-to-cairn').click();
  expect(importCalls.map((c) => c.body)).toEqual([{ computerSkillId: 'deploy-notes' }]);
  await expect(page.getByTestId('skill-detail-edit')).toBeVisible();
  await expect(page.getByTestId('skill-copy-to-cairn')).toHaveCount(0);

  await page.getByTestId('settings-breadcrumb-section').click();
  await expect(mainGroup.getByTestId('resource-row')).toHaveCount(2);
  await expect(page.getByTestId('computer-skills-toggle')).toHaveCount(0);
});

test('import dialog computers tab lists computer-origin skills and imports selected via computerSkillId', async ({ page }) => {
  await stubBoot(page);
  const { importCalls } = await stubImport(page, [
    {
      id: 'agent-reach',
      teamId: 'team-1',
      name: 'agent-reach',
      description: '联网读取工具链',
      computerName: 'xmonsMac-3574.local',
    },
  ]);
  await page.goto(SKILLS);
  await page.getByTestId('resource-import').click();
  const dialog = page.getByRole('dialog', { name: '导入技能' });
  await dialog.getByTestId('skill-import-tab-computers').click();

  const row = dialog.getByTestId('skill-candidate').filter({ hasText: 'agent-reach' });
  await expect(row).toBeVisible();
  await expect(row).toContainText('xmonsMac-3574.local');
  await row.getByRole('checkbox').click();
  await dialog.getByRole('button', { name: '导入 1 个' }).click();

  await expect(dialog).toBeHidden();
  expect(importCalls.map((c) => c.body)).toEqual([{ computerSkillId: 'agent-reach' }]);
  await expect(page.getByTestId('resource-group').getByTestId('resource-row')).toHaveCount(1);
});

test('pick from GitHub: shows connect gate when disconnected, lists repo skills and imports selected URLs when connected', async ({ page }) => {
  await stubBoot(page);
  const { importCalls } = await stubImport(page);
  let connected = false;
  await page.route('{http,https}://*/api/capabilities', (route) =>
    route.fulfill({ json: { githubOAuth: true, githubDeviceInstallUrl: null } }),
  );
  await page.route('{http,https}://*/api/teams/*/github/connection', (route) =>
    route.fulfill({
      json: connected ? { connected: true, login: 'octo-user' } : { connected: false },
    }),
  );
  await page.route('{http,https}://*/api/github/repos', (route) =>
    route.fulfill({
      json: {
        repos: [{ full_name: 'octo/team-skills', default_branch: 'main', private: true }],
        grantReposUrl: null,
      },
    }),
  );
  await page.route('{http,https}://*/api/teams/*/skills/github-candidates*', (route) =>
    route.fulfill({
      json: {
        repo: 'octo/team-skills',
        defaultBranch: 'main',
        truncated: false,
        candidates: [
          {
            id: 'deploy-flow',
            description: 'GitHub 发布流程',
            path: 'skills/deploy-flow',
            url: 'https://github.com/octo/team-skills/tree/main/skills/deploy-flow',
            alreadyImported: false,
            problem: null,
          },
        ],
      },
    }),
  );

  await page.goto(SKILLS);
  await page.getByTestId('resource-import').click();
  const dialog = page.getByRole('dialog', { name: '导入技能' });
  await dialog.getByTestId('skill-import-tab-github').click();
  await expect(dialog.getByTestId('skill-github-connect')).toBeVisible();

  connected = true;
  await page.reload();
  await page.getByTestId('resource-import').click();
  const reDialog = page.getByRole('dialog', { name: '导入技能' });
  await reDialog.getByTestId('skill-import-tab-github').click();
  const picker = reDialog.getByTestId('skill-github-repo-picker');
  await expect(picker).toBeVisible();
  await picker.click();
  await page.getByTestId('github-picker').getByText('octo/team-skills').click();

  const candidateRow = reDialog.getByTestId('skill-candidate').filter({ hasText: 'deploy-flow' });
  await expect(candidateRow).toBeVisible();
  await candidateRow.getByRole('checkbox').click();
  await reDialog.getByRole('button', { name: '导入 1 个' }).click();
  await expect(reDialog).toBeHidden();
  expect(importCalls.map((c) => c.body)).toEqual([
    { url: 'https://github.com/octo/team-skills/tree/main/skills/deploy-flow' },
  ]);
  await expect(page.getByTestId('resource-row')).toHaveCount(1);
});
