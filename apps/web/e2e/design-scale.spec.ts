import { expect, type Locator, type Page, test } from '@playwright/test';
import { pressAndExpect } from './helpers.js';

// The one design scale on rendered pixels (V33, V39, V40, V41): concentric corners where a field or row sits inside a
// rounded panel, one modal corner, one highlight, one search field, and a toolbar 新建 that is a pill like its
// neighbours. The source lint is test/design-scale.test.ts; this spec checks what a user sees.

interface Shape {
  x: number;
  y: number;
  w: number;
  h: number;
  r: number;
}

async function settleAnimations(locator: Locator): Promise<void> {
  await locator.page().evaluate(async () => {
    const running = document
      .getAnimations()
      .filter((a) => a.timeline === document.timeline && a.playState === 'running' && a.effect?.getTiming().iterations !== Number.POSITIVE_INFINITY);
    await Promise.all(running.map((a) => a.finished.catch(() => {})));
  });
}

async function shape(locator: Locator, pseudo?: '::before'): Promise<Shape> {
  await settleAnimations(locator);
  return locator.evaluate((el, which) => {
    const cs = getComputedStyle(el, which ?? null);
    const box = el.getBoundingClientRect();
    const inset = which === undefined ? { top: 0, left: 0 } : { top: Number.parseFloat(cs.top), left: Number.parseFloat(cs.left) };
    const w = which === undefined ? box.width : Number.parseFloat(cs.width);
    const h = which === undefined ? box.height : Number.parseFloat(cs.height);
    return { x: box.left + inset.left, y: box.top + inset.top, w, h, r: Number.parseFloat(cs.borderTopLeftRadius) || 0 };
  }, pseudo);
}

/** The inner corner sits on the outer corner's curve: inner radius = outer radius − inset. */
async function expectConcentric(outer: Locator, inner: Locator, pseudo?: '::before') {
  const [o, i] = await Promise.all([shape(outer), shape(inner, pseudo)]);
  const inset = Math.min(i.x - o.x, i.y - o.y);
  expect(inset, 'the inner box sits inside the outer one').toBeGreaterThanOrEqual(0);
  expect(Math.abs(o.r - inset - i.r), `outer ${o.r} − inset ${inset} should equal inner ${i.r}`).toBeLessThanOrEqual(1);
  return { outer: o.r, inner: i.r, inset };
}

function tokenColor(page: Page, token: string): Promise<string> {
  return page.evaluate((name) => {
    const probe = document.createElement('span');
    probe.style.backgroundColor = `var(${name})`;
    document.body.append(probe);
    const value = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return value;
  }, token);
}

const bg = (locator: Locator) => locator.evaluate((el) => getComputedStyle(el).backgroundColor);

/** A single-line control is a pill: its corner is at least half its height. */
async function expectPill(locator: Locator) {
  const s = await shape(locator);
  expect(s.r, `r ${s.r} on a ${s.h}px control`).toBeGreaterThanOrEqual(s.h / 2 - 0.5);
}

test('⌘K: the field and the rows sit 4px in from the 12px panel, concentric, and the keyboard row is grey', async ({
  page,
}) => {
  await page.goto('/app?scenario=01');
  await expect(page.getByRole('complementary')).toBeVisible();
  const panel = page.getByRole('dialog', { name: '搜索' });
  await pressAndExpect(page, 'Meta+k', panel);
  const field = panel.locator('[data-slot="search-field"]');
  expect(await expectConcentric(panel, field)).toEqual({ outer: 12, inner: 8, inset: 4 });

  await page.keyboard.type('r3 lifecycle probe');
  const row = panel.locator('[data-slot="search-row"]').first();
  await expect(row).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await expect(row).toHaveAttribute('data-selected', '');
  await expect.poll(() => bg(row)).toBe(await tokenColor(page, '--menu-hover'));
  expect(await bg(row)).not.toBe(await tokenColor(page, '--primary'));
});

test('the icon picker heads its grid with the field 4px in from its 12px corner', async ({ page }) => {
  await page.goto('/app/project/ZAQczKCu0MOAzC1ZqcFlX/settings?scenario=r2-24c');
  await page.getByTestId('project-icon-trigger').click();
  const picker = page.getByTestId('project-icon-picker');
  await expect(picker).toBeVisible();
  expect(await expectConcentric(picker, picker.locator('[data-slot="search-field"]'))).toEqual({
    outer: 12,
    inner: 8,
    inset: 4,
  });
});

test('a segmented control that wraps to a second row leaves the pill for concentric 8px and 6px corners', async ({
  page,
}) => {
  await page.goto('/design.html?only=segmented');
  const track = page.getByRole('radiogroup', { name: 'Repeat' });
  await expect(track).toHaveAttribute('data-wrapped', '');
  const option = track.getByRole('radio', { name: 'Daily' });
  expect(await expectConcentric(track, option)).toEqual({ outer: 8, inner: 6, inset: 2 });
  const single = page.getByRole('radiogroup', { name: 'Frequency' });
  await expect(single).not.toHaveAttribute('data-wrapped');
  await expectPill(single);
});

test('the runner a link lands on wears a band 4px in from its 12px card, concentric', async ({ page }) => {
  await page.goto('/app/settings/machines?scenario=06&machine=TlZ2sSD4EJCxjNJqVhdo_');
  const row = page.locator('[data-machine-id="TlZ2sSD4EJCxjNJqVhdo_"]');
  await expect(row).toHaveAttribute('data-match', '');
  const card = page.getByTestId('machine-list').locator('xpath=..');
  const [band, box, line] = await Promise.all([shape(row, '::before'), shape(card), shape(row)]);
  // The band runs 4px in from the card's sides; its corner is the card's 12 less those 4.
  expect(box.r).toBe(12);
  expect(line.x).toBe(box.x);
  expect(band.x - box.x).toBe(4);
  expect(box.x + box.w - (band.x + band.w)).toBe(4);
  expect(band.r).toBe(box.r - 4);
  expect(await row.evaluate((el) => getComputedStyle(el).boxShadow)).toBe('none');
});

test('every dialog takes the 12px corner; the Settings window, which holds a sheet, takes 18', async ({ page }) => {
  await page.goto('/app/settings/secrets?scenario=secrets-list');
  const settings = page.getByRole('dialog').first();
  await expect(settings).toBeVisible();
  expect((await shape(settings)).r).toBe(18);

  await page.getByRole('button', { name: '新建', exact: true }).click();
  const form = page.getByRole('dialog', { name: '添加密钥或环境变量' });
  await expect(form).toBeVisible();
  expect((await shape(form)).r).toBe(12);
  await page.keyboard.press('Escape');

  await page.goto('/app/settings/skills?scenario=06');
  await page.getByTestId('skill-row-menu').first().click();
  await page.getByTestId('skill-row-menu-delete').click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm.locator('.delete-confirm-title')).toHaveText('删除技能？');
  expect((await shape(confirm)).r).toBe(12);

  await page.goto('/app/usage?scenario=home-c');
  const usage = page.getByRole('dialog', { name: '用量' });
  await expect(usage).toBeVisible();
  expect((await shape(usage)).r).toBe(12);
});

test('one search field: the same tint, no edge and a pill on Settings, skills, secrets, the app list and 成果', async ({
  page,
}) => {
  const tint = async () => tokenColor(page, '--search-field');
  const check = async (field: Locator) => {
    await expect(field).toBeVisible();
    expect(await bg(field)).toBe(await tint());
    expect(await field.evaluate((el) => getComputedStyle(el).borderTopWidth)).toBe('0px');
    await expectPill(field);
  };
  await page.goto('/app/settings/skills?scenario=06');
  await check(page.getByTestId('settings-search'));
  await check(page.getByTestId('skills-toolbar').locator('[data-slot="search-field"]'));
  await page.goto('/app/settings/secrets?scenario=secrets-list');
  await check(page.getByTestId('secrets-toolbar').locator('[data-slot="search-field"]'));
  await page.goto('/app/settings/mcp?scenario=07');
  await check(page.getByTestId('connect-apps-search').locator('xpath=ancestor::*[@data-slot="search-field"][1]'));
  await page.goto('/app?scenario=make-ref&pane=made');
  const made = page.getByRole('complementary', { name: '成果' });
  await made.getByRole('button', { name: '搜索成果' }).click();
  await check(made.getByTestId('made-search').locator('xpath=ancestor::*[@data-slot="search-field"][1]'));
});

test('the open provider in Settings › 模型 › 服务商 is the flat grey tint in its card, not a card in the card', async ({
  page,
}) => {
  await page.goto('/app/settings/routing?scenario=model-routing');
  const open = page.locator('[data-testid="provider-instance"][aria-current="true"]');
  await expect(open).toHaveCount(1);
  await expect.poll(() => bg(open)).toBe(await tokenColor(page, '--menu-hover'));
  expect(await open.evaluate((el) => getComputedStyle(el).boxShadow)).toBe('none');
});

test('a Settings search result is the grey menu tint, never the accent', async ({ page }) => {
  await page.goto('/app/settings/account?scenario=providers-fleet');
  const search = page.getByTestId('settings-search').getByRole('combobox');
  await search.fill('模型');
  const current = page.getByTestId('settings-search-results').locator('[data-slot="search-row"][data-selected]');
  await expect(current).toHaveCount(1);
  await expect.poll(() => bg(current)).toBe(await tokenColor(page, '--menu-hover'));
});

test('the picked day in the calendar is the press plate and a hovered day the hover plate, never the accent', async ({
  page,
}) => {
  await page.goto('/app?scenario=home-c&pane=tasks&tab=scheduled');
  await page.getByTestId('schedule-new').first().click();
  const dialog = page.getByRole('dialog', { name: '新建定时' });
  await dialog.getByRole('combobox', { name: '频率' }).click();
  await page.getByRole('option', { name: '单次', exact: true }).click();
  await dialog.getByRole('button', { name: /^日期/ }).click();
  const calendar = page.getByTestId('date-picker');
  const picked = calendar.locator('[data-day][aria-pressed="true"]');
  await expect(picked).toHaveCount(1);
  const other = calendar.locator('[data-day][aria-pressed="false"]:not([aria-disabled])').nth(3);
  await other.hover();
  await expect.poll(() => bg(other)).toBe(await tokenColor(page, '--menu-hover'));
  await expect.poll(() => bg(picked)).toBe(await tokenColor(page, '--menu-press'));
  expect(await bg(picked)).not.toBe(await tokenColor(page, '--primary'));
});

test('the toolbar 新建 is a pill beside the pill search field and sort button', async ({ page }) => {
  await page.goto('/app/settings/skills?scenario=06');
  const add = page.getByTestId('resource-new');
  await expect(add).toBeVisible();
  await expectPill(add);
  await expectPill(page.getByRole('button', { name: /排序/ }));
});

test.describe('on a touch screen at 390', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  /** The track keeps its 32px pill (inset in its header row when it sits in one), and each option still answers a 44px
   *  tap (A8). */
  async function expectInsetTrack(track: Locator, inHeader = true) {
    await expect(track).toBeVisible();
    await settleAnimations(track);
    const look = await track.evaluate((el) => {
      // The row is the nearest ancestor taller than the track (a Tabs root is display: contents, a wrapper may hug it).
      const box = el.getBoundingClientRect();
      let holder = el.parentElement;
      while (holder !== null && holder.getBoundingClientRect().height <= box.height + 1) holder = holder.parentElement;
      const row = holder?.getBoundingClientRect();
      // A tap 20px above or below an option's centre, outside the visible pill, still lands on that option.
      const hits = [...el.querySelectorAll('[data-segmented="option"]')].map((option) => {
        const r = option.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        return [y - 20, y + 20].every((at) => option.contains(document.elementFromPoint(x, at)));
      });
      return { h: box.height, top: box.top - (row?.top ?? 0), bottom: (row?.bottom ?? 0) - box.bottom, hits };
    });
    expect(Math.round(look.h)).toBe(32);
    if (inHeader)
      expect(Math.min(look.top, look.bottom), 'the pill sits inside its row, not edge to edge').toBeGreaterThanOrEqual(4);
    expect(look.hits.length).toBeGreaterThan(1);
    expect(look.hits, 'each option answers a 44px-tall tap').not.toContain(false);
  }

  test('a segmented track stays a 32px pill inset in the 文件 panel header and in Settings, and each option takes a 44px tap', async ({
    page,
  }) => {
    await page.goto('/app?scenario=01&artifact=att-2.html&artifactName=pricing.html');
    await expectInsetTrack(page.getByRole('tablist', { name: '对话或文件' }));
    await expectInsetTrack(page.getByRole('tablist', { name: '显示方式' }));
    await page.goto('/app/settings/routing?scenario=model-routing');
    await expectInsetTrack(page.locator('[data-segmented="track"]').first(), false);
  });
});
