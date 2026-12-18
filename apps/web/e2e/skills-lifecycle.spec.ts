import { expect, type Page, test } from '@playwright/test';

const SKILLS = '/app/resources/skills';
const DAY = 24 * 60 * 60_000;

interface Lifecycle {
  useCount: number;
  lastUsedAt: number | null;
  locked: boolean;
  managed: boolean;
  staleSince: number | null;
  archivesAt: number | null;
}

async function stub(page: Page, opts: { lockStatus?: number; restoreStatus?: number } = {}) {
  const now = Date.now();
  const lastActive = now - 40 * DAY;
  const skills = [
    {
      id: 'deploy-notes',
      teamId: 'team-1',
      name: 'deploy-notes',
      description: '旧部署脚本的步骤',
      lifecycle: {
        useCount: 2,
        lastUsedAt: lastActive,
        locked: false,
        managed: true,
        staleSince: lastActive + 30 * DAY,
        archivesAt: lastActive + 90 * DAY,
      } satisfies Lifecycle,
    },
    {
      id: 'release-checklist',
      teamId: 'team-1',
      name: 'release-checklist',
      description: '发版前的检查清单',
      lifecycle: {
        useCount: 9,
        lastUsedAt: now - DAY,
        locked: true,
        managed: false,
        staleSince: null,
        archivesAt: null,
      } satisfies Lifecycle,
    },
  ];
  const archived = [
    {
      id: 'old-ci-fix',
      name: 'old-ci-fix',
      description: '旧 CI 的修复步骤',
      archivedAt: now - 3 * DAY,
    },
  ];
  const locks: { id: string; locked: boolean }[] = [];
  const restores: string[] = [];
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
  await page.route('{http,https}://*/api/skills*', (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    return route.fulfill({ json: skills });
  });
  await page.route('{http,https}://*/api/teams/*/skills/*/file*', (route) =>
    route.fulfill({
      json: { fileName: 'SKILL.md', content: '---\nname: s\ndescription: d\n---\n\n步骤\n' },
    }),
  );
  await page.route('{http,https}://*/api/teams/*/skills/*', (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    const id = decodeURIComponent(request.url().split('/skills/')[1]?.split('?')[0] ?? '');
    const found = skills.find((skill) => skill.id === id);
    return found === undefined
      ? route.fulfill({ status: 404, json: { error: `skill ${id} not found` } })
      : route.fulfill({ json: { ...found, fileNames: ['SKILL.md'] } });
  });
  await page.route('{http,https}://*/api/teams/*/archived-skills', (route) => route.fulfill({ json: archived }));
  await page.route('{http,https}://*/api/teams/*/skills/*/lock', async (route, request) => {
    const id = decodeURIComponent(request.url().split('/skills/')[1]?.split('/lock')[0] ?? '');
    const body = request.postDataJSON() as { locked: boolean };
    locks.push({ id, locked: body.locked });
    if (opts.lockStatus !== undefined) {
      return route.fulfill({ status: opts.lockStatus, json: { error: 'disk full' } });
    }
    const row = skills.find((skill) => skill.id === id);
    if (row) row.lifecycle.locked = body.locked;
    return route.fulfill({ json: { id, locked: body.locked } });
  });
  await page.route('{http,https}://*/api/teams/*/archived-skills/*/restore', (route, request) => {
    const id = decodeURIComponent(
      request.url().split('/archived-skills/')[1]?.split('/restore')[0] ?? '',
    );
    restores.push(id);
    if (opts.restoreStatus !== undefined) {
      return route.fulfill({
        status: opts.restoreStatus,
        json: { error: `a skill named ${id} already exists` },
      });
    }
    archived.splice(0, archived.length);
    skills.push({
      id,
      teamId: 'team-1',
      name: id,
      description: '旧 CI 的修复步骤',
      lifecycle: {
        useCount: 0,
        lastUsedAt: null,
        locked: false,
        managed: true,
        staleSince: null,
        archivesAt: now + 90 * DAY,
      },
    });
    return route.fulfill({ json: { id } });
  });
  return { locks, restores };
}

function row(page: Page, name: string) {
  return page.getByTestId('resource-row').filter({ hasText: name });
}

test('a stale learned skill says how long it has been unused and when it archives; a locked one says Locked', async ({
  page,
}) => {
  await stub(page);
  await page.goto(SKILLS);
  await expect(row(page, 'deploy-notes')).toContainText('40 天未用');
  await expect(row(page, 'deploy-notes')).toContainText('归档');
  await expect(row(page, 'release-checklist')).toContainText('已锁定');
});

test('on a phone the unused line wraps beside the skill name instead of squeezing it out', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('cairn.locale', 'en'));
  await page.setViewportSize({ width: 390, height: 844 });
  await stub(page);
  await page.goto(SKILLS);
  const stale = row(page, 'deploy-notes');
  await expect(stale).toContainText('Unused 40 days');
  const title = stale.getByText('deploy-notes', { exact: true });
  const fit = await title.evaluate((el) => ({ shown: el.clientWidth, needed: el.scrollWidth }));
  expect(fit.shown).toBeGreaterThanOrEqual(fit.needed);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);
});

test('locking from the row menu shows Locked at once and sends one PUT', async ({ page }) => {
  const s = await stub(page);
  await page.goto(SKILLS);
  await row(page, 'deploy-notes').getByTestId('skill-row-menu').click();
  await page.getByTestId('skill-row-menu-lock').click();
  await expect(row(page, 'deploy-notes')).toContainText('已锁定');
  expect(s.locks).toEqual([{ id: 'deploy-notes', locked: true }]);
});

test('a failed lock puts the row back and says so', async ({ page }) => {
  const s = await stub(page, { lockStatus: 500 });
  await page.goto(SKILLS);
  await row(page, 'deploy-notes').getByTestId('skill-row-menu').click();
  await page.getByTestId('skill-row-menu-lock').click();
  await expect(page.getByText('未能更改锁定，请重试。')).toBeVisible();
  await expect(row(page, 'deploy-notes')).toContainText('40 天未用');
  expect(s.locks).toHaveLength(1);
});

test('archived skills sit in a collapsed section; Restore moves one back to the list', async ({
  page,
}) => {
  const s = await stub(page);
  await page.goto(SKILLS);
  const toggle = page.getByTestId('archived-skills-toggle');
  await expect(toggle).toHaveText('已归档');
  await expect(page.getByTestId('archived-skill-row')).toBeHidden();
  await toggle.click();
  await expect(toggle).toHaveText('已归档（1）');
  await expect(page.getByTestId('archived-skill-row')).toContainText('old-ci-fix');
  await page.getByTestId('archived-skill-restore').click();
  await expect(page.getByTestId('archived-skills-section')).toBeHidden();
  await expect(row(page, 'old-ci-fix')).toBeVisible();
  expect(s.restores).toEqual(['old-ci-fix']);
});

test('restoring over an active skill with the same name keeps the archived row and explains', async ({
  page,
}) => {
  await stub(page, { restoreStatus: 409 });
  await page.goto(SKILLS);
  await page.getByTestId('archived-skills-toggle').click();
  await page.getByTestId('archived-skill-restore').click();
  await expect(page.getByText('已有同名技能，先改名或删除它再恢复。')).toBeVisible();
  await expect(page.getByTestId('archived-skill-row')).toContainText('old-ci-fix');
});
