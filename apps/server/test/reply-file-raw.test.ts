import { createHash } from 'node:crypto';
import { type MachineStreamEvent, machineEnrollResponseSchema } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import {
  chiefMessage as chiefMessageTable,
  chief as chiefTable,
  chiefThread as chiefThreadTable,
} from '../src/db/schema.js';
import { bootServer, createTestApiKey, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  for (const s of servers.splice(0)) s.dispose();
});

async function setupWithConnectedRunner() {
  const s = bootServer();
  servers.push(s);

  const apiKey = createTestApiKey(s, {
    teamId: s.team.id,
    name: 'reply-file-raw-enroll',
    gitAccess: false,
    mcpAccess: false,
    machineAccess: true,
    toolGrants: { read: [], write: [] },
  }).plaintext;

  const enrollRes = await s.app.request('/api/machine/enroll', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(
      readyMachine({ teamId: s.team.id, name: 'raw-runner', cliVersion: '0.1.0' }),
    ),
  });
  expect(enrollRes.status).toBe(200);
  const enrolled = machineEnrollResponseSchema.parse(await enrollRes.json());

  // Open real /api/machine/stream SSE connection so we test real wire serialization
  const ctrl = new AbortController();
  const streamRes = await s.app.request('/api/machine/stream', {
    headers: { authorization: `Bearer ${enrolled.token}` },
    signal: ctrl.signal,
  });
  expect(streamRes.status).toBe(200);
  const events: MachineStreamEvent[] = [];
  let onEvent: ((ev: MachineStreamEvent) => void) | undefined;
  let resolveHello!: (connId: string) => void;
  const helloReady = new Promise<string>((r) => {
    resolveHello = r;
  });
  const reader = streamRes.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        for (const frame of buf.split('\n\n')) {
          if (!frame.includes('data:')) continue;
          const dataLine = frame
            .split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).trim())
            .join('\n');
          if (!dataLine) continue;
          const parsed = JSON.parse(dataLine) as MachineStreamEvent;
          events.push(parsed);
          if (parsed.type === 'hello') resolveHello(parsed.connectionId);
          onEvent?.(parsed);
        }
        const lastSep = buf.lastIndexOf('\n\n');
        if (lastSep !== -1) buf = buf.slice(lastSep + 2);
      }
    } catch {
      // stream aborted on cleanup
    }
  })();
  const connectionId = await helloReady;
  cleanups.push(() => {
    ctrl.abort();
    void pump;
  });

  s.db
    .insert(chiefTable)
    .values({ id: 'chief-1', userId: s.user.id, teamId: s.team.id, createdAt: 1 })
    .run();
  s.db
    .insert(chiefThreadTable)
    .values({
      id: 'chief-thread-1',
      chiefId: 'chief-1',
      userId: s.user.id,
      teamId: s.team.id,
      title: 'media reply',
      createdAt: 2,
      updatedAt: 2,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: 2,
    })
    .run();

  const workspace = 'A'.repeat(48);
  s.db
    .insert(chiefMessageTable)
    .values({
      id: 'msg-media-1',
      threadId: 'chief-thread-1',
      role: 'assistant',
      content: 'Captured shot.png, clip.webm, huge.mp4, and missing.png for review.',
      createdAt: 3,
      fileSource: {
        stepId: 'step-media-1',
        machineId: enrolled.machineId,
        generation: 1,
        workspace,
      },
    })
    .run();

  return {
    s,
    enrolled,
    connectionId,
    events,
    setHandler(fn: (ev: MachineStreamEvent) => void) {
      onEvent = fn;
    },
    disconnect() {
      ctrl.abort();
      s.machineHub.endConnection(enrolled.machineId, connectionId);
    },
  };
}

describe('s120: GET /api/conversations/:id/messages/:messageId/file/raw', () => {
  test('streams PNG bytes across multiple chunks with Content-Type, Content-Length, Accept-Ranges, and matching sha256', async () => {
    const { s, enrolled, connectionId, setHandler } = await setupWithConnectedRunner();
    const payload = Buffer.alloc(3 * 1024 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;
    const expectedSha = createHash('sha256').update(payload).digest('hex');
    let chunksSent = 0;

    setHandler((ev) => {
      if (ev.type !== 'workspace.file.raw') return;
      const chunkSize = 128 * 1024;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let offset = 0; offset < payload.length; offset += chunkSize) {
            chunksSent += 1;
            controller.enqueue(
              payload.subarray(offset, Math.min(offset + chunkSize, payload.length)),
            );
          }
          controller.close();
        },
      });
      void s.app.request(`/api/machine/workspace-file-raw/${encodeURIComponent(ev.requestId)}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${enrolled.token}`,
          'content-type': 'application/octet-stream',
          'x-cairn-connection-id': connectionId,
          'x-cairn-total-size': String(payload.length),
          'x-cairn-range-start': '0',
          'x-cairn-range-end': String(payload.length - 1),
          'x-cairn-partial': '0',
        },
        body,
        duplex: 'half',
      } as RequestInit);
    });

    const res = await s.app.request(
      '/api/conversations/chief-thread-1/messages/msg-media-1/file/raw?path=shot.png',
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('content-length')).toBe(String(payload.length));
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    const received = Buffer.from(await res.arrayBuffer());
    expect(received.length).toBe(payload.length);
    expect(createHash('sha256').update(received).digest('hex')).toBe(expectedSha);
    expect(chunksSent).toBeGreaterThan(1);
  });

  test('serves 206 Partial Content with Content-Range for Range: bytes=0-1023', async () => {
    const { s, enrolled, connectionId, setHandler } = await setupWithConnectedRunner();
    const payload = Buffer.alloc(16 * 1024);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 17 + 3) & 0xff;

    setHandler((ev) => {
      if (ev.type !== 'workspace.file.raw') return;
      const start = ev.rangeStart ?? 0;
      const end = ev.rangeEnd ?? payload.length - 1;
      const slice = payload.subarray(start, end + 1);
      void s.app.request(`/api/machine/workspace-file-raw/${encodeURIComponent(ev.requestId)}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${enrolled.token}`,
          'content-type': 'application/octet-stream',
          'x-cairn-connection-id': connectionId,
          'x-cairn-total-size': String(payload.length),
          'x-cairn-range-start': String(start),
          'x-cairn-range-end': String(end),
          'x-cairn-partial': '1',
        },
        body: slice,
      });
    });

    const res = await s.app.request(
      '/api/conversations/chief-thread-1/messages/msg-media-1/file/raw?path=clip.webm',
      { headers: { range: 'bytes=0-1023' } },
    );
    expect(res.status).toBe(206);
    expect(res.headers.get('content-type')).toBe('video/webm');
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('content-range')).toBe(`bytes 0-1023/${payload.length}`);
    expect(res.headers.get('content-length')).toBe('1024');
    const received = Buffer.from(await res.arrayBuffer());
    expect(received.length).toBe(1024);
    expect(received.equals(payload.subarray(0, 1024))).toBe(true);
  });

  test('returns 415 {status: unsupported} for files over 200 MB, 404 for gone/unmentioned, and 503 when offline', async () => {
    const { s, enrolled, connectionId, setHandler, disconnect } = await setupWithConnectedRunner();

    setHandler((ev) => {
      if (ev.type !== 'workspace.file.raw') return;
      const status = ev.path === 'huge.mp4' ? 'unsupported' : 'gone';
      void s.app.request(`/api/machine/workspace-file-raw/${encodeURIComponent(ev.requestId)}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${enrolled.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ connectionId, result: { status } }),
      });
    });

    const hugeRes = await s.app.request(
      '/api/conversations/chief-thread-1/messages/msg-media-1/file/raw?path=huge.mp4',
    );
    expect(hugeRes.status).toBe(415);
    expect(await hugeRes.json()).toEqual({ status: 'unsupported' });

    const goneRes = await s.app.request(
      '/api/conversations/chief-thread-1/messages/msg-media-1/file/raw?path=missing.png',
    );
    expect(goneRes.status).toBe(404);
    expect(await goneRes.json()).toEqual({ status: 'gone' });

    const unmentionedRes = await s.app.request(
      '/api/conversations/chief-thread-1/messages/msg-media-1/file/raw?path=other.png',
    );
    expect(unmentionedRes.status).toBe(404);

    disconnect();
    const offlineRes = await s.app.request(
      '/api/conversations/chief-thread-1/messages/msg-media-1/file/raw?path=shot.png',
    );
    expect(offlineRes.status).toBe(503);
    expect(await offlineRes.json()).toEqual({ status: 'offline' });
  });

  test('s147: authorizes workspace paths written as Markdown images (![alt](shots/home.png)) while rejecting traversal and external URLs', async () => {
    const { s, enrolled, connectionId, setHandler } = await setupWithConnectedRunner();
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

    s.db
      .insert(chiefMessageTable)
      .values({
        id: 'msg-md-img-1',
        threadId: 'chief-thread-1',
        role: 'assistant',
        content:
          'Home screenshot: ![home](shots/home.png) and external ![ext](https://example.com/a.png) and bad ![bad](../secret.png)',
        fileSource: {
          stepId: 'step-md-img-1',
          machineId: enrolled.machineId,
          generation: 1,
          workspace: 'ws-md-img-1',
        },
        createdAt: 20,
      })
      .run();

    setHandler((ev) => {
      if (ev.type !== 'workspace.file.raw') return;
      void s.app.request(`/api/machine/workspace-file-raw/${encodeURIComponent(ev.requestId)}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${enrolled.token}`,
          'content-type': 'application/octet-stream',
          'x-cairn-connection-id': connectionId,
          'x-cairn-total-size': String(pngBytes.length),
          'x-cairn-range-start': '0',
          'x-cairn-range-end': String(pngBytes.length - 1),
          'x-cairn-partial': '0',
        },
        body: pngBytes,
      });
    });

    const okRes = await s.app.request(
      '/api/conversations/chief-thread-1/messages/msg-md-img-1/file/raw?path=shots/home.png',
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await okRes.arrayBuffer()).equals(pngBytes)).toBe(true);

    const traversalRes = await s.app.request(
      '/api/conversations/chief-thread-1/messages/msg-md-img-1/file/raw?path=../secret.png',
    );
    expect(traversalRes.status).toBe(400);

    const unmentionedRes = await s.app.request(
      '/api/conversations/chief-thread-1/messages/msg-md-img-1/file/raw?path=shots/other.png',
    );
    expect(unmentionedRes.status).toBe(404);
  });
});
