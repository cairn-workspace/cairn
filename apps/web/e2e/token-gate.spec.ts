import { expect, type APIRequestContext, type Page, test } from '@playwright/test';
import { bootLiveServer, type LiveServer } from './live-server';


test.describe.configure({ mode: 'serial' });
const GATE_TOKEN = 'cairn-e2e-gate-token-0123456789abcdef';
const FORGED_TAILSCALE_LOGIN = 'xiechimon@github';

function recordStreamUrls(page: Page): string[] {
  const urls: string[] = [];
  page.on('websocket', (socket) => urls.push(socket.url()));
  page.on('request', (request) => {
    if (request.resourceType() === 'eventsource') urls.push(request.url());
  });
  return urls;
}

async function issuePairingCode(request: APIRequestContext, base: string): Promise<string> {
  const res = await request.post(`${base}/api/remote/pairing`, {
    headers: { authorization: `Bearer ${GATE_TOKEN}` },
  });
  expect(res.status()).toBe(201);
  return ((await res.json()) as { code: string }).code;
}

async function environmentId(request: APIRequestContext, base: string): Promise<string> {
  const res = await request.get(`${base}/api/remote/descriptor`);
  expect(res.status()).toBe(200);
  return ((await res.json()) as { environmentId: string }).environmentId;
}

async function redeemViaLink(page: Page, request: APIRequestContext, base: string): Promise<void> {
  const [code, env] = await Promise.all([
    issuePairingCode(request, base),
    environmentId(request, base),
  ]);
  await page.goto('about:blank');
  await page.goto(`${base}/app#pair=${encodeURIComponent(code)}&env=${encodeURIComponent(env)}`);
}

async function seedExistingInstall(
  request: APIRequestContext,
  base: string,
  token: string | null,
): Promise<void> {
  const headers: Record<string, string> = {};
  if (token !== null) headers.authorization = `Bearer ${token}`;
  const res = await request.post(`${base}/api/projects`, {
    data: { name: 'Token gate existing install' },
    headers,
  });
  expect(res.status()).toBe(201);
}

let authed: LiveServer;
let openServer: LiveServer;
let hostServer: LiveServer;

test.beforeAll(async ({ request }) => {
  authed = await bootLiveServer(GATE_TOKEN, { CAIRN_REQUIRE_TOKEN: '1' });
  openServer = await bootLiveServer(null);
  hostServer = await bootLiveServer(`${GATE_TOKEN}-host`);
  await Promise.all([
    seedExistingInstall(request, authed.base, GATE_TOKEN),
    seedExistingInstall(request, openServer.base, null),
  ]);
});

test.afterAll(async () => {
  await Promise.all([authed, openServer, hostServer].map((server) => server?.dispose()));
});

test('auth on, loopback: the gate blocks the board until a pairing code opens it as a device', async ({
  page,
  request,
}) => {
  const urls = recordStreamUrls(page);
  await page.goto(`${authed.base}/app`);
  await expect(page.locator('.token-gate')).toBeVisible();

  await redeemViaLink(page, request, authed.base);

  await expect(page.locator('.token-gate')).toHaveCount(0);
  await expect(
    page.locator('.board-sidebar, [data-testid="first-run-setup"]'),
  ).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('cairn.token'))).toBeNull();
  await expect
    .poll(() => urls.some((url) => url.includes('/stream?') && url.includes('ticket=')))
    .toBe(true);
  for (const url of urls) expect(url).not.toContain('token=');
});

test('auth on: a stored owner token is cleared and is not sent', async ({ page, request }) => {
  const urls = recordStreamUrls(page);
  await page.addInitScript(() => localStorage.setItem('cairn.token', 'stale-bad-token'));
  await page.goto(`${authed.base}/app`);
  await expect(page.locator('.token-gate')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('cairn.token'))).toBeNull();

  await redeemViaLink(page, request, authed.base);
  await expect(
    page.locator('.board-sidebar, [data-testid="first-run-setup"]'),
  ).toBeVisible();
  await expect.poll(() => urls.some((url) => url.includes('/stream'))).toBe(true);
  for (const url of urls) expect(url).not.toContain('stale-bad-token');
});

test('auth off: zero gate page, zero token attached, behavior unchanged', async ({ page }) => {
  const urls = recordStreamUrls(page);
  const firstLoad = page.waitForResponse(
    (res) => res.url().endsWith('/api/teams') || res.url().endsWith('/api/bootstrap'),
  );
  await page.goto(`${openServer.base}/app`);

  await expect(
    page.locator('.board-sidebar, [data-testid="first-run-setup"]'),
  ).toBeVisible();
  await expect(page.locator('.token-gate')).toHaveCount(0);
  const res = await firstLoad;
  expect(res.status()).toBe(200);
  expect(res.request().headers().authorization).toBeUndefined();
  await expect.poll(() => urls.some((url) => url.includes('/stream'))).toBe(true);
  for (const url of urls) {
    expect(url).not.toContain('token=');
  }
});

test('auth on, a browser on the server computer opens the app with no password', async ({ page }) => {
  await page.goto(`${hostServer.base}/app`);
  await expect(page.locator('.token-gate')).toHaveCount(0);
  await expect(page.getByText('Sign in to Cairn')).toHaveCount(0);
  const status = await page.evaluate(async () => (await fetch('/api/teams')).status);
  expect(status).toBe(200);
});

test('a forged Tailscale-User-Login header does not open the board', async ({ page }) => {
  await page.setExtraHTTPHeaders({ 'Tailscale-User-Login': FORGED_TAILSCALE_LOGIN });
  await page.goto(`${authed.base}/app`);
  await expect(page.locator('.token-gate')).toBeVisible();
});

test('s274: passwordless server login gate offers pairing-code / pairing-link sign-in instead of a dead end', async ({
  page,
  request,
}) => {
  await page.goto(`${authed.base}/app`);
  await expect(page.locator('.token-gate')).toBeVisible();
  await expect(page.getByTestId('password-not-set')).toBeVisible();
  await expect(page.getByTestId('password-input')).toHaveCount(0);
  await expect(page.getByTestId('pairing-sign-in-form')).toBeVisible();
  await expect(page.getByTestId('pairing-input')).toBeVisible();

  await page.getByTestId('pairing-input').fill('INVALID-PAIR-CODE');
  await page.getByTestId('pairing-submit').click();
  await expect(page.getByTestId('pairing-error')).toHaveText('配对码或配对链接无效或已过期。');

  const [code, env] = await Promise.all([
    issuePairingCode(request, authed.base),
    environmentId(request, authed.base),
  ]);
  await page
    .getByTestId('pairing-input')
    .fill(`${authed.base}/app#pair=${encodeURIComponent(code)}&env=${encodeURIComponent(env)}`);
  await page.getByTestId('pairing-submit').click();
  await expect(page.locator('.token-gate')).toHaveCount(0);
  await expect(page.locator('.board-sidebar, [data-testid="first-run-setup"]')).toBeVisible();
});

test('auth on: a new browser signs in with the server password, with no other device involved', async ({
  page,
  request,
}) => {
  await page.goto(`${authed.base}/app`);
  await expect(page.locator('.token-gate')).toBeVisible();
  await expect(page.getByTestId('password-not-set')).toBeVisible();
  await expect(page.getByTestId('password-input')).toHaveCount(0);

  const set = await request.put(`${authed.base}/api/remote/sign-in-password`, {
    headers: { authorization: `Bearer ${GATE_TOKEN}` },
    data: { password: 'e2e sign-in password' },
  });
  expect(set.status()).toBe(204);

  await page.reload();
  await expect(page.locator('.token-gate')).toBeVisible();
  await expect(page.getByText(/access token|approve/i)).toHaveCount(0);
  await page.getByTestId('password-input').fill('not the password');
  await page.getByTestId('password-submit').click();
  await expect(page.getByTestId('password-error')).toHaveText('密码有误，请重试。');

  await page.getByTestId('password-input').fill('e2e sign-in password');
  await page.getByTestId('password-submit').click();
  await expect(page.locator('.token-gate')).toHaveCount(0);
  await expect(page.locator('.board-sidebar, [data-testid="first-run-setup"]')).toBeVisible();
});

test('s274: password-enabled server login gate can switch to pairing-code sign-in', async ({
  page,
  request,
}) => {
  await page.goto(`${authed.base}/app`);
  await expect(page.locator('.token-gate')).toBeVisible();
  await expect(page.getByTestId('password-input')).toBeVisible();
  await page.getByTestId('toggle-pairing-sign-in').click();
  await expect(page.getByTestId('pairing-sign-in-form')).toBeVisible();

  const code = await issuePairingCode(request, authed.base);
  await page.getByTestId('pairing-input').fill(code);
  await page.getByTestId('pairing-submit').click();
  await expect(page.locator('.token-gate')).toHaveCount(0);
  await expect(page.locator('.board-sidebar, [data-testid="first-run-setup"]')).toBeVisible();
});
