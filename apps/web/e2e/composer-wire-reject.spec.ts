import { expect, type Page, test } from '@playwright/test';
import { stubCoordinatorChief } from './helpers.js';
import { evidenceShot } from './evidence';
import { expectDraft } from './plain-field';

// Composer wire single source (#625): the chief drawer composer runs the
// useComposerWire send contract. The contract's observable law is the
// async reject path (#631/#635 chief send): Enter sends, a successful send
// clears the draft, and a rejected send keeps every word in the box (the
// failure toast belongs to the mutation-owning surface).
//
// Failure modes pinned here (one test per mode):
//  1. chief face: send POST rejected (500) — the draft survives as an
//     unsent bubble and one press retries it (#635);
//  2. chief face: send POST accepted — the draft clears (the success half
//     of the contract must not be pinned only by its reject half);
//  3. chief face: IME composition edges — blur, visibilitychange and
//     compositioncancel must never strand the composer in a composing
//     state that swallows Enter.
//
// Enter-to-send is pinned by construction: every test drives the send
// through the keyboard, not the button.
//
// Data face = live face stubbed (merge-reject / skills-readonly stubBoot
// discipline): no ?scenario= means the real API branch; the surface under
// test gets its own stubs and every other GET falls through to a 500 the
// app already tolerates (data ?? [] family).

const TEAM_ID = 'team-1';
const USER = { id: 'user-1', displayName: '我', avatarUrl: null };
const TEAM = { id: TEAM_ID, name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null };

// Evidence screenshots go through evidenceShot (no-op by default; to
// regenerate evidence for a PR, run with
// CAIRN_E2E_EVIDENCE=docs/verify/<ticket> — see e2e/evidence.ts).
// Historical evidence = the committed docs/verify/625/after/; regression
// runs must never rewrite it.

/** Boot face: teams / user me carry the teamId, every other GET 500s.
 *  page.route matches in reverse registration order — catch-all first. */
async function stubBoot(page: Page) {
  await page.route('{http,https}://*/api/**', (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } });
  });
  await page.route('{http,https}://*/api/instance', (route) => route.fulfill({ json: { instance: TEAM, singleUser: true } }));
  await page.route('{http,https}://*/api/user/me', (route) => route.fulfill({ json: USER }));
  await page.route(`{http,https}://*/api/teams/${TEAM_ID}/notifications`, (route) =>
    route.fulfill({ json: { unreadThreadIds: [] } }),
  );
}

const CHIEF_DRAFT = '帮我看看这个项目的进展';

async function openChiefHome(page: Page) {
  await stubBoot(page);
  await page.route(`{http,https}://*/api/teams/${TEAM_ID}/chief/threads`, (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    return route.fulfill({ json: [] });
  });
  await stubCoordinatorChief(page, TEAM_ID, USER.id);
  await page.goto('/app');
  const input = page.getByTestId('home-c').getByTestId('chief-composer-input');
  await expect(input).toBeVisible();
  await expect(input).toBeEditable();
  return input;
}

test('chief face: a rejected send (500) stays as an unsent bubble and one press retries it', async ({
  page,
}) => {
  const input = await openChiefHome(page);
  let posts = 0;
  await page.route(`{http,https}://*/api/teams/${TEAM_ID}/chief/threads`, (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    posts += 1;
    if (posts === 1) return route.fulfill({ status: 500, json: { error: 'upstream refused' } });
    return route.fulfill({
      status: 200,
      json: { thread: { id: 'chief-1', teamId: TEAM_ID, title: CHIEF_DRAFT, createdAt: 0 } },
    });
  });

  await input.fill(CHIEF_DRAFT);
  await input.press('Enter');

  await expect.poll(() => posts).toBe(1);
  await expectDraft(input).toBe('');
  await expect(page.getByTestId('user-msg-retry')).toHaveText('未发送 · 重试');
  await expect(page.locator('[data-sonner-toast]')).toHaveCount(0);
  await evidenceShot(page, 'chief-reject-stays-in-thread.png');

  await page.getByTestId('user-msg-retry').click();
  await expect.poll(() => posts).toBe(2);
  await expect(page.getByTestId('user-msg-retry')).toHaveCount(0);
});

test('chief face: an accepted send clears the draft', async ({ page }) => {
  const input = await openChiefHome(page);
  let posts = 0;
  await page.route(`{http,https}://*/api/teams/${TEAM_ID}/chief/threads`, (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    posts += 1;
    return route.fulfill({
      status: 200,
      json: { thread: { id: 'chief-1', teamId: TEAM_ID, title: CHIEF_DRAFT, createdAt: 0 } },
    });
  });

  await input.fill(CHIEF_DRAFT);
  await input.press('Enter');

  await expect.poll(() => posts).toBe(1);
  await expectDraft(input).toBe('');
  await evidenceShot(page, 'chief-send-clears-draft.png');
});

test('chief face: blur during IME composition without compositionend lets subsequent Enter send', async ({
  page,
}) => {
  const input = await openChiefHome(page);
  let posts = 0;
  await page.route(`{http,https}://*/api/teams/${TEAM_ID}/chief/threads`, (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    posts += 1;
    return route.fulfill({
      status: 200,
      json: { thread: { id: 'chief-ime-blur', teamId: TEAM_ID, title: CHIEF_DRAFT, createdAt: 0 } },
    });
  });

  await input.click();
  await input.fill(CHIEF_DRAFT);
  await input.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
  });
  await input.press('Enter');
  expect(posts).toBe(0);

  await input.evaluate((el) => {
    (el as HTMLElement).blur();
  });
  await input.click();
  await input.press('Enter');

  await expect.poll(() => posts).toBe(1);
  await expectDraft(input).toBe('');
});

test('chief face: window blur and document visibilitychange during IME composition reset stuck state', async ({
  page,
}) => {
  const input = await openChiefHome(page);
  let posts = 0;
  await page.route(`{http,https}://*/api/teams/${TEAM_ID}/chief/threads`, (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    posts += 1;
    return route.fulfill({
      status: 200,
      json: { thread: { id: `chief-ime-${posts}`, teamId: TEAM_ID, title: CHIEF_DRAFT, createdAt: 0 } },
    });
  });

  await input.click();
  await input.fill(CHIEF_DRAFT);
  await input.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    window.dispatchEvent(new Event('blur'));
  });
  await input.press('Enter');
  await expect.poll(() => posts).toBe(1);
  await expectDraft(input).toBe('');

  await input.click();
  await input.fill(CHIEF_DRAFT);
  await input.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await input.press('Enter');
  await expect.poll(() => posts).toBe(2);
  await expectDraft(input).toBe('');
});

test('chief face: compositioncancel and non-composing input reset stuck composing state', async ({
  page,
}) => {
  const input = await openChiefHome(page);
  let posts = 0;
  await page.route(`{http,https}://*/api/teams/${TEAM_ID}/chief/threads`, (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    posts += 1;
    return route.fulfill({
      status: 200,
      json: { thread: { id: `chief-ime-hardening-${posts}`, teamId: TEAM_ID, title: CHIEF_DRAFT, createdAt: 0 } },
    });
  });

  await input.click();
  await input.fill(CHIEF_DRAFT);
  await input.evaluate((el) => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    el.dispatchEvent(new CompositionEvent('compositioncancel', { bubbles: false, data: '' }));
  });
  await input.press('Enter');
  await expect.poll(() => posts).toBe(1);
  await expectDraft(input).toBe('');

  await input.click();
  await input.fill(CHIEF_DRAFT);
  await input.evaluate((el, draft) => {
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
    el.textContent = `${draft}a`;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true, data: 'a' }));
  }, CHIEF_DRAFT);
  await input.press('Enter');
  expect(posts).toBe(1);

  await input.evaluate((el, draft) => {
    el.textContent = `${draft}b`;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: false, data: 'b' }));
  }, CHIEF_DRAFT);
  await input.press('Enter');
  await expect.poll(() => posts).toBe(2);
  await expectDraft(input).toBe('');
});
