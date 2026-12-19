import { expect, type Locator, type Page, test } from '@playwright/test';
import { mockLive, TASK, THREAD } from './chief-home-mock.js';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const BACKGROUND_STREAM = 'chief-virtual-rows';

interface ShiftRecord {
  value: number;
  hadRecentInput: boolean;
  sources: string[];
}

async function relativeY(locator: Locator): Promise<number> {
  return locator.evaluate((el) => {
    let scrollOffset = window.scrollY;
    let cur = el.parentElement;
    while (cur !== null) {
      scrollOffset += cur.scrollTop;
      cur = cur.parentElement;
    }
    return el.getBoundingClientRect().top + scrollOffset;
  });
}

async function waitForFiniteAnimations(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const finite = document
      .getAnimations()
      .filter((a) => a.timeline === document.timeline && a.effect?.getComputedTiming().iterations !== Number.POSITIVE_INFINITY);
    await Promise.all(finite.map((a) => a.finished.catch(() => {})));
  });
}

async function waitForQuiescentLayout(below: Locator): Promise<void> {
  await below.evaluate(
    (el) =>
      new Promise<void>((resolve) => {
        const QUIET_FRAMES = 15;
        const GIVE_UP_FRAMES = 600;
        const snapshot = () =>
          `${el.getBoundingClientRect().top + window.scrollY}|${document.documentElement.scrollHeight}`;
        let last = snapshot();
        let quiet = 0;
        let frames = 0;
        const tick = () => {
          const now = snapshot();
          quiet = now === last ? quiet + 1 : 0;
          last = now;
          frames += 1;
          if (quiet >= QUIET_FRAMES || frames >= GIVE_UP_FRAMES) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
  );
}

async function expectNoLayoutShift(
  page: Page,
  below: Locator,
  label: string,
  trigger: () => Promise<void>,
): Promise<void> {
  await expect(below, `C34: ${label} anchor should be visible before trigger`).toBeVisible();
  await waitForFiniteAnimations(page);
  await waitForQuiescentLayout(below);
  const beforeY = await relativeY(below);

  await page.evaluate(() => {
    const w = window as unknown as {
      __c34Observer?: PerformanceObserver;
      __c34Shifts?: ShiftRecord[];
    };
    w.__c34Observer?.disconnect();
    w.__c34Shifts = [];
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const shift = entry as PerformanceEntry & {
          value?: number;
          hadRecentInput?: boolean;
          sources?: { node?: Element | null }[];
        };
        w.__c34Shifts?.push({
          value: shift.value ?? 0,
          hadRecentInput: shift.hadRecentInput ?? false,
          sources: (shift.sources ?? []).map(
            (s) =>
              s.node?.getAttribute('data-testid') ??
              s.node?.getAttribute('data-slot') ??
              s.node?.tagName.toLowerCase() ??
              'unknown',
          ),
        });
      }
    });
    observer.observe({ type: 'layout-shift', buffered: false });
    w.__c34Observer = observer;
  });

  await trigger();

  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );

  const shifts = await page.evaluate(() => {
    const w = window as unknown as {
      __c34Observer?: PerformanceObserver;
      __c34Shifts?: ShiftRecord[];
    };
    const obs = w.__c34Observer;
    if (obs) {
      for (const entry of obs.takeRecords()) {
        const shift = entry as PerformanceEntry & {
          value?: number;
          hadRecentInput?: boolean;
          sources?: { node?: Element | null }[];
        };
        w.__c34Shifts?.push({
          value: shift.value ?? 0,
          hadRecentInput: shift.hadRecentInput ?? false,
          sources: (shift.sources ?? []).map(
            (s) =>
              s.node?.getAttribute('data-testid') ??
              s.node?.getAttribute('data-slot') ??
              s.node?.tagName.toLowerCase() ??
              'unknown',
          ),
        });
      }
      obs.disconnect();
    }
    return (w.__c34Shifts ?? []).filter((s) => !s.hadRecentInput);
  });

  const relevantShifts = shifts.filter(
    (s) => s.sources.length === 0 || s.sources.some((src) => src !== BACKGROUND_STREAM),
  );
  const cls = relevantShifts.reduce((sum, s) => sum + s.value, 0);
  const sources = [...new Set(relevantShifts.flatMap((s) => s.sources))];
  const afterY = await relativeY(below);
  console.log(`[C34] ${label}: cls=${cls.toFixed(4)} deltaY=${(afterY - beforeY).toFixed(2)}`);
  expect(
    cls,
    `C34: ${label} triggered layout shift (CLS=${cls.toFixed(4)}, sources=${sources.join(', ')})`,
  ).toBe(0);
  expect(
    afterY,
    `C34: ${label} moved content below from y=${beforeY} to y=${afterY}`,
  ).toBe(beforeY);
}

function registerC34Suite(mode: 'desktop' | 'mobile') {
  test('Coordinator composer: unsent mark, running turn, context meter and tooltip never shift toolbar', async ({
    page,
  }) => {
    let releaseSend!: () => void;
    const sendHeld = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    let releaseChief!: () => void;
    const chiefHeld = new Promise<void>((resolve) => {
      releaseChief = resolve;
    });
    await mockLive(
      page,
      { threads: [THREAD], messages: [{ id: 'm1', role: 'user', content: 'hi', createdAt: 10 }] },
      (path, route, json) => {
        if (path === '/api/teams/t1/chief/threads' && route.request().method() === 'GET') {
          return json([{ ...THREAD, activeRun: { phase: 'chief' } }]);
        }
        if (path === '/api/teams/t1/chief') {
          const hasThread = new URL(route.request().url()).searchParams.has('threadId');
          const body = {
            chief: {
              id: 'chief-u1-t1',
              userId: 'u1',
              teamId: 't1',
              agent: { agentId: 'agent-1' },
              lastTurnAt: null,
              createdAt: 0,
              tz: null,
            },
            agentActor: { id: 'agent-1', displayName: 'r5-scribe', modelId: 'claude-sonnet-5' },
            context: { tokens: 24_000, contextWindow: 200_000 },
            watches: [],
            wakes: [],
          };
          return hasThread ? chiefHeld.then(() => json(body)) : json(body);
        }
        if (path === `/api/conversations/${THREAD.id}/messages` && route.request().method() === 'POST') {
          return sendHeld.then(() => json({ error: 'boom' }, 500));
        }
        return undefined;
      },
    );

    await page.goto('/app');
    const chiefHome = page.getByTestId('home-c');
    const plus = chiefHome.getByTestId('composer-plus');
    const composer = chiefHome.getByTestId('chief-composer-input');
    await expect(composer).toBeVisible();
    await expect(chiefHome.getByTestId('chief-composer-block')).toHaveAttribute('data-turn', 'active');
    await expect(chiefHome.getByTestId('chief-composer-stop')).toBeVisible();
    const home = mode === 'mobile' ? page.getByRole('menu') : chiefHome;

    releaseChief();

    await expectNoLayoutShift(page, plus, 'Coordinator composer running turn state settling', async () => {
      await delay(600);
      await page.evaluate((id) => {
        const w = window as unknown as { __es: { url: string; emit: (ev: unknown) => void }[] };
        w.__es.find((es) => es.url.includes(`/api/conversations/${id}/stream`))?.emit({
          type: 'step',
          step: { id: 'ask', status: 'done' },
        });
      }, THREAD.id);
      await delay(100);
    });

    await expectNoLayoutShift(
      page,
      plus,
      'Coordinator composer send failure marks the message unsent',
      async () => {
        await composer.fill('Failing message');
        await composer.press('Enter');
        await delay(650);
        releaseSend();
        await expect(chiefHome.getByTestId('user-msg-retry')).toBeVisible();
      },
    );

    await expectNoLayoutShift(page, chiefHome.locator('.chief-composer'), 'Coordinator composer plus tooltip', async () => {
      await plus.hover();
      await delay(700);
    });
  });

  test('Coordinator composer: quick-reply hover preview does not shift toolbar', async ({ page }) => {
    await page.goto('/app?scenario=chief-quick-replies');
    const home = page.getByTestId('home-c');
    const plus = home.getByTestId('composer-plus');
    const quick = home.getByTestId('chief-quick-reply').first();
    await expect(quick).toBeVisible();
    await expect(plus).toBeVisible();

    await expectNoLayoutShift(page, plus, 'Coordinator quick-reply hover preview', async () => {
      await quick.hover();
      await delay(650);
    });
  });

  test('settings account: server version loading keeps rows below steady', async ({
    page,
  }) => {
    let releaseVersion!: () => void;
    const versionHeld = new Promise<void>((resolve) => {
      releaseVersion = resolve;
    });
    await mockLive(page, { threads: [], messages: [] }, (path, _route, json) => {
      if (path === '/api/server/version') {
        return versionHeld.then(() => json({ version: '0.1.774', commit: 'abcdef1' }));
      }
      return undefined;
    });

    await page.goto('/app/settings/account');
    await page.getByTestId('account-appearance').waitFor();

    await expectNoLayoutShift(
      page,
      page.getByTestId('account-appearance'),
      'settings footer server version loading -> loaded',
      async () => {
        await delay(600);
        releaseVersion();
        await expect(page.getByTestId('server-version')).toHaveAttribute('aria-busy', 'false');
      },
    );
  });

  test('settings routing: provider test-all and rule save failure never shift rows below', async ({
    page,
  }) => {
    const providerRecord = {
      kind: 'custom',
      providerId: 'relay-fixture',
      label: 'Relay connection',
      baseUrl: 'https://gateway.example.invalid/v1',
      api: 'openai-completions',
      authHeader: false,
      compat: {},
      models: [{ id: 'small-model', name: 'Small model' }],
      id: 'prov-relay',
      createdBy: 'u1',
      createdAt: 1,
      updatedAt: 1,
      configurationFingerprint: 'a'.repeat(32),
    };
    await mockLive(page, { threads: [], messages: [] }, (path, route, json) => {
      if (path === '/api/teams/t1/providers') {
        return json({ presets: [], providers: [providerRecord], canTestConnection: true });
      }
      if (path === '/api/teams/t1/model-sources') {
        return json({
          sources: [
            {
              runtime: 'claude-code',
              installed: true,
              hostname: 'runner-1',
              machineId: 'm1',
              models: [{ id: 'claude-sonnet-5-5', name: 'claude-sonnet-5-5', slot: 'sonnet' }],
            },
          ],
        });
      }
      if (path === '/api/teams/t1/providers/prov-relay/test') {
        return delay(650).then(() =>
          json({
            configurationFingerprint: providerRecord.configurationFingerprint,
            status: 'failed',
            reason: 'failed',
            failure: 'not-found',
            httpStatus: 404,
            detail: 'not found',
            latencyMs: null,
          }),
        );
      }
      if (path.startsWith('/api/teams/t1/routing-rules/') && route.request().method() === 'PATCH') {
        return delay(650).then(() => json({ error: 'save failed' }, 500));
      }
      return undefined;
    });

    await page.goto('/app/settings/routing');
    await page.getByTestId('provider-instance').filter({ hasText: 'Relay connection' }).click();
    const editor = page.getByTestId('provider-editor');
    await expect(editor.getByTestId('provider-test-all')).toBeVisible();
    const addButton = page.getByTestId('routing-add-provider');
    await expectNoLayoutShift(page, addButton, 'routing provider test-all loading -> failed popover', async () => {
      await editor.getByTestId('provider-test-all').click();
      await expect(page.getByTestId('model-test-result')).toHaveAttribute('data-phase', 'failed');
    });
    await page.keyboard.press('Escape');

    await page.getByTestId('routing-tab-routing').click();
    const freq = page.getByTestId('frequent-models');
    await expectNoLayoutShift(page, freq, 'routing rule save failure toast', async () => {
      await page.getByTestId('role-matrix-row-coordinator').locator('.routing-rule-model-select').click();
      await page.locator('.routing-rule-model-menu').getByTestId('model-option').first().click();
      await expect(page.locator('[data-sonner-toast]').filter({ hasText: '保存失败，请重试。' })).toBeVisible();
    });
  });

  test('settings mcp: OAuth connect loading and failure keep catalog rows below steady', async ({
    page,
  }) => {
    let releaseOAuth!: () => void;
    const oauthHeld = new Promise<void>((resolve) => {
      releaseOAuth = resolve;
    });
    await mockLive(page, { threads: [], messages: [] }, (path, route, json) => {
      if (path === '/api/teams/t1/mcp-connectors') return json([]);
      if (path === '/api/teams/t1/mcp-connectors/github') {
        return json({ available: false, installUrl: null, connectionReady: false });
      }
      if (path === '/api/teams/t1/mail/accounts') return json({ accounts: [] });
      if (path === '/api/teams/t1/mcp-connectors/oauth/start' && route.request().method() === 'POST') {
        return oauthHeld.then(() => json({ error: 'bad gateway' }, 502));
      }
      return undefined;
    });

    const toolkits = page.waitForResponse((res) => res.url().includes('/data/composio/toolkits.json'));
    await page.goto('/app/settings/mcp');
    await toolkits;
    const catalog = page.getByTestId('mcp-catalog');
    const nextRow = catalog.locator('[data-connector-card="Linear"] + *');
    await expect(nextRow).toBeVisible();

    await expectNoLayoutShift(
      page,
      nextRow,
      'mcp OAuth start loading + failure',
      async () => {
        await catalog.getByRole('button', { name: '接入 Linear' }).click();
        await delay(650);
        releaseOAuth();
        await expect(catalog.getByRole('button', { name: '接入 Linear' })).toBeEnabled();
        await expect(page.locator('[data-sonner-toast]').filter({ hasText: '未能连接 Linear' })).toBeVisible();
      },
    );
  });

  test(`project settings (${mode}): repo validation and branch load error fill their fields' own lines without shifting layout`, async ({
    page,
  }) => {
    let releaseBranches!: () => void;
    const branchesHeld = new Promise<void>((resolve) => {
      releaseBranches = resolve;
    });
    await mockLive(
      page,
      {
        threads: [],
        messages: [],
        projects: [
          {
            id: 'proj-1',
            name: 'cairn',
            teamId: 't1',
            repoKind: 'github',
            githubRepo: 'octo/cairn',
          },
        ],
      },
      (path, _route, json) => {
        if (path === '/api/projects/proj-1/branches') {
          return branchesHeld.then(() => json({ error: 'branches failed' }, 500));
        }
        return undefined;
      },
    );

    await page.goto('/app/project/proj-1/settings');
    const input = page.getByRole('textbox', { name: 'GitHub 仓库（owner/repo）' });
    const branchRow = page.locator('[data-settings-label="目标分支"]');
    const branchTrigger = page.getByTestId('project-base-branch');
    const archiveBtn = page.getByTestId('project-archive');
    await expect(input).toBeVisible();
    await expect(branchRow).toBeVisible();
    await expect(branchTrigger).toBeVisible();
    await expect(archiveBtn).toBeVisible();

    await waitForFiniteAnimations(page);
    const inputBefore = await input.boundingBox();
    expect(inputBefore).not.toBeNull();

    await expectNoLayoutShift(page, branchRow, `project settings invalid github repo validation (${mode})`, async () => {
      await input.fill('invalid-repo');
      await input.press('Enter');
      await expect(
        page.getByRole('alert').filter({ hasText: 'GitHub 仓库格式应为 owner/repo。' }),
      ).toBeVisible();
    });

    await waitForFiniteAnimations(page);
    const repoAlert = page.getByRole('alert').filter({ hasText: 'GitHub 仓库格式应为 owner/repo。' });
    // The error fills its field's own line in the row, not a bubble floating outside the window.
    await expect(page.locator('[data-settings-label="仓库"]').getByRole('alert')).toHaveText(
      'GitHub 仓库格式应为 owner/repo。',
    );
    await expect(page.locator('[data-slot="popover-content"]')).toHaveCount(0);
    const inputAfter = await input.boundingBox();
    const repoAlertBox = await repoAlert.boundingBox();
    expect(inputAfter).not.toBeNull();
    expect(repoAlertBox).not.toBeNull();
    expect(
      inputAfter!.x,
      `C34: project settings repo input shifted sideways at ${mode} from x=${inputBefore!.x} to x=${inputAfter!.x}`,
    ).toBe(inputBefore!.x);
    expect(
      inputAfter!.width,
      `C34: project settings repo input shrank at ${mode} from w=${inputBefore!.width} to w=${inputAfter!.width}`,
    ).toBe(inputBefore!.width);
    expect(
      repoAlertBox!.y,
      `C34: project settings repo error (${repoAlertBox!.y}) must wrap below input (${inputAfter!.y + inputAfter!.height}) at ${mode}`,
    ).toBeGreaterThanOrEqual(inputAfter!.y + inputAfter!.height - 1);
    expect(
      Math.abs(repoAlertBox!.x - inputAfter!.x),
      `C34: project settings repo error (${repoAlertBox!.x}) must align below input (${inputAfter!.x}) at ${mode}`,
    ).toBeLessThanOrEqual(16);

    await input.fill('octo/cairn');
    await expect(repoAlert).toHaveCount(0);
    await branchTrigger.evaluate((el) =>
      el.scrollIntoView({ block: 'center', behavior: 'instant' }),
    );
    await waitForFiniteAnimations(page);
    const branchBefore = await branchTrigger.boundingBox();
    expect(branchBefore).not.toBeNull();
    const branchAlert = page.getByRole('alert').filter({ hasText: '读取失败' });

    await expectNoLayoutShift(page, archiveBtn, `project settings branch load error (${mode})`, async () => {
      await delay(600);
      releaseBranches();
      await expect(branchAlert).toBeVisible();
    });

    await waitForFiniteAnimations(page);
    await expect(branchRow.getByRole('alert')).toHaveText('读取失败');
    await expect(page.locator('[data-slot="popover-content"]')).toHaveCount(0);
    const branchAfter = await branchTrigger.boundingBox();
    const branchAlertBox = await branchAlert.boundingBox();
    expect(branchAfter).not.toBeNull();
    expect(branchAlertBox).not.toBeNull();
    expect(
      branchAfter!.x,
      `C34: project settings branch picker shifted sideways at ${mode} from x=${branchBefore!.x} to x=${branchAfter!.x}`,
    ).toBe(branchBefore!.x);
    expect(
      branchAfter!.width,
      `C34: project settings branch picker shrank at ${mode} from w=${branchBefore!.width} to w=${branchAfter!.width}`,
    ).toBe(branchBefore!.width);
    expect(
      branchAlertBox!.y,
      `C34: project settings branch error (${branchAlertBox!.y}) must wrap below picker (${branchAfter!.y + branchAfter!.height}) at ${mode}`,
    ).toBeGreaterThanOrEqual(branchAfter!.y + branchAfter!.height - 1);
    expect(
      Math.abs(branchAlertBox!.x - branchAfter!.x),
      `C34: project settings branch error (${branchAlertBox!.x}) must align below picker (${branchAfter!.x}) at ${mode}`,
    ).toBeLessThanOrEqual(16);
  });
}

test.describe('C34: no layout shift on transient states (desktop 1440px)', () => {
  registerC34Suite('desktop');

  test('Coordinator reply: a task chip whose status arrives after the reply paints keeps its line still', async ({
    page,
  }) => {
    const done = { ...TASK, phase: 'done' };
    let releaseTodos!: () => void;
    const todosHeld = new Promise<void>((resolve) => {
      releaseTodos = resolve;
    });
    await mockLive(
      page,
      {
        threads: [THREAD],
        todos: [done],
        messages: [
          { id: 'm1', role: 'user', content: '拆成任务推进', createdAt: 10 },
          {
            id: 'm2',
            role: 'assistant',
            content: `已开 [${done.title}](todo:${done.id}) 跟进，完成后在这里回报结果和截图。`,
            createdAt: 20,
          },
        ],
      },
      (path, route, json) => {
        if (path !== '/api/todos') return undefined;
        const archived = new URL(route.request().url()).searchParams.get('archived') === '1';
        return todosHeld.then(() => json(archived ? [] : [done]));
      },
    );
    await page.goto('/app');
    const chip = page.locator('[data-slot="task-mention"]');
    await expect(chip).toBeVisible();
    await expect(chip).not.toHaveAttribute('data-phase', 'done');
    const boxes = () =>
      page.evaluate(() => {
        const rect = (el: Element | null | undefined) => {
          const r = el?.getBoundingClientRect();
          return r === undefined ? null : [r.x, r.y, r.width, r.height].map(Math.round).join(',');
        };
        const chipEl = document.querySelector('[data-slot="task-mention"]');
        return {
          chip: rect(chipEl),
          after: rect(chipEl?.nextElementSibling),
          reply: rect(document.querySelector('[data-reply-source="m2"]')),
          user: rect(document.querySelector('[data-message-id="m1"]')),
        };
      });
    const before = await boxes();
    await page.evaluate(() => {
      const w = window as unknown as { __chipShift: number };
      w.__chipShift = 0;
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) w.__chipShift += (e as PerformanceEntry & { value: number }).value;
      }).observe({ type: 'layout-shift', buffered: false });
    });
    releaseTodos();
    await expect(chip).toHaveAttribute('data-phase', 'done');
    await expect(chip.locator('[data-glyph="done"]')).toBeVisible();
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await boxes(), `C34: task chip status arriving moved the reply`).toEqual(before);
    expect(await page.evaluate(() => (window as unknown as { __chipShift: number }).__chipShift)).toBe(0);
  });
});

test.describe('C34: no layout shift on transient states (mobile 390px)', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 3 });
  registerC34Suite('mobile');
});
