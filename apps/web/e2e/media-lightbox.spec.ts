import { readFileSync } from 'node:fs';
import { type Browser, expect, type Locator, type Page, test } from '@playwright/test';
import { HISTORY, mockLive, type Row, THREAD } from './chief-home-mock';

// Owner decision 2026-12-12 (C58): an image, video or audio file opened from a conversation opens in place in one
// overlay over the whole window; documents keep the file panel (message-file-open, chief-files). Owner verdict the same
// day: the medium fills the window and the controls float over it, stepping aside while the owner looks.

const SHOT_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1000" viewBox="0 0 1600 1000"><rect width="1600" height="1000" fill="#d9d4c7"/><circle cx="800" cy="500" r="300" fill="#5379a0"/></svg>';
const SMALL_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300" viewBox="0 0 480 300"><rect width="480" height="300" fill="#d9d4c7"/><circle cx="240" cy="150" r="90" fill="#5379a0"/></svg>';
/** How far a fitted medium may stay from the window's edges, per side. */
const EDGE = 16;
/** Longer than the controls wait for a still pointer before they step aside. */
const IDLE = 4000;
const RAW_ROUTE = /^\/api\/conversations\/([^/]+)\/messages\/([^/]+)\/file\/raw$/;

type Answer = { status: number; contentType?: string; headers?: Record<string, string>; body: string | Buffer };
const svg: Answer = { status: 200, contentType: 'image/svg+xml', body: SHOT_SVG };

/** One second of a quiet 440 Hz tone as 8 kHz mono WAV, which every Chromium plays. */
function toneWav(): Buffer {
  const rate = 8000;
  const samples = Buffer.alloc(rate);
  for (let i = 0; i < rate; i++) samples[i] = 128 + Math.round(20 * Math.sin((2 * Math.PI * 440 * i) / rate));
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + samples.length, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate, 28);
  head.writeUInt16LE(1, 32);
  head.writeUInt16LE(8, 34);
  head.write('data', 36);
  head.writeUInt32LE(samples.length, 40);
  return Buffer.concat([head, samples]);
}

/**
 * A 6-second WebM with a duration and cues, so a player can seek in it: Playwright records a page that counts seconds,
 * and its encoder writes a seekable file (a MediaRecorder clip has neither duration nor cues).
 */
async function recordSeekableClip(browser: Browser, dir: string): Promise<Buffer> {
  const size = { width: 320, height: 180 };
  const context = await browser.newContext({ viewport: size, recordVideo: { dir, size } });
  const page = await context.newPage();
  await page.setContent(
    '<body style="margin:0;height:180px;display:flex;align-items:center;justify-content:center;font:700 96px sans-serif;color:#fff;background:#5379a0"><span id="n">0.0</span><script>const t0=performance.now();setInterval(()=>{const s=(performance.now()-t0)/1000;n.textContent=s.toFixed(1);document.body.style.background=Math.floor(s)%2?"#5379a0":"#a0535f"},50)</script></body>',
  );
  await page.waitForTimeout(6000);
  const video = page.video();
  await context.close();
  if (video === null) throw new Error('no recording');
  return readFileSync(await video.path());
}

/**
 * The raw route as the server answers it: `Accept-Ranges: bytes`, and a Range answered 206 with `Content-Range`. An
 * open range gets at most `chunk` bytes, as a streamed answer the player cancels would, so reaching a later byte takes
 * its own Range request.
 */
function rangeAnswer(bytes: Buffer, range: string | undefined, chunk: number): Answer {
  const base = { contentType: 'video/webm', headers: { 'accept-ranges': 'bytes', 'cache-control': 'no-store' } };
  const match = range === undefined ? null : /^bytes=(\d+)-(\d*)$/.exec(range);
  if (match === null) return { ...base, status: 200, body: bytes };
  const start = Number(match[1]);
  const end = Math.min(match[2] === '' ? start + chunk - 1 : Number(match[2]), bytes.length - 1);
  if (start >= bytes.length) {
    return { status: 416, headers: { 'content-range': `bytes */${bytes.length}` }, body: '' };
  }
  return {
    ...base,
    status: 206,
    headers: { ...base.headers, 'content-range': `bytes ${start}-${end}/${bytes.length}` },
    body: bytes.subarray(start, end + 1),
  };
}

/** A short WebM recorded from a canvas in the browser itself, so the overlay has a real video to play. */
async function recordClip(page: Page): Promise<Buffer> {
  const bytes = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 180;
    const context = canvas.getContext('2d');
    const recorder = new MediaRecorder(canvas.captureStream(30), { mimeType: 'video/webm' });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (event) => chunks.push(event.data);
    let frame = 0;
    const paint = setInterval(() => {
      if (context === null) return;
      context.fillStyle = frame % 2 === 0 ? '#5379a0' : '#d9d4c7';
      context.fillRect(0, 0, 320, 180);
      frame += 1;
    }, 33);
    const stopped = new Promise((resolve) => {
      recorder.onstop = resolve;
    });
    recorder.start();
    await new Promise((resolve) => setTimeout(resolve, 1200));
    recorder.stop();
    await stopped;
    clearInterval(paint);
    return [...new Uint8Array(await new Blob(chunks).arrayBuffer())];
  });
  return Buffer.from(bytes);
}

const sent = (id: string, content: string): Row => ({ id, role: 'user', content, createdAt: 40 });
const reply = (id: string, content: string, paths?: string[]) => ({
  id,
  role: 'assistant',
  content,
  createdAt: 41,
  ...(paths === undefined ? {} : { workspaceFileLinks: true, workspaceFilePaths: paths }),
});

async function world(page: Page, rows: Row[], files: Record<string, Answer> = {}) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => localStorage.setItem('cairn.locale', 'en'));
  const raw = {
    calls: [] as string[],
    ranges: [] as (string | undefined)[],
    answer: (_path: string, _range: string | undefined): Answer | Promise<Answer> => ({ status: 404, body: '' }),
  };
  const fileReads: string[] = [];
  await mockLive(page, { threads: [THREAD], messages: [...HISTORY, ...rows] }, (path, route) => {
    const file = files[path];
    if (file !== undefined) return route.fulfill(file);
    if (RAW_ROUTE.test(path)) {
      const url = new URL(route.request().url());
      const range = route.request().headers().range;
      raw.calls.push(url.search);
      raw.ranges.push(range);
      return Promise.resolve(raw.answer(url.searchParams.get('path') ?? '', range)).then((answer) => route.fulfill(answer));
    }
    if (path.endsWith('/file')) fileReads.push(path);
    return undefined;
  });
  return { raw, fileReads };
}

const lightbox = (page: Page) => page.getByTestId('media-lightbox');
const panel = (page: Page) => page.getByTestId('artifact-panel');
const tile = (page: Page, name: string) =>
  page.getByTestId('chief-sent-attachment').getByRole('button', { name, exact: true });
const naturalWidth = (image: Locator) =>
  image.evaluate((el) => (el as HTMLImageElement).naturalWidth);
const controls = (page: Page) => lightbox(page).getByTestId('media-lightbox-controls');

type Rect = { x: number; y: number; width: number; height: number };

/** The element's box and the frame a video paints inside it, fitted with its aspect kept. */
function videoFrame(video: Locator): Promise<{ box: Rect; frame: Rect }> {
  return video.evaluate((el) => {
    const v = el as HTMLVideoElement;
    const r = v.getBoundingClientRect();
    const ratio = v.videoWidth / v.videoHeight;
    const width = Math.min(r.width, r.height * ratio);
    const height = width / ratio;
    return {
      box: { x: r.x, y: r.y, width: r.width, height: r.height },
      frame: { x: r.x + (r.width - width) / 2, y: r.y + (r.height - height) / 2, width, height },
    };
  });
}

/** The medium lies inside the window and reaches its edges on one axis, within EDGE on each side. */
function expectFills(rect: Rect | null, width: number, height: number) {
  expect(rect).not.toBeNull();
  const r = rect as Rect;
  expect(r.x).toBeGreaterThanOrEqual(0);
  expect(r.y).toBeGreaterThanOrEqual(0);
  expect(r.x + r.width).toBeLessThanOrEqual(width + 0.5);
  expect(r.y + r.height).toBeLessThanOrEqual(height + 0.5);
  expect(Math.min(width - r.width, height - r.height)).toBeLessThanOrEqual(2 * EDGE);
}

test('a sent image opens in place over the whole window, zooms, pans, goes full screen and closes', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await world(page, [sent('m9', '![shot.png](attachment:team-files/att-shot.png)\nlook')], {
    '/api/attachments/att-shot': svg,
  });
  await page.goto('/app');
  const trigger = tile(page, 'shot.png');
  await trigger.click();

  const box = lightbox(page);
  await expect(box).toHaveAttribute('data-kind', 'image');
  await expect(panel(page)).toHaveCount(0);
  await expect(page).not.toHaveURL(/artifact=/);
  expect(await box.boundingBox()).toEqual({ x: 0, y: 0, width: 1440, height: 900 });
  await expect(box.getByTestId('media-lightbox-name')).toHaveText('shot.png');
  await expect(box.getByTestId('media-lightbox-prev')).toHaveCount(0);
  await expect(box.getByTestId('media-lightbox-next')).toHaveCount(0);
  await expect(box.getByTestId('media-lightbox-counter')).toHaveCount(0);
  const image = box.getByTestId('media-lightbox-image');
  await expect.poll(() => naturalWidth(image)).toBe(1600);
  await expect.poll(async () => (await image.boundingBox())?.width ?? 0).toBeGreaterThan(1000);
  expectFills(await image.boundingBox(), 1440, 900);
  await image.click();
  await expect(box).toBeVisible();

  const fit = box.getByTestId('artifact-zoom-fit');
  await expect(fit).toHaveText('Fit');
  await fit.click();
  await expect(fit).toHaveText('100%');
  await expect.poll(async () => Math.round((await image.boundingBox())?.width ?? 0)).toBe(1600);
  await box.getByTestId('artifact-zoom-in').click();
  await expect(fit).toHaveText('125%');
  await expect.poll(async () => Math.round((await image.boundingBox())?.width ?? 0)).toBe(2000);
  const stage = box.getByTestId('media-lightbox-stage');
  const scrolled = () => stage.evaluate((el) => [el.scrollLeft, el.scrollTop]);
  const start = await scrolled();
  await page.mouse.move(720, 500);
  await page.mouse.down();
  await page.mouse.move(520, 380, { steps: 5 });
  await page.mouse.up();
  const panned = await scrolled();
  expect(panned[0]).toBeGreaterThan(start[0] ?? 0);
  expect(panned[1]).toBeGreaterThan(start[1] ?? 0);
  await expect(box).toBeVisible();
  await box.getByTestId('artifact-zoom-out').click();
  await box.getByTestId('artifact-zoom-out').click();
  await expect(fit).toHaveText('75%');

  const fullscreen = box.getByTestId('media-lightbox-fullscreen');
  await fullscreen.click();
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement?.getAttribute('data-testid')))
    .toBe('media-lightbox');
  await fullscreen.click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);
  await expect(box.getByTestId('media-lightbox-download')).toHaveAttribute(
    'href',
    '/api/attachments/att-shot?download=1',
  );

  await page.keyboard.press('Escape');
  await expect(box).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await trigger.click();
  await expect(fit).toHaveText('Fit');
  // The image nearly fills the window; the bare scrim left is its edge.
  await page.mouse.click(2, 450);
  await expect(box).toHaveCount(0);
  await trigger.click();
  await box.getByTestId('media-lightbox-close').click();
  await expect(box).toHaveCount(0);
  await expect(panel(page)).toHaveCount(0);
});

test('a sent video opens in the same overlay and plays with the browser’s own controls', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('about:blank');
  const clip = await recordClip(page);
  await world(page, [sent('m9', '![clip.webm](attachment:team-files/att-clip.webm)\nwatch')], {
    '/api/attachments/att-clip': { status: 200, contentType: 'video/webm', body: clip },
  });
  await page.goto('/app');
  await tile(page, 'clip.webm').click();

  const box = lightbox(page);
  await expect(box).toHaveAttribute('data-kind', 'video');
  await expect(panel(page)).toHaveCount(0);
  const video = box.getByTestId('media-lightbox-video');
  await expect(video).toHaveAttribute('controls', '');
  await expect(video).toHaveAttribute('src', '/api/attachments/att-clip');
  await expect.poll(() => video.evaluate((el) => (el as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(2);
  await expect.poll(() => video.evaluate((el) => (el as HTMLVideoElement).currentTime)).toBeGreaterThan(0);
  await expect(box.getByTestId('artifact-zoom')).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(box).toHaveCount(0);
});

test('a video fills the window at 1440 and 390, and its controls step aside while the owner watches', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('about:blank');
  const clip = await recordClip(page);
  await world(page, [sent('m9', '![clip.webm](attachment:team-files/att-clip.webm)\nwatch')], {
    '/api/attachments/att-clip': { status: 200, contentType: 'video/webm', body: clip },
  });
  await page.clock.install();
  await page.goto('/app');
  const trigger = tile(page, 'clip.webm');
  await trigger.click();

  const box = lightbox(page);
  const video = box.getByTestId('media-lightbox-video');
  await expect.poll(() => video.evaluate((el) => (el as HTMLVideoElement).videoWidth)).toBe(320);
  // The 320×180 clip is scaled up to the window, and its own controls run the width of the picture, not the window's.
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    await expect
      .poll(async () => {
        const { box: b, frame: f } = await videoFrame(video);
        return f.width > width - 2 * EDGE && Math.abs(b.height - f.height) <= 1;
      })
      .toBe(true);
    const { box: element, frame } = await videoFrame(video);
    expectFills(frame, width, height);
    expect(Math.abs(element.width - frame.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(element.height - frame.height)).toBeLessThanOrEqual(1);
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // Shown on opening; gone once the pointer rests; back on a pointer move and on Tab, and kept while a control has focus.
  const bar = controls(page);
  await page.mouse.move(700, 450);
  await expect(bar).toHaveCSS('opacity', '1');
  await page.clock.runFor(IDLE);
  await expect(bar).toHaveCSS('opacity', '0');
  await page.mouse.move(720, 470);
  await expect(bar).toHaveCSS('opacity', '1');
  await page.clock.runFor(IDLE);
  await expect(bar).toHaveCSS('opacity', '0');
  await page.keyboard.press('Tab');
  await expect(bar).toHaveCSS('opacity', '1');
  await expect.poll(() => bar.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  await page.clock.runFor(IDLE);
  await expect(bar).toHaveCSS('opacity', '1');

  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(box).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

// Measured 2026-12-12 in the Mac app (WKWebView): once a chat tile has drawn an image, every element on that URL reports
// the tile's drawn size as its natural size while the image stays cached (a 1600px PNG read 122). Chromium does not, so
// this page reports an attachment URL the same way.
test('an image a chat tile has drawn small still fills the window from the file itself', async ({ page }) => {
  await page.addInitScript(() => {
    for (const [prop, drawn] of [
      ['naturalWidth', 122],
      ['naturalHeight', 76],
    ] as const) {
      const real = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, prop);
      Object.defineProperty(HTMLImageElement.prototype, prop, {
        configurable: true,
        get(this: HTMLImageElement) {
          return this.src.includes('/api/attachments/') ? drawn : real?.get?.call(this);
        },
      });
    }
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await world(page, [sent('m9', '![shot.png](attachment:team-files/att-shot.png)\nlook')], {
    '/api/attachments/att-shot': svg,
  });
  await page.goto('/app');
  await tile(page, 'shot.png').click();
  const image = lightbox(page).getByTestId('media-lightbox-image');
  await expect.poll(async () => (await image.boundingBox())?.width ?? 0).toBeGreaterThan(1000);
  expectFills(await image.boundingBox(), 1440, 900);
});

test('a small image is scaled up to fill the window', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await world(page, [sent('m9', '![small.png](attachment:team-files/att-small.png)\nlook')], {
    '/api/attachments/att-small': { status: 200, contentType: 'image/svg+xml', body: SMALL_SVG },
  });
  await page.goto('/app');
  await tile(page, 'small.png').click();
  const image = lightbox(page).getByTestId('media-lightbox-image');
  await expect.poll(() => naturalWidth(image)).toBe(480);
  await expect.poll(async () => (await image.boundingBox())?.width ?? 0).toBeGreaterThan(480);
  expectFills(await image.boundingBox(), 1440, 900);
});

test('a reply’s Markdown image opens in the overlay, not the file panel', async ({ page }) => {
  await world(page, [reply('r-chart', 'Here is the chart\n\n![chart.png](attachment:team-files/att-chart.png)')], {
    '/api/attachments/att-chart': svg,
  });
  await page.goto('/app');
  await page.getByTestId('chat-artifact-image').click();
  const box = lightbox(page);
  await expect(box).toHaveAttribute('data-kind', 'image');
  await expect.poll(() => naturalWidth(box.getByTestId('media-lightbox-image'))).toBe(1600);
  await expect(panel(page)).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(box).toHaveCount(0);
});

test('an image a reply names opens in the overlay from the runner and says why when it cannot', async ({ page }) => {
  const names = ['shots/home.png', 'shots/gone.png', 'shots/huge.png', 'shots/away.png'];
  const w = await world(page, [reply('r-shot', `Saved the screenshots as ${names.join(', ')}`, names)]);
  const json = (status: number, body: unknown): Answer => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
  const answers: Record<string, Answer> = {
    'shots/gone.png': json(404, { status: 'gone' }),
    'shots/huge.png': json(415, { status: 'unsupported' }),
    'shots/away.png': json(503, { status: 'offline' }),
  };
  // Before the runner's byte route is live it answers a bare 404: the overlay says the file is unavailable.
  let live = false;
  w.raw.answer = (path) => answers[path] ?? (live ? svg : { status: 404, body: '' });
  await page.goto('/app');
  const link = (name: string) => page.getByTestId('message-file-link').filter({ hasText: name });
  const box = lightbox(page);
  const notice = box.getByTestId('media-lightbox-notice');

  await link('shots/home.png').click();
  await expect(box).toHaveAttribute('data-kind', 'image');
  await expect(notice).toHaveText('This file is unavailable right now');
  expect(w.raw.calls[0]).toBe('?path=shots%2Fhome.png');
  expect(w.fileReads).toEqual([]);

  live = true;
  await box.getByRole('button', { name: 'Retry', exact: true }).click();
  const image = box.getByTestId('media-lightbox-image');
  await expect.poll(() => naturalWidth(image)).toBe(1600);
  // The overlay reads the bytes from the runner's raw route and shows its own copy of them.
  expect(w.raw.calls.filter((call) => call === '?path=shots%2Fhome.png').length).toBeGreaterThanOrEqual(2);
  await expect(image).toHaveAttribute('src', /\/file\/raw\?path=shots%2Fhome\.png$/);
  await expect(panel(page)).toHaveCount(0);
  await page.keyboard.press('Escape');

  for (const entry of [
    { name: 'shots/gone.png', copy: 'This file is no longer in the step’s workspace', action: [] },
    { name: 'shots/huge.png', copy: 'This file cannot be previewed', action: ['Download'] },
    { name: 'shots/away.png', copy: 'The runner is offline', action: ['Retry'] },
  ]) {
    await link(entry.name).click();
    await expect(notice).toHaveText(entry.copy);
    await expect(box.getByTestId('media-lightbox-image')).toHaveCount(0);
    await expect(box.getByTestId('workspace-file-notice').getByRole('button')).toHaveText(entry.action);
    await page.keyboard.press('Escape');
    await expect(box).toHaveCount(0);
  }
  expect(w.fileReads).toEqual([]);
});

// s147: a reply that writes a runner file as a Markdown image shows the picture where it stands, as an attached image
// does, and the picture opens in the overlay. While the bytes are on their way the frame holds its place; a file the
// runner cannot hand over says why, in the same frame.
test('a reply’s Markdown image of a runner file shows in the reply and opens in the overlay', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const w = await world(page, [
    reply('r-md', 'The home page loads again:\n\n![Home page](shots/home.png)\n\nNothing else changed.', ['shots/home.png']),
  ]);
  w.raw.answer = (path) => (path === 'shots/home.png' ? svg : { status: 404, body: '' });
  await page.goto('/app');
  const shot = page.getByTestId('message-file-image');
  await expect(shot).toHaveAttribute('data-state', 'ready');
  const picture = shot.getByRole('img', { name: 'Home page' });
  await expect.poll(() => naturalWidth(picture)).toBe(1600);
  await expect(picture).toHaveAttribute('src', /\/messages\/r-md\/file\/raw\?path=shots%2Fhome\.png$/);
  // A picture on its own line stands outside the reply bubble, as an attached one does, and no Markdown is left.
  await expect(page.getByTestId('chief-reply-bubble').getByTestId('message-file-image')).toHaveCount(0);
  await expect(page.getByText('![Home page]')).toHaveCount(0);
  const trigger = shot.getByRole('button', { name: 'Open Home page' });
  await trigger.click();
  const box = lightbox(page);
  await expect(box).toHaveAttribute('data-kind', 'image');
  await expect(box.getByTestId('media-lightbox-name')).toHaveText('shots/home.png');
  await expect.poll(() => naturalWidth(box.getByTestId('media-lightbox-image'))).toBe(1600);
  await expect(panel(page)).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(box).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test('a reply’s Markdown image holds its frame while it loads and says why when it cannot show', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const paths = ['shots/before.png', 'shots/gone.png', 'shots/slow.png'];
  const w = await world(page, [
    reply('r-md', 'Screens:\n\n- Before: ![](shots/before.png)\n\n![](shots/gone.png)\n\n![](shots/slow.png)', paths),
  ]);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  w.raw.answer = async (path) => {
    if (path === 'shots/gone.png') return { status: 404, contentType: 'application/json', body: '{"status":"gone"}' };
    if (path === 'shots/slow.png') await held;
    return svg;
  };
  await page.goto('/app');
  const shot = (path: string) => page.locator(`[data-testid="message-file-image"][data-workspace-file="${path}"]`);

  // Loading: the frame is there at its final place before a byte arrives, and nothing moves when the picture lands.
  const slow = shot('shots/slow.png');
  await expect(slow).toHaveAttribute('data-state', 'loading');
  const frame = await slow.boundingBox();
  expect(frame?.width ?? 0).toBeGreaterThan(200);
  expect(frame?.height ?? 0).toBeGreaterThan(100);
  const gone = shot('shots/gone.png');
  await expect(gone).toHaveAttribute('data-state', 'broken');
  await expect(gone).toContainText('This file is no longer in the step’s workspace');
  await expect(gone).toContainText('gone.png');
  const brokenFrame = await gone.boundingBox();
  expect(Math.round(brokenFrame?.height ?? 0)).toBe(Math.round(frame?.height ?? -1));

  // A picture inside a line of text shows in that line, inside the reply bubble.
  const before = shot('shots/before.png');
  await expect(before).toHaveAttribute('data-state', 'ready');
  await expect(page.getByTestId('chief-reply-bubble').locator('[data-workspace-file="shots/before.png"]')).toHaveCount(1);

  release();
  await expect(slow).toHaveAttribute('data-state', 'ready');
  await expect.poll(() => naturalWidth(slow.getByRole('img'))).toBe(1600);

  // A picture that cannot show still opens the overlay, which says the same thing.
  await gone.getByRole('button').click();
  await expect(lightbox(page).getByTestId('media-lightbox-notice')).toHaveText('This file is no longer in the step’s workspace');
  await page.keyboard.press('Escape');
  await expect(lightbox(page)).toHaveCount(0);
});

// s120: a video a reply names streams from the runner through the raw route, and seeking asks it for the bytes at the new
// position with a Range request (206), so a long clip seeks without downloading what lies before.
test('a video a reply names plays from the runner and seeks with byte ranges', async ({ page, browser }, testInfo) => {
  const clip = await recordSeekableClip(browser, testInfo.outputPath('clip'));
  const w = await world(page, [reply('r-clip', 'Recorded the walkthrough as clips/walkthrough.webm', ['clips/walkthrough.webm'])]);
  w.raw.answer = (path, range) =>
    path === 'clips/walkthrough.webm' ? rangeAnswer(clip, range, 32 * 1024) : { status: 404, body: '' };
  await page.goto('/app');
  await page.getByTestId('message-file-link').filter({ hasText: 'clips/walkthrough.webm' }).click();

  const box = lightbox(page);
  await expect(box).toHaveAttribute('data-kind', 'video');
  const video = box.getByTestId('media-lightbox-video');
  await expect(video).toHaveAttribute(
    'src',
    `/api/conversations/${THREAD.id}/messages/r-clip/file/raw?path=clips%2Fwalkthrough.webm`,
  );
  await expect.poll(() => video.evaluate((el) => (el as HTMLVideoElement).duration)).toBeGreaterThan(5);
  expect(w.raw.ranges.length).toBeGreaterThan(0);
  expect(w.raw.ranges.every((range) => range !== undefined && /^bytes=\d+-\d*$/.test(range))).toBe(true);
  expect(w.fileReads).toEqual([]);

  // Drag the playhead to 4.5 s, as the scrubber does: the player asks for bytes past the first chunk and plays on there.
  // (Preload may already have asked for them before the seek, so every request counts.)
  const landed = await video.evaluate(
    (el) =>
      new Promise<number>((resolve) => {
        const v = el as HTMLVideoElement;
        v.addEventListener('seeked', () => resolve(v.currentTime), { once: true });
        v.currentTime = 4.5;
      }),
  );
  expect(landed).toBeCloseTo(4.5, 0);
  const starts = w.raw.ranges.map((range) => Number(/^bytes=(\d+)-/.exec(range ?? '')?.[1] ?? -1));
  expect(Math.max(...starts)).toBeGreaterThan(32 * 1024);
  await expect.poll(() => video.evaluate((el) => (el as HTMLVideoElement).currentTime)).toBeGreaterThan(4.5);
  await expect(box.getByTestId('media-lightbox-notice')).toHaveCount(0);
});

test('an audio file a reply names plays in the overlay', async ({ page }) => {
  const w = await world(page, [reply('r-voice', 'Recorded the note as notes/voice.wav', ['notes/voice.wav'])]);
  const tone = toneWav();
  w.raw.answer = () => ({ status: 200, contentType: 'audio/wav', body: tone });
  await page.goto('/app');
  await page.getByTestId('message-file-link').click();
  const box = lightbox(page);
  await expect(box).toHaveAttribute('data-kind', 'audio');
  const audio = box.getByTestId('media-lightbox-audio');
  await expect(audio).toHaveAttribute('controls', '');
  await expect.poll(() => audio.evaluate((el) => (el as HTMLAudioElement).currentTime)).toBeGreaterThan(0);
  await expect(panel(page)).toHaveCount(0);
});

test('at 390px the overlay fills the screen and its controls stay on it', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await world(page, [sent('m9', '![shot.png](attachment:team-files/att-shot.png)\nlook')], {
    '/api/attachments/att-shot': svg,
  });
  await page.goto('/app');
  await tile(page, 'shot.png').click();
  const box = lightbox(page);
  expect(await box.boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 844 });
  const image = box.getByTestId('media-lightbox-image');
  await expect.poll(() => naturalWidth(image)).toBe(1600);
  await expect.poll(async () => (await image.boundingBox())?.width ?? 0).toBeGreaterThan(300);
  expectFills(await image.boundingBox(), 390, 844);
  const tools = await box.getByTestId('media-lightbox-tools').boundingBox();
  expect((tools?.x ?? -1) >= 0 && (tools?.x ?? 0) + (tools?.width ?? 0) <= 390).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(box).toHaveCount(0);
  await expect(panel(page)).toHaveCount(0);
});

test.describe('in the Mac desktop window', () => {
  test.use({
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/136.0.0.0 Safari/537.36 CairnDesktop/mac',
  });
  // The traffic lights end at x 72 and their band at y 40 (app.css, --titlebar-inset-left and --titlebar-inset-top).
  const BAND = 40;

  test('the file name starts after the traffic lights and the image below them', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 820 });
    await world(page, [sent('m9', '![wallpaper.png](attachment:team-files/att-shot.png)\nlook')], {
      '/api/attachments/att-shot': svg,
    });
    await page.goto('/app');
    await expect(page.locator('html')).toHaveAttribute('data-shell', 'mac-desktop');
    await tile(page, 'wallpaper.png').click();
    const name = lightbox(page).getByTestId('media-lightbox-name');
    await expect(name).toHaveText('wallpaper.png');
    expect((await name.boundingBox())?.x ?? 0).toBeGreaterThanOrEqual(80);
    const image = lightbox(page).getByTestId('media-lightbox-image');
    await expect.poll(() => naturalWidth(image)).toBe(1600);
    expect((await image.boundingBox())?.y ?? 0).toBeGreaterThanOrEqual(BAND);
  });

  test('a video plays below the traffic lights, so its own controls stay clear of them', async ({ page }) => {
    // Short enough that the clip fills the height, as a 3:2 clip does in an 820-tall window.
    await page.setViewportSize({ width: 1280, height: 600 });
    await page.goto('about:blank');
    const clip = await recordClip(page);
    await world(page, [sent('m9', '![clip.webm](attachment:team-files/att-clip.webm)\nwatch')], {
      '/api/attachments/att-clip': { status: 200, contentType: 'video/webm', body: clip },
    });
    await page.goto('/app');
    await tile(page, 'clip.webm').click();
    const video = lightbox(page).getByTestId('media-lightbox-video');
    await expect.poll(() => video.evaluate((el) => (el as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(1);
    await expect.poll(async () => (await videoFrame(video)).frame.width).toBeGreaterThan(600);
    expect((await videoFrame(video)).frame.y).toBeGreaterThanOrEqual(BAND);
  });
});

test('multi-media conversation steps across turns, skips documents, resets zoom, keeps fullscreen, and handles broken items', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const w = await world(
    page,
    [
      sent(
        'm9',
        '![a.png](attachment:team-files/att-a.png)\n![b.png](attachment:team-files/att-b.png)\n![spec.pdf](attachment:team-files/att-doc.pdf)\nlook',
      ),
      reply(
        'm10',
        'Compare:\n\n![cmp1.png](attachment:team-files/att-c.png) ![cmp2.png](attachment:team-files/att-d.png)\n\n![gone](shots/gone.png)\n\n![live](shots/e.png)',
        ['shots/gone.png', 'shots/e.png'],
      ),
    ],
    {
      '/api/attachments/att-a': svg,
      '/api/attachments/att-b': { status: 200, contentType: 'image/svg+xml', body: SMALL_SVG },
      '/api/attachments/att-c': svg,
      '/api/attachments/att-d': { status: 200, contentType: 'image/svg+xml', body: SMALL_SVG },
    },
  );
  w.raw.answer = (path) =>
    path === 'shots/gone.png' ? { status: 404, contentType: 'application/json', body: '{"status":"gone"}' } : svg;
  await page.goto('/app');
  await tile(page, 'b.png').click();

  const box = lightbox(page);
  const prev = box.getByTestId('media-lightbox-prev');
  const next = box.getByTestId('media-lightbox-next');
  const counter = box.getByTestId('media-lightbox-counter');
  const name = box.getByTestId('media-lightbox-name');
  const fit = box.getByTestId('artifact-zoom-fit');

  await expect(name).toHaveText('b.png');
  await expect(counter).toHaveText('2 / 6');
  await expect(prev).toBeEnabled();
  await expect(next).toBeEnabled();

  await fit.click();
  await expect(fit).toHaveText('100%');
  await box.getByTestId('media-lightbox-fullscreen').click();
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement?.getAttribute('data-testid')))
    .toBe('media-lightbox');

  await next.click();
  await expect(name).toHaveText('cmp1.png');
  await expect(counter).toHaveText('3 / 6');
  await expect(fit).toHaveText('Fit');
  await expect(box.getByTestId('media-lightbox-download')).toHaveAttribute('href', '/api/attachments/att-c?download=1');
  await expect
    .poll(() => page.evaluate(() => document.fullscreenElement?.getAttribute('data-testid')))
    .toBe('media-lightbox');
  await box.getByTestId('media-lightbox-fullscreen').click();

  await next.click();
  await expect(name).toHaveText('cmp2.png');
  await expect(counter).toHaveText('4 / 6');

  await next.click();
  await expect(name).toHaveText('shots/gone.png');
  await expect(counter).toHaveText('5 / 6');
  await expect(box.getByTestId('media-lightbox-notice')).toHaveText('This file is no longer in the step’s workspace');
  await expect(prev).toBeEnabled();
  await expect(next).toBeEnabled();

  await next.click();
  await expect(name).toHaveText('shots/e.png');
  await expect(counter).toHaveText('6 / 6');
  await expect.poll(() => naturalWidth(box.getByTestId('media-lightbox-image'))).toBe(1600);
  await expect(next).toBeDisabled();
  await expect(prev).toBeEnabled();

  await page.keyboard.press('ArrowLeft');
  await expect(counter).toHaveText('5 / 6');
  await page.keyboard.press('Home');
  await expect(name).toHaveText('a.png');
  await expect(counter).toHaveText('1 / 6');
  await expect(prev).toBeDisabled();
  await expect(next).toBeEnabled();

  await page.keyboard.press('End');
  await expect(counter).toHaveText('6 / 6');
  await expect(next).toBeDisabled();

  await page.keyboard.press('ArrowLeft');
  await expect(counter).toHaveText('5 / 6');
  await next.focus();
  await expect(next).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(counter).toHaveText('6 / 6');
  await expect(next).toBeDisabled();
  await page.keyboard.press('ArrowLeft');
  await expect(counter).toHaveText('5 / 6');
  await page.keyboard.press('Escape');
  await expect(box).toHaveCount(0);
});

test('composer attachment strip previews stay isolated from conversation history', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const png1px = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  let uploadSeq = 0;
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [
        ...HISTORY,
        sent('m9', '![hist-1.png](attachment:team-files/att-h1.png)\n![hist-2.png](attachment:team-files/att-h2.png)\nold'),
      ],
    },
    (p, route, json) => {
      if (p === '/api/uploads/grant') {
        uploadSeq += 1;
        return json({
          uploadUrl: '/api/uploads',
          grant: `grant-${uploadSeq}`,
          key: `team-files/att-draft-${uploadSeq}.png`,
          attachmentId: `att-draft-${uploadSeq}`,
        });
      }
      if (p === '/api/uploads/upload') {
        return json({ id: `x-${uploadSeq}`, key: `team-files/att-draft-${uploadSeq}.png`, sizeBytes: png1px.length });
      }
      if (p.startsWith('/api/attachments/')) {
        return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: svg.body });
      }
      return undefined;
    },
  );
  await page.goto('/app');
  const input = page.getByTestId('chief-composer-input');
  await input.waitFor({ state: 'visible' });
  await page.evaluate(
    (b64) => {
      const target = document.querySelector('[data-testid="chief-composer-input"]');
      if (!(target instanceof HTMLElement)) throw new Error('missing composer');
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], 'draft-one.png', { type: 'image/png' }));
      dt.items.add(new File([bytes], 'draft-two.png', { type: 'image/png' }));
      target.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    },
    png1px.toString('base64'),
  );

  const strip = page.getByTestId('composer-attachments');
  const draftOne = strip.getByRole('button', { name: 'draft-one.png', exact: true });
  await expect(draftOne).toBeVisible();
  await draftOne.click();

  const box = lightbox(page);
  await expect(box.getByTestId('media-lightbox-name')).toHaveText('draft-one.png');
  await expect(box.getByTestId('media-lightbox-counter')).toHaveText('1 / 2');
  await box.getByTestId('media-lightbox-next').click();
  await expect(box.getByTestId('media-lightbox-name')).toHaveText('draft-two.png');
  await expect(box.getByTestId('media-lightbox-counter')).toHaveText('2 / 2');
  await expect(box.getByTestId('media-lightbox-next')).toBeDisabled();
  await box.getByTestId('media-lightbox-close').click();

  await tile(page, 'hist-1.png').click();
  await expect(box.getByTestId('media-lightbox-name')).toHaveText('hist-1.png');
  await expect(box.getByTestId('media-lightbox-counter')).toHaveText('1 / 2');
});

test.describe('touch swipe at 390px', () => {
  test.use({ hasTouch: true });

  test('horizontal touch swipe switches fitted images and yields to pan when zoomed', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await world(page, [sent('m9', '![one.png](attachment:team-files/att-one.png)\n![two.png](attachment:team-files/att-two.png)\nlook')], {
      '/api/attachments/att-one': svg,
      '/api/attachments/att-two': { status: 200, contentType: 'image/svg+xml', body: SMALL_SVG },
    });
    await page.goto('/app');
    await tile(page, 'one.png').click();

    const box = lightbox(page);
    await expect(box.getByTestId('media-lightbox-counter')).toHaveText('1 / 2');
    const prevRect = await box.getByTestId('media-lightbox-prev').boundingBox();
    const nextRect = await box.getByTestId('media-lightbox-next').boundingBox();
    expect((prevRect?.x ?? -1) >= 0).toBe(true);
    expect((nextRect?.x ?? 0) + (nextRect?.width ?? 0) <= 390).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    const swipe = async (dx: number) => {
      await page.evaluate(async (deltaX) => {
        const el = document.querySelector('[data-testid="media-lightbox-stage"]');
        if (!(el instanceof HTMLElement)) throw new Error('missing stage');
        const rect = el.getBoundingClientRect();
        const startX = rect.left + rect.width * 0.5;
        const y = rect.top + rect.height * 0.5;
        const fire = (type: string, x: number) =>
          el.dispatchEvent(
            new PointerEvent(type, {
              bubbles: true,
              cancelable: true,
              pointerId: 1,
              pointerType: 'touch',
              isPrimary: true,
              clientX: x,
              clientY: y,
              buttons: type === 'pointerup' ? 0 : 1,
            }),
          );
        fire('pointerdown', startX);
        for (let step = 1; step <= 6; step += 1) {
          fire('pointermove', startX + (deltaX * step) / 6);
          await new Promise((r) => setTimeout(r, 12));
        }
        fire('pointerup', startX + deltaX);
      }, dx);
    };

    await swipe(-140);
    await expect(box.getByTestId('media-lightbox-name')).toHaveText('two.png');
    await expect(box.getByTestId('media-lightbox-counter')).toHaveText('2 / 2');

    await swipe(140);
    await expect(box.getByTestId('media-lightbox-name')).toHaveText('one.png');
    await expect(box.getByTestId('media-lightbox-counter')).toHaveText('1 / 2');

    await box.getByTestId('artifact-zoom-fit').click();
    await expect(box.getByTestId('artifact-zoom-fit')).toHaveText('100%');
    await swipe(-140);
    await expect(box.getByTestId('media-lightbox-name')).toHaveText('one.png');
    await expect(box.getByTestId('media-lightbox-counter')).toHaveText('1 / 2');
  });
});

test('prev/next navigation buttons fade out with top controls while idle and wake on key or hover', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await world(page, [sent('m9', '![one.png](attachment:team-files/att-one.png)\n![two.png](attachment:team-files/att-two.png)\nlook')], {
    '/api/attachments/att-one': svg,
    '/api/attachments/att-two': svg,
  });
  await page.clock.install();
  await page.goto('/app');
  await tile(page, 'one.png').click();

  const box = lightbox(page);
  const bar = controls(page);
  const navs = box.locator('[data-slot="lightbox-nav"]');
  await expect.poll(() => naturalWidth(box.getByTestId('media-lightbox-image'))).toBe(1600);
  await page.mouse.move(700, 450);
  await expect(bar).toHaveCSS('opacity', '1');
  await expect(navs.nth(0)).toHaveCSS('opacity', '1');
  await expect(navs.nth(1)).toHaveCSS('opacity', '1');

  await page.clock.runFor(IDLE);
  await expect(bar).toHaveCSS('opacity', '0');
  await expect(navs.nth(0)).toHaveCSS('opacity', '0');
  await expect(navs.nth(1)).toHaveCSS('opacity', '0');

  await page.keyboard.press('ArrowRight');
  await expect(box.getByTestId('media-lightbox-counter')).toHaveText('2 / 2');
  await expect(bar).toHaveCSS('opacity', '1');
  await expect(navs.nth(0)).toHaveCSS('opacity', '1');

  await expect.poll(() => naturalWidth(box.getByTestId('media-lightbox-image'))).toBe(1600);
  await box.getByTestId('media-lightbox-prev').hover();
  await page.clock.runFor(IDLE);
  await expect(bar).toHaveCSS('opacity', '1');
  await expect(navs.nth(0)).toHaveCSS('opacity', '1');
});

test.describe('mobile 390x844 touch controls', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('keeps filename readable and enlarges toolbar and nav touch targets to at least 44px', async ({ page }) => {
    await world(
      page,
      [
        sent(
          'm10',
          '![sample-diagram.png](attachment:team-files/att-sample.png)\n![second-diagram.png](attachment:team-files/att-second.png)\nlook',
        ),
      ],
      {
        '/api/attachments/att-sample': svg,
        '/api/attachments/att-second': { status: 200, contentType: 'image/svg+xml', body: SMALL_SVG },
      },
    );
    await page.goto('/app');
    await tile(page, 'sample-diagram.png').click();

    const box = lightbox(page);
    const name = box.getByTestId('media-lightbox-name');
    const tools = box.getByTestId('media-lightbox-tools');
    await expect(name).toHaveText('sample-diagram.png');

    const nameBox = await name.boundingBox();
    const toolsBox = await tools.boundingBox();
    expect(nameBox).not.toBeNull();
    expect(toolsBox).not.toBeNull();
    expect(nameBox!.width).toBeGreaterThanOrEqual(120);
    expect(
      await name.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    ).toBe(true);
    expect(toolsBox!.y).toBeGreaterThanOrEqual(nameBox!.y + nameBox!.height);
    expect(toolsBox!.x).toBeGreaterThanOrEqual(0);
    expect(toolsBox!.x + toolsBox!.width).toBeLessThanOrEqual(390);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    for (const testId of [
      'artifact-zoom-out',
      'artifact-zoom-fit',
      'artifact-zoom-in',
      'media-lightbox-download',
      'media-lightbox-close',
      'media-lightbox-prev',
      'media-lightbox-next',
    ]) {
      const rect = await box.getByTestId(testId).boundingBox();
      expect(rect, `${testId} boundingBox`).not.toBeNull();
      expect(rect!.width, `${testId} width`).toBeGreaterThanOrEqual(44);
      expect(rect!.height, `${testId} height`).toBeGreaterThanOrEqual(44);
    }

    const fullscreenButton = box.getByTestId('media-lightbox-fullscreen');
    if (await fullscreenButton.isVisible()) {
      const rect = await fullscreenButton.boundingBox();
      expect(rect).not.toBeNull();
      expect(rect!.width).toBeGreaterThanOrEqual(44);
      expect(rect!.height).toBeGreaterThanOrEqual(44);
    }
  });
});
