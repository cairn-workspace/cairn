import { expect, type Page, test } from '@playwright/test';

const FROZEN_HEX: Record<'dark' | 'light', Record<string, string>> = {
  dark: {
    canvas: '#121212',
    background: '#191919',
    foreground: '#ededec',
    card: '#242424',
    'card-foreground': '#ededec',
    popover: '#2e2e2e',
    'popover-foreground': '#ededec',
    'select-fill': '#383838',
    primary: '#1c63c7',
    'primary-foreground': '#ffffff',
    secondary: '#262626',
    'secondary-foreground': '#ededec',
    muted: '#262626',
    'muted-foreground': '#b4b4b2',
    accent: '#262626',
    'accent-foreground': '#ededec',
    destructive: '#ffa39c',
    'border-strong': '#7c7c7a',
    ring: '#4cabff',
    'text-secondary': '#b4b4b2',
    'text-faint': '#7c7c7a',
    'chat-link': '#4cabff',
    'switch-on': '#3485fa',
    'count-badge': '#1c63c7',
    'card-button': '#ebb550',
    'accent-text': '#ebb550',
    'focus-ring': '#4cabff',
    'spot-text-on-tint': '#f2cf86',
    running: '#3fb950',
    'running-text': '#3fb950',
    'running-bar': '#3fb950',
    'running-track': '#2c2c2c',
    'accent-hover': '#33290f',
  },
  light: {
    canvas: '#f4f4f4',
    background: '#fbfbfb',
    foreground: '#1f2328',
    card: '#ffffff',
    'card-foreground': '#1f2328',
    popover: '#ffffff',
    'popover-foreground': '#1f2328',
    'select-fill': '#f5f6f7',
    primary: '#0062f6',
    'primary-foreground': '#ffffff',
    secondary: '#ededed',
    'secondary-foreground': '#1f2328',
    muted: '#ededed',
    'muted-foreground': '#5f6165',
    accent: '#ededed',
    'accent-foreground': '#1f2328',
    destructive: '#c41e2a',
    'border-strong': '#8a8b8f',
    ring: '#0062f6',
    'text-secondary': '#5f6165',
    'text-faint': '#848589',
    'chat-link': '#0667d8',
    'switch-on': '#005eee',
    'count-badge': '#0062f6',
    'card-button': '#9a6500',
    'accent-text': '#855700',
    'focus-ring': '#0062f6',
    'spot-text-on-tint': '#6e4900',
    running: '#116329',
    'running-text': '#116329',
    'running-bar': '#116329',
    'running-track': '#e5e5e5',
    'accent-hover': '#f7ecd2',
  },
};

const FROZEN_RGB: Record<'dark' | 'light', Record<string, string>> = {
  dark: {
    'sidebar-hover': 'rgb(255 255 255 / 0.05)',
    'sidebar-press': 'rgb(255 255 255 / 0.13)',
    'menu-hover': 'rgb(255 255 255 / 0.08)',
    'menu-press': 'rgb(255 255 255 / 0.15)',
    'raised-hover': 'rgb(255 255 255 / 0.04)',
    'raised-press': 'rgb(255 255 255 / 0.08)',
    'dialog-backdrop': 'rgb(0 0 0 / 0.5)',
    'border-subtle': 'rgb(255 255 255 / 0.06)',
    border: 'rgb(255 255 255 / 0.1)',
  },
  light: {
    'sidebar-hover': 'rgb(105 109 113 / 0.08)',
    'sidebar-press': 'rgb(0 0 0 / 0.13)',
    'menu-hover': 'rgb(0 0 0 / 0.08)',
    'menu-press': 'rgb(0 0 0 / 0.15)',
    'raised-hover': 'rgb(0 0 0 / 0.04)',
    'raised-press': 'rgb(0 0 0 / 0.08)',
    'dialog-backdrop': 'rgb(0 0 0 / 0.4)',
    'border-subtle': 'rgb(0 0 0 / 0.07)',
    border: 'rgb(0 0 0 / 0.12)',
  },
};

async function resolveColor(page: Page, value: string): Promise<string> {
  return page.evaluate((v) => {
    const el = document.createElement('div');
    el.style.backgroundColor = v;
    document.body.append(el);
    const out = getComputedStyle(el).backgroundColor;
    el.remove();
    return out;
  }, value);
}

async function tokenColor(page: Page, name: string): Promise<string> {
  return resolveColor(page, `var(--${name})`);
}

for (const theme of ['light', 'dark'] as const) {
  test(`frozen color slots stay put (${theme})`, async ({ page }) => {
    await page.addInitScript((t) => localStorage.setItem('cairn-theme', t), theme);
    await page.goto('/app?scenario=01');
    await page.waitForSelector('.board-sidebar');

    for (const [name, hex] of Object.entries(FROZEN_HEX[theme])) {
      const got = await tokenColor(page, name);
      const want = await resolveColor(page, hex);
      expect(got, name).toBe(want);
    }

    for (const [name, rgb] of Object.entries(FROZEN_RGB[theme])) {
      const got = await tokenColor(page, name);
      const want = await resolveColor(page, rgb);
      expect(got, name).toBe(want);
    }
  });

  test(`derived mix tokens resolve from existing slots (${theme})`, async ({ page }) => {
    await page.addInitScript((t) => localStorage.setItem('cairn-theme', t), theme);
    await page.goto('/app?scenario=01');
    await page.waitForSelector('.board-sidebar');

    const pairs: Array<[string, string]> = [
      ['canvas', theme === 'light' ? '#f4f4f4' : '#121212'],
      ['surface-1', 'var(--canvas)'],
      ['sidebar-surface', 'var(--canvas)'],
      ['accent-hover', theme === 'light' ? '#f7ecd2' : '#33290f'],
      ['dialog-surface', 'var(--popover)'],
      ['switch-off', 'var(--border-strong)'],
      ['hover-1', 'var(--sidebar-hover)'],
    ];
    for (const [name, formula] of pairs) {
      const got = await tokenColor(page, name);
      const want = await resolveColor(page, formula);
      expect(got, name).toBe(want);
    }
  });
}

test('structural tokens land at the Rex geometry', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cairn-theme', 'light'));
  await page.goto('/app?scenario=01');
  await page.waitForSelector('.board-sidebar');
  const vals = await page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    const px = (name: string) => {
      const probe = document.createElement('div');
      probe.style.width = `var(${name})`;
      document.body.append(probe);
      const width = getComputedStyle(probe).width;
      probe.remove();
      return width;
    };
    return {
      radii: ['mark', 'tile', 'control', 'sheet', 'card', 'window', 'pill'].map((step) =>
        px(`--radius-${step}`),
      ),
      inset: cs.getPropertyValue('--sheet-inset').trim(),
      gap: cs.getPropertyValue('--sheet-gap').trim(),
      corner: cs.getPropertyValue('--corner-line').trim(),
      rowH: cs.getPropertyValue('--row-h').trim(),
      rowPitch: cs.getPropertyValue('--row-pitch').trim(),
      panel: cs.getPropertyValue('--dur-panel').trim(),
      sidebarDur: cs.getPropertyValue('--dur-sidebar').trim(),
      sidebar: cs.getPropertyValue('--sidebar-w').trim(),
      chat: cs.getPropertyValue('--chat-max-w').trim(),
      expo: cs.getPropertyValue('--ease-out-expo').trim(),
      hairline: cs.getPropertyValue('--hairline').trim(),
    };
  });
  // The one radius scale (V33): 4 · 6 · 8 · 10 for sheets · 12 · 18 · the pill.
  expect(vals.radii).toEqual(['4px', '6px', '8px', '10px', '12px', '18px', '9999px']);
  expect([vals.inset, vals.gap, vals.corner]).toEqual(['8px', '8px', '25px']);
  expect([vals.rowH, vals.rowPitch]).toEqual(['32px', '34px']);
  const ms = (value: string) => Number.parseFloat(value) * (value.endsWith('ms') ? 1 : 1000);
  expect([ms(vals.panel), ms(vals.sidebarDur)]).toEqual([333, 250]);
  expect(vals.sidebar).toBe('240px');
  expect(vals.chat).toBe('768px');
  expect(vals.expo.replace(/0\./g, '.')).toBe('cubic-bezier(.16, 1, .3, 1)');
  expect(vals.hairline.length).toBeGreaterThan(0);
  expect(vals.hairline === '1px' || vals.hairline.startsWith('0.') || vals.hairline.startsWith('calc(')).toBe(true);
});
