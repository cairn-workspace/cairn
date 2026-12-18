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
}

async function stubSkillStore(page: Page, seed: SkillRow[] = []) {
  const store = [...seed];
  const files = new Map<string, Map<string, string>>();
  const calls: { method: string; url: string; body?: unknown }[] = [];
  await page.route('{http,https}://*/api/skills*', (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    return route.fulfill({ json: store });
  });
  await page.route('{http,https}://*/api/skills?*', async (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    const body = request.postDataJSON() as {
      name: string;
      description: string;
      files: { path: string; content: string }[];
    };
    calls.push({ method: 'POST', url: request.url(), body });
    if (store.some((s) => s.id === body.name)) {
      return route.fulfill({
        status: 409,
        json: { error: `skill directory ${body.name} already exists` },
      });
    }
    const rec: SkillRow = {
      id: body.name,
      teamId: 'team-1',
      name: body.name,
      description: body.description,
    };
    store.push(rec);
    files.set(
      body.name,
      new Map(body.files.map((f) => [f.path, f.content])),
    );
    return route.fulfill({ status: 201, json: rec });
  });
  await page.route('{http,https}://*/api/teams/*/skills/*/file*', (route, request) => {
    const url = new URL(request.url());
    const sid = decodeURIComponent(url.pathname.split('/skills/')[1]?.split('/')[0] ?? '');
    const fileName = url.searchParams.get('fileName') ?? 'SKILL.md';
    const content = files.get(sid)?.get(fileName);
    if (content === undefined) {
      return route.fulfill({ status: 404, json: { error: `skill ${sid} not found` } });
    }
    return route.fulfill({ json: { fileName, content } });
  });
  await page.route('{http,https}://*/api/teams/*/skills/*', async (route, request) => {
    const sid = decodeURIComponent(
      request.url().split('/skills/')[1]?.split('?')[0]?.replace(/\/$/, '') ?? '',
    );
    if (request.method() === 'GET') {
      const rec = store.find((s) => s.id === sid);
      if (rec === undefined) {
        return route.fulfill({ status: 404, json: { error: `skill ${sid} not found` } });
      }
      const fileNames = [...(files.get(sid)?.keys() ?? ['SKILL.md'])].sort((x, y) => x.localeCompare(y));
      return route.fulfill({ json: { ...rec, fileNames } });
    }
    if (request.method() !== 'PUT') return route.fallback();
    const body = request.postDataJSON() as {
      name: string;
      description: string;
      files: { path: string; content: string }[];
    };
    calls.push({ method: 'PUT', url: request.url(), body });
    const idx = store.findIndex((s) => s.id === sid);
    if (idx === -1) {
      return route.fulfill({ status: 404, json: { error: `skill ${sid} not found` } });
    }
    const rec: SkillRow = { ...store[idx], id: body.name, name: body.name, description: body.description };
    store[idx] = rec;
    const prevMap = files.get(sid) ?? new Map<string, string>();
    const nextMap = new Map(prevMap);
    for (const f of body.files) nextMap.set(f.path, f.content);
    files.set(body.name, nextMap);
    return route.fulfill({ json: rec });
  });
  return { store, files, calls };
}

test('fixture create dialog: field set + submit gate + accept-law submit closes instantly', async ({ page }) => {
  await page.goto(`${SKILLS}?scenario=01`);
  await page.getByTestId('resource-empty').getByRole('button', { name: '新建技能' }).click();
  const dialog = page.getByRole('dialog', { name: '新建技能' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAccessibleName('新建技能');
  await expect(dialog.locator('#dlg-skill-name')).toHaveAttribute('placeholder', 'deploy-to-prod');
  await expect(dialog.locator('#dlg-skill-body')).toBeVisible();

  const submit = dialog.getByRole('button', { name: '新建技能' });
  await expect(submit).toBeDisabled();
  await dialog.locator('#dlg-skill-name').fill('my skill!');
  await expect(submit).toBeDisabled();
  await expect(dialog.getByRole('alert')).toContainText('名称须以字母或数字开头');
  await dialog.locator('#dlg-skill-name').fill('my-skill');
  await expect(submit).toBeDisabled();
  await dialog.locator('#dlg-skill-desc').fill('演示技能');
  await expect(submit).toBeEnabled();

  await submit.click();
  await expect(page.getByRole('dialog', { name: '新建技能' })).toBeHidden();
});

test('live create: dialog closes after 201, list appears immediately, frontmatter assembled from the form', async ({ page }) => {
  await stubBoot(page);
  const { store, calls } = await stubSkillStore(page);
  await page.goto(SKILLS);

  await page.getByTestId('resource-empty').getByRole('button', { name: '新建技能' }).click();
  const dialog = page.getByRole('dialog', { name: '新建技能' });
  await dialog.locator('#dlg-skill-name').fill('deploy');
  await dialog.locator('#dlg-skill-desc').fill('部署流程手册');
  await dialog.locator('#dlg-skill-body').fill('# 步骤\n\n1. 构建');
  await dialog.getByRole('button', { name: '新建技能' }).click();

  await expect(dialog).toBeHidden();
  await expect(page.getByTestId('resource-row')).toHaveCount(1);
  await expect(page.getByTestId('resource-row').first()).toContainText('deploy');
  await expect(page.getByTestId('resource-row').first()).toContainText('部署流程手册');
  expect(store).toHaveLength(1);

  expect(calls).toHaveLength(1);
  const body = calls[0].body as { files: { path: string; content: string }[] };
  expect(body.files).toHaveLength(1);
  expect(body.files[0].path).toBe('SKILL.md');
  expect(body.files[0].content).toBe(
    '---\nname: deploy\ndescription: 部署流程手册\n---\n\n# 步骤\n\n1. 构建\n',
  );
});

test('live create name-collision 409: dialog stays open, error row headline + server verbatim detail', async ({ page }) => {
  await stubBoot(page);
  await stubSkillStore(page, [
    { id: 'deploy', teamId: 'team-1', name: 'deploy', description: '既有技能' },
  ]);
  await page.goto(SKILLS);
  await expect(page.getByTestId('resource-row')).toHaveCount(1);
  await page.getByRole('button', { name: '新建', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '新建技能' });
  await dialog.locator('#dlg-skill-name').fill('deploy');
  await dialog.locator('#dlg-skill-desc').fill('再来一份');
  await dialog.getByRole('button', { name: '新建技能' }).click();

  await expect(dialog).toBeVisible();
  const error = dialog.getByRole('alert');
  await expect(error).toContainText('同名技能已存在');
  await expect(error).toHaveAttribute('title', /skill directory deploy already exists/);
  await expect(error).not.toContainText('skill directory deploy already exists');
});

test('live edit: row click opens 3rd-level doc view with multi-file switch, inline edit saves via PUT, breadcrumb returns to list', async ({ page }) => {
  await stubBoot(page);
  const { files, calls } = await stubSkillStore(page, [
    { id: 'deploy', teamId: 'team-1', name: 'deploy', description: '旧描述' },
  ]);
  files.set(
    'deploy',
    new Map([
      ['SKILL.md', '---\nname: deploy\ndescription: 旧描述\n---\n\n旧正文\n'],
      ['references/checklist.md', '发布前核对清单\n'],
    ]),
  );
  await page.goto(SKILLS);

  await page.getByTestId('resource-row').first().click();
  await expect(page.getByRole('dialog', { name: '编辑技能' })).toHaveCount(0);
  await expect(page.getByTestId('settings-breadcrumb-section')).toHaveText('技能');
  await expect(page.getByTestId('settings-head')).toHaveText('deploy');

  const detail = page.getByTestId('skill-detail-view');
  await expect(detail).toBeVisible();
  await expect(detail.getByTestId('skill-detail-doc')).toContainText('旧正文');
  await expect(detail.getByRole('tab').first()).toHaveText('SKILL.md');
  await expect(detail).not.toContainText('Cairn 技能');
  await expect(detail).not.toContainText('删除此技能');
  await page.getByTestId('skill-detail-delete').click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toContainText('删除技能？');
  await expect(confirm).toContainText('deploy');
  await page.keyboard.press('Escape');
  await expect(confirm).toBeHidden();
  await detail.getByRole('tab', { name: 'references/checklist.md' }).click();
  await expect(detail.getByTestId('skill-detail-doc')).toContainText('发布前核对清单');

  await page.getByTestId('skill-detail-edit').click();
  await expect(detail.locator('#skill-edit-name')).toHaveValue('deploy');
  await expect(detail.locator('#skill-edit-desc')).toHaveValue('旧描述');
  await expect(detail.locator('#skill-edit-body')).toHaveValue('旧正文\n');

  await detail.locator('#skill-edit-desc').fill('新描述');
  await detail.locator('#skill-edit-body').fill('新正文\n');
  await detail.getByRole('button', { name: '保存' }).click();

  await expect(detail.getByTestId('skill-detail-doc')).toContainText('新正文');
  const put = calls.find((c) => c.method === 'PUT');
  expect(put?.url).toContain('/api/teams/team-1/skills/deploy');
  const body = put?.body as { files: { content: string }[] };
  expect(body.files[0].content).toContain('description: 新描述');
  expect(body.files[0].content).toContain('新正文');

  await page.getByTestId('settings-breadcrumb-section').click();
  await expect(page.getByTestId('resource-row').first()).toContainText('新描述');
});

test('live edit prefetch reads 404: 3rd-level view shows error block, hides edit form, list invalidated and refetched', async ({ page }) => {
  await stubBoot(page);
  const lists: number[] = [];

  await stubSkillStore(page, [
    { id: 'ghost', teamId: 'team-1', name: 'ghost', description: '刚被删' },
  ]);
  await page.route('{http,https}://*/api/skills*', (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    lists.push(1);
    return route.fulfill({
      json: [{ id: 'ghost', teamId: 'team-1', name: 'ghost', description: '刚被删' }],
    });
  });
  await page.goto(SKILLS);
  await page.getByTestId('resource-row').first().click();

  const detail = page.getByTestId('skill-detail-view');
  await expect(detail.getByRole('alert')).toContainText('该技能已不存在');
  await expect(detail.locator('#skill-edit-name')).toHaveCount(0);
  await expect(page.getByTestId('skill-detail-edit')).toHaveCount(0);
  expect(lists.length).toBeGreaterThanOrEqual(2);
});

test('client-side preflight: illegal names are refused and quoted descriptions round-trip', async ({ page }) => {
  await stubBoot(page);
  const { calls } = await stubSkillStore(page);
  await page.goto(SKILLS);
  await page.getByTestId('resource-empty').getByRole('button', { name: '新建技能' }).click();
  const dialog = page.getByRole('dialog', { name: '新建技能' });

  await dialog.locator('#dlg-skill-name').fill('bad/name');
  await dialog.locator('#dlg-skill-desc').fill('正常描述');
  const submit = dialog.getByRole('button', { name: '新建技能' });
  await expect(submit).toBeDisabled();
  await expect(dialog.getByRole('alert')).toContainText('名称须以字母或数字开头');

  expect(calls).toHaveLength(0);
  await dialog.locator('#dlg-skill-name').fill('ok-name');
  await dialog.locator('#dlg-skill-desc').fill('"quoted: # literal"');
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(dialog).toBeHidden();
  expect(calls).toHaveLength(1);
  expect(calls[0].body).toMatchObject({
    name: 'ok-name',
    description: '"quoted: # literal"',
    files: [{ path: 'SKILL.md', content: '---\nname: ok-name\ndescription: \'"quoted: # literal"\'\n---\n' }],
  });
});
