import { expect, type Page, test } from '@playwright/test';
import { mockLive, TASK, THREAD } from './chief-home-mock';
import { expectDraft } from './plain-field';

const HOME = '/app?scenario=home-c';

const homeComposer = (page: Page) => page.getByTestId('home-c').getByTestId('chief-composer-input');

test('typing with nothing focused lands the keys in the home composer', async ({ page }) => {
  await page.goto(HOME);
  const composer = homeComposer(page);
  await expect(composer).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.type('Hi there');
  await expect(composer).toBeFocused();
  await expectDraft(composer).toBe('Hi there');
});

test('typing after clicking a sidebar row still reaches the composer', async ({ page }) => {
  await page.goto(HOME);
  const composer = homeComposer(page);
  await expect(composer).toBeVisible();
  await page.getByRole('button', { name: '搜索' }).focus();
  await page.keyboard.press('x');
  await expect(composer).toBeFocused();
  await expectDraft(composer).toBe('x');
});

test('modifier chords, Space and Enter do not steal focus', async ({ page }) => {
  await page.goto(HOME);
  const composer = homeComposer(page);
  await expect(composer).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  for (const key of ['Meta+c', 'Control+c', 'Alt+c', 'Space', 'Enter', 'Tab', 'Escape', 'ArrowDown']) {
    await page.keyboard.press(key);
    await expect(composer).not.toBeFocused();
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  }
  await expectDraft(composer).toBe('');
});

test('an open dialog keeps its keys', async ({ page }) => {
  await page.goto(HOME);
  await expect(page.getByTestId('home-c')).toBeVisible();
  await page.keyboard.press('Meta+k');
  const field = page.getByRole('dialog', { name: '搜索' }).getByRole('combobox');
  await expect(field).toBeFocused();
  await page.keyboard.type('ab');
  await expect(field).toHaveValue('ab');
  await expectDraft(homeComposer(page)).toBe('');
});

async function mockPendingQuestion(page: Page) {
  const question = {
    kind: 'ask_user_question',
    requestId: 'req-1',
    status: 'pending',
    questions: [
      {
        header: 'Model',
        question: 'Which model should rerun it?',
        options: [{ label: 'Claude subscription' }, { label: 'Hold it' }],
      },
    ],
    answers: null,
  };
  await mockLive(page, {
    threads: [THREAD],
    todos: [TASK],
    messages: [
      { id: 'm1', role: 'user', content: 'rerun #9', createdAt: 10 },
      { id: 'm2', role: 'assistant', content: JSON.stringify(question), createdAt: 11 },
    ],
  });
}

test('a pending question leaves digits alone: typed with nothing focused, they land in the composer', async ({
  page,
}) => {
  await mockPendingQuestion(page);
  await page.goto('/app');
  const composer = homeComposer(page);
  const option = page.getByTestId('chief-question-option-0-0');
  await expect(option).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('1');
  await expectDraft(composer).toBe('1');
  await expect(option).toHaveAttribute('aria-pressed', 'false');
});
