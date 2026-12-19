import { expect, type Page, type Route, test } from '@playwright/test';
import { stubCoordinatorChief } from './helpers.js';
import { evidenceShot } from './evidence';
import { expectDraft, setCaret as setFieldCaret } from './plain-field';

const TEAM_ID = 'team-1';
const USER = { id: 'user-1', displayName: '我', avatarUrl: null };
const TEAM = { id: TEAM_ID, name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null };

const SKILLS = [
  { id: 'skill-1', name: 'verify-cairn', description: 'Live stack' },
  { id: 'skill-2', name: 'frontend-design', description: 'UI craft' },
  { id: 'skill-3', name: 'deploy-check', description: 'Ship gate' },
];

const T_BUILDER = '[builder](agent:agent-1)';

const WIRE_CARD = {
  id: 'todo-1',
  teamId: TEAM_ID,
  projectId: 'proj-1',
  title: '提及数据源探针',
  spec: '',
  phase: 'building',
  phaseAt: 0,
  seqNum: 9,
  orderIndex: 0,
  assignment: null,
  agent: null,
  latestBuildId: 'build-1',
  oarSessionId: 'build-1',
  lastRunAt: 0,
  hasChanges: false,
  hasPlan: true,
  buildHistory: [],
  sourceTodo: null,
  v: 1,
};

const PROJECT = {
  id: 'proj-1',
  name: 'cairn',
  teamId: TEAM_ID,
  repoKind: 'hosted',
  repoName: 'cairn',
  githubRepo: null,
  localPath: null,
};

/** Boot face: teams / user me carry the teamId, every other GET 500s.
 *  page.route matches in reverse registration order — catch-all first. */
async function stubBoot(page: Page) {
  await page.route('{http,https}://*/api/**', (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } });
  });
  await page.route('{http,https}://*/api/instance', (route) => route.fulfill({ json: { instance: TEAM, singleUser: true } }));
  await page.route('{http,https}://*/api/user/me', (route) => route.fulfill({ json: USER }));
  await page.route(`{http,https}://*/api/teams/${TEAM_ID}/notifications`, (route) =>
    route.fulfill({ json: { unreadThreadIds: [] } }),
  );
}

async function stubMentionSources(page: Page, projects: object[] = [PROJECT]) {
  await page.route('{http,https}://*/api/todos?*', (route) => route.fulfill({ json: [WIRE_CARD] }));
  await page.route('{http,https}://*/api/projects?*', (route) => route.fulfill({ json: projects }));
  await page.route('{http,https}://*/api/skills?*', (route) => route.fulfill({ json: SKILLS }));
  await page.route(`{http,https}://*/api/teams/${TEAM_ID}/machines`, (route) =>
    route.fulfill({ json: [{ id: 'machine-1', name: 'studioMac' }] }),
  );
  await page.route(`{http,https}://*/api/teams/${TEAM_ID}/chief/threads`, (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    return route.fulfill({ json: [] });
  });
  await stubCoordinatorChief(page, TEAM_ID, USER.id);
}

async function openChief(page: Page, projects: object[] = [PROJECT]) {
  await stubBoot(page);
  await stubMentionSources(page, projects);
  const skillsLoaded = page.waitForResponse(
    (r) => r.url().includes('/api/skills') && r.status() === 200,
  );
  await page.goto('/app');
  await skillsLoaded;
  const coordinator = page.getByTestId('home-c');
  await expect(coordinator).toBeVisible();
  const input = page.getByTestId('chief-composer-input');
  await expect(input).toBeVisible();
  await expect(input).toBeEditable();
  const listbox = coordinator.locator('.mention-inline');
  const rows = coordinator.locator('.mention-inline-row');
  return { coordinator, input, listbox, rows };
}

// —— upload chain stubs (grant → upload), with capture ——

interface GrantCall {
  fileName: string;
  mimeType: string;
  size: number;
  scope: string;
}

async function stubUploads(page: Page) {
  const state: { grants: GrantCall[]; uploads: number } = { grants: [], uploads: 0 };
  await page.route('{http,https}://*/api/uploads/grant', (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    state.grants.push(JSON.parse(request.postData() ?? '{}') as GrantCall);
    const n = state.grants.length;
    return route.fulfill({
      json: {
        uploadUrl: '/api/uploads',
        grant: `grant-${n}`,
        key: `${TEAM_ID}/att-${n}.png`,
        attachmentId: `att-${n}`,
      },
    });
  });
  await page.route('{http,https}://*/api/uploads/upload', (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    state.uploads += 1;
    return route.fulfill({ json: { id: 'x', key: 'x', sizeBytes: 3 } });
  });
  return state;
}

/** Hold every grant/upload request until the test releases it (send-race). */
async function deferUploads(page: Page) {
  const held: Route[] = [];
  const hold = (route: Route, request: { method: () => string }) => {
    if (request.method() !== 'POST') return route.fallback();
    held.push(route);
  };
  await page.route('{http,https}://*/api/uploads/grant', hold);
  await page.route('{http,https}://*/api/uploads/upload', hold);
  let n = 0;
  return {
    held,
    async releaseAll() {
      for (const route of held.splice(0)) {
        n += 1;
        const url = String(route.request().url());
        if (url.endsWith('/grant')) {
          await route.fulfill({
            json: {
              uploadUrl: '/api/uploads',
              grant: `grant-${n}`,
              key: `${TEAM_ID}/att-${n}.png`,
              attachmentId: `att-${n}`,
            },
          });
        } else {
          await route.fulfill({ json: { id: 'x', key: 'x', sizeBytes: 3 } });
        }
      }
    },
  };
}

const COMPOSER = '[data-testid="chief-composer-input"]';
const TOKEN_1 = '![pasted-image-1.png](attachment:team-1/att-1.png)';

async function pasteFiles(page: Page, selector: string, files: { name: string; type: string }[]) {
  await page.evaluate(
    ({ selector, files }) => {
      const ta = document.querySelector(selector);
      if (!(ta instanceof HTMLElement)) throw new Error(`no composer: ${selector}`);
      const dt = new DataTransfer();
      for (const f of files) dt.items.add(new File([new Uint8Array(3)], f.name, { type: f.type }));
      ta.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }),
      );
    },
    { selector, files },
  );
}

async function setCaret(page: Page, selector: string, caret: number) {
  await setFieldCaret(page.locator(selector), caret);
}

/** Count the chief send POSTs (fresh-thread route). */
async function countChiefSends(page: Page) {
  const sent: string[] = [];
  await page.route(`{http,https}://*/api/teams/${TEAM_ID}/chief/threads`, (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    sent.push((JSON.parse(request.postData() ?? '{}') as { content?: string }).content ?? '');
    return route.fulfill({
      status: 201,
      json: { thread: { id: 'chief-1', teamId: TEAM_ID, title: 't', createdAt: 0 } },
    });
  });
  return sent;
}

// —— inline completion face (FM1/FM2/FM9/FM10) ——

test('trigger: @ opens the inline listbox inside the coordinator; arrows + Enter insert the token (FM1)', async ({
  page,
}) => {
  const { input, listbox, rows } = await openChief(page);
  const sent = await countChiefSends(page);

  await input.fill('@ver');
  await expect(listbox).toBeVisible();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('verify-cairn');

  await expect(input).toHaveAttribute('role', 'combobox');
  await expect(input).toHaveAttribute('aria-expanded', 'true');
  const listboxId = await listbox.getAttribute('id');
  await expect(input).toHaveAttribute('aria-controls', listboxId as string);

  await input.press('ArrowDown');
  await expect(rows.first()).toHaveClass(/mention-inline-row--active/);
  await input.press('Enter');

  // Whole @query consumed, trailing space landed, nothing sent (FM10).
  await expectDraft(input).toBe('@verify-cairn ');
  await expect(listbox).toBeHidden();
  expect(sent).toHaveLength(0);
  await expect(input).toBeFocused();
  await evidenceShot(page, 'chief-mention-inline-insert.png');
});

test('a project row in the @ list wears the project\'s own sidebar icon', async ({ page }) => {
  const projects = [
    { ...PROJECT, icon: 'sun' },
    { ...PROJECT, id: 'proj-2', name: 'Harbor API', repoName: 'harbor-api', icon: 'book-open' },
  ];
  const { input, rows } = await openChief(page, projects);
  await input.fill('@');
  for (const project of projects) {
    const row = rows.filter({ has: page.getByText(project.name, { exact: true }) });
    await expect(row).toBeVisible();
    await expect(row.locator('[data-slot="project-glyph"]')).toHaveAttribute('data-project-icon', project.icon);
  }
});

test('mouse: hover highlights and the row click inserts without stealing focus (FM2)', async ({
  page,
}) => {
  const { input, listbox, rows } = await openChief(page);

  await input.fill('@ver');
  await expect(listbox).toBeVisible();
  await rows.first().hover();
  await expect(rows.first()).toHaveClass(/mention-inline-row--active/);
  const rowId = await rows.first().getAttribute('id');
  await expect(input).toHaveAttribute('aria-activedescendant', rowId as string);

  await rows.first().click();
  await expectDraft(input).toBe('@verify-cairn ');
  await expect(listbox).toBeHidden();
  await expect(input).toBeFocused();
});

test('geometry: the listbox anchors above the composer wrap, left-aligned and no wider (FM2)', async ({
  page,
}) => {
  const { input, listbox } = await openChief(page);

  await input.fill('@');
  await expect(listbox).toBeVisible();
  // Past the 100ms zoom-in-95 enter animation (composer-inline-mention.spec
  // precedent: a mid-animation boundingBox is scaled).
  await page.waitForTimeout(300);

  const lb = await listbox.boundingBox();
  const wrap = await input.boundingBox();
  expect(lb).not.toBeNull();
  expect(wrap).not.toBeNull();
  const l = lb as { x: number; y: number; width: number; height: number };
  const w = wrap as { x: number; y: number; width: number; height: number };
  // Anchored above the wrap (bottom: calc(100% + 6px) against the wrap).
  expect(l.y + l.height).toBeLessThanOrEqual(w.y);
  expect(l.width).toBeLessThanOrEqual(w.width + 8);
  expect(Math.abs(l.x - w.x)).toBeLessThanOrEqual(8);
});

test('Esc closes the listbox and the coordinator survives (#146 ladder, FM9)', async ({ page }) => {
  const { coordinator, input, listbox } = await openChief(page);

  await input.fill('@ver');
  await expect(listbox).toBeVisible();
  await input.press('Escape');
  await expect(listbox).toBeHidden();
  await expect(coordinator).toBeVisible();
  await expectDraft(input).toBe('@ver');
});

// —— clipboard paste face (FM6/FM10) ——

test('a mid-line image paste becomes a tile and leaves the text alone (FM6)', async ({ page }) => {
  await stubBoot(page);
  const uploads = await stubUploads(page);
  await stubMentionSources(page);
  await page.goto('/app');
  const input = page.getByTestId('chief-composer-input');
  await expect(input).toBeEditable();

  await input.fill('hello world');
  await setCaret(page, COMPOSER, 5);
  await pasteFiles(page, COMPOSER, [{ name: 'image.png', type: 'image/png' }]);

  await expectDraft(input).toBe('hello world');
  await expect(page.getByTestId('composer-attachments').locator('[data-state="ready"]')).toHaveCount(1);
  await expect.poll(() => uploads.grants.length).toBe(1);
  expect(uploads.grants[0]).toMatchObject({
    fileName: 'pasted-image-1.png',
    mimeType: 'image/png',
    scope: 'message',
  });
  await expect.poll(() => uploads.uploads).toBe(1);
  await evidenceShot(page, 'chief-paste-token-at-caret.png');
});

test('Enter during the upload waits and sends with the token once the upload lands (FM6/FM10)', async ({
  page,
}) => {
  await stubBoot(page);
  await stubMentionSources(page);
  const deferred = await deferUploads(page);
  await page.goto('/app');
  const input = page.getByTestId('chief-composer-input');
  await expect(input).toBeEditable();
  const sent = await countChiefSends(page);

  await input.fill('look at this');
  await setCaret(page, COMPOSER, 12);
  await pasteFiles(page, COMPOSER, [{ name: 'image.png', type: 'image/png' }]);

  await input.press('Enter');
  expect(sent).toHaveLength(0);
  await expectDraft(input).toBe('look at this');

  await expect.poll(() => deferred.held.length).toBe(1);
  await deferred.releaseAll();
  await expect.poll(() => deferred.held.length).toBe(1);
  await deferred.releaseAll();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toBe(`${TOKEN_1}\nlook at this`);
  await expectDraft(input).toBe('');
});

// —— transcript rendering (FM7) ——

// The live envelope + one thread whose messages carry both token kinds
// (chief-stream-markdown.spec mock shape, trimmed to what this pin needs).
const THREAD = {
  id: 'chief-bbb',
  chiefId: 'chief-u1-t1',
  userId: USER.id,
  teamId: TEAM_ID,
  title: '线程乙',
  createdAt: 2,
  updatedAt: 2,
  lastTurnAt: null,
  session: { runtime: 'pi', id: 's2', openedAt: 2 },
  pendingSessionResumeAt: null,
  toolDefHashes: {},
  toolResultHashes: {},
  activeRun: null,
};
const CHIEF_AGENT = {
  id: 'agent-1',
  displayName: 'builder',
  description: null,
  status: 'active',
  avatarUrl: null,
  provider: 'r3-gw',
  modelId: 'claude-sonnet-5',
  thinkingLevel: null,
  tools: [],
  secrets: [],
  defaultSkill: null,
  skillsAllowlist: null,
  mcpServers: [],
};

async function openChiefThread(page: Page) {
  await stubBoot(page);
  await stubMentionSources(page);
  await page.route(`{http,https}://*/api/teams/${TEAM_ID}/chief/threads`, (route) =>
    route.fulfill({ json: [THREAD] }),
  );
  await page.route(`{http,https}://*/api/teams/${TEAM_ID}/chief`, (route) =>
    route.fulfill({
      json: {
        chief: {
          id: 'chief-u1-t1',
          userId: USER.id,
          teamId: TEAM_ID,
          agent: { agentId: 'agent-1' },
          lastTurnAt: null,
          createdAt: 0,
          tz: null,
        },
        agentActor: CHIEF_AGENT,
        context: null,
        watches: [],
        wakes: [],
      },
    }),
  );
  await page.route('{http,https}://*/api/conversations/chief-bbb/messages', (route) =>
    route.fulfill({
      json: {
        messages: [
          {
            id: 'm1',
            role: 'user',
            content: `看看 ${T_BUILDER} 和\n![shot.png](attachment:${TEAM_ID}/att-9.png)`,
            createdAt: 1,
          },
          { id: 'm9', role: 'assistant', content: '收到。', createdAt: 9 },
        ],
      },
    }),
  );
  await page.goto('/app?chief=chief-bbb');
  const coordinator = page.getByTestId('home-c');
  await expect(coordinator).toBeVisible();
  return coordinator;
}

test('transcript: an agent mention renders as its name and an attachment as a card above the bubble, never literal (FM7)', async ({
  page,
}) => {
  const coordinator = await openChiefThread(page);

  const bubble = coordinator.getByTestId('chief-bubble').first();
  await expect(bubble).toHaveAttribute('data-md', '');

  const mention = bubble.locator('[data-slot="agent-mention"]');
  await expect(mention).toHaveCount(1);
  await expect(mention).toHaveText('builder');
  await expect(bubble.locator('.mention-chip')).toHaveCount(0);
  await expect(bubble.locator('.spec-chip')).toHaveCount(0);
  const attachment = coordinator.getByTestId('chief-sent-attachment');
  await expect(attachment).toHaveCount(1);
  await expect(attachment.getByRole('img', { name: 'shot.png' })).toBeAttached();
  // No literal markdown leaked (the degraded form this pin exists for).
  await expect(bubble).not.toContainText('[builder]');
  await expect(bubble).not.toContainText('![shot.png]');
  await evidenceShot(page, 'chief-transcript-chips.png');
});

test('C15: typing # opens no picker and @ never offers tasks or inserts #seq', async ({ page }) => {
  const { input, listbox, rows } = await openChief(page);

  await input.fill('#');
  await expect(listbox).toBeHidden();
  await expectDraft(input).toBe('#');

  await input.fill('#9');
  await expect(listbox).toBeHidden();
  await expectDraft(input).toBe('#9');

  await input.fill('@');
  await expect(listbox).toBeVisible();
  await expect(rows).toHaveCount(5);
  await expect(listbox).not.toContainText('提及数据源探针');

  await input.fill('@提及');
  await expect(rows).toHaveCount(0);
  await expect(listbox.locator('.mention-inline-empty')).toContainText('没有与"@提及"匹配的结果');
  await expectDraft(input).toBe('@提及');
});

test('C15: stored [#n](todo:<id>) in Coordinator transcript still renders as task title and links to thread', async ({
  page,
}) => {
  await stubBoot(page);
  await stubMentionSources(page);
  await page.route(`{http,https}://*/api/teams/${TEAM_ID}/chief/threads`, (route) =>
    route.fulfill({ json: [THREAD] }),
  );
  await page.route(`{http,https}://*/api/teams/${TEAM_ID}/chief`, (route) =>
    route.fulfill({
      json: {
        chief: {
          id: 'chief-u1-t1',
          userId: USER.id,
          teamId: TEAM_ID,
          agent: { agentId: 'agent-1' },
          lastTurnAt: null,
          createdAt: 0,
          tz: null,
        },
        agentActor: CHIEF_AGENT,
        context: null,
        watches: [],
        wakes: [],
      },
    }),
  );
  await page.route('{http,https}://*/api/conversations/chief-bbb/messages', (route) =>
    route.fulfill({
      json: {
        messages: [
          {
            id: 'm1',
            role: 'user',
            content: '请查看 [#9](todo:todo-1) 的进展',
            createdAt: 1,
          },
        ],
      },
    }),
  );
  await page.goto('/app?chief=chief-bbb');
  const coordinator = page.getByTestId('home-c');
  await expect(coordinator).toBeVisible();

  const bubble = coordinator.getByTestId('chief-bubble').first();
  const taskLink = bubble.locator('a[data-slot="task-mention"]');
  await expect(taskLink).toHaveCount(1);
  await expect(taskLink).toContainText('提及数据源探针');
  await expect(taskLink.locator('[data-slot="task-mention-status"]')).toHaveText('运行中');
  await expect(taskLink).toHaveAttribute('href', /^\/app\?(.*&)?thread=todo-1$/);
  await expect(bubble).not.toContainText('#9');
});
