import { expect, type Page, test } from '@playwright/test';

const SKILLS = '/app/resources/skills';
const COMMIT = '1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b';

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

async function stubImportedSkills(page: Page) {
  const pdf = {
    id: 'pdf',
    teamId: 'team-1',
    name: 'pdf',
    description: '读取与生成 PDF',
    source: {
      kind: 'github',
      repo: 'anthropics/skills',
      commit: COMMIT,
      url: `https://github.com/anthropics/skills/tree/${COMMIT}/skills/pdf`,
      updateAvailable: true,
      modified: true,
      localChangesUnknown: false,
    },
  };
  const notes = {
    id: 'meeting-notes',
    teamId: 'team-1',
    name: 'meeting-notes',
    description: '整理会议纪要',
    source: { kind: 'localPath', updateAvailable: false, modified: false, localChangesUnknown: false },
  };
  const legacy = {
    id: 'legacy-notes',
    teamId: 'team-1',
    name: 'legacy-notes',
    description: '早期导入的技能',
    source: { kind: 'localPath', updateAvailable: true, modified: false, localChangesUnknown: true },
  };
  const store = [pdf, notes, legacy];
  const refreshBodies: unknown[] = [];
  let checks = 0;
  await page.route('{http,https}://*/api/skills*', (route, request) =>
    request.method() === 'GET' ? route.fulfill({ json: store }) : route.fallback(),
  );
  await page.route('{http,https}://*/api/teams/*/skills/check-updates', (route) => {
    checks += 1;
    return route.fulfill({ json: store });
  });
  await page.route('{http,https}://*/api/teams/*/skills/*/file*', (route) =>
    route.fulfill({
      json: { fileName: 'SKILL.md', content: '---\nname: pdf\ndescription: 读取与生成 PDF\n---\n\n步骤\n' },
    }),
  );
  await page.route('{http,https}://*/api/teams/*/skills/*/refresh', (route, request) => {
    refreshBodies.push(request.postDataJSON());
    const sid = decodeURIComponent(request.url().split('/skills/')[1]?.split('/')[0] ?? '');
    const rec = store.find((s) => s.id === sid) ?? pdf;
    rec.source = { ...rec.source, updateAvailable: false, modified: false, localChangesUnknown: false };
    return route.fulfill({ json: rec });
  });
  await page.route('{http,https}://*/api/teams/*/skills/*', (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    const sid = decodeURIComponent(request.url().split('/skills/')[1]?.split('?')[0] ?? '');
    const rec = store.find((s) => s.id === sid);
    return rec === undefined
      ? route.fulfill({ status: 404, json: { error: `skill ${sid} not found` } })
      : route.fulfill({ json: { ...rec, fileNames: ['SKILL.md'] } });
  });
  return { refreshBodies, checks: () => checks };
}

test('imported skills show their source and state, and updating a modified skill asks before overwriting', async ({
  page,
}) => {
  await stubBoot(page);
  const stub = await stubImportedSkills(page);
  await page.goto(SKILLS);

  const pdfRow = page.getByTestId('resource-row').filter({ hasText: 'pdf' });
  await expect(pdfRow).toContainText('有更新 · 已修改');
  await expect(page.getByTestId('resource-row').filter({ hasText: 'meeting-notes' })).not.toContainText('有更新');
  await expect.poll(stub.checks).toBe(1);

  await pdfRow.click();
  const detail = page.getByTestId('skill-detail-view');
  const source = detail.getByTestId('skill-detail-source');
  await expect(source).toContainText('anthropics/skills');
  await expect(source).not.toContainText('@');
  await expect(detail).not.toContainText('有更新');
  await expect(detail).not.toContainText('已修改');
  await expect(source).toHaveAttribute(
    'href',
    `https://github.com/anthropics/skills/tree/${COMMIT}/skills/pdf`,
  );

  await detail.getByTestId('skill-detail-update').click();
  const confirm = page.getByRole('alertdialog', { name: '覆盖本地修改' });
  await expect(confirm).toBeVisible();
  expect(stub.refreshBodies).toHaveLength(0);
  await confirm.getByRole('button', { name: '覆盖并更新' }).click();
  await expect.poll(() => stub.refreshBodies).toEqual([{ replaceModified: true }]);
  await expect(detail.getByTestId('skill-detail-update')).toHaveCount(0);

  await page.goto(`${SKILLS}?skill=meeting-notes`);
  await expect(page.getByTestId('skill-detail-view')).toContainText('本地导入');
  await expect(page.getByTestId('skill-detail-update')).toHaveCount(0);

  await page.goto(`${SKILLS}?skill=legacy-notes`);
  await page.getByTestId('skill-detail-update').click();
  const unknown = page.getByRole('alertdialog', { name: '覆盖本地修改' });
  await expect(unknown).toContainText('无法确认「legacy-notes」导入后是否改过');
  expect(stub.refreshBodies).toHaveLength(1);
  await unknown.getByRole('button', { name: '覆盖并更新' }).click();
  await expect.poll(() => stub.refreshBodies).toHaveLength(2);
  expect(stub.refreshBodies[1]).toEqual({ replaceModified: true });
});
