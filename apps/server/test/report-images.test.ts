import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PhotonImage } from '@silvia-odwyer/photon/photon_rs.js';
import { eq } from 'drizzle-orm';
import { imageSize } from 'image-size';
import { afterAll, describe, expect, test } from 'vitest';
import { chiefThread, machine, session } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId } from '../src/lib/ids.js';
import { ensurePhoton } from '../src/runtime/conversations/image-preview.js';
import { REPORT_IMAGE_MAX_WIDTH } from '../src/runtime/conversations/report-images.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const dispose of disposables) dispose();
});

function boot(): TestServer {
  const s = bootServer();
  disposables.push(() => s.dispose());
  return s;
}

function putThread(s: TestServer): string {
  const threadId = newRecordId();
  const now = Date.now();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      teamId: s.team.id,
      chiefId: threadId,
      userId: s.user.id,
      title: 'reports',
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return threadId;
}

function picture(width: number, height: number, alpha: number): string {
  ensurePhoton();
  const pixels = new Uint8Array(width * height * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = (i * 7) % 251;
    pixels[i + 1] = (i >> 9) % 256;
    pixels[i + 3] = 255;
  }
  pixels[3] = alpha;
  const image = new PhotonImage(pixels, width, height);
  const png = Buffer.from(image.get_bytes()).toString('base64');
  image.free();
  return `data:image/png;base64,${png}`;
}

async function deliver(s: TestServer, fileName: string, html: string): Promise<string> {
  const machineId = insertMachine(s, { name: 'runner' });
  s.db
    .update(machine)
    .set({ tokenHash: sha256Hex('tok') })
    .where(eq(machine.id, machineId))
    .run();
  const sessionId = newRecordId();
  const now = Date.now();
  s.db
    .insert(session)
    .values({
      id: sessionId,
      teamId: s.team.id,
      machineId,
      kind: 'worker',
      runtime: 'codex',
      status: 'active',
      runEpoch: 1,
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const threadId = putThread(s);
  const send = () =>
    s.app.request('/api/machine/oar/attachments', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'r1',
        threadId,
        fileName,
        contentBase64: Buffer.from(html).toString('base64'),
      }),
    });
  const first = await send();
  expect(first.status).toBe(200);
  const { key } = (await first.json()) as { key: string };
  expect((await send()).status).toBe(200);
  return readFileSync(join(s.attachmentsDir, key), 'utf8');
}

describe('pictures inside a delivered report', () => {
  test('wide pictures are stored at 1600 px and everything else is unchanged', async () => {
    const small = picture(300, 20, 255);
    const html = `<h1>验收</h1><img src="${picture(2400, 300, 255)}"><img src="${picture(2400, 300, 0)}"><img src="${small}"><video src="data:video/mp4;base64,AAAA"></video>`;
    const stored = await deliver(boot(), 'fix-report.html', html);
    const pictures = [...stored.matchAll(/data:(image\/[a-z]+);base64,([^"]+)/g)].map((m) => ({
      mime: m[1],
      width: imageSize(Buffer.from(m[2] ?? '', 'base64')).width,
    }));
    expect(pictures).toEqual([
      { mime: 'image/jpeg', width: REPORT_IMAGE_MAX_WIDTH },
      { mime: 'image/webp', width: REPORT_IMAGE_MAX_WIDTH },
      { mime: 'image/png', width: 300 },
    ]);
    const frame = (text: string) => text.replace(/data:image\/[^"]+/g, '');
    expect(frame(stored)).toBe(frame(html));
    expect(stored).toContain(small);
  });

  test('a picture of exactly the widest width and a broken one are left alone', async () => {
    const html = `<img src="${picture(REPORT_IMAGE_MAX_WIDTH, 60, 255)}"><img src="data:image/png;base64,AAAA">`;
    expect(await deliver(boot(), 'fix-acceptance.html', html)).toBe(html);
  });

  test('a prototype keeps its pictures', async () => {
    const html = `<img src="${picture(2400, 100, 255)}">`;
    expect(await deliver(boot(), 'sidebar-prototype.html', html)).toBe(html);
  });
});
