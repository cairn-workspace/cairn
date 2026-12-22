import { expect, test } from '@playwright/test';

test('project instructions save, survive reload and clear back to empty', async ({ page }) => {
  let project = {
    id: 'rules-project',
    name: 'Rules',
    teamId: 'team-1',
    repoKind: 'local',
    localPath: '/fixture/repo',
    baseBranch: null as string | null,
    instructions: undefined as string | undefined,
  };
  const patches: unknown[] = [];
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.addInitScript(() => {
    class FakeEventSource {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSED = 2;
      readonly CONNECTING = 0;
      readonly OPEN = 1;
      readonly CLOSED = 2;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(readonly url: string) {
        queueMicrotask(() => this.onopen?.());
      }
      close() {
        this.readyState = 2;
      }
      addEventListener() {}
      removeEventListener() {}
    }
    Object.defineProperty(window, 'EventSource', { configurable: true, value: FakeEventSource });
  });
  await page.route('{http,https}://*/api/**', (route) =>
    route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } }),
  );
  await page.route('{http,https}://*/api/instance', (route) =>
    route.fulfill({
      json: { instance: { id: 'team-1', name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null }, singleUser: true },
    }),
  );
  await page.route('{http,https}://*/api/user/me', (route) =>
    route.fulfill({ json: { id: 'user-1', displayName: 'Owner', avatarUrl: null } }),
  );
  await page.route('{http,https}://*/api/projects?*', (route) => route.fulfill({ json: [project] }));
  await page.route('{http,https}://*/api/projects/rules-project', (route, request) => {
    if (request.method() !== 'PATCH') return route.fallback();
    const body = request.postDataJSON() as { instructions: string | null };
    patches.push(body);
    project = { ...project, instructions: body.instructions ?? undefined };
    return route.fulfill({ json: project });
  });
  await page.route('{http,https}://*/api/projects/rules-project/branches', (route) =>
    route.fulfill({ json: { defaultBranch: 'main', branches: [{ name: 'main', isDefault: true }] } }),
  );

  const openMemoryTab = () => page.getByRole('link', { name: '记忆', exact: true }).click();
  await page.goto('/app/project/rules-project/settings');
  await openMemoryTab();
  const input = page.getByTestId('project-instructions-input');
  const cancelBtn = page.getByTestId('project-instructions-cancel');
  const saveBtn = page.getByTestId('project-instructions-save');
  await expect(input).toHaveValue('');
  await expect(cancelBtn).toHaveCount(0);
  await expect(saveBtn).toHaveCount(0);
  await input.fill('  将被取消的草稿  ');
  await input.blur();
  await expect(cancelBtn).toBeVisible();
  await expect(saveBtn).toBeVisible();
  expect(patches).toHaveLength(0);
  await cancelBtn.click();
  await expect(input).toHaveValue('');
  await expect(saveBtn).toHaveCount(0);
  expect(patches).toHaveLength(0);
  await input.fill('  仓库内容用英文；不要 force push。  ');
  await input.blur();
  expect(patches).toHaveLength(0);
  await saveBtn.click();
  await expect.poll(() => patches).toEqual([{ instructions: '仓库内容用英文；不要 force push。' }]);
  await expect(saveBtn).toHaveCount(0);
  await input.focus();
  await input.blur();
  expect(patches).toHaveLength(1);
  await page.reload();
  await openMemoryTab();
  await expect(input).toHaveValue('仓库内容用英文；不要 force push。');
  await input.fill('   ');
  await input.blur();
  expect(patches).toHaveLength(1);
  await saveBtn.click();
  await expect.poll(() => patches.at(-1)).toEqual({ instructions: null });
  await page.reload();
  await openMemoryTab();
  await expect(input).toHaveValue('');
  expect(pageErrors).toEqual([]);
});
