import { expect, type Page, test } from '@playwright/test';
import { AGENT, mockLive, PROJECT, THREAD } from './chief-home-mock';

const CAIRN = 'ZAQczKCu0MOAzC1ZqcFlX';
const COORDINATOR = '/app?scenario=home-c&pane=tasks';
const PROJECT_HOME = `/app?scenario=home-c&project=${CAIRN}&chat=1&pane=tasks`;

test('the 详情 tab ends in 成果 with its count and 定时, each opening a page with a back button', async ({ page }) => {
  await page.goto(COORDINATOR);
  const links = page.getByTestId('details-links');
  await expect(links.locator('[data-slot="drawer-row"]')).toHaveCount(2);
  await expect(page.getByTestId('details-row-made')).toHaveText(/^成果\d+$/);
  await expect(page.getByTestId('details-row-schedules')).toHaveText('定时');

  await page.getByTestId('details-row-made').click();
  await expect(page).toHaveURL(/pane=made/);
  await expect(page.getByTestId('drawer-tab-tasks')).toHaveAttribute('aria-selected', 'true');
  await page.getByTestId('details-back').click();
  await expect(page.getByTestId('details-row-made')).toBeVisible();

  await page.getByTestId('details-row-schedules').click();
  await expect(page).toHaveURL(/pane=tasks&tab=scheduled/);
  await expect(page.getByTestId('drawer-tab-tasks')).toHaveAttribute('aria-selected', 'true');
  await page.getByTestId('details-back').click();
  await expect(page).not.toHaveURL(/tab=scheduled/);
});

test('the drawer tabs are 详情, 电脑 and 记忆 and 记忆 opens the memory panel directly', async ({ page }) => {
  await page.goto(PROJECT_HOME);
  await expect(page.getByRole('tab')).toHaveText(['详情', '电脑', '记忆']);
  await page.getByTestId('drawer-tab-memory').click();
  await expect(page).toHaveURL(/pane=memory/);
  await expect(page.getByTestId('memory-side-panel')).toBeVisible();
  await expect(page.getByTestId('details-back')).toHaveCount(0);
});

test('old 高级 links land on their new homes', async ({ page }) => {
  await page.goto('/app?scenario=home-c&pane=memory&tab=scheduled');
  await expect(page).toHaveURL(/pane=tasks&tab=scheduled/);
  await expect(page.getByTestId('drawer-tab-tasks')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('details-back')).toBeVisible();

  await page.goto('/app?scenario=home-c&memories=1');
  await expect(page).toHaveURL(/pane=memory/);
  await expect(page.getByTestId('drawer-tab-memory')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('memory-side-panel')).toBeVisible();
});

const memory = (id: string, projectId: string | null) => ({
  id,
  agentId: 't1',
  teamId: 't1',
  title: id,
  content: id,
  projectId,
  sourceTodoId: null,
  sourceBuildId: null,
  layer: 'core',
  createdAt: 1,
  updatedAt: 1,
});

const SONNET = { provider: 'r3-gw', modelId: 'claude-sonnet-5' };

/** A live team with one model source, three team memories and one in cairn, which is filed under Sandboxes. A
 * conversation's model arrives once `modelArrives` settles. */
async function openLive(page: Page, modelArrives: Promise<void> = Promise.resolve()) {
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [],
      projects: [{ ...PROJECT, group: 'Sandboxes', archivedAt: null }],
    },
    (path, route, json) => {
      if (path === '/api/teams/t1/memories')
        return json([
          memory('m-1', null),
          memory('m-2', null),
          memory('m-3', null),
          memory('m-p', 'proj-1'),
        ]);
      if (path === '/api/teams/t1/model-sources')
        return json({
          sources: [
            {
              runtime: 'pi',
              provider: 'r3-gw',
              providerLabel: 'R3 网关',
              installed: true,
              models: [{ id: 'claude-sonnet-5', name: 'Claude Sonnet 5' }],
            },
          ],
        });
      if (path === '/api/teams/t1/chief') {
        const forThread = new URL(route.request().url()).searchParams.has('threadId');
        return (forThread ? modelArrives : Promise.resolve()).then(() =>
          json({
            chief: {
              id: 'chief-u1-t1',
              userId: 'u1',
              teamId: 't1',
              agent: { agentId: 'agent-1' },
              lastTurnAt: null,
              createdAt: 0,
              tz: null,
            },
            agentActor: AGENT,
            context: null,
            watches: [],
            wakes: [],
            conversationModel: {
              choice: null,
              next: SONNET,
              projectDefault: SONNET,
              fromNextTurn: false,
              out: null,
            },
          }),
        );
      }
      return undefined;
    },
  );
}

test('live: the 记忆 tab shows the team memory of the open conversation', async ({ page }) => {
  await openLive(page);
  await page.goto('/app?pane=memory');
  await expect(page.getByTestId('memory-side-panel')).toBeVisible();
  await expect(page.getByTestId('memory-side-panel')).toContainText('m-3');
});

test('live: while the conversation’s model loads, the 模型 row on 详情 holds its place with a skeleton', async ({
  page,
}) => {
  let release: () => void = () => undefined;
  await openLive(
    page,
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  await page.goto('/app?pane=tasks');
  const modelRow = page.getByTestId('panel-model-row');
  await expect(modelRow.getByTestId('model-row-loading')).toBeVisible();
  await expect(modelRow).toHaveText('模型');

  release();
  await expect(modelRow.getByTestId('composer-model-chip')).toContainText('Claude Sonnet 5');
  await expect(modelRow.getByTestId('model-row-loading')).toHaveCount(0);
});

test.describe('on the phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('the 详情 rows are touch height and the bottom bar ends in 记忆', async ({ page }) => {
    await page.goto(COORDINATOR);
    const heights = await page
      .getByTestId('details-links')
      .locator('[data-slot="drawer-row"]')
      .evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect().height));
    expect(new Set(heights)).toEqual(new Set([44]));
    await expect(page.getByRole('navigation', { name: '对话和面板分区' }).getByRole('link')).toHaveText([
      '对话',
      /详情/,
      '电脑',
      '记忆',
    ]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  });
});
