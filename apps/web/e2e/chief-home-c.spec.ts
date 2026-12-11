import { expect, type Page, test } from '@playwright/test';

const PROJECT_ID = 'ZAQczKCu0MOAzC1ZqcFlX';
const home = (scenario: string, query = '') => `/app?scenario=${scenario}${query}`;
const composer = (page: Page) => page.getByTestId('home-c').getByTestId('chief-composer-input');

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cairn.locale', 'en'));
});

test('the home is one Coordinator conversation: no greeting once it has messages, the conversation with task references, and the composer, with no in-progress pill', async ({
  page,
}) => {
  await page.goto(home('home-c'));
  await expect(page.getByTestId('chief-stream')).toBeVisible();
  await expect(page.getByTestId('home-c').locator('.voice-greeting')).toHaveCount(0);
  await expect(page).toHaveTitle('(3) Cairn');
  await expect(page.getByTestId('needs-you')).toHaveCount(0);
  const words = page
    .getByTestId('chief-stream')
    .locator('a[data-slot="task-mention"], [data-testid="chief-task-ref"]');
  await expect(words.filter({ hasText: 'Orb canary round 7' })).not.toHaveCount(0);
  await expect(words.filter({ hasText: 'Fold finished turns into purpose and duration' })).not.toHaveCount(0);
  await expect(page.getByTestId('chief-stream').locator('[data-slot="task-card"]')).toHaveCount(0);
  await expect(page.getByTestId('chief-question-entry')).toHaveCount(0);
  await expect(page.getByTestId('chief-stream').getByTestId('chief-question').first()).toBeVisible();
  await expect(page.getByTestId('chief-composer-block').getByTestId('chief-question')).toHaveCount(0);
  await expect(page.getByTestId('chief-stream')).toContainText('Run the orb canary until it passes');
  await expect(page.getByTestId('in-progress-pill')).toHaveCount(0);
  await expect(page.getByTestId('home-c').getByRole('heading', { level: 1 })).toHaveText('Coordinator');
  await expect(composer(page)).toBeVisible();
});

test('the removed surfaces are gone: thread switcher, task panel, digest and per-thread sidebar lists', async ({
  page,
}) => {
  await page.goto(home('home-c'));
  await expect(page.getByTestId('home-c')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Topic' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'New topic' })).toHaveCount(0);
  await expect(page.locator('aside.side-panel')).toHaveCount(0);
  await expect(page.getByTestId('task-panel-toggle')).toHaveCount(0);
  await expect(page.getByTestId('home-sections')).toHaveCount(0);
  await expect(page.getByTestId('chief-brief')).toHaveCount(0);
  await expect(page.locator('[data-slot="sidebar-thread-row"]')).toHaveCount(0);
  await expect(page.getByTestId('group-archived')).toHaveCount(0);
  await expect(page.locator('.chief-fab')).toHaveCount(0);
});

test('the sidebar lists project names only, and the project chat filters the task references and the conversation', async ({
  page,
}) => {
  await page.goto(home('home-c'));
  const rows = page.locator('[data-slot="sidebar-project-row"]');
  await expect(rows).toHaveCount(2);
  await rows.filter({ hasText: 'cairn' }).click();
  await expect(page).toHaveURL(new RegExp(`project=${PROJECT_ID}&chat=1`));
  const words = page.getByTestId('chief-stream').locator('a[data-slot="task-mention"], [data-testid="chief-task-ref"]');
  await expect(words.filter({ hasText: 'Fold finished turns into purpose and duration' })).not.toHaveCount(0);
  await expect(words.filter({ hasText: 'Orb canary round 7' })).toHaveCount(0);
  await expect(page.getByTestId('chief-stream')).not.toContainText('Run the orb canary until it passes');
  await expect(page.getByTestId('chief-stream')).toContainText('Fold finished turns before review');
  await expect(composer(page)).toHaveAttribute('aria-placeholder', /in cairn|Or reply directly/);
  await expect(page.getByTestId('home-c').getByRole('heading', { level: 1 })).toHaveText('cairn');
  await page.getByTestId('drawer-toggle').click();
  const needsYou = page.locator('[data-testid="tasks-section"][data-section="needs_input"]');
  await expect(needsYou.locator('[data-slot="task-row-frame"]')).toHaveCount(2);
});

test('a project link lands on that project conversation', async ({ page }) => {
  await page.goto(`/app/project/${PROJECT_ID}?scenario=home-c`);
  await expect(page).toHaveURL(new RegExp(`/app\\?scenario=home-c&project=${PROJECT_ID}&chat=1$`));
  await expect(page.getByTestId('home-c').getByRole('heading', { level: 1 })).toHaveText('cairn');
  await expect(composer(page)).toBeVisible();
});

test('a project scheduled-tab link keeps the project and opens its schedules under Advanced', async ({
  page,
}) => {
  await page.goto(`/app/project/${PROJECT_ID}?scenario=home-c&tab=scheduled`);
  // Schedules live on the drawer's Advanced tab (S7); the old tab link opens that page once and leaves the URL.
  const panel = page.getByRole('complementary', { name: 'Schedules', exact: true });
  await expect(page.getByTestId('drawer-tab-advanced')).toHaveAttribute('aria-selected', 'true');
  await expect(page).not.toHaveURL(/[?&]tab=/);
  const url = new URL(page.url());
  expect(url.pathname).toBe('/app');
  expect(Object.fromEntries(url.searchParams)).toEqual({
    scenario: 'home-c',
    project: PROJECT_ID,
    chat: '1',
    pane: 'memory',
  });
  const rows = panel.locator('[data-slot="schedule-row"]');
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: 'Sidebar status groups' })).toHaveCount(1);
});

test('an unknown project tab falls back to the conversation and is removed from the URL', async ({
  page,
}) => {
  await page.goto(`/app/project/${PROJECT_ID}?scenario=home-c&tab=unknown`);
  await expect(page).toHaveURL(new RegExp(`/app\\?scenario=home-c&project=${PROJECT_ID}&chat=1$`));
  await expect(page).not.toHaveURL(/[?&]tab=/);
  await expect(page.getByTestId('home-c').getByRole('heading', { level: 1 })).toHaveText('cairn');
  await expect(composer(page)).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'Tasks', exact: true })).toHaveCount(0);
});

test('an old project tasks link lands on that project conversation with the Tasks panel open', async ({
  page,
}) => {
  await page.goto(`/app/project/${PROJECT_ID}/tasks?scenario=home-c`);
  await expect(page).toHaveURL(
    new RegExp(`/app\\?scenario=home-c&project=${PROJECT_ID}&chat=1&pane=tasks$`),
  );
  await expect(page.getByTestId('home-c').getByRole('heading', { level: 1 })).toHaveText('cairn');
  await expect(
    page.locator('.side-panel [data-slot="task-row-frame"]').first(),
  ).toBeVisible();
});

test('a first run greets in a bubble and offers starter replies, with nothing pinned', async ({
  page,
}) => {
  await page.goto(home('home-c-empty'));
  await expect(page.getByTestId('chief-stream')).toContainText('What would you like me to do?');
  await expect(page.getByTestId('home-spiral')).toHaveCount(0);
  await expect(page.getByTestId('home-c').getByRole('heading', { level: 2 })).toHaveCount(0);
  await expect(page.getByTestId('needs-you')).toHaveCount(0);
  await expect(page.getByTestId('chief-quick-reply')).toHaveText([
    'Make a plan',
    'Add a repo',
    'Pick up recent work',
  ]);
});

test('at phone width the home stays one column', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(home('home-c'));
  const box = await page.getByTestId('home-c').boundingBox();
  expect(box?.width ?? 0).toBeLessThanOrEqual(390);
  await expect(composer(page)).toBeVisible();
});

test('a failed conversation load shows Retry instead of the greeting, with no composer, and Retry recovers', async ({
  page,
}) => {
  const TEAM_ID = 'team-1';
  const USER = { id: 'user-1', displayName: 'ian', avatarUrl: null };
  const THREAD = {
    id: 'chief-global',
    chiefId: 'chief-user-1-team-1',
    userId: USER.id,
    teamId: TEAM_ID,
    title: 'Coordinator',
    createdAt: 1,
    updatedAt: 1,
    lastTurnAt: null,
    session: { runtime: 'pi', id: 's1', openedAt: 1 },
    pendingSessionResumeAt: null,
    toolDefHashes: {},
    toolResultHashes: {},
    activeRun: null,
  };
  let messagesFail = true;
  await page.route('**/api/**', (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } });
  });
  await page.route('**/api/instance', (route) =>
    route.fulfill({ json: { instance: { id: TEAM_ID, name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null }, singleUser: true } }),
  );
  await page.route('**/api/user/me', (route) => route.fulfill({ json: USER }));
  await page.route(`**/api/teams/${TEAM_ID}/notifications`, (route) =>
    route.fulfill({ json: { unreadThreadIds: [] } }),
  );
  await page.route('**/api/todos?*', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/projects?*', (route) => route.fulfill({ json: [] }));
  await page.route(`**/api/teams/${TEAM_ID}/chief`, (route) =>
    route.fulfill({
      json: {
        chief: {
          id: THREAD.chiefId,
          userId: USER.id,
          teamId: TEAM_ID,
          agent: { agentId: 'agent-1' },
          lastTurnAt: null,
          createdAt: 0,
          tz: null,
        },
        agentActor: null,
        context: null,
        watches: [],
        wakes: [],
      },
    }),
  );
  await page.route(`**/api/teams/${TEAM_ID}/chief/threads`, (route) => route.fulfill({ json: [THREAD] }));
  await page.route(`**/api/conversations/${THREAD.id}/messages*`, (route) =>
    messagesFail
      ? route.fulfill({ status: 500, json: { error: 'messages read failed' } })
      : route.fulfill({
          json: { messages: [{ id: 'm1', role: 'user', content: 'Make a plan', createdAt: 1 }] },
        }),
  );

  await page.goto('/app');
  const error = page.getByTestId('home-c-error');
  await expect(error).toBeVisible();
  await expect(page.getByTestId('chief-quick-reply')).toHaveCount(0);
  await expect(page.getByTestId('chief-composer-input')).toHaveCount(0);
  await page.getByTestId('drawer-toggle').click();
  await expect(page.getByRole('complementary', { name: 'Tasks' })).toBeVisible();
  messagesFail = false;
  await error.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByTestId('chief-stream').getByText('Make a plan')).toBeVisible();
  await expect(composer(page)).toBeVisible();
});

test('a project chat has no links row above the conversation', async ({ page }) => {
  await page.goto(home('home-c', `&project=${PROJECT_ID}&chat=1`));
  await expect(page.getByTestId('home-c')).toBeVisible();
  await expect(page.getByTestId('home-c-project-links')).toHaveCount(0);
  await expect(page.getByTestId('home-c-lead')).toHaveCount(0);
});

test('the home lands at the newest message', async ({
  page,
}) => {
  await page.goto(home('home-c'));
  const rows = page.getByTestId('chief-stream').locator('[data-slot="message-scroller-item"]');
  await expect(rows.last()).toBeInViewport();
});

test('the tab title carries the Tasks count on every page and the sidebar carries no count', async ({
  page,
}) => {
  await page.goto(home('home-c'));
  await expect(page).toHaveTitle('(3) Cairn');
  await expect(page.getByRole('complementary').getByTestId('attention-badge')).toHaveCount(0);
  await page.goto('/app/usage?scenario=home-c');
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page).toHaveTitle('(3) Cairn');
});

test('nothing sits above the first loaded message, also when the conversation has earlier messages', async ({
  page,
}) => {
  await page.goto(home('home-c'));
  await expect(page.getByTestId('chief-stream')).toContainText('Run the orb canary until it passes');
  await expect(page.getByTestId('home-c-lead')).toHaveCount(0);
  await expect(page.getByTestId('home-c')).not.toContainText('Scroll up for earlier messages');
});

test('unbound Coordinator omits the top-of-stream chief-gate notice', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(home('01'));
  await expect(page.getByTestId('home-c').getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByTestId('chief-gate')).toHaveCount(0);
});

