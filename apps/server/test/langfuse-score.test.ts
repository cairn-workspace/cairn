import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { emitLangfuseScore } from '../src/system/runtime-otel.js';

interface CapturedScore {
  url: string;
  authorization: string | undefined;
  body: {
    traceId: string;
    name: string;
    value: number;
    dataType: string;
    comment?: string;
  };
}

const received: CapturedScore[] = [];
let server: Server | undefined;
let baseUrl = '';

async function waitForCount(expected: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (received.length < expected && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

describe('emitLangfuseScore', () => {
  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push({
          url: req.url ?? '',
          authorization: req.headers.authorization,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as CapturedScore['body'],
        });
        res.statusCode = 200;
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterEach(() => {
    received.length = 0;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  });

  test('derives /api/public/scores from /api/public/otel and forwards Basic auth', async () => {
    emitLangfuseScore(
      {
        traceId: '0123456789abcdef0123456789abcdef',
        name: 'turn_completed',
        value: 1,
        comment: 'clean turn',
      },
      {
        OTEL_EXPORTER_OTLP_ENDPOINT: `${baseUrl}/api/public/otel`,
        OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Basic dGVzdDpzZWNyZXQ=',
      },
    );

    await waitForCount(1);
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({
      url: '/api/public/scores',
      authorization: 'Basic dGVzdDpzZWNyZXQ=',
      body: {
        traceId: '0123456789abcdef0123456789abcdef',
        name: 'turn_completed',
        value: 1,
        dataType: 'NUMERIC',
        comment: 'clean turn',
      },
    });
  });

  test('derives /api/public/scores from /api/public/otel/v1/traces', async () => {
    emitLangfuseScore(
      {
        traceId: 'fedcba9876543210fedcba9876543210',
        name: 'user_interrupt',
        value: 0,
        comment: 'Stopped by owner',
      },
      {
        CAIRN_OTEL_ENDPOINT: `${baseUrl}/api/public/otel/v1/traces`,
        CAIRN_OTEL_HEADERS: 'Authorization=Basic YWJjOnh5eg==',
      },
    );

    await waitForCount(1);
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({
      url: '/api/public/scores',
      authorization: 'Basic YWJjOnh5eg==',
      body: {
        traceId: 'fedcba9876543210fedcba9876543210',
        name: 'user_interrupt',
        value: 0,
        dataType: 'NUMERIC',
        comment: 'Stopped by owner',
      },
    });
  });

  test('redacts secret-looking tokens in score comments before posting', async () => {
    const secret = `sk-${'a'.repeat(32)}`;
    emitLangfuseScore(
      {
        traceId: '0123456789abcdef0123456789abcdef',
        name: 'user_interrupt',
        value: 0,
        comment: `provider rejected ${secret}`,
      },
      { OTEL_EXPORTER_OTLP_ENDPOINT: `${baseUrl}/api/public/otel` },
    );

    await waitForCount(1);
    expect(received).toHaveLength(1);
    expect(JSON.stringify(received[0]?.body)).not.toContain(secret);
    expect(received[0]?.body.comment).toBe('provider rejected [REDACTED]');
  });

  test('no-ops silently when unconfigured or non-Langfuse endpoint', async () => {
    emitLangfuseScore({ traceId: 'abc', name: 'turn_retry', value: 0 }, {});
    emitLangfuseScore(
      { traceId: 'abc', name: 'turn_retry', value: 0 },
      { OTEL_EXPORTER_OTLP_ENDPOINT: `${baseUrl}/v1/traces` },
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(received).toHaveLength(0);
  });

  test('swallows network errors without throwing', async () => {
    expect(() =>
      emitLangfuseScore(
        { traceId: 'abc', name: 'turn_retry', value: 0 },
        { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:1/api/public/otel' },
      ),
    ).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
});
