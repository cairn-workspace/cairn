import { expect, type Locator, type Page, test } from '@playwright/test';

const settingsDialog = (page: Page) => page.getByRole('dialog', { name: '设置' });

async function fontOf(locator: Locator) {
  return locator.evaluate((node) => {
    const style = getComputedStyle(node);
    return `${style.fontSize} ${style.fontWeight} ${style.color}`;
  });
}

async function destructiveInk(page: Page): Promise<string> {
  return page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--destructive)';
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
}

test('routing: the page titles its groups one way, frequent models included', async ({ page }) => {
  await page.goto('/app/settings/routing?scenario=routing-settings&tab=routing');
  const settings = settingsDialog(page);
  const frequent = settings.getByRole('heading', { name: '常用模型' });
  const graphGroup = settings.getByText('Coordinator 与任务', { exact: true });
  const providersLabel = settings.getByTestId('routing-section').getByText('服务商', { exact: true });
  await expect(frequent).toBeVisible();
  const style = await fontOf(frequent);
  expect(await fontOf(graphGroup)).toBe(style);
  expect(await fontOf(providersLabel)).toBe(style);
});

test('routing graph: providers sit in one group, without unexplained runtime marks', async ({
  page,
}) => {
  await page.goto('/app/settings/routing?scenario=routing-settings&tab=routing');
  const targets = settingsDialog(page).locator('[data-routing-target]');
  await expect(targets.first()).toBeVisible();
  const boxes = await targets.evaluateAll((nodes) =>
    nodes.map((node) => {
      const box = node.getBoundingClientRect();
      return { top: box.top, bottom: box.bottom, parent: node.parentElement === nodes[0]?.parentElement };
    }),
  );
  expect(boxes.length).toBeGreaterThan(1);
  for (let i = 1; i < boxes.length; i++) {
    expect(boxes[i]?.parent).toBe(true);
    expect(Math.abs((boxes[i]?.top ?? 0) - (boxes[i - 1]?.bottom ?? 0))).toBeLessThanOrEqual(1);
  }
  await expect(settingsDialog(page).locator('[data-slot="routing-runtime"]')).toHaveCount(0);
});

test('routing graph: a rule kept from the old pi runtime is drawn to the provider that serves it, not as unavailable', async ({
  page,
}) => {
  await page.goto('/app/settings/routing?scenario=routing-settings&tab=routing');
  const review = settingsDialog(page).locator('[data-routing-source="review"]');
  await expect(review).toBeVisible();
  await expect(review).not.toHaveAttribute('data-broken', '');
  await expect(review).not.toContainText('不可用');
  await expect(
    settingsDialog(page).locator('path[data-wire="Coordinator 与任务/review"]'),
  ).toHaveCount(1);
});

test('a rule that cannot run: one red glyph and the same 修复 in the list and the graph', async ({
  page,
}) => {
  await page.goto('/app/settings/routing?scenario=routing-rule-issues&tab=routing');
  const settings = settingsDialog(page);
  const red = await destructiveInk(page);
  const listed = settings.getByTestId('routing-rule-issues').locator('[data-reason]');
  await expect(listed).toHaveCount(2);
  for (const use of ['session', 'review'] as const) {
    const row = settings.getByTestId(`routing-rule-issue-${use}`);
    const node = settings.locator(`[data-routing-source="${use}"]`);
    await expect(node).toHaveAttribute('data-broken', '');
    const ink = (glyph: import('@playwright/test').Locator) =>
      glyph.evaluate((svg) => getComputedStyle(svg).color);
    expect(await ink(row.locator('svg').first())).toBe(red);
    expect(await ink(node.getByRole('img', { name: '不可用' }))).toBe(red);
    expect(await ink(node.getByText(use === 'session' ? '任务' : '评审', { exact: true }))).not.toBe(red);
    const inList = row.getByTestId(`routing-rule-fix-${use}`);
    const inGraph = node.getByTestId(`routing-graph-fix-${use}`);
    await expect(inList).toHaveText('修复');
    await expect(inGraph).toHaveText('修复');
    expect(await inGraph.getAttribute('data-repair')).toBe(await inList.getAttribute('data-repair'));
    expect(await inGraph.getAttribute('href')).toBe(await inList.getAttribute('href'));
  }
  await settings.getByTestId('routing-graph-fix-review').click();
  await expect(page).toHaveURL(/[?&]item=provider%3A/);
  await expect(settings.getByTestId('routing-rule-issues')).toHaveCount(0);
});

test('machines: the opened machine is marked with the rounded landing band inside its card, not a square focus box or a card in the card', async ({
  page,
}) => {
  await page.goto('/app/settings/machines?scenario=machines-master-detail&machine=md-omarchy');
  const row = settingsDialog(page).locator('[data-machine-id="md-omarchy"]');
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute('aria-current', 'true');
  const look = await row.evaluate((node) => {
    const band = getComputedStyle(node, '::before');
    const probe = document.createElement('span');
    probe.style.backgroundColor = 'var(--spot-soft)';
    document.body.append(probe);
    const fill = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return {
      radius: Number.parseFloat(band.borderTopLeftRadius),
      background: band.backgroundColor,
      fill,
      shadow: getComputedStyle(node).boxShadow,
    };
  });
  expect(look.radius).toBeGreaterThanOrEqual(8);
  expect(look.background).toBe(look.fill);
  expect(look.shadow).toBe('none');
});

test('replace credential: the field is labelled and hinted, and Cancel looks like every other Cancel', async ({
  page,
}) => {
  await page.goto('/app/settings/routing?scenario=providers-fleet&item=provider%3Aprov-anthropic');
  await settingsDialog(page).getByTestId('provider-more-actions').click();
  await page.getByRole('menuitem', { name: /更换凭据/ }).click();
  const dialog = page.getByRole('dialog', { name: '更换凭据' });
  const input = dialog.getByTestId('key-replace-input');
  await expect(input).toBeVisible();
  await expect(dialog.getByText('新的 API key', { exact: true })).toBeVisible();
  expect(await input.getAttribute('placeholder')).toBeTruthy();
  await expect(dialog.getByRole('button', { name: '取消' })).toHaveAttribute(
    'data-variant',
    'secondary',
  );
});

test('remote access: the empty state says why the phone cannot connect and what to do next', async ({
  page,
}) => {
  await page.goto('/app/settings/remote?scenario=01');
  const empty = page.getByTestId('remote-routes-empty');
  await expect(empty).toBeVisible();
  await expect(empty).toContainText('局域网');
  await expect(empty).toContainText('Tailscale');
});

test('chat apps: each platform row offers its connect button, and no name carries an info mark', async ({
  page,
}) => {
  await page.goto('/app/settings/im?scenario=providers-fleet');
  const settings = settingsDialog(page);
  for (const platform of ['slack', 'wechat']) {
    const row = settings.getByTestId(`im-platform-${platform}`);
    await expect(row).toBeVisible();
    await expect(row.getByTestId(`im-connect-${platform}`)).toBeVisible();
    await expect(row.getByRole('button')).toHaveCount(1);
  }
});

test('provider detail: the read-only protocol reads as a value, not as a greyed-out field', async ({
  page,
}) => {
  await page.goto('/app/settings/routing?scenario=providers-fleet&item=provider%3Aprov-relay');
  const protocol = settingsDialog(page).getByTestId('provider-protocol');
  await expect(protocol).toBeVisible();
  const look = await protocol.evaluate((node) => {
    const style = getComputedStyle(node);
    return { border: style.borderTopWidth, background: style.backgroundColor };
  });
  expect(look.border).toBe('0px');
  expect(look.background).toBe('rgba(0, 0, 0, 0)');
});

test('skills sort menu: the check keeps clear of the shortcut letter', async ({ page }) => {
  await page.goto('/app/settings/skills?scenario=08');
  await settingsDialog(page).getByRole('button', { name: /排序/ }).first().click();
  const checked = page.getByRole('menuitemradio', { checked: true });
  await expect(checked).toBeVisible();
  const gap = await checked.evaluate((node) => {
    const key = node.querySelector('[data-testid="menu-key-hint"]')?.getBoundingClientRect();
    const mark = node
      .querySelector('[data-slot="dropdown-menu-radio-item-indicator"] svg')
      ?.getBoundingClientRect();
    return key === undefined || mark === undefined ? -1 : mark.left - key.right;
  });
  expect(gap).toBeGreaterThanOrEqual(8);
});

test('project settings: one window style with Settings, no per-field Save', async ({ page }) => {
  await page.goto('/app/settings/routing?scenario=routing-settings&tab=routing');
  const windowRadius = await settingsDialog(page).evaluate(
    (node) => getComputedStyle(node).borderTopLeftRadius,
  );
  const sectionStyle = await fontOf(settingsDialog(page).getByRole('heading', { name: '常用模型' }));
  await page.goto('/app/project/ZAQczKCu0MOAzC1ZqcFlX/settings?scenario=r2-24c');
  const project = page.getByRole('dialog', { name: '项目设置' });
  await expect(project).toBeVisible();
  expect(await project.evaluate((node) => getComputedStyle(node).borderTopLeftRadius)).toBe(
    windowRadius,
  );
  await expect(project.getByRole('button', { name: /^保存/ })).toHaveCount(0);
  const heading = project.getByRole('heading', { name: '仓库', exact: true });
  await expect(heading).toBeVisible();
  expect(await fontOf(heading)).toBe(sectionStyle);
});
