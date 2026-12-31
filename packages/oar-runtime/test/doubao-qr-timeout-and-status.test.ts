import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DOUBAO_QR_CHECK_URL,
  DOUBAO_QR_GET_URL,
  startDoubaoWebQrLogin,
} from '../src/usage/doubao-usage.js';

const tempDirs: string[] = [];

function makeSessionPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-doubao-qr-timeout-'));
  tempDirs.push(dir);
  return join(dir, 'web-session.json');
}

function abortableHangFetch(init?: RequestInit): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const sig = init?.signal;
    if (sig?.aborted) {
      reject(sig.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    sig?.addEventListener(
      'abort',
      () => {
        reject(sig.reason ?? new DOMException('Aborted', 'AbortError'));
      },
      { once: true },
    );
  });
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Doubao Web QR per-request timeout and status callbacks', () => {
  it('aborts hung get_qrcode fetch after per-request timeout instead of hanging 300s', async () => {
    const callerController = new AbortController();
    let seenSignal: AbortSignal | null | undefined;
    const fetchImpl: typeof fetch = vi.fn((_input, init) => {
      seenSignal = init?.signal;
      return abortableHangFetch(init);
    });

    const startedAt = Date.now();
    const result = await startDoubaoWebQrLogin(
      {
        sessionPath: makeSessionPath(),
        timeoutMs: 300_000,
        requestTimeoutMs: 60,
        signal: callerController.signal,
      },
      { fetchImpl },
    );
    const elapsedMs = Date.now() - startedAt;

    expect(seenSignal).toBeDefined();
    expect(seenSignal).not.toBe(callerController.signal);
    expect(callerController.signal.aborted).toBe(false);
    expect(elapsedMs).toBeLessThan(2_000);
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.reason).toBe('request_failed');
    }
  });

  it('aborts hung check_qrconnect fetch via per-request AbortSignal and respects caller cancellation', async () => {
    const callerController = new AbortController();
    let checkCalls = 0;
    let checkSignal: AbortSignal | null | undefined;

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith(DOUBAO_QR_GET_URL)) {
        return new Response(
          JSON.stringify({
            data: {
              token: 'tok-hang-check',
              qrcode:
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
              expire_time: Math.floor(Date.now() / 1000) + 300,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.startsWith(DOUBAO_QR_CHECK_URL)) {
        checkCalls += 1;
        checkSignal = init?.signal;
        if (checkCalls === 1) {
          return abortableHangFetch(init);
        }
        callerController.abort();
        return abortableHangFetch(init);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await startDoubaoWebQrLogin(
      {
        sessionPath: makeSessionPath(),
        timeoutMs: 300_000,
        requestTimeoutMs: 50,
        pollIntervalMs: 10,
        signal: callerController.signal,
      },
      { fetchImpl },
    );

    expect(checkSignal).toBeDefined();
    expect(checkCalls).toBeGreaterThanOrEqual(2);
    expect(result).toEqual({ kind: 'cancelled' });
  });

  it('fires onStatus("scanned") before confirmation and completes login', async () => {
    const statuses: string[] = [];
    let qrSeen = '';
    let poll = 0;

    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith(DOUBAO_QR_GET_URL)) {
        return new Response(
          JSON.stringify({
            data: {
              token: 'tok-status',
              qrcode: 'data:image/png;base64,QUJDRA==',
              expire_time: Math.floor(Date.now() / 1000) + 300,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.startsWith(DOUBAO_QR_CHECK_URL)) {
        poll += 1;
        if (poll === 1) {
          return new Response(JSON.stringify({ data: { status: 'new' } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (poll === 2) {
          return new Response(JSON.stringify({ data: { status: 'scanned' } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        const headers = new Headers({ 'content-type': 'application/json' });
        headers.append(
          'set-cookie',
          'sessionid=sid-scanned-ok; Domain=.doubao.com; Path=/; HttpOnly',
        );
        return new Response(JSON.stringify({ data: { status: 'confirmed' } }), {
          status: 200,
          headers,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const sessionPath = makeSessionPath();
    const result = await startDoubaoWebQrLogin(
      {
        sessionPath,
        pollIntervalMs: 5,
        requestTimeoutMs: 5_000,
        onScan: (qr) => {
          qrSeen = qr;
        },
        onStatus: (status) => {
          statuses.push(status);
        },
      },
      { fetchImpl },
    );

    expect(qrSeen).toBe('QUJDRA==');
    expect(statuses).toEqual(['new', 'scanned', 'confirmed']);
    expect(result).toEqual({ kind: 'logged_in', sessionPath });
  });

  it('forwards and rotates x-tt-passport-csrf-token and origin on check_qrconnect polls', async () => {
    const seenCsrf: Array<string | null> = [];
    const seenOrigin: Array<string | null> = [];
    let poll = 0;

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith(DOUBAO_QR_GET_URL)) {
        return new Response(
          JSON.stringify({
            data: {
              token: 'tok-csrf',
              qrcode:
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
              expire_time: Math.floor(Date.now() / 1000) + 300,
            },
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'set-cookie': 'passport_csrf_token=csrf-tok-1; Path=/',
            },
          },
        );
      }
      if (url.startsWith(DOUBAO_QR_CHECK_URL)) {
        const headers = new Headers(init?.headers);
        const csrf = headers.get('x-tt-passport-csrf-token');
        const origin = headers.get('origin');
        seenCsrf.push(csrf);
        seenOrigin.push(origin);
        poll += 1;
        if (!csrf) {
          return new Response(
            JSON.stringify({
              data: { description: '非法请求', error_code: 2035 },
              message: 'error',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (poll === 1) {
          return new Response(
            JSON.stringify({ data: { status: 'scanned', error_code: 0 }, message: 'success' }),
            {
              status: 200,
              headers: {
                'content-type': 'application/json',
                'set-cookie': 'passport_csrf_token=csrf-tok-2; Path=/',
              },
            },
          );
        }
        return new Response(
          JSON.stringify({ data: { status: 'confirmed', error_code: 0 }, message: 'success' }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'set-cookie': 'sessionid=sid-ok; Path=/',
            },
          },
        );
      }
      return new Response('not found', { status: 404 });
    });

    const result = await startDoubaoWebQrLogin(
      { sessionPath: makeSessionPath(), timeoutMs: 5_000, pollIntervalMs: 1 },
      { fetchImpl },
    );

    expect(result.kind).toBe('logged_in');
    expect(seenCsrf).toEqual(['csrf-tok-1', 'csrf-tok-2']);
    expect(seenOrigin).toEqual(['https://www.doubao.com', 'https://www.doubao.com']);
  });

  it('fails fast on check_qrconnect non-zero error_code 2035 instead of looping until timeout', async () => {
    let checkCalls = 0;
    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith(DOUBAO_QR_GET_URL)) {
        return new Response(
          JSON.stringify({
            data: {
              token: 'tok-2035',
              qrcode:
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
              expire_time: Math.floor(Date.now() / 1000) + 300,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      checkCalls += 1;
      return new Response(
        JSON.stringify({
          data: { description: '非法请求', error_code: 2035 },
          message: 'error',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const result = await startDoubaoWebQrLogin(
      { sessionPath: makeSessionPath(), timeoutMs: 30_000, pollIntervalMs: 5 },
      { fetchImpl },
    );

    expect(checkCalls).toBe(1);
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.reason).toBe('request_failed');
      expect(result.detail).toContain('2035');
      expect(result.detail).toContain('非法请求');
    }
  });
});
