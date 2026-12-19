import { expect, type Locator, test } from '@playwright/test';
import { signedInRunnerAccounts } from '../src/fixtures/runner-accounts.js';
import { mockLive, teamProvider } from './chief-home-mock';

const providerNamed = (menu: Locator, provider: string) =>
  menu.getByTestId('model-provider').filter({ has: menu.page().getByText(provider, { exact: true }) });

async function modelRow(menu: Locator, provider: string, model: string) {
  await providerNamed(menu, provider).click();
  const fold = menu.getByTestId('model-fold');
  if ((await fold.count()) > 0 && (await fold.getAttribute('aria-expanded')) === 'false')
    await fold.click();
  return menu.getByTestId('model-option').filter({ hasText: model });
}


const EXEC_MAC = {
  id: 'm1',
  name: 'exec-mac',
  online: true,
  capabilities: { accounts: signedInRunnerAccounts('m1') },
};

test('role routing matrix with no rules shows the Coordinator hint, and no Runner or policy controls', async ({
  page,
}) => {
  await page.goto('/app/settings/routing?scenario=01&tab=routing');
  const settings = page.getByRole('dialog', { name: '设置' });
  await expect(settings.locator('[data-settings-section="routing"]')).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(settings.getByTestId('settings-head')).toHaveText('模型');
  const coordinator = settings.getByTestId('role-matrix-row-coordinator');
  await expect(coordinator).toBeVisible();
  await expect(settings.getByTestId('frequent-models')).toBeVisible();
  await expect(settings.getByTestId('frequent-models-empty')).toBeVisible();
  await expect(settings.locator('#route-citation_check')).toHaveCount(0);
  await expect(coordinator).toContainText('先给 Coordinator 选模型');
  await expect(settings.getByText('首选执行机')).toHaveCount(0);
  await expect(settings.getByText('工作策略')).toHaveCount(0);
  await expect(settings.getByRole('button', { name: '创建' })).toHaveCount(0);
});

test('model selector lists the frequently used models beside the Coordinator row only, never policies', async ({
  page,
}) => {
  await page.goto('/app/settings/routing?scenario=routing-settings&tab=routing');
  const settings = page.getByRole('dialog', { name: '设置' });
  const rows = settings.getByTestId('frequent-model-row');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('claude-sonnet-5');
  await expect(rows.nth(0).locator('.frequent-model-level')).toContainText('高');
  await expect(rows.nth(2)).toHaveAttribute('data-unavailable', '');
  await expect(settings.getByTestId('role-matrix-row-coordinator')).toBeVisible();
  await expect(settings.getByTestId('role-matrix-row-session')).toHaveCount(0);
  await expect(settings.getByTestId('role-matrix-row-review')).toHaveCount(0);
  await expect(settings.locator('[data-testid^="work-policy-"]')).toHaveCount(0);
  await expect(settings.getByText('不可用时，依次使用')).toHaveCount(0);
});

test('V6: add actions match their region tier, and a set Coordinator row carries no subtitle', async ({
  page,
}) => {
  await page.goto('/app/settings/routing?scenario=model-routing');
  const settings = page.getByRole('dialog', { name: '设置' });
  await expect(settings.getByTestId('routing-add-provider')).toHaveAttribute(
    'data-variant',
    'ghost',
  );
  await settings.getByTestId('routing-tab-routing').click();
  await expect(settings.getByTestId('frequent-models-add')).toHaveAttribute(
    'data-variant',
    'secondary',
  );
  await expect(settings.locator('[data-variant="primary"]')).toHaveCount(0);
  const coordinator = settings.getByTestId('role-matrix-row-coordinator');
  await expect(coordinator).toBeVisible();
  await expect(coordinator).not.toContainText('和你对话');
});

test('the model menu groups by Settings provider and greys nothing, not for the Coordinator and not for a runtime no Runner has turned on', async ({
  page,
}) => {
  await page.goto('/app/settings/routing?scenario=routing-settings&tab=routing');
  const settings = page.getByRole('dialog', { name: '设置' });
  await settings
    .getByTestId('role-matrix-row-coordinator')
    .locator('.routing-rule-model-select')
    .click();
  const coordinatorMenu = page.locator('.routing-rule-model-menu:visible');
  await expect(providerNamed(coordinatorMenu, 'Claude')).toBeVisible();
  await expect(coordinatorMenu).not.toContainText('用不了');
  await expect(await modelRow(coordinatorMenu, 'Claude', 'claude-haiku-4-5')).not.toHaveAttribute(
    'aria-disabled',
    'true',
  );
  await expect(await modelRow(coordinatorMenu, 'R3 网关', 'GPT-5.2')).not.toHaveAttribute(
    'aria-disabled',
    'true',
  );
  await page.keyboard.press('Escape');

  await page.goto('/app/settings/routing?scenario=routing-settings-pi-only&tab=routing');
  await page
    .getByRole('dialog', { name: '设置' })
    .locator('#route-coordinator .routing-rule-model-select')
    .click();
  const piOnly = page.locator('.routing-rule-model-menu');
  await expect(providerNamed(piOnly, 'Claude')).toBeVisible();
  await expect(await modelRow(piOnly, 'Claude', 'claude-haiku-4-5')).not.toHaveAttribute(
    'aria-disabled',
    'true',
  );
  await expect(await modelRow(piOnly, 'R3 网关', 'GPT-5.2')).not.toHaveAttribute(
    'aria-disabled',
    'true',
  );
});

test('rules that cannot run say why, say what 修复 does, and every one offers it', async ({
  page,
}) => {
  await page.goto('/app/settings/routing?scenario=routing-rule-issues&tab=routing');
  const issues = page.getByRole('dialog', { name: '设置' }).getByTestId('routing-rule-issues');
  await expect(issues.locator('[data-reason]')).toHaveCount(1);
  const coordinator = issues.getByTestId('routing-rule-issue-coordinator');
  await expect(coordinator).toContainText('Coordinator：服务商 R3 网关 没有 API key');
  await expect(coordinator).toContainText('修复会打开 R3 网关，在那里填上 API key。');
  await expect(coordinator.getByRole('link', { name: '修复 Coordinator' })).toBeVisible();
});

const FIX = {
  provider: 'relay',
  modelId: 'glm-5.3',
  thinkingLevel: null,
  machineId: null,
  expectedUpdatedAt: 1700,
};

async function mockIssue(
  page: import('@playwright/test').Page,
  patch: (body: unknown) => { status: number; body: unknown },
) {
  const seen = { gets: 0, patches: [] as unknown[] };
  await mockLive(page, { threads: [], messages: [] }, (path, route, json) => {
    const method = route.request().method();
    if (path === '/api/teams/t1/routing-settings') {
      seen.gets += 1;
      const fixed = seen.patches.length > 0 && seen.gets > 1;
      return json({
        rules: [],
        policies: [],
        ruleIssues: fixed
          ? []
          : [{ use: 'coordinator', reason: 'provider-no-key', provider: 'relay', suggested: FIX }],
      });
    }
    if (path === '/api/teams/t1/routing-rules/coordinator' && method === 'PATCH') {
      const body = route.request().postDataJSON();
      seen.patches.push(body);
      const reply = patch(body);
      return json(reply.body, reply.status);
    }
    if (path === '/api/teams/t1/machines') return json([]);
    if (path === '/api/teams/t1/model-sources')
      return json({
        sources: [
          {
            runtime: 'pi',
            provider: 'relay',
            providerLabel: 'domestic-proxy',
            installed: true,
            models: [{ id: 'glm-5.3', name: 'GLM-5.3' }],
          },
        ],
      });
    return undefined;
  });
  return seen;
}

test('the fix sends the suggested change as is and the warning leaves once the rule is fixed', async ({
  page,
}) => {
  const seen = await mockIssue(page, () => ({ status: 200, body: {} }));
  await page.goto('/app/settings/routing?tab=routing');
  const row = page.getByRole('dialog', { name: '设置' }).getByTestId('routing-rule-issue-coordinator');
  await expect(row).toContainText('Coordinator：服务商 domestic-proxy 没有 API key');
  await expect(row).toContainText('修复后改用 GLM-5.3 · domestic-proxy，并清空首选执行机、思考强度。');
  await row.getByTestId('routing-rule-fix-coordinator').click();
  await expect.poll(() => seen.patches).toEqual([FIX]);
  await expect(row).toHaveCount(0);
});

test('a rule changed since it was read reloads the settings and says so', async ({ page }) => {
  const seen = await mockIssue(page, () => ({
    status: 409,
    body: { error: 'routing rule changed since it was read' },
  }));
  await page.goto('/app/settings/routing?tab=routing');
  const row = page.getByRole('dialog', { name: '设置' }).getByTestId('routing-rule-issue-coordinator');
  await row.getByTestId('routing-rule-fix-coordinator').click();
  await expect(page.locator('[data-sonner-toast]').first()).toContainText(
    '这条规则刚被修改，已重新读取，请再次确认。',
  );
  await expect.poll(() => seen.gets).toBeGreaterThan(1);
});

test('adding, tuning and removing a frequently used model saves the whole list', async ({ page }) => {
  const puts: unknown[] = [];
  let models: unknown[] | null = null;
  await mockLive(page, { threads: [], messages: [] }, (path, route, json) => {
    const method = route.request().method();
    if (path === '/api/teams/t1/top-models' && method === 'GET') return json({ models });
    if (path === '/api/teams/t1/top-models' && method === 'PUT') {
      const body = route.request().postDataJSON() as { models: unknown[] };
      puts.push(body.models);
      models = body.models;
      return json({ models });
    }
    if (path === '/api/teams/t1/machines') return json([]);
    if (path === '/api/teams/t1/providers')
      return json({ presets: [], providers: [teamProvider('relay', 'domestic-proxy')] });
    if (path === '/api/teams/t1/model-sources')
      return json({
        sources: [
          {
            runtime: 'pi',
            provider: 'relay',
            providerLabel: 'domestic-proxy',
            installed: true,
            models: [
              { id: 'glm-5.3', name: 'GLM-5.3', thinkingLevels: ['low', 'high', 'max'] },
              { id: 'claude-opus-5', name: 'Claude Opus 5', thinkingLevels: [] },
            ],
          },
        ],
      });
    return undefined;
  });
  await page.goto('/app/settings/routing?tab=routing');
  const card = page.getByRole('dialog', { name: '设置' }).getByTestId('frequent-models');
  await expect(card.getByTestId('frequent-models-empty')).toBeVisible();
  await expect(card.locator('h2 + p')).toHaveCount(0);
  await expect(card.getByTestId('info-tip')).toHaveCount(0);
  await card.getByTestId('frequent-models-add').click();
  await page
    .getByTestId('frequent-models-add-picker')
    .getByTestId('model-option')
    .filter({ hasText: 'GLM-5.3' })
    .click();
  await expect
    .poll(() => puts)
    .toEqual([[{ provider: 'relay', modelId: 'glm-5.3', thinkingLevel: null }]]);
  const row = card.getByTestId('frequent-model-row');
  await expect(row).toContainText('GLM-5.3');
  const info = card.getByTestId('info-tip');
  const copy = 'Coordinator 只从这里挑选任务模型；你在聊天里点名其他模型时，它会先加进这里。';
  await expect(info).toHaveAccessibleName(copy);
  await info.hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText(copy);
  await expect(card.locator('h2 ~ p')).toHaveCount(0);
  await row.locator('.frequent-model-level').click();
  await expect(page.getByRole('option')).toHaveText(['默认', '低', '高', '最大']);
  await page.getByRole('option', { name: '高', exact: true }).click();
  await expect
    .poll(() => puts.at(-1))
    .toEqual([{ provider: 'relay', modelId: 'glm-5.3', thinkingLevel: 'high' }]);
  await row.getByRole('button', { name: '删除 GLM-5.3' }).click();
  await expect.poll(() => puts.at(-1)).toEqual([]);
  await expect(card.getByTestId('frequent-models-empty')).toBeVisible();
});

test('a stored Devin model shows available and the picker offers the Devin group', async ({
  page,
}) => {
  const puts: unknown[] = [];
  await mockLive(page, { threads: [], messages: [] }, (path, route, json) => {
    const method = route.request().method();
    if (path === '/api/teams/t1/top-models' && method === 'GET') {
      return json({
        models: [{ provider: 'devin', modelId: 'swe-2-high', thinkingLevel: null }],
      });
    }
    if (path === '/api/teams/t1/top-models' && method === 'PUT') {
      const body = route.request().postDataJSON() as { models: unknown[] };
      puts.push(body.models);
      return json({ models: body.models });
    }
    if (path === '/api/teams/t1/machines') return json([EXEC_MAC]);
    if (path === '/api/teams/t1/model-sources')
      return json({
        sources: [
          {
            runtime: 'devin',
            installed: true,
            hostname: 'exec-mac',
            machineId: 'm1',
            models: [
              {
                id: 'swe-2-high',
                name: 'SWE-2',
                thinkingLevels: ['medium', 'high', 'max'],
                thinkingDefault: 'high',
              },
              { id: 'swe-2-flash-medium', name: 'SWE-2 Flash' },
            ],
          },
        ],
      });
    return undefined;
  });
  await page.goto('/app/settings/routing?tab=routing');
  const card = page.getByRole('dialog', { name: '设置' }).getByTestId('frequent-models');
  const row = card.getByTestId('frequent-model-row');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('SWE-2');
  await expect(row).not.toHaveAttribute('data-unavailable', '');
  await row.locator('.frequent-model-level').click();
  await expect(page.getByRole('option')).toHaveText(['默认（高）', '中', '高', '最大']);
  await page.keyboard.press('Escape');
  await card.getByTestId('frequent-models-add').click();
  const menu = page.getByTestId('frequent-models-add-picker');
  await expect(providerNamed(menu, 'Devin')).toBeVisible();
  await (await modelRow(menu, 'Devin', 'SWE-2 Flash')).click();
  await expect
    .poll(() => puts.at(-1))
    .toEqual([
      { provider: 'devin', modelId: 'swe-2-high', thinkingLevel: null },
      { provider: 'devin', modelId: 'swe-2-flash-medium', thinkingLevel: null },
    ]);
  await expect(card.getByTestId('frequent-model-row').nth(1).locator('.frequent-model-level')).toHaveCount(0);
});

test('every model row on the Model page offers a thinking selector with a real choice or says who sets the level, never a bare dash (C25)', async ({
  page,
}) => {
  await page.goto('/app/settings/routing?scenario=routing-settings&tab=routing');
  const settings = page.getByRole('dialog', { name: '设置' });
  const rows = settings.locator('[data-testid="frequent-model-row"]:not([data-unavailable])');
  await expect(rows.first()).toBeVisible();
  const rowCount = await rows.count();
  for (let i = 0; i < rowCount; i += 1) {
    const slot = rows.nth(i).locator('[data-slot="frequent-model-thinking-slot"]');
    await expect(slot).not.toHaveText('—');
    await expect(slot.locator('.frequent-model-level, [data-slot="thinking-level-fixed"]')).toHaveCount(1);
  }
  const labels = settings.locator('[data-slot="thinking-level-fixed"]');
  const labelCount = await labels.count();
  for (let i = 0; i < labelCount; i += 1) {
    await expect(labels.nth(i)).toHaveText(/^(强度由 .+ 决定|未读到强度档位|Cairn 暂不能选它的强度)$/);
  }
  const selectors = settings.locator('.frequent-model-level, .routing-rule-level-select');
  const count = await selectors.count();
  expect(count).toBeGreaterThan(0);
  for (let i = 0; i < count; i += 1) {
    await selectors.nth(i).click();
    await expect(page.getByRole('option').nth(1)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('option')).toHaveCount(0);
  }
});

test('frequently used models support mouse drag and keyboard reordering with persistence and rollback', async ({
  page,
}) => {
  let models = [
    { provider: 'relay', modelId: 'glm-5.3', thinkingLevel: null },
    { provider: 'relay', modelId: 'claude-opus-5', thinkingLevel: null },
    { provider: 'relay', modelId: 'qwen-3', thinkingLevel: null },
  ];
  const saved: unknown[][] = [];
  let failPut = false;
  await mockLive(page, { threads: [], messages: [] }, (path, route, json) => {
    const method = route.request().method();
    if (path === '/api/teams/t1/top-models' && method === 'GET') return json({ models });
    if (path === '/api/teams/t1/top-models' && method === 'PUT') {
      const body = route.request().postDataJSON() as { models: typeof models };
      saved.push(body.models);
      if (failPut) return route.fulfill({ status: 500, body: '{"error":"boom"}' });
      models = body.models;
      return json({ models });
    }
    if (path === '/api/teams/t1/machines') return json([]);
    if (path === '/api/teams/t1/providers')
      return json({ presets: [], providers: [teamProvider('relay', 'domestic-proxy')] });
    if (path === '/api/teams/t1/model-sources')
      return json({
        sources: [
          {
            runtime: 'pi',
            provider: 'relay',
            providerLabel: 'domestic-proxy',
            installed: true,
            models: [
              { id: 'glm-5.3', name: 'GLM-5.3' },
              { id: 'claude-opus-5', name: 'Claude Opus 5' },
              { id: 'qwen-3', name: 'Qwen 3' },
            ],
          },
        ],
      });
    return undefined;
  });

  await page.goto('/app/settings/routing?tab=routing');
  const card = page.getByRole('dialog', { name: '设置' }).getByTestId('frequent-models');
  const rows = card.getByTestId('frequent-model-row');
  const rowIds = () =>
    rows.evaluateAll((els) => els.map((el) => el.getAttribute('data-model-key')));
  await expect.poll(rowIds).toEqual(['relay/glm-5.3', 'relay/claude-opus-5', 'relay/qwen-3']);

  const first = await rows.nth(0).boundingBox();
  const last = await rows.nth(2).boundingBox();
  if (first === null || last === null) throw new Error('frequent model rows not laid out');
  await page.mouse.move(last.x + 20, last.y + last.height / 2);
  await page.mouse.down();
  await page.mouse.move(last.x + 200, first.y - 100, { steps: 12 });
  const held = await rows.nth(2).boundingBox();
  expect(held?.x ?? 0).toBeCloseTo(last.x, 0);
  expect(held?.y ?? 0).toBeCloseTo(first.y, 0);
  await page.mouse.up();

  const moved = ['relay/qwen-3', 'relay/glm-5.3', 'relay/claude-opus-5'];
  await expect.poll(rowIds).toEqual(moved);
  await expect.poll(() => saved.length).toBe(1);

  await page.reload();
  await expect.poll(rowIds).toEqual(moved);

  const moveDownOnce = async () => {
    await expect(card.locator('[data-dragging="true"]')).toHaveCount(1);
    await card.evaluate(
      () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
    );
    await page.keyboard.press('ArrowDown');
    await expect(rows.nth(1)).toHaveAttribute('style', /translate3d\(0px, -/);
  };

  await rows.nth(0).getByTestId('frequent-model-drag-grip').focus();
  await page.keyboard.press('Space');
  await expect(card.locator('[data-dragging="true"]')).toHaveCount(1);
  await moveDownOnce();
  await page.keyboard.press('Space');
  const kbMoved = ['relay/glm-5.3', 'relay/qwen-3', 'relay/claude-opus-5'];
  await expect.poll(rowIds).toEqual(kbMoved);
  await expect.poll(() => saved.length).toBe(2);

  await rows.nth(0).getByTestId('frequent-model-drag-grip').focus();
  await page.keyboard.press('Space');
  await expect(card.locator('[data-dragging="true"]')).toHaveCount(1);
  await moveDownOnce();
  await page.keyboard.press('Escape');
  await expect(card).toBeVisible();
  await expect(card.locator('[data-dragging="true"]')).toHaveCount(0);
  await expect.poll(rowIds).toEqual(kbMoved);
  expect(saved).toHaveLength(2);

  failPut = true;
  await rows.nth(0).getByTestId('frequent-model-drag-grip').focus();
  await page.keyboard.press('Space');
  await expect(card.locator('[data-dragging="true"]')).toHaveCount(1);
  await moveDownOnce();
  await page.keyboard.press('Space');
  await expect(page.getByText('顺序未能保存，已恢复原来的顺序。')).toBeVisible();
  await expect.poll(rowIds).toEqual(kbMoved);
});

test('C24: post-drop 500ms rAF frames have zero snap-back bounce on frequent-models', async ({
  page,
}) => {
  let models = [
    { provider: 'relay', modelId: 'glm-5.3', thinkingLevel: null },
    { provider: 'relay', modelId: 'claude-opus-5', thinkingLevel: null },
    { provider: 'relay', modelId: 'qwen-3', thinkingLevel: null },
  ];
  await mockLive(page, { threads: [], messages: [] }, (path, route, json) => {
    const method = route.request().method();
    if (path === '/api/teams/t1/top-models' && method === 'GET') return json({ models });
    if (path === '/api/teams/t1/top-models' && method === 'PUT') {
      const body = route.request().postDataJSON() as { models: typeof models };
      models = body.models;
      return json({ models });
    }
    if (path === '/api/teams/t1/machines') return json([]);
    if (path === '/api/teams/t1/providers')
      return json({ presets: [], providers: [teamProvider('relay', 'domestic-proxy')] });
    if (path === '/api/teams/t1/model-sources')
      return json({
        sources: [
          {
            runtime: 'pi',
            provider: 'relay',
            providerLabel: 'domestic-proxy',
            installed: true,
            models: [
              { id: 'glm-5.3', name: 'GLM-5.3' },
              { id: 'claude-opus-5', name: 'Claude Opus 5' },
              { id: 'qwen-3', name: 'Qwen 3' },
            ],
          },
        ],
      });
    return undefined;
  });

  await page.goto('/app/settings/routing?tab=routing');
  const card = page.getByRole('dialog', { name: '设置' }).getByTestId('frequent-models');
  const rows = card.getByTestId('frequent-model-row');
  await expect(rows).toHaveCount(3);

  const firstBox = await rows.nth(0).boundingBox();
  const lastBox = await rows.nth(2).boundingBox();
  if (firstBox === null || lastBox === null) throw new Error('frequent model rows not laid out');

  await page.mouse.move(lastBox.x + 20, lastBox.y + lastBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(lastBox.x + 20, firstBox.y - 20, { steps: 12 });

  const draggedSelector = '[data-testid="frequent-model-row"][data-model-key="relay/qwen-3"]';
  await page.evaluate((sel) => {
    const frames: Array<{ t: number; top: number }> = [];
    let stop = false;
    Object.assign(window, { __freqDropFrames: frames, __stopFreqDropFrames: () => { stop = true; } });
    const t0 = performance.now();
    const tick = () => {
      const el = document.querySelector(sel);
      const top = el ? el.getBoundingClientRect().top : -1;
      frames.push({ t: performance.now() - t0, top });
      if (!stop && performance.now() - t0 < 520) {
        requestAnimationFrame(tick);
      }
    };
    requestAnimationFrame(tick);
  }, draggedSelector);

  await page.mouse.up();
  await page.waitForTimeout(540);

  const frames = await page.evaluate(() => {
    (Reflect.get(window, '__stopFreqDropFrames') as (() => void) | undefined)?.();
    return (Reflect.get(window, '__freqDropFrames') as Array<{ t: number; top: number }>) ?? [];
  });

  expect(frames.length).toBeGreaterThanOrEqual(10);
  const snapBackFrames = frames.filter((f) => Math.abs(f.top - firstBox.y) > 8);
  expect(
    snapBackFrames,
    `Expected 0 snap-back frames for frequent-models (targetY=${firstBox.y}, fromY=${lastBox.y}), got: ${JSON.stringify(snapBackFrames)}`,
  ).toEqual([]);
});

test('navigating to #route-coordinator opens flush at top without clipping SettingsCard top ring', async ({
  page,
}) => {
  await page.goto('/app/settings/routing?scenario=model-routing#route-coordinator');
  const settings = page.getByRole('dialog', { name: '设置' });
  const coordinator = settings.getByTestId('role-matrix-row-coordinator');
  await expect(coordinator).toBeVisible();
  await expect(coordinator).toHaveClass(/scroll-mt-4/);

  const layout = await settings.getByTestId('settings-body').evaluate((body) => {
    const scroller = body.querySelector('.overflow-y-auto');
    const card =
      body.querySelector('[data-testid="role-routing-matrix"]') ?? body.querySelector('.settings-card');
    if (scroller === null || card === null) return null;
    const scrollerRect = scroller.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    return {
      scrollTop: scroller.scrollTop,
      topGap: cardRect.top - scrollerRect.top,
    };
  });
  expect(layout).not.toBeNull();
  expect(layout?.scrollTop).toBe(0);
  expect(layout?.topGap ?? 0).toBeGreaterThanOrEqual(3);
});

test('a legacy compaction rule from the API is not rendered as a routing slot', async ({
  page,
}) => {
  await mockLive(page, { threads: [], messages: [] }, (path, route, json) => {
    if (path === '/api/teams/t1/routing-settings') {
      return json({
        rules: [
          {
            id: 'r1',
            teamId: 't1',
            use: 'coordinator',
            provider: 'relay',
            modelId: 'glm-5.3',
            thinkingLevel: null,
            machineId: null,
            requiredCapabilities: null,
            seededFromAgentId: null,
            createdAt: 1,
            updatedAt: 1,
          },
          {
            id: 'r2',
            teamId: 't1',
            use: 'compaction',
            provider: 'relay',
            modelId: 'glm-5.3',
            thinkingLevel: null,
            machineId: null,
            requiredCapabilities: null,
            seededFromAgentId: null,
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        policies: [],
        ruleIssues: [],
      });
    }
    if (path === '/api/teams/t1/machines') return json([]);
    if (path === '/api/teams/t1/model-sources') {
      return json({
        sources: [
          {
            runtime: 'pi',
            provider: 'relay',
            providerLabel: 'domestic-proxy',
            installed: true,
            models: [{ id: 'glm-5.3', name: 'GLM-5.3' }],
          },
        ],
      });
    }
    return undefined;
  });
  await page.goto('/app/settings/routing?tab=routing');
  const settings = page.getByRole('dialog', { name: '设置' });
  await expect(settings.getByTestId('role-matrix-row-compaction')).toHaveCount(0);
  await expect(settings.locator('#route-compaction')).toHaveCount(0);
  await expect(settings.getByTestId('role-matrix-row-coordinator')).toBeVisible();
});

test('project override rows reset coordinator overrides via PATCH, disable while pending, and hide section when empty', async ({
  page,
}) => {
  const patches: { id: string; body: unknown }[] = [];
  let projects = [
    {
      id: 'proj-1',
      name: 'cairn',
      teamId: 't1',
      repoKind: 'hosted',
      repoName: 'cairn',
      githubRepo: null,
      localPath: null,
      modelOverrides: {
        coordinator: { provider: 'relay', modelId: 'glm-5.3', thinkingLevel: null },
      },
    },
    {
      id: 'proj-2',
      name: 'docs',
      teamId: 't1',
      repoKind: 'hosted',
      repoName: 'docs',
      githubRepo: null,
      localPath: null,
      modelOverrides: {
        coordinator: { provider: 'relay', modelId: 'glm-5.3', thinkingLevel: null },
      },
    },
    {
      id: 'proj-3',
      name: 'plain',
      teamId: 't1',
      repoKind: 'hosted',
      repoName: 'plain',
      githubRepo: null,
      localPath: null,
    },
  ];
  let releaseFirstPatch: (() => void) | null = null;
  await mockLive(page, { threads: [], messages: [] }, (path, route, json) => {
    const method = route.request().method();
    if (path === '/api/projects' && method === 'GET') {
      return json(projects);
    }
    const patchMatch = /^\/api\/projects\/([^/]+)$/.exec(path);
    if (patchMatch !== null && method === 'PATCH') {
      const id = patchMatch[1] ?? '';
      const body = route.request().postDataJSON() as {
        modelOverrides?: { coordinator?: unknown };
      };
      patches.push({ id, body });
      const respond = () => {
        projects = projects.map((p) =>
          p.id === id
            ? {
                ...p,
                modelOverrides: {
                  ...p.modelOverrides,
                  coordinator: body.modelOverrides?.coordinator ?? null,
                },
              }
            : p,
        );
        const updated = projects.find((p) => p.id === id);
        return json(updated ?? {});
      };
      if (patches.length === 1) {
        return new Promise<void>((resolve) => {
          releaseFirstPatch = () => {
            void respond().then(resolve);
          };
        });
      }
      return respond();
    }
    if (path === '/api/teams/t1/model-sources') {
      return json({
        sources: [
          {
            runtime: 'pi',
            provider: 'relay',
            providerLabel: 'domestic-proxy',
            installed: true,
            models: [{ id: 'glm-5.3', name: 'GLM-5.3' }],
          },
        ],
      });
    }
    return undefined;
  });

  await page.goto('/app/settings/routing?tab=routing');
  const settings = page.getByRole('dialog', { name: '设置' });
  const overrides = settings.getByTestId('routing-project-overrides');
  await expect(overrides).toBeVisible();
  await overrides.getByRole('button', { name: /2 个项目单独设置了模型/ }).click();

  const resetButtons = overrides.getByTestId('project-override-reset');
  await expect(resetButtons).toHaveCount(2);
  await expect(resetButtons.nth(0)).toHaveAccessibleName('重置 cairn 的模型设置');
  await expect(resetButtons.nth(1)).toHaveAccessibleName('重置 docs 的模型设置');
  const box = await resetButtons.nth(0).boundingBox();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(24);

  await resetButtons.nth(0).click();
  await expect(resetButtons.nth(0)).toBeDisabled();
  await expect.poll(() => patches).toEqual([
    { id: 'proj-1', body: { modelOverrides: { coordinator: null } } },
  ]);
  releaseFirstPatch?.();

  await expect(resetButtons).toHaveCount(1);
  await expect(overrides).toContainText('1 个项目单独设置了模型');
  await expect(overrides.getByRole('link', { name: '项目设置' })).toHaveCount(1);

  await resetButtons.nth(0).click();
  await expect.poll(() => patches).toEqual([
    { id: 'proj-1', body: { modelOverrides: { coordinator: null } } },
    { id: 'proj-2', body: { modelOverrides: { coordinator: null } } },
  ]);
  await expect(overrides).toHaveCount(0);
});

test('project override reset keeps row and shows toast when PATCH fails', async ({ page }) => {
  await mockLive(page, { threads: [], messages: [] }, (path, route, json) => {
    const method = route.request().method();
    if (path === '/api/projects' && method === 'GET') {
      return json([
        {
          id: 'proj-1',
          name: 'cairn',
          teamId: 't1',
          repoKind: 'hosted',
          repoName: 'cairn',
          githubRepo: null,
          localPath: null,
          modelOverrides: {
            coordinator: { provider: 'relay', modelId: 'glm-5.3', thinkingLevel: null },
          },
        },
      ]);
    }
    if (path === '/api/projects/proj-1' && method === 'PATCH') {
      return json({ error: 'boom' }, 500);
    }
    if (path === '/api/teams/t1/model-sources') {
      return json({
        sources: [
          {
            runtime: 'pi',
            provider: 'relay',
            providerLabel: 'domestic-proxy',
            installed: true,
            models: [{ id: 'glm-5.3', name: 'GLM-5.3' }],
          },
        ],
      });
    }
    return undefined;
  });

  await page.goto('/app/settings/routing?tab=routing');
  const settings = page.getByRole('dialog', { name: '设置' });
  const overrides = settings.getByTestId('routing-project-overrides');
  await overrides.getByRole('button', { name: /1 个项目单独设置了模型/ }).click();

  const resetBtn = overrides.getByTestId('project-override-reset');
  await expect(resetBtn).toBeVisible();
  await resetBtn.click();

  await expect(page.locator('[data-sonner-toast]').first()).toContainText('保存失败，请重试。');
  await expect(resetBtn).toBeEnabled();
  await expect(overrides).toContainText('cairn');
});

test('remote access: the empty state does not point at a switch that is not on the page', async ({
  page,
}) => {
  await page.goto('/app/settings/remote?scenario=01');
  const empty = page.getByTestId('remote-routes-empty');
  await expect(empty).toBeVisible();
  await expect(page.getByTestId('remote-access-switch')).toHaveCount(0);
  await expect(empty).not.toContainText('开关');
});

test('S6: 800px Model routing wraps cleanly without clipping and empty FrequentModels renders unboxed', async ({
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 844 });
  await page.goto('/app/settings/routing?scenario=01&tab=routing');
  const settings = page.getByRole('dialog', { name: '设置' });
  const empty = settings.getByTestId('frequent-models-empty');
  await expect(empty).toBeVisible();
  expect(
    await empty.evaluate((el) => el.closest('[data-slot="card"]') !== null),
  ).toBe(false);

  await page.goto('/app/settings/routing?scenario=model-routing&tab=routing');
  const coordinator = page
    .getByRole('dialog', { name: '设置' })
    .getByTestId('role-matrix-row-coordinator');
  await expect(coordinator).toBeVisible();
  const box = await coordinator.boundingBox();
  expect(box).not.toBeNull();
  const overflow = await coordinator.evaluate(
    (el) => el.scrollWidth > el.clientWidth + 1 || document.documentElement.scrollWidth > window.innerWidth + 1,
  );
  expect(overflow).toBe(false);
});

const SOURCE_R3 = {
  runtime: 'pi',
  provider: 'r3-gateway',
  providerLabel: 'R3 网关',
  installed: true,
  hostname: 'omarchy',
  models: [
    { id: 'gpt-5.2', name: 'GPT-5.2' },
    { id: 'claude-opus-4-5', name: 'Claude Opus 4.5' },
    {
      id: 'deepseek-v4.1-flash-super-long-context-ultra-2026-11-30',
      name: 'deepseek-v4.1-flash-super-long-context-ultra-2026-11-30',
    },
  ],
};

const SOURCE_CC = {
  runtime: 'claude-code',
  installed: true,
  hostname: 'mea-workstation',
  machineId: 'm1',
  models: [{ id: 'claude-sonnet-5', name: 'claude-sonnet-5' }],
};

const SOURCE_DEVIN = {
  runtime: 'devin',
  installed: true,
  hostname: 'mea-workstation',
  machineId: 'm1',
  models: [{ id: 'swe-2-1-medium', name: 'SWE-2.1' }],
};

test('import by provider lists the Settings providers, counts only addable models, deduplicates on PUT, supports import all and undo, and rolls back on failure', async ({
  page,
}) => {
  type TopModelItem = { provider: string; modelId: string; thinkingLevel: string | null };
  let models: TopModelItem[] = [
    { provider: 'relay', modelId: 'glm-5.3', thinkingLevel: 'high' },
    { provider: 'already-full', modelId: 'only-one', thinkingLevel: null },
  ];
  let failPut = false;
  const puts: TopModelItem[][] = [];
  await mockLive(page, { threads: [], messages: [] }, (path, route, json) => {
    const method = route.request().method();
    if (path === '/api/teams/t1/top-models' && method === 'GET') {
      return json({ models, updatedAt: puts.length + 1 });
    }
    if (path === '/api/teams/t1/top-models' && method === 'PUT') {
      const body = route.request().postDataJSON() as { models: TopModelItem[] };
      if (failPut) {
        return json({ error: 'save failed' }, 500);
      }
      puts.push(body.models);
      models = body.models;
      return json({ models, updatedAt: puts.length + 1 });
    }
    if (path === '/api/teams/t1/machines') return json([EXEC_MAC]);
    if (path === '/api/teams/t1/providers')
      return json({
        presets: [],
        providers: [
          teamProvider('relay', 'Domestic Proxy'),
          teamProvider('already-full', 'Already Full Provider'),
          teamProvider('empty-provider', 'Empty Provider'),
          teamProvider('unconfigured', 'Unconfigured Provider'),
        ],
      });
    if (path === '/api/teams/t1/model-sources') {
      return json({
        sources: [
          {
            runtime: 'pi',
            provider: 'relay',
            providerLabel: 'Domestic Proxy',
            installed: true,
            runnable: true,
            hostname: 'exec-mac',
            models: [
              { id: 'glm-5.3', name: 'GLM-5.3' },
              { id: 'qwen-3', name: 'Qwen 3' },
              { id: 'dead-1', name: 'Dead Model', liveness: 'dead' },
            ],
          },
          {
            runtime: 'pi',
            provider: 'already-full',
            providerLabel: 'Already Full Provider',
            installed: true,
            runnable: true,
            hostname: 'exec-mac',
            models: [{ id: 'only-one', name: 'Only One' }],
          },
          {
            runtime: 'pi',
            provider: 'empty-provider',
            providerLabel: 'Empty Provider',
            installed: true,
            runnable: true,
            hostname: 'exec-mac',
            models: [],
          },
          {
            runtime: 'pi',
            provider: 'unconfigured',
            providerLabel: 'Unconfigured Provider',
            installed: true,
            runnable: false,
            hostname: 'exec-mac',
            models: [{ id: 'nope-1', name: 'Nope 1' }],
          },
          {
            runtime: 'claude-code',
            installed: true,
            hostname: 'exec-mac',
            machineId: 'm1',
            auth: { state: 'not-logged-in' },
            models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }],
          },
          {
            runtime: 'antigravity',
            installed: false,
            hostname: 'exec-mac',
            machineId: 'm1',
            models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
          },
          {
            runtime: 'devin',
            installed: true,
            runnable: true,
            hostname: 'exec-mac',
            machineId: 'm1',
            models: [
              { id: 'swe-2-1-medium', name: 'SWE-2.1' },
              { id: 'swe-2-flash-medium', name: 'SWE-2 Flash' },
            ],
          },
        ],
      });
    }
    return undefined;
  });

  await page.goto('/app/settings/routing?tab=routing');
  const card = page.getByRole('dialog', { name: '设置' }).getByTestId('frequent-models');
  await expect(card.getByTestId('frequent-model-row')).toHaveCount(2);

  await card.getByTestId('frequent-models-add').click();
  const menu = page.getByTestId('frequent-models-add-picker');
  await expect(menu).toBeVisible();
  const importAll = menu.getByTestId('frequent-models-import-all');
  await expect(importAll).toContainText('全部添加');
  await expect(importAll).toContainText('3 个模型');
  await expect(menu.getByTestId('model-provider')).toHaveText([
    'Claude',
    'Codex',
    /^Devin\s*2$/,
    'OpenCode',
    'Antigravity',
    'CodeBuddy',
    /^Domestic Proxy\s*1$/,
    'Already Full Provider',
    'Empty Provider',
    'Unconfigured Provider',
  ]);

  await menu.getByTestId('model-provider').filter({ hasText: 'Devin' }).click();
  await expect(menu.getByTestId('model-provider-action')).toHaveText('全部添加（2 个）');
  await menu.getByTestId('model-provider-action').click();
  await expect
    .poll(() => puts.at(-1))
    .toEqual([
      { provider: 'relay', modelId: 'glm-5.3', thinkingLevel: 'high' },
      { provider: 'already-full', modelId: 'only-one', thinkingLevel: null },
      { provider: 'devin', modelId: 'swe-2-1-medium', thinkingLevel: null },
      { provider: 'devin', modelId: 'swe-2-flash-medium', thinkingLevel: null },
    ]);
  await expect(card.getByTestId('frequent-model-row')).toHaveCount(4);

  const devinToast = page.locator('[data-sonner-toast]', { hasText: '已从 Devin 导入 2 个模型' });
  await expect(devinToast).toBeVisible();
  await devinToast.locator('button', { hasText: '撤销' }).click();
  await expect
    .poll(() => puts.at(-1))
    .toEqual([
      { provider: 'relay', modelId: 'glm-5.3', thinkingLevel: 'high' },
      { provider: 'already-full', modelId: 'only-one', thinkingLevel: null },
    ]);
  await expect(card.getByTestId('frequent-model-row')).toHaveCount(2);

  await card.getByTestId('frequent-models-add').click();
  await page.getByTestId('frequent-models-import-all').click();
  await expect
    .poll(() => puts.at(-1))
    .toEqual([
      { provider: 'relay', modelId: 'glm-5.3', thinkingLevel: 'high' },
      { provider: 'already-full', modelId: 'only-one', thinkingLevel: null },
      { provider: 'relay', modelId: 'qwen-3', thinkingLevel: null },
      { provider: 'devin', modelId: 'swe-2-1-medium', thinkingLevel: null },
      { provider: 'devin', modelId: 'swe-2-flash-medium', thinkingLevel: null },
    ]);
  await expect(card.getByTestId('frequent-model-row')).toHaveCount(5);
  await expect(card.getByTestId('frequent-models-add')).toBeDisabled();

  const allToast = page.locator('[data-sonner-toast]', { hasText: '已导入全部 3 个可用模型' });
  await expect(allToast).toBeVisible();
  await allToast.locator('button', { hasText: '撤销' }).click();
  await expect(card.getByTestId('frequent-model-row')).toHaveCount(2);
  await expect(card.getByTestId('frequent-models-add')).toBeEnabled();

  failPut = true;
  await card.getByTestId('frequent-models-add').click();
  const retryMenu = page.getByTestId('frequent-models-add-picker');
  await retryMenu.getByTestId('model-provider').filter({ hasText: 'Devin' }).click();
  await retryMenu.getByTestId('model-provider-action').click();
  await expect(
    page.locator('[data-sonner-toast]', { hasText: '保存失败，请重试。' }),
  ).toBeVisible();
  await expect(
    page.locator('[data-sonner-toast]', { hasText: '已从 Devin 导入' }),
  ).toHaveCount(0);
  await expect(card.getByTestId('frequent-model-row')).toHaveCount(2);
});

test('the add-model picker renders cleanly at 1440px and 800px in light and dark modes without horizontal overflow', async ({
  page,
}) => {
  const combos = [
    { width: 1440, height: 900, colorScheme: 'light' as const },
    { width: 1440, height: 900, colorScheme: 'dark' as const },
    { width: 800, height: 844, colorScheme: 'light' as const },
    { width: 800, height: 844, colorScheme: 'dark' as const },
  ];
  for (const combo of combos) {
    await page.setViewportSize({ width: combo.width, height: combo.height });
    await page.emulateMedia({ colorScheme: combo.colorScheme });
    await page.goto('/app/settings/routing?scenario=routing-settings&tab=routing');
    const card = page.getByRole('dialog', { name: '设置' }).getByTestId('frequent-models');
    await expect(card.getByTestId('frequent-models-add')).toBeVisible();
    const overflow = await card.evaluate(
      (el) =>
        el.scrollWidth > el.clientWidth + 1 ||
        document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    expect(overflow, `${combo.width}px ${combo.colorScheme}`).toBe(false);
    await card.getByTestId('frequent-models-add').click();
    const menu = page.getByTestId('frequent-models-add-picker');
    await expect(menu).toBeVisible();
    const menuBox = await menu.boundingBox();
    expect(menuBox).not.toBeNull();
    if (menuBox !== null) {
      expect(menuBox.x).toBeGreaterThanOrEqual(0);
      expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(combo.width + 1);
    }
    await page.keyboard.press('Escape');
  }
});


test('a long Doubao catalog scrolls inside the model browser with search and provider still visible', async ({
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 600 });
  const models = Array.from({ length: 21 }, (_, i) => ({ id: String(i), name: `Doubao ${i}` }));
  const mac = {
    id: 'm-mac',
    name: 'mac',
    online: true,
    capabilities: {
      accounts: {
        doubao: { activeAccountId: 'db-1', accounts: [{ id: 'db-1', label: '豆包', state: 'signed-in', paused: false }] },
      },
    },
  };
  await mockLive(page, { threads: [], messages: [], machines: [mac] }, (path, _route, json) => {
    if (path === '/api/teams/t1/model-sources')
      return json({
        sources: [
          {
            runtime: 'acp',
            provider: 'acp:doubao',
            providerLabel: '豆包',
            installed: true,
            runnable: true,
            hostname: 'mac',
            models,
          },
        ],
      });
    return undefined;
  });
  await page.goto('/app/settings/routing?tab=routing');
  await page.locator('.routing-rule-model-select').click();
  const menu = page.getByTestId('model-browser');
  const provider = providerNamed(menu, '豆包');
  await provider.click();
  const rows = menu.getByTestId('model-option');
  await expect(rows).toHaveCount(models.length);
  const list = menu.getByTestId('model-list');
  await list.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(rows.last()).toBeInViewport({ ratio: 0.95, timeout: 2000 });
  await expect(menu.getByTestId('model-search')).toBeInViewport({ ratio: 0.95 });
  await expect(provider).toBeInViewport({ ratio: 0.95 });
});
