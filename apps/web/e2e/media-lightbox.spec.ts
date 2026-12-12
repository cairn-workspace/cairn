import { expect, type Locator, type Page, test } from '@playwright/test';
import { HISTORY, mockLive, type Row, THREAD } from './chief-home-mock';

// Owner decision 2026-12-12 (C58): an image, video or audio file opened from a conversation opens in place in one
// overlay over the whole window; documents keep the file panel (message-file-open, chief-files).

const SHOT_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1000" viewBox="0 0 1600 1000"><rect width="1600" height="1000" fill="#d9d4c7"/><circle cx="800" cy="500" r="300" fill="#5379a0"/></svg>';
const RAW_ROUTE = /^\/api\/conversations\/([^/]+)\/messages\/([^/]+)\/file\/raw$/;

type Answer = { status: number; contentType?: string; body: string | Buffer };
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
    answer: (_path: string): Answer => ({ status: 404, body: '' }),
  };
  const fileReads: string[] = [];
  await mockLive(page, { threads: [THREAD], messages: [...HISTORY, ...rows] }, (path, route) => {
    const file = files[path];
    if (file !== undefined) return route.fulfill(file);
    if (RAW_ROUTE.test(path)) {
      const url = new URL(route.request().url());
      raw.calls.push(url.search);
      return route.fulfill(raw.answer(url.searchParams.get('path') ?? ''));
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
  const image = box.getByTestId('media-lightbox-image');
  await expect.poll(() => naturalWidth(image)).toBe(1600);
  const fitted = await image.boundingBox();
  expect(fitted?.width ?? 0).toBeLessThan(1440);
  expect((fitted?.y ?? 0) + (fitted?.height ?? 0)).toBeLessThanOrEqual(900);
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
  await page.mouse.click(24, 450);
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
  await expect(image).toHaveAttribute(
    'src',
    `/api/conversations/${THREAD.id}/messages/r-shot/file/raw?path=shots%2Fhome.png`,
  );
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
  const fitted = await image.boundingBox();
  expect((fitted?.x ?? -1) >= 0 && (fitted?.x ?? 0) + (fitted?.width ?? 0) <= 390).toBe(true);
  const tools = await box.getByTestId('media-lightbox-tools').boundingBox();
  expect((tools?.x ?? -1) >= 0 && (tools?.x ?? 0) + (tools?.width ?? 0) <= 390).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(box).toHaveCount(0);
  await expect(panel(page)).toHaveCount(0);
});
