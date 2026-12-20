import { expect, type Locator, type Page } from '@playwright/test';
import { pressAndExpect } from './helpers.js';
import { draftOf } from './plain-field';

export interface AuditPage {
  name: string;
  url: string;
  ready: (page: Page) => Locator;
  open?: (page: Page) => Promise<void>;
}

const row = (page: Page) => page.getByTestId('resource-row').first();
const card = (page: Page) => page.getByTestId('page-col').locator('.settings-card').first();
const searchDialog = (page: Page) => page.getByRole('dialog', { name: '搜索' });
const searchInput = (page: Page) => searchDialog(page).getByLabel('搜索');
export const composerInput = (page: Page) =>
  page.getByTestId('home-c').getByTestId('chief-composer-input');

async function expectFieldText(field: Locator, text: string, message: string): Promise<void> {
  if (await field.evaluate((node) => (node as HTMLElement).isContentEditable)) {
    await expect.poll(() => draftOf(field), { message }).toBe(text);
  } else {
    await expect(field, message).toHaveValue(text);
  }
}

export async function expectTypedInFull(field: Locator, text: string): Promise<void> {
  await expectFieldText(field, text, `the capture must show "${text}" typing complete`);
}

export async function typeIntoField(page: Page, field: Locator, text: string): Promise<void> {
  await expect(field).toBeVisible();
  if (!(await field.evaluate((node) => node === document.activeElement))) await field.click();
  await expect(field, 'typing starts in the focused field').toBeFocused();
  await expectFieldText(field, '', 'typing starts from an empty field');
  await page.keyboard.type(text);
  await expectTypedInFull(field, text);
}

export const PAGES: AuditPage[] = [
  {
    name: 'search',
    url: '/app?scenario=01&pane=tasks&tab=scheduled',
    open: async (page) => {
      await page.waitForSelector('.board-sidebar', { state: 'attached' });
      await pressAndExpect(page, 'Meta+k', searchDialog(page));
      await typeIntoField(page, searchInput(page), 'probe');
    },
    ready: (p) => searchDialog(p).locator('[data-row-kind="todo"]').first(),
  },
  {
    name: 'new task home composer',
    url: '/app?scenario=01&pane=tasks&tab=scheduled',
    open: async (page) => {
      await page
        .getByRole('complementary')
        .locator('[data-slot="sidebar-nav-row"]', { hasText: 'Coordinator' })
        .click();
    },
    ready: (p) => p.getByTestId('home-c').getByTestId('chief-composer-input'),
  },
  {
    name: 'new task home composer filled',
    url: '/app?scenario=01&pane=tasks&tab=scheduled',
    open: async (page) => {
      await page
        .getByRole('complementary')
        .locator('[data-slot="sidebar-nav-row"]', { hasText: 'Coordinator' })
        .click();
      await typeIntoField(page, composerInput(page), 'probe');
    },
    ready: (p) => p.getByTestId('home-c').getByTestId('chief-composer-input'),
  },
  {
    name: 'schedules list',
    url: '/app?scenario=r3-93&pane=tasks&tab=scheduled',
    ready: (p) => p.locator('[data-slot="schedule-row"]').first(),
  },
  {
    name: 'schedules form',
    url: '/app?scenario=r3-93&pane=tasks&tab=scheduled',
    open: (page) => page.locator('[data-slot="schedule-row"]').first().click(),
    ready: (p) => p.locator('[data-slot="dialog-content"]'),
  },
  {
    name: 'project settings',
    url: '/app/project/ZAQczKCu0MOAzC1ZqcFlX/settings?scenario=r2-24c',
    ready: (p) => p.getByTestId('project-icon-trigger'),
  },
  {
    name: 'machines',
    url: '/app/settings/machines?scenario=06',
    ready: (p) => p.getByTestId('machine-item').first(),
  },
  { name: 'skills', url: '/app/resources/skills?scenario=06', ready: row },
  {
    name: 'providers',
    url: '/app/resources/providers?scenario=01',
    ready: (p) => p.getByTestId('provider-editor'),
  },
  {
    name: 'secrets',
    url: '/app/resources/secrets?scenario=01',
    ready: (p) => p.getByTestId('resource-empty'),
  },
  {
    name: 'mcp servers',
    url: '/app/resources/mcp-servers?scenario=07',
    ready: (p) => p.getByTestId('mcp-local'),
  },
  { name: 'account', url: '/app/account?scenario=13', ready: card },
  {
    name: 'usage',
    url: '/app/usage?scenario=home-c',
    ready: (p) => p.locator('[data-day]').first(),
  },
  {
    name: 'settings routing',
    url: '/app/settings/routing?scenario=model-routing',
    ready: (p) => p.locator('[data-instance-id]').first(),
  },
  {
    name: 'settings im',
    url: '/app/settings/im?scenario=01',
    ready: (p) => p.getByTestId('page-col'),
  },
  {
    name: 'project new',
    url: '/app/project/new?scenario=01',
    ready: (p) => p.locator('#prj-new-repo'),
  },
  {
    name: 'machines authorize',
    url: '/app/machines/authorize?scenario=06',
    ready: (p) => p.getByRole('region', { name: '授权执行机' }),
  },
  {
    name: 'tray',
    url: '/tray?scenario=home-c',
    ready: (p) => p.locator('body'),
  },
];
