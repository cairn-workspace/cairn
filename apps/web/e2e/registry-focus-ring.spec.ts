import { expect, type Locator, type Page, test } from '@playwright/test';
import { mockLive, THREAD } from './chief-home-mock.js';
import { settleTransitions } from './helpers.js';

const SKILLS = '/app/resources/skills?scenario=01';
const LISTED_SKILLS = '/app/resources/skills?scenario=06';
const ACCOUNT = '/app/account?scenario=13';
const PROVIDERS = '/app/resources/providers?scenario=01';

const BADGES = '/design.html';

interface FocusInfo {
  focusVisible: boolean;
  outlineStyle: string;
  outlineWidth: string;
  outlineOffset: string;
  outlineColor: string;
  boxShadow: string;
  borderTopColor: string;
  focusRing: string;
  inputColor: string;
  primaryColor: string;
  ringColor: string;
}

function hexToRgb(hex: string): string {
  const match = hex.trim().match(/^#([0-9a-f]{6})$/i);
  if (match == null) return hex.trim();
  const n = Number.parseInt(match[1], 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

async function readFocus(locator: Locator): Promise<FocusInfo> {
  return locator.evaluate((el) => {
    const cs = getComputedStyle(el);
    const root = getComputedStyle(document.documentElement);
    return {
      focusVisible: el.matches(':focus-visible'),
      outlineStyle: cs.outlineStyle,
      outlineWidth: cs.outlineWidth,
      outlineOffset: cs.outlineOffset,
      outlineColor: cs.outlineColor,
      boxShadow: cs.boxShadow,
      borderTopColor: cs.borderTopColor,
      focusRing: root.getPropertyValue('--focus-ring').trim(),
      inputColor: root.getPropertyValue('--border-strong').trim(),
      primaryColor: root.getPropertyValue('--primary').trim(),
      ringColor: root.getPropertyValue('--ring').trim(),
    };
  });
}

async function focusKeyboard(locator: Locator) {
  const page = locator.page();
  await locator.focus();
  // Tab away and back so Chromium treats the focus as keyboard focus.
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  // Focus starts 150ms outline / box-shadow transitions; read only after
  // they settle (#1427).
  await settleTransitions(page);
  const hit = await locator.evaluate(
    (el) => document.activeElement === el && el.matches(':focus-visible'),
  );
  if (!hit) {
    await locator.focus();
    await settleTransitions(page);
  }
}

function expectGlobalOutline(info: FocusInfo) {
  expect(info.focusVisible).toBe(true);
  expect(info.outlineStyle).toBe('solid');
  expect(info.outlineWidth).toBe('1px');
  expect(info.outlineOffset).toBe('0px');
  expect(info.outlineColor).toBe(hexToRgb(info.focusRing));
  expect(info.boxShadow).toContain('0px 0px 0px 3px');
  expect(info.borderTopColor).not.toBe(hexToRgb(info.ringColor));
}

function expectInsetSoftGlow(info: FocusInfo) {
  expect(info.focusVisible).toBe(true);
  expect(info.outlineStyle).toBe('solid');
  expect(info.outlineWidth).toBe('1px');
  expect(info.outlineOffset).toBe('-1px');
  expect(info.outlineColor).toBe(hexToRgb(info.focusRing));
  expect(info.boxShadow).toContain('inset');
  expect(info.borderTopColor).not.toBe(hexToRgb(info.ringColor));
}

function expectFieldRing(info: FocusInfo) {
  expect(info.focusVisible).toBe(true);
  expect(info.outlineStyle).toBe('none');
  expect(info.borderTopColor).toBe(hexToRgb(info.focusRing));
  expect(info.boxShadow).toContain('0px 0px 0px 2px');
}

async function messageTextPoint(chatBody: Locator): Promise<{ x: number; y: number }> {
  const point = await chatBody.evaluate((body) => {
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const owner = node.parentElement;
      if (owner === null || node.textContent?.trim() === '') continue;
      if (owner.closest('a, button, [role="button"], [contenteditable], pre, code') !== null) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rect = range.getClientRects()[0];
      if (rect === undefined || rect.width < 8) continue;
      const x = rect.left + Math.min(rect.width / 2, 24);
      const y = rect.top + rect.height / 2;
      if (document.elementFromPoint(x, y) === owner) return { x, y };
    }
    return null;
  });
  if (point === null) throw new Error('no message text in the thread');
  return point;
}

async function themed(page: Page, theme: 'dark' | 'light', url: string) {
  await page.addInitScript((value) => localStorage.setItem('cairn-theme', value), theme);
  await page.goto(url);
}

async function openSkillDialog(page: Page, theme: 'dark' | 'light') {
  await themed(page, theme, SKILLS);
  await page.getByTestId('resource-empty').getByRole('button', { name: '新建技能' }).click();
  const dialog = page.getByRole('dialog', { name: '新建技能' });
  await expect(dialog).toBeVisible();
  return dialog;
}

test.describe('#1244 registry focus: outline on buttons, field ring on text fields', () => {
  test('input wears the field ring; the button keeps the global outline', async ({ page }) => {
    const dialog = await openSkillDialog(page, 'dark');

    const input = dialog.locator('#dlg-skill-name');
    await focusKeyboard(input);
    expectFieldRing(await readFocus(input));

    const button = dialog.getByRole('button', { name: '关闭' });
    await focusKeyboard(button);
    expectInsetSoftGlow(await readFocus(button));
  });

  test('the same controls in light', async ({ page }) => {
    const dialog = await openSkillDialog(page, 'light');
    const input = dialog.locator('#dlg-skill-name');
    await focusKeyboard(input);
    expectFieldRing(await readFocus(input));
    await focusKeyboard(dialog.getByRole('button', { name: '关闭' }));
    expectInsetSoftGlow(await readFocus(dialog.getByRole('button', { name: '关闭' })));
  });

  test('a default textarea wears the field ring in both themes', async ({ page }) => {
    for (const theme of ['dark', 'light'] as const) {
      await themed(page, theme, SKILLS);
      await page.getByTestId('resource-empty').getByRole('button', { name: '新建技能' }).click();
      const dialog = page.getByRole('dialog', { name: '新建技能' });
      await expect(dialog).toBeVisible();
      const body = dialog.locator('#dlg-skill-body');
      await focusKeyboard(body);
      expectFieldRing(await readFocus(body));
    }
  });

  test('clicking the name input shows the field ring, not the gray ring', async ({ page }) => {
    const dialog = await openSkillDialog(page, 'dark');
    const input = dialog.locator('#dlg-skill-name');
    await input.click();
    await settleTransitions(page);
    expectFieldRing(await readFocus(input));
  });

  test('aria-invalid focus draws only a destructive border, no outline or halo', async ({
    page,
  }) => {
    const dialog = await openSkillDialog(page, 'dark');
    const input = dialog.locator('#dlg-skill-name');
    await focusKeyboard(input);
    await input.evaluate((el) => el.setAttribute('aria-invalid', 'true'));
    await settleTransitions(page);
    const info = await readFocus(input);
    const destructive = await page.evaluate(() => {
      const probe = document.createElement('div');
      probe.style.color = 'var(--destructive)';
      document.body.append(probe);
      const out = getComputedStyle(probe).color;
      probe.remove();
      return out;
    });
    expect(info.outlineStyle).toBe('none');
    expect(info.borderTopColor).toBe(destructive);
    expect(info.boxShadow).toBe('none');
  });

  test('checkbox, switch, and badge use the global outline', async ({ page }) => {
    await themed(page, 'dark', PROVIDERS);
    await page.getByTestId('routing-add-provider').click();
    const dialog = page.getByRole('dialog', { name: '添加服务商' });
    await dialog.getByRole('button', { name: '自定义端点' }).click();
    await dialog.getByRole('button', { name: /连接设置/ }).click();
    const checkbox = dialog.locator('[data-slot="checkbox"]');
    await expect(checkbox).toBeVisible();
    await focusKeyboard(checkbox);
    const checked = await readFocus(checkbox);
    expectGlobalOutline(checked);
    expect(checked.borderTopColor).toBe(hexToRgb(checked.primaryColor));

    await checkbox.click();
    await focusKeyboard(checkbox);
    const unchecked = await readFocus(checkbox);
    expectGlobalOutline(unchecked);
    expect(unchecked.borderTopColor).toBe(hexToRgb(unchecked.inputColor));

    await themed(page, 'dark', ACCOUNT);
    const sw = page.locator('[data-slot="switch"]').first();
    await expect(sw).toBeVisible();
    await focusKeyboard(sw);
    expectGlobalOutline(await readFocus(sw));

    await themed(page, 'dark', BADGES);
    const badge = page.locator('[data-slot="badge"]').first();
    await expect(badge).toBeVisible();
    await badge.evaluate((el) => {
      el.tabIndex = 0;
    });
    await focusKeyboard(badge);
    expectGlobalOutline(await readFocus(badge));
  });

  test('a search field draws the focus ring on its pill, not the input', async ({ page }) => {
    await themed(page, 'dark', LISTED_SKILLS);
    const control = page.getByRole('textbox', { name: '搜索技能' });
    await expect(control).toBeVisible();
    await focusKeyboard(control);
    const controlInfo = await readFocus(control);
    expect(controlInfo.focusVisible).toBe(true);
    expect(controlInfo.outlineStyle).toBe('none');
    expect(controlInfo.boxShadow).not.toContain('0px 0px 0px 3px');
    const shell = page.locator('[data-slot="search-field"]').filter({ has: control });
    const shellInfo = await readFocus(shell);
    expect(shellInfo.outlineStyle).toBe('none');
    expect(shellInfo.boxShadow).toContain('0px 0px 0px 3px');
  });

  test('a segmented option draws the focus ring inset', async ({ page }) => {
    await themed(page, 'dark', ACCOUNT);
    const option = page
      .getByRole('radiogroup', { name: '颜色主题' })
      .getByRole('radio', { checked: true });
    await expect(option).toBeVisible();
    await focusKeyboard(option);
    expectInsetSoftGlow(await readFocus(option));
  });

  test('the sidebar settings link uses the global soft glow', async ({ page }) => {
    await themed(page, 'dark', '/app?scenario=01');
    const user = page.getByTestId('sidebar-settings');
    await expect(user).toBeVisible();
    await focusKeyboard(user);
    expectGlobalOutline(await readFocus(user));
  });

  test('composer pointer click, padding click, type-to-compose, and keyboard Tab show soft glow while non-text buttons keep pointer suppression', async ({
    page,
  }) => {
    await themed(page, 'dark', '/app?scenario=01');
    const input = page.getByTestId('chief-composer-input');
    const surface = page.locator('.chief-composer');
    await expect(input).toBeVisible();
    const restingShadow = await surface.evaluate((el) => getComputedStyle(el).boxShadow);

    await input.click();
    await settleTransitions(page);
    await expect(page.locator('html')).toHaveAttribute('data-pointer-focus', '');
    await expect(input).toBeFocused();
    expect(await surface.evaluate((el) => getComputedStyle(el).boxShadow)).toContain(
      '0px 0px 0px 3px',
    );
    expect(await input.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('none');

    await page.keyboard.type('hello');
    await settleTransitions(page);
    expect(await surface.evaluate((el) => getComputedStyle(el).boxShadow)).toContain(
      '0px 0px 0px 3px',
    );

    const chatBody = page.getByTestId('chief-body');
    const text = await messageTextPoint(chatBody);
    await page.mouse.click(text.x, text.y);
    await settleTransitions(page);
    await expect(input).not.toBeFocused();
    expect(await surface.evaluate((el) => getComputedStyle(el).boxShadow)).toBe(restingShadow);

    const surfaceBox = await surface.boundingBox();
    expect(surfaceBox).not.toBeNull();
    await page.mouse.click(surfaceBox!.x + 6, surfaceBox!.y + surfaceBox!.height / 2);
    await settleTransitions(page);
    await expect(input).toBeFocused();
    expect(await surface.evaluate((el) => getComputedStyle(el).boxShadow)).toContain(
      '0px 0px 0px 3px',
    );

    const plus = page.getByTestId('home-c').getByTestId('composer-plus');
    await plus.click();
    await settleTransitions(page);
    expect(await surface.evaluate((el) => getComputedStyle(el).boxShadow)).toBe(restingShadow);
    expect(await plus.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('none');
    await page.mouse.click(text.x, text.y);
    await settleTransitions(page);

    await page.keyboard.press('x');
    await settleTransitions(page);
    await expect(input).toBeFocused();
    expect(await surface.evaluate((el) => getComputedStyle(el).boxShadow)).toContain(
      '0px 0px 0px 3px',
    );

    await focusKeyboard(input);
    await expect(page.locator('html')).not.toHaveAttribute('data-pointer-focus', '');
    expect(await surface.evaluate((el) => getComputedStyle(el).boxShadow)).toContain(
      '0px 0px 0px 3px',
    );

    await input.evaluate((el) => {
      el.setAttribute('aria-readonly', 'true');
      el.blur();
    });
    await input.click();
    await settleTransitions(page);
    await expect(input).toBeFocused();
    expect(await surface.evaluate((el) => getComputedStyle(el).boxShadow)).toBe(restingShadow);

    await focusKeyboard(input);
    expect(await surface.evaluate((el) => getComputedStyle(el).boxShadow)).toContain(
      '0px 0px 0px 3px',
    );
  });

  test('Cmd-K head search field wears inset soft glow on pointer open, icon/padding click, and keyboard Tab', async ({
    page,
  }) => {
    await themed(page, 'dark', '/app?scenario=01');
    await page.locator('.sidebar-search').click();
    const dialog = page.getByRole('dialog', { name: '搜索' });
    await expect(dialog).toBeVisible();
    const field = dialog.locator('[data-slot="search-field"][data-head]');
    const control = dialog.getByRole('combobox');
    await expect(control).toBeFocused();
    await settleTransitions(page);
    await expect(page.locator('html')).toHaveAttribute('data-pointer-focus', '');
    const expectInsetGlow = async () => {
      const fieldStyle = await field.evaluate((el) => {
        const cs = getComputedStyle(el);
        return {
          outlineStyle: cs.outlineStyle,
          outlineWidth: cs.outlineWidth,
          boxShadow: cs.boxShadow,
        };
      });
      expect(fieldStyle.outlineStyle).toBe('solid');
      expect(fieldStyle.outlineWidth).toBe('1px');
      expect(fieldStyle.boxShadow).toContain('inset');
      expect(await control.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('none');
      expect(await control.evaluate((el) => getComputedStyle(el).boxShadow)).toBe('none');
    };
    await expectInsetGlow();

    await control.evaluate((el) => (el as HTMLElement).blur());
    const fieldBox = await field.boundingBox();
    expect(fieldBox).not.toBeNull();
    await page.mouse.click(fieldBox!.x + 10, fieldBox!.y + fieldBox!.height / 2);
    await settleTransitions(page);
    await expect(control).toBeFocused();
    await expectInsetGlow();

    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await settleTransitions(page);
    await expect(page.locator('html')).not.toHaveAttribute('data-pointer-focus', '');
    await expectInsetGlow();
  });

  test('memory-edit-composer wears soft glow on pointer click while keeping inner textarea outline-free', async ({
    page,
  }) => {
    await page.addInitScript(() => localStorage.setItem('cairn-theme', 'dark'));
    await mockLive(page, { threads: [THREAD], messages: [] }, (p, _route, json) => {
      if (p === '/api/teams/t1/memory-edits/current') return json(null);
      if (p === '/api/teams/t1/chief/memory-corrections') return json([]);
      if (p === '/api/teams/t1/memories') return json([]);
      return undefined;
    });
    await page.goto('/app');
    const drawer = page.locator('aside.side-panel');
    await expect(page.getByTestId('drawer-toggle')).toBeVisible();
    if ((await drawer.count()) === 0) await page.getByTestId('drawer-toggle').click();
    await drawer.getByTestId('drawer-tab-memory').click();
    const memInput = page.getByTestId('memory-edit-input');
    const memSurface = page.locator('[data-slot="memory-edit-composer"]');
    await expect(memInput).toBeVisible();
    await memInput.click();
    await settleTransitions(page);
    await expect(memInput).toBeFocused();
    expect(await memSurface.evaluate((el) => getComputedStyle(el).boxShadow)).toContain(
      '0px 0px 0px 3px',
    );
    expect(await memInput.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('none');
  });

  test('keyboard-focused buttons inside .chat-interactions retain the 3px soft glow', async ({
    page,
  }) => {
    await themed(page, 'dark', '/app?scenario=home-c');
    const drawerToggle = page.locator('.chat-interactions [data-testid="drawer-toggle"]');
    await expect(drawerToggle).toBeVisible();
    await focusKeyboard(drawerToggle);
    expectGlobalOutline(await readFocus(drawerToggle));

    const composerPlus = page.locator('.chat-interactions [data-testid="composer-plus"]');
    await expect(composerPlus).toBeVisible();
    await focusKeyboard(composerPlus);
    expectGlobalOutline(await readFocus(composerPlus));
  });

  test('aria-invalid SelectTrigger, Checkbox, and Switch show distinct destructive focus with no blue halo', async ({
    page,
  }) => {
    await themed(page, 'dark', BADGES);
    const destructive = await page.evaluate(() => {
      const probe = document.createElement('div');
      probe.style.color = 'var(--destructive)';
      document.body.append(probe);
      const out = getComputedStyle(probe).color;
      probe.remove();
      return out;
    });

    const selectTrigger = page.locator('[data-slot="select-trigger"]').first();
    await expect(selectTrigger).toBeVisible();
    await selectTrigger.evaluate((el) => el.setAttribute('aria-invalid', 'true'));
    await settleTransitions(page);
    const selectRest = await readFocus(selectTrigger);
    expect(selectRest.boxShadow).toContain(destructive);
    expect(selectRest.boxShadow).toContain('inset');

    await focusKeyboard(selectTrigger);
    const selectFocused = await readFocus(selectTrigger);
    expect(selectFocused.focusVisible).toBe(true);
    expect(selectFocused.outlineStyle).toBe('solid');
    expect(selectFocused.outlineWidth).toBe('1px');
    expect(selectFocused.outlineColor).toBe(destructive);
    expect(selectFocused.boxShadow).toContain('0px 0px 0px 3px');
    expect(selectFocused.boxShadow).not.toContain(hexToRgb(selectFocused.focusRing));

    const checkbox = page.locator('[data-slot="checkbox"]').first();
    await expect(checkbox).toBeVisible();
    await checkbox.evaluate((el) => el.setAttribute('aria-invalid', 'true'));
    await settleTransitions(page);
    const cbRest = await readFocus(checkbox);
    await focusKeyboard(checkbox);
    const cbFocused = await readFocus(checkbox);
    expect(cbFocused.focusVisible).toBe(true);
    expect(cbFocused.outlineStyle).toBe('solid');
    expect(cbFocused.outlineWidth).toBe('1px');
    expect(cbFocused.outlineColor).toBe(destructive);
    expect(cbFocused.outlineStyle).not.toBe(cbRest.outlineStyle);
    expect(cbFocused.boxShadow).not.toContain(hexToRgb(cbFocused.focusRing));

    const sw = page.locator('[data-slot="switch"]').first();
    await expect(sw).toBeVisible();
    await sw.evaluate((el) => el.setAttribute('aria-invalid', 'true'));
    await settleTransitions(page);
    const swRest = await readFocus(sw);
    await focusKeyboard(sw);
    const swFocused = await readFocus(sw);
    expect(swFocused.focusVisible).toBe(true);
    expect(swFocused.outlineStyle).toBe('solid');
    expect(swFocused.outlineWidth).toBe('1px');
    expect(swFocused.outlineColor).toBe(destructive);
    expect(swFocused.outlineStyle).not.toBe(swRest.outlineStyle);
    expect(swFocused.boxShadow).not.toContain(hexToRgb(swFocused.focusRing));
  });

  test('borderless range Input wears unified soft glow on keyboard focus and clears pointer mode on ArrowRight', async ({
    page,
  }) => {
    await themed(page, 'dark', BADGES);
    const slider = page.locator('input[type="range"]').first();
    await expect(slider).toBeVisible();
    await focusKeyboard(slider);
    expectGlobalOutline(await readFocus(slider));

    await slider.click();
    await settleTransitions(page);
    await expect(page.locator('html')).toHaveAttribute('data-pointer-focus', '');
    await page.keyboard.press('ArrowRight');
    await settleTransitions(page);
    await expect(page.locator('html')).not.toHaveAttribute('data-pointer-focus', '');
    expectGlobalOutline(await readFocus(slider));
  });

  test('bare borderless and bare bordered outline-none inputs wear unified soft glow', async ({
    page,
  }) => {
    await themed(page, 'dark', '/app/settings/machines?scenario=06&machine=TlZ2sSD4EJCxjNJqVhdo_');
    const openBtn = page.getByTestId('machine-item-open').first();
    await expect(openBtn).toBeVisible();
    await openBtn.click();
    const customInput = page.locator('[data-testid="runner-acp-custom-form"] input').first();
    await expect(customInput).toBeVisible();
    await focusKeyboard(customInput);
    expectGlobalOutline(await readFocus(customInput));

    await page.evaluate(() => {
      const bareBordered = document.createElement('input');
      bareBordered.type = 'text';
      bareBordered.dataset.testid = 'probe-bare-bordered';
      bareBordered.className = 'h-8 rounded-(--radius-control) border border-border outline-none';
      document.body.append(bareBordered);
    });
    const bareBordered = page.getByTestId('probe-bare-bordered');
    await focusKeyboard(bareBordered);
    expectFieldRing(await readFocus(bareBordered));
  });

  test('slider-thumb wrapper and MemoryPanel heading wear 1px solid soft glow on keyboard focus', async ({
    page,
  }) => {
    await themed(page, 'dark', '/app?pane=memory');
    const heading = page.locator('h3[tabindex="-1"]').first();
    await expect(heading).toBeVisible();
    await page.keyboard.press('Tab');
    await heading.evaluate((el) => (el as HTMLElement).focus());
    await settleTransitions(page);
    expectGlobalOutline(await readFocus(heading));

    await page.evaluate(() => {
      const thumb = document.createElement('div');
      thumb.dataset.slot = 'slider-thumb';
      thumb.dataset.testid = 'probe-slider-thumb';
      thumb.className =
        'block size-4 rounded-full border-2 border-primary bg-card shadow-(--e1) outline-none';
      const input = document.createElement('input');
      input.type = 'range';
      input.min = '0';
      input.max = '100';
      input.value = '50';
      input.dataset.testid = 'probe-slider-input';
      input.style.clipPath = 'inset(50%)';
      thumb.append(input);
      document.body.append(thumb);
    });

    const thumb = page.getByTestId('probe-slider-thumb');
    const sliderInput = page.getByTestId('probe-slider-input');
    await focusKeyboard(sliderInput);
    const thumbFocused = await readFocus(thumb);
    expect(thumbFocused.outlineStyle).toBe('solid');
    expect(thumbFocused.outlineWidth).toBe('1px');
    expect(thumbFocused.outlineOffset).toBe('0px');
    expect(thumbFocused.outlineColor).toBe(hexToRgb(thumbFocused.focusRing));
    expect(thumbFocused.boxShadow).toContain('0px 0px 0px 3px');

    const inputFocused = await readFocus(sliderInput);
    expect(inputFocused.focusVisible).toBe(true);
    expect(inputFocused.outlineStyle).toBe('none');
    expect(inputFocused.boxShadow).toBe('none');

    await thumb.click();
    await sliderInput.evaluate((el) => (el as HTMLElement).focus());
    await settleTransitions(page);
    await expect(page.locator('html')).toHaveAttribute('data-pointer-focus', '');
    expect(await thumb.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('none');

    await page.keyboard.press('ArrowRight');
    await settleTransitions(page);
    await expect(page.locator('html')).not.toHaveAttribute('data-pointer-focus', '');
    const thumbAfterArrow = await readFocus(thumb);
    expect(thumbAfterArrow.outlineStyle).toBe('solid');
    expect(thumbAfterArrow.outlineWidth).toBe('1px');
    expect(thumbAfterArrow.boxShadow).toContain('0px 0px 0px 3px');
  });
});
