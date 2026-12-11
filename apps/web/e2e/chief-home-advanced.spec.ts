import { expect, type Locator, type Page, test } from '@playwright/test';
import { AGENT, mockLive, PROJECT, THREAD } from './chief-home-mock';

// The drawer's 高级 tab (owner pick 12-11, 分组小标题): one list in three groups under the Details tab's section labels,
// and every row ends in the part that says what it is. A value row shows its value and the up/down chevron and opens its
// picker in place; a row that goes elsewhere shows its count, if any, and the right chevron; the alert is the failure
// ink with its icon at medium weight; 归档 is an action in body ink with nothing after it.

const CAIRN = 'ZAQczKCu0MOAzC1ZqcFlX';
const COORDINATOR_WITH_ALERT = '/app?scenario=run-trace&pane=memory';
const PROJECT_WITHOUT_ALERT = `/app?scenario=home-c&project=${CAIRN}&chat=1&pane=memory`;

type RowKind = 'value' | 'nav' | 'action';
interface RowFace {
  label: string;
  tail: string;
  kind: RowKind | 'unknown';
}

const advanced = (page: Page) => page.getByTestId('advanced-list');
const group = (page: Page, id: 'identity' | 'records' | 'manage') =>
  page.getByTestId(`advanced-group-${id}`);

/** Each row of a group: its label, the text after it, and its kind told by its trailing glyph. */
const rowsOf = (scope: Locator): Promise<RowFace[]> =>
  scope.locator('[data-slot="drawer-row"]').evaluateAll((rows) =>
    rows.map((row) => {
      const label = row.firstElementChild?.textContent?.trim() ?? '';
      const tail = (row.textContent ?? '').trim().slice(label.length).trim();
      const value = row.querySelector('svg.lucide-chevrons-up-down') !== null;
      const nav = row.querySelector('svg.lucide-chevron-right') !== null;
      const kind =
        value && !nav ? 'value' : nav && !value ? 'nav' : row.querySelector('svg') === null ? 'action' : 'unknown';
      return { label, tail, kind };
    }),
  );

/** The computed colour of a CSS colour expression, for comparing a painted ink with its token. */
const tokenColor = (page: Page, expr: string) =>
  page.evaluate((value) => {
    const probe = document.createElement('span');
    probe.style.color = value;
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }, expr);

const color = (locator: Locator) => locator.evaluate((el) => getComputedStyle(el).color);

test('the Coordinator with a failed run: three groups, value rows, places to go and the alert', async ({ page }) => {
  await page.goto(COORDINATOR_WITH_ALERT);
  await expect(advanced(page).locator('h3')).toHaveText(['这个对话', '记录', '管理']);
  expect(await rowsOf(group(page, 'identity'))).toEqual([
    { label: '模型', tail: 'Claude Sonnet 5（R3 网关）', kind: 'value' },
    { label: '图标', tail: '', kind: 'value' },
  ]);
  expect(await rowsOf(group(page, 'records'))).toEqual([
    { label: '记忆', tail: '', kind: 'nav' },
    { label: '定时', tail: '', kind: 'nav' },
    { label: '成果', tail: '2', kind: 'nav' },
    { label: '运行记录', tail: '1 条异常', kind: 'nav' },
  ]);
  expect(await rowsOf(group(page, 'manage'))).toEqual([{ label: '设置', tail: '', kind: 'nav' }]);
  await expect(advanced(page)).not.toContainText('查看');

  // The alert is not a count: the failure ink and its icon at medium weight, where 成果's count stays ink-2.
  const alert = page.getByTestId('advanced-row-trace').getByTestId('advanced-trace-alert');
  await expect(alert).toHaveText('1 条异常');
  await expect(alert.locator('svg.lucide-circle-alert')).toHaveCount(1);
  expect(await color(alert)).toBe(await tokenColor(page, 'var(--destructive)'));
  expect(await alert.evaluate((el) => getComputedStyle(el).fontWeight)).toBe('500');
  const madeCount = page.getByTestId('advanced-row-made').getByText('2', { exact: true });
  expect(await color(madeCount)).toBe(await tokenColor(page, 'var(--text-secondary)'));

  // A value row opens its picker in place: no page change behind it.
  const at = page.url();
  await page.getByTestId('panel-model-row').getByTestId('composer-model-chip').click();
  await expect(page.getByTestId('composer-model-picker')).toBeVisible();
  expect(page.url()).toBe(at);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('composer-model-picker')).toHaveCount(0);
  await page.getByTestId('project-icon-trigger').click();
  await expect(page.getByTestId('project-icon-picker')).toBeVisible();
  expect(page.url()).toBe(at);
});

test('a project with no failed run and no model source: 接入模型来源 goes to Settings, 归档 is an action', async ({
  page,
}) => {
  await page.goto(PROJECT_WITHOUT_ALERT);
  await expect(advanced(page).locator('h3')).toHaveText(['这个项目', '记录', '管理']);
  expect(await rowsOf(group(page, 'identity'))).toEqual([
    { label: '模型', tail: '接入模型来源', kind: 'nav' },
    { label: '图标', tail: '', kind: 'value' },
    { label: '分组', tail: '未分组', kind: 'value' },
  ]);
  expect(await rowsOf(group(page, 'records'))).toEqual([
    { label: '记忆', tail: '', kind: 'nav' },
    { label: '定时', tail: '', kind: 'nav' },
    { label: '成果', tail: '1', kind: 'nav' },
    { label: '运行记录', tail: '', kind: 'nav' },
  ]);
  expect(await rowsOf(group(page, 'manage'))).toEqual([
    { label: '项目设置', tail: '', kind: 'nav' },
    { label: '归档', tail: '', kind: 'action' },
  ]);
  await expect(page.getByTestId('advanced-trace-alert')).toHaveCount(0);
  await expect(advanced(page)).not.toContainText('查看');
  await expect(page.getByTestId('panel-model-row')).toHaveAttribute('href', '/app/settings/routing');

  // 归档 reads in body ink like every row label, not the quiet ink of a disabled one.
  const archive = page.getByTestId('advanced-row-archive');
  expect(await color(archive)).toBe(await tokenColor(page, 'var(--foreground)'));

  const at = page.url();
  await page.getByTestId('advanced-row-group').click();
  await expect(page.getByTestId('advanced-group-menu')).toBeVisible();
  expect(page.url()).toBe(at);
  await page.keyboard.press('Escape');

  await archive.click();
  await expect(page).not.toHaveURL(/[?&]project=/);
  await expect(page.getByText('已归档「cairn」')).toBeVisible();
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

test('live: a count shows where there is one, and a filed project shows its group as its value', async ({
  page,
}) => {
  await openLive(page);
  await page.goto('/app?pane=memory');
  await expect(page.getByTestId('advanced-row-memory')).toHaveText('记忆3');
  await expect(page.getByTestId('advanced-row-schedules')).toHaveText('定时');

  await page.goto('/app?project=proj-1&chat=1&pane=memory');
  await expect(page.getByTestId('advanced-row-memory')).toHaveText('记忆1');
  await expect(page.getByTestId('advanced-row-group')).toContainText('Sandboxes');
  expect(await rowsOf(group(page, 'identity'))).toEqual([
    { label: '模型', tail: 'Claude Sonnet 5', kind: 'value' },
    { label: '图标', tail: '', kind: 'value' },
    { label: '分组', tail: 'Sandboxes', kind: 'value' },
  ]);
});

test('live: while the conversation’s model loads, the 模型 row holds its place with a skeleton', async ({
  page,
}) => {
  let release: () => void = () => undefined;
  await openLive(
    page,
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  await page.goto('/app?pane=memory');
  const modelRow = page.getByTestId('panel-model-row');
  await expect(modelRow.getByTestId('advanced-model-loading')).toBeVisible();
  await expect(modelRow).toHaveText('模型');
  const memoryTop = () =>
    page.getByTestId('advanced-row-memory').evaluate((el) => el.getBoundingClientRect().top);
  const before = await memoryTop();

  release();
  await expect(modelRow.getByTestId('composer-model-chip')).toContainText('Claude Sonnet 5');
  await expect(modelRow.getByTestId('advanced-model-loading')).toHaveCount(0);
  expect(await memoryTop()).toBe(before);
});

test.describe('on the phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('the 高级 tab carries the same groups and rows at touch height, and the model opens as a sheet', async ({
    page,
  }) => {
    await page.goto(COORDINATOR_WITH_ALERT);
    await expect(advanced(page).locator('h3')).toHaveText(['这个对话', '记录', '管理']);
    expect((await rowsOf(advanced(page))).map((row) => [row.label, row.kind])).toEqual([
      ['模型', 'value'],
      ['图标', 'value'],
      ['记忆', 'nav'],
      ['定时', 'nav'],
      ['成果', 'nav'],
      ['运行记录', 'nav'],
      ['设置', 'nav'],
    ]);
    const heights = await advanced(page)
      .locator('[data-slot="drawer-row"]')
      .evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect().height));
    expect(new Set(heights)).toEqual(new Set([44]));

    await page.getByTestId('panel-model-row').getByTestId('composer-model-chip').tap();
    const sheet = page.getByTestId('composer-model-picker');
    await expect(sheet).toBeVisible();
    // The sheet spans the screen once it has slid in; nothing scrolls sideways.
    await expect
      .poll(async () => {
        const box = await sheet.boundingBox();
        return box === null ? null : [Math.round(box.x), Math.round(box.width)];
      })
      .toEqual([0, 390]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  });
});
