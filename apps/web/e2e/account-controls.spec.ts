import { expect, test } from '@playwright/test';
import { stubNotification } from './helpers.js';

declare global {
  interface Window {
    __probeMutated: boolean;
  }
}

const USER_NAME = 'Alice Chen';

test('rename: header `编辑名称` enters edit mode prefilled and focused; Enter and save both submit (R1–R4)', async ({ page }) => {
  await page.goto('/app/account?scenario=13');
  const header = page.locator('.account-header');
  await expect(header.getByRole('heading', { name: USER_NAME, exact: true })).toBeVisible();

  await header.getByRole('button', { name: '编辑名称' }).click();
  const input = header.getByRole('textbox', { name: '名称' });
  await expect(input).toBeFocused();
  await expect(input).toHaveValue(USER_NAME);

  await input.fill('改名之后');
  await input.press('Enter');
  await expect(header.getByRole('textbox')).toHaveCount(0);
  await expect(header.getByRole('heading', { name: '改名之后', exact: true })).toBeVisible();

  await header.getByRole('button', { name: '编辑名称' }).click();
  await expect(header.getByRole('textbox')).toHaveValue('改名之后');
  await header.getByRole('textbox').fill('再改一次');
  await header.getByRole('button', { name: '保存' }).click();
  await expect(header.getByRole('heading', { name: '再改一次', exact: true })).toBeVisible();
});

test('rename: Esc and cancel both discard the draft; empty or whitespace-only names do not submit (R5/R6)', async ({ page }) => {
  await page.goto('/app/account?scenario=13');
  const header = page.locator('.account-header');
  const heading = header.getByRole('heading', { name: USER_NAME, exact: true });
  const edit = header.getByRole('button', { name: '编辑名称' });

  await edit.click();
  await header.getByRole('textbox').fill('半路放弃');
  await header.getByRole('textbox').press('Escape');
  await expect(header.getByRole('textbox')).toHaveCount(0);
  await expect(heading).toBeVisible();

  await edit.click();
  await header.getByRole('textbox').fill('点了取消');
  await header.getByRole('button', { name: '取消' }).click();
  await expect(header.getByRole('textbox')).toHaveCount(0);
  await expect(heading).toBeVisible();

  await edit.click();
  await header.getByRole('textbox').fill('   ');
  await header.getByRole('textbox').press('Enter');
  await expect(header.getByRole('textbox')).toHaveCount(0);
  await expect(heading).toBeVisible();
});

test('rename live: submit sends PATCH /api/user/me, the new name survives reload, failure toast names the field (R7–R9)', async ({
  page,
}) => {

  let current = USER_NAME;
  let failPatch = false;
  const patchBodies: unknown[] = [];
  const userJson = () => ({ id: 'user-1', displayName: current, avatarUrl: null, type: 'user' });
  await page.route('{http,https}://*/api/user/me', (route) => {
    if (route.request().method() === 'PATCH') {
      const body = route.request().postDataJSON() as { displayName?: string };
      patchBodies.push(body);
      if (failPatch) return route.fulfill({ status: 500, json: { error: 'boom' } });
      current = body.displayName ?? current;
      return route.fulfill({ json: userJson() });
    }
    return route.fulfill({ json: userJson() });
  });

  await page.goto('/app/account');
  const header = page.locator('.account-header');
  const rename = async (next: string) => {
    await header.getByRole('button', { name: '编辑名称' }).click();
    await header.getByRole('textbox').fill(next);
    await header.getByRole('textbox').press('Enter');
  };
  await expect(header.getByRole('heading', { name: USER_NAME, exact: true })).toBeVisible();
  await rename('落库名字');

  await expect.poll(() => patchBodies.length).toBe(1);
  expect(patchBodies[0]).toEqual({ displayName: '落库名字' });

  await expect(header.getByRole('heading', { name: '落库名字', exact: true })).toBeVisible();

  await page.reload();
  await expect(header.getByRole('heading', { name: '落库名字', exact: true })).toBeVisible();

  failPatch = true;
  await rename('坏名字');
  await expect.poll(() => patchBodies.length).toBe(2);
  const toast = page.locator('[data-sonner-toast]').first();
  await expect(toast).toBeVisible();
  await expect(toast).toContainText('保存失败，请重试。');
  await expect(header.getByRole('textbox')).toHaveValue('坏名字');
  await header.getByRole('button', { name: '取消' }).click();
  await expect(header.getByRole('heading', { name: '落库名字', exact: true })).toBeVisible();
  await expect(header.getByRole('heading', { name: '坏名字', exact: true })).toHaveCount(0);
});

test('switch: granted state can be turned off, the off state persists across reload, and it can be turned back on (S1/S2)', async ({ page }) => {
  await stubNotification(page, 'granted', 'granted');
  await page.goto('/app/account');
  const sw = page.getByRole('switch', { name: '推送通知' });
  await expect(sw).toHaveAttribute('aria-checked', 'true');

  await sw.click();
  await expect(sw).toHaveAttribute('aria-checked', 'false');

  await page.reload();
  await expect(sw).toHaveAttribute('aria-checked', 'false');

  await sw.click();
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  expect(await page.evaluate(() => window.__permCalls)).toBe(0);
  await page.reload();
  await expect(sw).toHaveAttribute('aria-checked', 'true');
});

test('switch: denied state opens the preference panel + interception explainer, can be turned off, both states persist across reload (S3/S4)', async ({
  page,
}) => {
  await stubNotification(page, 'denied', 'denied');
  await page.goto('/app/account');
  const sw = page.getByRole('switch', { name: '推送通知' });
  const hint = page.locator('.account-notify-blocked');
  await expect(sw).toHaveAttribute('aria-checked', 'false');
  await expect(hint).toHaveCount(0);

  await sw.click();
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  expect(await page.evaluate(() => window.__permCalls)).toBe(1);

  await expect(hint).toBeVisible();
  await expect(hint).toContainText('重新允许');
  await page.reload();
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  await expect(hint).toBeVisible();

  await sw.click();
  await expect(sw).toHaveAttribute('aria-checked', 'false');
  await expect(hint).toHaveCount(0);
  await page.reload();
  await expect(sw).toHaveAttribute('aria-checked', 'false');
});

test('switch: default state fires the driver requestPermission, granted resolution lands and the on state persists (S5)', async ({
  page,
}) => {
  await stubNotification(page, 'default', 'granted');
  await page.goto('/app/account');
  const sw = page.getByRole('switch', { name: '推送通知' });
  await expect(sw).toHaveAttribute('aria-checked', 'false');
  await sw.click();
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  expect(await page.evaluate(() => window.__permCalls)).toBe(1);

  await page.reload();
  await expect(sw).toHaveAttribute('aria-checked', 'true');
});

test('switch fixture face: scenario can freeze denied — starts off, clicking opens the interception explainer; 13 baselines stay on (S6)', async ({
  page,
}) => {

  await stubNotification(page, 'denied', 'denied');
  await page.goto('/app/account?scenario=13-notify-denied');
  const sw = page.getByRole('switch', { name: '推送通知' });
  await expect(sw).toHaveAttribute('aria-checked', 'false');
  await sw.click();
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('.account-notify-blocked')).toContainText('重新允许');

  await page.evaluate(() => localStorage.clear());
  await page.goto('/app/account?scenario=13');
  await expect(page.getByRole('switch', { name: '推送通知' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
});

test('probe: every control on the account page has an observable effect on click (P1, not just rename and switch)', async ({
  page,
}) => {
  await page.goto('/app/account?scenario=13');
  const col = page.getByTestId('page-col');
  await expect(col.getByRole('button', { name: '编辑名称' })).toBeVisible();

  const SELECTOR = 'button:not([role="radio"][aria-checked="true"]), [role="switch"], a[href]';
  const descriptors = await col
    .locator(SELECTOR)
    .evaluateAll((els) =>
      els.map((el) => ({

        role:
          el.getAttribute('role') ??
          (el.tagName === 'BUTTON' ? 'button' : el.tagName === 'A' ? 'link' : el.tagName.toLowerCase()),
        name: (el.getAttribute('aria-label') ?? el.textContent ?? '').trim(),
      })),
    );

  expect(descriptors.map((d) => d.name)).toEqual([
    '编辑名称',
    '语言',
    '推送通知',
    '浅色',
    '深色',
  ]);

  for (const d of descriptors) {

    await page.goto('/app/account?scenario=13');
    await col.evaluate((el) => {
      window.__probeMutated = false;
      new MutationObserver(() => {
        window.__probeMutated = true;
      }).observe(el, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      });
    });
    const target = col.getByRole(d.role as 'button', { name: d.name, exact: true });
    await expect(target, `控件定位丢失: ${d.role}/${d.name}`).toHaveCount(1);
    await target.click();

    await expect
      .poll(() => page.evaluate(() => window.__probeMutated), {
        timeout: 2000,
        message: `假可供性: ${d.role}/${d.name} 点击后无可观察变化`,
      })
      .toBe(true);
  }
});

for (const width of [1440, 800]) {
  for (const theme of ['light', 'dark'] as const) {
    test(`avatar consistency at ${width}px in ${theme}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript((value) => localStorage.setItem('cairn-theme', value), theme);
      await page.goto('/app/account?scenario=13');
      const account = page.locator('.account-avatar [data-slot="avatar-initial"]');
      await expect(account).toHaveText(USER_NAME.charAt(0));
      if (process.env.AVATAR_EVIDENCE) {
        await page.screenshot({ animations: 'disabled', path: `${process.env.AVATAR_EVIDENCE}/${process.env.AVATAR_PHASE}-${width}-${theme}.png` });
      }
      await expect(page.locator('.account-header')).not.toContainText('头像与名称');
      await page.locator('.account-header').getByRole('button', { name: '编辑名称' }).click();
      await page.locator('.account-header input').fill('Fixture Rename');
      await page.locator('.account-header input').press('Enter');
      await expect(page.locator('.account-header').getByRole('heading', { name: 'Fixture Rename' })).toBeVisible();
      await expect(account).toHaveText('F');
    });
  }
}

for (const avatar of ['supplied', 'missing', 'broken']) {
  test(`live avatar source stays consistent: ${avatar}`, async ({ page }) => {
    let displayName = 'Avatar User';
    const avatarUrl = avatar === 'missing' ? null : `/avatar-${avatar}.png`;
    await page.route('**/avatar-supplied.png', (route) => route.fulfill({ path: 'public/avatar-user.png' }));
    await page.route('**/avatar-broken.png', (route) => route.fulfill({ status: 404 }));
    await page.route('{http,https}://*/api/user/me', (route) => {
      if (route.request().method() === 'PATCH') displayName = route.request().postDataJSON().displayName;
      return route.fulfill({ json: { id: 'user-1', displayName, avatarUrl, type: 'user' } });
    });
    await page.goto('/app/account');
    const picture = page.locator('.account-avatar img');
    const initial = page.locator('.account-avatar [data-slot="avatar-initial"]');
    for (const name of ['Avatar User', 'Renamed User']) {
      if (name === 'Renamed User') {
        await page.locator('.account-header').getByRole('button', { name: '编辑名称' }).click();
        await page.locator('.account-header input').fill(name);
        await page.locator('.account-header input').press('Enter');
      }
      await expect(page.locator('.account-header').getByRole('heading', { name, exact: true })).toBeVisible();
      if (avatar === 'supplied') {
        await expect(picture).toHaveAttribute('src', '/avatar-supplied.png');
        await expect.poll(() => picture.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0)).toBe(true);
        await expect(initial).toHaveCount(0);
      } else {
        await expect(initial).toHaveText(name.charAt(0));
        await expect(picture).toHaveCount(0);
      }
    }
  });
}

test('settings account: section titles align with rows below and account name uses the page sans font', async ({
  page,
}) => {
  await page.route('{http,https}://*/api/user/me', (route) =>
    route.fulfill({ json: { id: 'user-1', displayName: USER_NAME, avatarUrl: null, type: 'user' } }),
  );
  await page.route('{http,https}://*/api/server/version', (route) =>
    route.fulfill({ json: { version: '0.1.765', commit: 'abc1234' } }),
  );
  await page.goto('/app/settings/account');
  await expect(page.getByTestId('account-appearance')).toBeVisible();
  await expect(page.getByTestId('account-about')).toBeVisible();
  await expect(page.getByTestId('account-backup')).toHaveCount(0);

  const metrics = await page.evaluate(() => {
    const xOf = (selector: string) =>
      document.querySelector(selector)?.getBoundingClientRect().x ?? null;
    const head = document.querySelector('[data-testid="settings-head"]');
    const crumbRoot = document.querySelector('[data-testid="settings-breadcrumb-root"]');
    const titleBar = document.querySelector('[data-testid="settings-title"]');
    const searchBar = document
      .querySelector('[data-testid="settings-search"]')
      ?.closest('nav')?.firstElementChild;
    const accountName = document.querySelector('.account-header h2');
    const editIcon = document.querySelector('.account-header button svg');
    const headStyle = head ? getComputedStyle(head) : null;
    const crumbStyle = crumbRoot ? getComputedStyle(crumbRoot) : null;
    const nameStyle = accountName ? getComputedStyle(accountName) : null;
    const editIconBox = editIcon?.getBoundingClientRect() ?? null;
    return {
      accountCardX: xOf('.account-card'),
      languageLabelX: xOf('[data-settings-label="语言"] span[id]'),
      notifyLabelX: xOf('[data-settings-label="推送通知"] span[id]'),
      appearanceInCard:
        document.querySelector('.account-card [data-testid="account-appearance"]') !== null,
      appearanceRowX: xOf('[data-testid="account-appearance"] span[id]'),
      titleBarHeight: titleBar?.getBoundingClientRect().height ?? null,
      searchBarHeight: searchBar?.getBoundingClientRect().height ?? null,
      crumbText: crumbRoot?.textContent?.trim() ?? null,
      crumbHref: crumbRoot?.getAttribute('href') ?? null,
      crumbSize: crumbStyle?.fontSize ?? null,
      crumbWeight: crumbStyle?.fontWeight ?? null,
      headSize: headStyle?.fontSize ?? null,
      headWeight: headStyle?.fontWeight ?? null,
      editIconWidth: editIconBox?.width ?? null,
      editIconHeight: editIconBox?.height ?? null,
      headFont: headStyle?.fontFamily.split(',')[0]?.replace(/["']/g, '').trim() ?? null,
      nameFont: nameStyle?.fontFamily.split(',')[0]?.replace(/["']/g, '').trim() ?? null,
      nameSize: nameStyle?.fontSize ?? null,
      nameWeight: nameStyle?.fontWeight ?? null,
    };
  });

  expect(metrics.appearanceInCard).toBe(true);
  expect(metrics.appearanceRowX).not.toBeNull();
  expect(Math.abs((metrics.languageLabelX ?? 0) - (metrics.appearanceRowX ?? 0))).toBeLessThan(1);
  expect(Math.abs((metrics.notifyLabelX ?? 0) - (metrics.appearanceRowX ?? 0))).toBeLessThan(1);
  const cardInset = (metrics.appearanceRowX ?? 0) - (metrics.accountCardX ?? 0);
  expect(cardInset).toBeGreaterThanOrEqual(15);
  expect(cardInset).toBeLessThanOrEqual(17);
  expect(metrics.crumbText).toBe('设置');
  expect(metrics.crumbHref).toBe('/app/settings/account');
  expect(metrics.crumbSize).toBe('14px');
  expect(metrics.crumbWeight).toBe('400');
  expect(metrics.headSize).toBe('14px');
  expect(metrics.headWeight).toBe('500');
  expect(Math.abs((metrics.titleBarHeight ?? 0) - 48)).toBeLessThan(1);
  expect(Math.abs((metrics.titleBarHeight ?? 0) - (metrics.searchBarHeight ?? 0))).toBeLessThan(1);
  expect(metrics.editIconWidth).toBe(16);
  expect(metrics.editIconHeight).toBe(16);

  expect(metrics.nameFont).not.toMatch(/sourceSerif4/i);
  expect(metrics.headFont).not.toMatch(/sourceSerif4/i);
  expect(metrics.nameSize).toBe('18px');
  expect(metrics.nameWeight).toBe('600');

  await page.goto('/app/settings/secrets?scenario=secrets-list');
  const toolbar = page.getByTestId('secrets-toolbar');
  const precedenceNote = page.getByTestId('secrets-precedence-note');
  await expect(toolbar.getByTestId('secret-bulk')).toHaveText('批量添加');
  await expect(toolbar.getByTestId('resource-new')).toHaveText('新建');
  await expect(precedenceNote).toContainText('项目里的同名条目优先于团队条目');
  const secretsBoxes = await page.evaluate(() => ({
    toolbar: document.querySelector('[data-testid="secrets-toolbar"]')?.getBoundingClientRect() ?? null,
    list: document.querySelector('[data-testid="resource-group"]')?.getBoundingClientRect() ?? null,
    note: document.querySelector('[data-testid="secrets-precedence-note"]')?.getBoundingClientRect() ?? null,
  }));
  expect(secretsBoxes.toolbar?.height ?? 0).toBeGreaterThan(0);
  expect(secretsBoxes.list?.height ?? 0).toBeGreaterThan(0);
  expect(secretsBoxes.note?.height ?? 0).toBeGreaterThan(0);
  expect(secretsBoxes.toolbar?.bottom ?? Infinity).toBeLessThanOrEqual(secretsBoxes.list?.top ?? 0);
  expect(secretsBoxes.note?.top ?? 0).toBeGreaterThanOrEqual(secretsBoxes.list?.bottom ?? Infinity);

  await page.getByTestId('settings-breadcrumb-root').click();
  await expect(page).toHaveURL(/\/app\/settings\/account(?:\?|$)/);
  await expect(page.getByTestId('settings-head')).toHaveText('账号');

  await page.goto('/app/settings/routing?scenario=providers-fleet&item=provider%3Aprov-relay');
  await expect(page.getByTestId('settings-head')).toHaveText('模型');
  await page.getByTestId('settings-head').locator('a').click();
  await expect(page).toHaveURL('/app/settings/routing?scenario=providers-fleet');
});

for (const theme of ['light', 'dark'] as const) {
  test(`settings language select matches the theme segmented control (${theme}) and shared select uses the unified tonal trigger`, async ({
    page,
  }) => {
    await page.addInitScript((value) => localStorage.setItem('cairn-theme', value), theme);
    await page.goto('/app/settings/account?scenario=13');
    const langTrigger = page.getByRole('combobox', { name: '语言', exact: true });
    const themeTrack = page.locator('[data-testid="account-appearance"] [data-segmented="track"]');
    await expect(langTrigger).toBeVisible();
    await expect(themeTrack).toBeVisible();

    const accountLook = await page.evaluate(() => {
      const lang = document.querySelector('[data-settings-label="语言"] [data-slot="select-trigger"]');
      const track = document.querySelector('[data-testid="account-appearance"] [data-segmented="track"]');
      const probe = document.createElement('span');
      probe.style.backgroundColor = 'var(--tonal)';
      probe.style.borderTopLeftRadius = 'var(--radius-control)';
      document.body.append(probe);
      const probeCss = getComputedStyle(probe);
      const tonal = probeCss.backgroundColor;
      const controlRadius = Number.parseFloat(probeCss.borderTopLeftRadius) || 0;
      probe.remove();
      const measure = (el: Element | null) => {
        if (el === null) return null;
        const css = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return {
          height: Math.round(rect.height),
          background: css.backgroundColor,
          borderWidth: css.borderTopWidth,
          radius: Number.parseFloat(css.borderTopLeftRadius) || 0,
        };
      };
      return { tonal, controlRadius, lang: measure(lang), track: measure(track) };
    });

    expect(accountLook.lang).not.toBeNull();
    expect(accountLook.track).not.toBeNull();
    expect(accountLook.lang?.height).toBe(accountLook.track?.height);
    expect(accountLook.lang?.background).toBe(accountLook.track?.background);
    expect(accountLook.lang?.background).toBe(accountLook.tonal);
    expect(accountLook.lang?.borderWidth).toBe('0px');
    expect(accountLook.lang?.radius).toBe(accountLook.controlRadius);

    await langTrigger.click();
    await expect(page.getByRole('listbox')).toBeVisible();
    await page.getByRole('option', { name: 'English' }).click();
    await expect(page.getByRole('combobox', { name: 'Language', exact: true })).toContainText('English');

    await page.goto('/design.html?only=select');
    const sharedTrigger = page.locator('[data-slot="select-trigger"]').first();
    await expect(sharedTrigger).toBeVisible();
    const sharedLook = await sharedTrigger.evaluate((el) => {
      const css = getComputedStyle(el);
      const probe = document.createElement('span');
      probe.style.backgroundColor = 'var(--tonal)';
      document.body.append(probe);
      const tonal = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return {
        height: Math.round(el.getBoundingClientRect().height),
        background: css.backgroundColor,
        tonal,
        borderWidth: css.borderTopWidth,
      };
    });
    expect(sharedLook).toEqual({
      height: 32,
      background: sharedLook.tonal,
      tonal: sharedLook.tonal,
      borderWidth: '0px',
    });
  });
}
