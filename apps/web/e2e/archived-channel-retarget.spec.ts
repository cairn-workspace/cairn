import { expect, type Page, type Route, test } from '@playwright/test';
import { mockLive, PROJECT, THREAD } from './chief-home-mock';
import { expectDraft } from './plain-field';

const CHANNEL = { ...THREAD, id: 'chief-channel', projectId: PROJECT.id, title: PROJECT.name };
const GONE_CHANNEL = { ...THREAD, id: 'chief-gone', projectId: 'proj-gone', title: 'gone' };

type Row = typeof THREAD & { projectId?: string | null; archived?: boolean };
type State = {
  archived: boolean;
  threads: Row[];
  messages: { id: string; role: string; content: string; createdAt: number }[];
  channels: Record<string, { id: string; role: string; content: string; createdAt: number }[]>;
  projects: unknown[];
};

const mainPosts = (page: Page) => {
  const posts: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'POST') return;
    const path = new URL(request.url()).pathname;
    if (
      path === '/api/teams/t1/chief/threads' ||
      path === `/api/conversations/${THREAD.id}/messages`
    )
      posts.push(path);
  });
  return posts;
};

async function typeIfComposer(page: Page, text: string): Promise<boolean> {
  const input = page.getByTestId('chief-composer-input');
  if ((await input.count()) === 0) return false;
  await input.fill(text);
  await input.press('Enter');
  await page.waitForTimeout(300);
  return true;
}

async function barAppeared(page: Page, timeout = 4000): Promise<boolean> {
  return page
    .getByTestId('archived-project-bar')
    .waitFor({ state: 'visible', timeout })
    .then(
      () => true,
      () => false,
    );
}

const draftSnapshot = (content = '') => ({ content, updatedAt: null });

function extraFor(state: State, channel: Row = CHANNEL) {
  return (path: string, route: Route) => {
    const method = route.request().method();
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (/^\/api\/teams\/t1\/drafts\//.test(path)) {
      if (method === 'PUT') {
        const content = (route.request().postDataJSON() as { content?: string }).content ?? '';
        return json(draftSnapshot(content));
      }
      return json(draftSnapshot());
    }
    const single = /^\/api\/teams\/t1\/chief\/threads\/([^/]+)$/.exec(path);
    if (single !== null && method === 'GET') {
      if (single[1] === channel.id) return json({ ...channel, archived: state.archived });
      return json({ error: 'not found' }, 404);
    }
    if (path === `/api/conversations/${channel.id}/messages` && method === 'GET')
      return json({
        messages: channel.projectId == null ? [] : (state.channels[channel.projectId] ?? []),
      });
    if (path === `/api/projects/${PROJECT.id}/unarchive` && method === 'POST') {
      state.archived = false;
      state.projects = [{ ...PROJECT, archivedAt: null }];
      state.threads = [THREAD, CHANNEL];
      return json({ ...PROJECT, archivedAt: null });
    }
    return undefined;
  };
}

function archivedState(): State {
  return {
    archived: false,
    threads: [THREAD, CHANNEL],
    messages: [],
    channels: { [PROJECT.id]: [{ id: 'm1', role: 'user', content: 'earlier', createdAt: 1 }] },
    projects: [{ ...PROJECT, archivedAt: null }],
  };
}

function archiveFromAnotherClient(
  page: Page,
  state: State,
  options: { dropThread: boolean; event: 'project' | 'chief' | 'both' },
) {
  state.archived = true;
  state.projects = [{ ...PROJECT, archivedAt: 123 }];
  if (options.dropThread) state.threads = [THREAD];
  return page.evaluate((event) => {
    for (const stream of window.__es) {
      if (!stream.url.includes('/api/teams/t1/stream')) continue;
      if (event !== 'chief')
        stream.emit({ type: 'project.updated', teamId: 't1', projectId: 'proj-1' });
      if (event !== 'project') stream.emit({ type: 'chief.updated' });
    }
  }, options.event);
}

test('a channel archived by another client keeps its channel and never sends to the Coordinator', async ({
  page,
}) => {
  const state = archivedState();
  const sent = await mockLive(page, state, extraFor(state));
  const toChief = mainPosts(page);
  await page.goto('/app?chief=chief-channel');
  const input = page.getByTestId('chief-composer-input');
  await expect(input).toBeVisible();
  await expect(page.getByText('earlier')).toBeVisible();
  await input.fill('half a sentence');

  await archiveFromAnotherClient(page, state, { dropThread: true, event: 'both' });

  const appeared = await barAppeared(page);
  const submitted = await typeIfComposer(page, 'this should not be sent to the Coordinator');
  expect({ appeared, submitted, toChief, sent }).toEqual({
    appeared: true,
    submitted: false,
    toChief: [],
    sent: [],
  });
  await expect(page.getByTestId('chief-composer-input')).toHaveCount(0);
  await expect(page.getByTestId('archived-project-bar')).toContainText(
    '这个项目已归档。取消归档后才能发消息。',
  );

  await page.getByTestId('archived-project-bar-unarchive').click();
  await expect(page.getByTestId('archived-project-bar')).toHaveCount(0);
  await expectDraft(page.getByTestId('chief-composer-input')).toBe('half a sentence');
});

test('a cold deep link to an archived channel shows that channel read-only, not the Coordinator', async ({
  page,
}) => {
  const state = archivedState();
  state.archived = true;
  state.threads = [THREAD];
  state.projects = [{ ...PROJECT, archivedAt: 123 }];
  const sent = await mockLive(page, state, extraFor(state));
  const toChief = mainPosts(page);
  await page.goto('/app?chief=chief-channel');
  await expect
    .poll(async () =>
      (await page.getByTestId('archived-project-bar').count()) +
      (await page.getByTestId('chief-composer-input').count()),
    )
    .toBeGreaterThan(0);
  const submitted = await typeIfComposer(page, 'this should not be sent to the Coordinator');
  expect({ submitted, toChief, sent }).toEqual({ submitted: false, toChief: [], sent: [] });
  await expect(page.getByTestId('archived-project-bar')).toBeVisible();
  await expect(page.getByText('earlier')).toBeVisible();
  await expect(page.getByTestId('chief-composer-input')).toHaveCount(0);
});

test('project.updated alone turns the open project read-only without a reload', async ({ page }) => {
  const state = archivedState();
  await mockLive(page, state, extraFor(state));
  const toChief = mainPosts(page);
  await page.goto('/app?project=proj-1&chat=1');
  const input = page.getByTestId('chief-composer-input');
  await expect(input).toBeVisible();
  await input.fill('keep this draft');

  await archiveFromAnotherClient(page, state, { dropThread: false, event: 'project' });

  const appeared = await barAppeared(page);
  await typeIfComposer(page, 'this should not be sent to the Coordinator');
  expect({ appeared, toChief }).toEqual({ appeared: true, toChief: [] });
  await expect(page.getByTestId('archived-project-bar')).toBeVisible();
  await expect(page.getByTestId('chief-composer-input')).toHaveCount(0);

  await page.getByTestId('archived-project-bar-unarchive').click();
  await expect(page.getByTestId('archived-project-bar')).toHaveCount(0);
  await expectDraft(page.getByTestId('chief-composer-input')).toBe('keep this draft');
});

test('a stale page turns read-only after the server refuses an archived project send', async ({
  page,
}) => {
  const state = archivedState();
  await mockLive(page, state, extraFor(state));
  const toChief = mainPosts(page);
  await page.goto('/app?project=proj-1&chat=1');
  const input = page.getByTestId('chief-composer-input');
  await expect(input).toBeVisible();

  state.archived = true;
  state.projects = [{ ...PROJECT, archivedAt: 123 }];
  await input.fill('a message the server must refuse');
  await input.press('Enter');

  const appeared = await barAppeared(page);
  expect({ appeared, toChief }).toEqual({ appeared: true, toChief: [] });
  await expect(page.getByTestId('archived-project-bar')).toBeVisible();
  await expect(page.getByTestId('chief-composer-input')).toHaveCount(0);
});

test('a failed deep-link resolution shows the load error and never the Coordinator', async ({
  page,
}) => {
  const state = archivedState();
  state.threads = [THREAD];
  const extra = extraFor(state);
  await mockLive(page, state, (path, route) => {
    const single = /^\/api\/teams\/t1\/chief\/threads\/([^/]+)$/.exec(path);
    if (single !== null && route.request().method() === 'GET')
      return route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'boom' }),
      });
    return extra(path, route);
  });
  const toChief = mainPosts(page);
  await page.goto('/app?chief=chief-channel');
  await expect(page.getByTestId('home-c-error')).toBeVisible();
  await expect(page.getByTestId('chief-composer-input')).toHaveCount(0);
  expect(toChief).toEqual([]);
});

test('a deep link to a missing thread says so and never becomes the Coordinator', async ({ page }) => {
  const state: State = {
    archived: false,
    threads: [THREAD],
    messages: [],
    channels: {},
    projects: [{ ...PROJECT, archivedAt: null }],
  };
  await mockLive(page, state, extraFor(state));
  const toChief = mainPosts(page);
  await page.goto(`/app?chief=${GONE_CHANNEL.id}`);
  await expect(page.getByTestId('chief-conversation-missing')).toBeVisible();
  await expect(page.getByTestId('chief-composer-input')).toHaveCount(0);
  expect(toChief).toEqual([]);
  await page.getByRole('button', { name: '回到 Coordinator' }).click();
  await expect(page.getByTestId('chief-composer-input')).toBeVisible();
});

test('a project conversation that failed to open offers a retry, and coming back to it tries again', async ({
  page,
}) => {
  const other = { ...PROJECT, id: 'proj-2', name: 'notes', archivedAt: null };
  const state = { threads: [THREAD], messages: [], projects: [{ ...PROJECT, archivedAt: null }, other] };
  let failures = 2;
  await mockLive(page, state, (path, route, json) => {
    if (path === `/api/teams/t1/chief/channels/${PROJECT.id}` && route.request().method() === 'POST' && failures > 0) {
      failures -= 1;
      return json({ error: 'Simulated 500 Internal Server Error' }, 500);
    }
    return undefined;
  });
  await page.goto(`/app?project=${PROJECT.id}&chat=1`);
  await expect(page.getByTestId('home-c-error')).toBeVisible();
  await expect(page.getByTestId('chief-conversation-missing')).toHaveCount(0);

  const row = (name: string) => page.locator('[data-slot="sidebar-project-row"]').filter({ hasText: name });
  await row(other.name).click();
  await expect(page.getByTestId('home-c').getByTestId('chief-composer-input')).toBeVisible();
  await row(PROJECT.name).click();
  await expect(page.getByTestId('home-c-error')).toBeVisible();
  expect(failures).toBe(0);

  await page.getByTestId('home-c-error').getByRole('button', { name: '重试' }).click();
  await expect(page.getByTestId('home-c').getByTestId('chief-composer-input')).toBeVisible();
  await expect(page.getByTestId('home-c-error')).toHaveCount(0);
});
