import { expect, type Locator, type Page, type Route, test } from '@playwright/test';
import { stubCoordinatorChief } from './helpers.js';
import { evidenceShot } from './evidence';
import { expectDraft } from './plain-field';

const TEAM_ID = 'team-1';
const PROJECT_ID = 'project-1';
const USER = { id: 'user-1', displayName: '我', avatarUrl: null };
const TEAM = { id: TEAM_ID, name: 'Team', createdAt: 0, plan: 'free', avatarStyle: null };

// 1x1 transparent PNG — fallback bytes before the painted test card loads.
const PNG_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** Mutable art holder: the attachments stub reads it per request, so tests
 *  can paint the card after boot and both the paste bytes and the stubbed
 *  read endpoint serve the identical image (placeholder↔settled continuity
 *  needs same bytes on both sides). */
interface TestArt {
  b64: string;
}

const CARD_W = 120;
const CARD_H = 80;

/** Paint a recognizable 120x80 test card (gradient + ticket tag) and return
 *  its PNG base64 — placeholder thumbnails and settled chips paint real,
 *  human-readable pixels instead of 1px stubs. */
async function renderTestCard(page: Page): Promise<string> {
  return page.evaluate(
    ({ w, h }) => {
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (ctx === null) throw new Error('no 2d context');
      const grad = ctx.createLinearGradient(0, 0, w, h);
      grad.addColorStop(0, '#7c5cff');
      grad.addColorStop(1, '#2fd4a7');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 22px sans-serif';
      ctx.fillText('#757', 12, 34);
      ctx.font = '13px sans-serif';
      ctx.fillText('paste', 12, 58);
      const url = canvas.toDataURL('image/png');
      const comma = url.indexOf(',');
      if (comma < 0) throw new Error('bad data url');
      return url.slice(comma + 1);
    },
    { w: CARD_W, h: CARD_H },
  );
}

async function settledBox(target: Locator) {
  type Box = NonNullable<Awaited<ReturnType<Locator['boundingBox']>>>;
  let previous: Box | null = null;
  let settled: Box | null = null;
  await expect
    .poll(
      async () => {
        const box = await target.boundingBox();
        const unchanged =
          box !== null &&
          previous !== null &&
          box.x === previous.x &&
          box.y === previous.y &&
          box.width === previous.width &&
          box.height === previous.height;
        previous = box;
        settled = unchanged ? box : null;
        return unchanged;
      },
      { intervals: [50, 100, 100, 250] },
    )
    .toBe(true);
  return settled as Box | null;
}

async function stubBoot(page: Page, art: TestArt) {
  await page.route('{http,https}://*/api/**', (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    return route.fulfill({ status: 500, json: { error: 'e2e stub: not the surface under test' } });
  });
  await page.route('{http,https}://*/api/instance', (route) => route.fulfill({ json: { instance: TEAM, singleUser: true } }));
  await page.route('{http,https}://*/api/user/me', (route) => route.fulfill({ json: USER }));
  await page.route(`{http,https}://*/api/teams/${TEAM_ID}/notifications`, (route) =>
    route.fulfill({ json: { unreadThreadIds: [] } }),
  );
  // Settled thumbnails + preview images read through this endpoint — the
  // bytes are whatever the test painted (art live-read per request).
  await page.route('{http,https}://*/api/attachments/*', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'image/png',
      body: Buffer.from(art.b64, 'base64'),
    }),
  );
}

interface GrantCall {
  fileName: string;
  mimeType: string;
  size: number;
  scope: string;
}

/** Hold every grant/upload request until the test releases it, so the
 *  in-flight window stays open for placeholder assertions. */
async function deferUploads(page: Page, ext = 'png') {
  const held: Route[] = [];
  await page.route('{http,https}://*/api/uploads/grant', (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    held.push(route);
  });
  await page.route('{http,https}://*/api/uploads/upload', (route, request) => {
    if (request.method() !== 'POST') return route.fallback();
    held.push(route);
  });
  let n = 0;
  return {
    held,
    async releaseAll() {
      for (const route of held.splice(0)) {
        n += 1;
        const url = String(route.request().url());
        if (url.endsWith('/grant')) {
          await route.fulfill({
            json: {
              uploadUrl: '/api/uploads',
              grant: `grant-${n}`,
              key: `${TEAM_ID}/att-${n}.${ext}`,
              attachmentId: `att-${n}`,
            },
          });
        } else {
          await route.fulfill({ json: { id: 'x', key: 'x', sizeBytes: 3 } });
        }
      }
    },
  };
}

/** Synthetic clipboard paste carrying the painted test-card bytes, so
 *  blob-URL thumbnails actually paint (composer-paste.spec FM10 discipline). */
async function pastePng(page: Page, selector: string, b64: string, count = 1) {
  await page.evaluate(
    ({ selector, count, b64 }) => {
      const ta = document.querySelector(selector);
      if (!(ta instanceof HTMLElement)) throw new Error(`no composer: ${selector}`);
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      for (let i = 0; i < count; i += 1) {
        dt.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
      }
      ta.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }),
      );
    },
    { selector, count, b64 },
  );
}

// —— chief face fixtures ————

const PROJECT = {
  id: PROJECT_ID,
  name: 'cairn',
  teamId: TEAM_ID,
  repoKind: 'hosted',
  repoName: 'cairn',
  githubRepo: null,
  localPath: null,
};

// —— chief face ————

async function openChief(page: Page, art: TestArt) {
  await stubBoot(page, art);
  await page.route('{http,https}://*/api/todos?*', (route) => route.fulfill({ json: [] }));
  await page.route('{http,https}://*/api/projects?*', (route) => route.fulfill({ json: [PROJECT] }));
  await page.route('{http,https}://*/api/skills?*', (route) => route.fulfill({ json: [] }));
  await page.route(`{http,https}://*/api/teams/${TEAM_ID}/machines`, (route) => route.fulfill({ json: [] }));
  await page.route(`{http,https}://*/api/teams/${TEAM_ID}/chief/threads`, (route, request) => {
    if (request.method() !== 'GET') return route.fallback();
    return route.fulfill({ json: [] });
  });
  await stubCoordinatorChief(page, TEAM_ID, USER.id);
  const todosLoaded = page.waitForResponse(
    (r) => r.url().includes('/api/todos') && r.status() === 200,
  );
  await page.goto('/app');
  await todosLoaded;

  const coordinator = page.getByTestId('home-c');
  await expect(coordinator).toBeVisible();
  const input = page.getByTestId('chief-composer-input');
  await expect(input).toBeVisible();
  return { coordinator, input };
}

test('chief face: placeholder → settled chip → in-place image preview', async ({ page }) => {
  const deferred = await deferUploads(page);
  const art: TestArt = { b64: PNG_1PX };
  const { coordinator, input } = await openChief(page, art);
  art.b64 = await renderTestCard(page);

  await pastePng(page, '[data-testid="chief-composer-input"]', art.b64);

  const strip = coordinator.getByRole('status', { name: '附件' });
  await expect(strip).toBeVisible();
  await expect(strip.getByTestId('attachment-pending')).toBeVisible();
  await evidenceShot(page, 'strip-chief-placeholder.png');

  await expect.poll(() => deferred.held.length).toBe(1);
  await deferred.releaseAll(); // grant
  await expect.poll(() => deferred.held.length).toBe(1);
  await deferred.releaseAll(); // upload
  await expectDraft(input).toBe('');
  await expectDraft(input).not.toMatch(/attachment:/);

  const chip = strip.getByRole('button', { name: 'pasted-image-1.png', exact: true });
  await expect(chip).toBeVisible();
  await chip.click();
  const lightbox = page.getByTestId('media-lightbox');
  await expect(lightbox.getByTestId('media-lightbox-name')).toHaveText('pasted-image-1.png');
  const view = lightbox.getByRole('img', { name: 'pasted-image-1.png' });
  await expect.poll(() => view.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(
    CARD_W,
  );
  await expect(page.getByTestId('artifact-panel')).toHaveCount(0);
  await evidenceShot(page, 'strip-chief-preview.png');
  await lightbox.getByTestId('media-lightbox-close').click();
  await expect(lightbox).toHaveCount(0);
});

