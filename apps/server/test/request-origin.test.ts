import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { TLSSocket } from 'node:tls';
import { describe, expect, test } from 'vitest';
import {
  isLoopbackAddress,
  isLoopbackHostHeader,
  isSameOriginRequest,
} from '../src/lib/request-origin.js';

function fakeRequest(
  headers: Record<string, string | string[] | undefined>,
  socket: object = { remoteAddress: '127.0.0.1' },
): IncomingMessage {
  const sock =
    socket instanceof Socket
      ? socket
      : Object.defineProperties(new Socket(), Object.getOwnPropertyDescriptors(socket));
  return Object.assign(new IncomingMessage(sock), { headers });
}

describe('isSameOriginRequest', () => {
  test('returns false when origin or host header is missing', () => {
    expect(isSameOriginRequest(fakeRequest({ host: '127.0.0.1:8787' }))).toBe(false);
    expect(isSameOriginRequest(fakeRequest({ origin: 'http://127.0.0.1:8787' }))).toBe(false);
  });

  test('matches direct http origin and rejects mismatched origin', () => {
    expect(
      isSameOriginRequest(fakeRequest({ origin: 'http://127.0.0.1:8787', host: '127.0.0.1:8787' })),
    ).toBe(true);
    expect(
      isSameOriginRequest(fakeRequest({ origin: 'http://evil.example', host: '127.0.0.1:8787' })),
    ).toBe(false);
  });

  test('requires TLSSocket with encrypted=true to treat direct socket as https', () => {
    const plainEncrypted = new Socket();
    Object.defineProperty(plainEncrypted, 'encrypted', { value: true });
    Object.defineProperty(plainEncrypted, 'remoteAddress', { value: '10.0.0.5' });
    expect(
      isSameOriginRequest(
        fakeRequest({ origin: 'http://app.example', host: 'app.example' }, plainEncrypted),
      ),
    ).toBe(true);
    plainEncrypted.destroy();

    const tlsSocket = new TLSSocket(new Socket());
    Object.defineProperty(tlsSocket, 'encrypted', { value: true });
    Object.defineProperty(tlsSocket, 'remoteAddress', { value: '10.0.0.5' });
    expect(
      isSameOriginRequest(
        fakeRequest({ origin: 'https://app.example', host: 'app.example' }, tlsSocket),
      ),
    ).toBe(true);
    tlsSocket.destroy();
  });

  test('honors x-forwarded-proto and x-forwarded-host only from trusted proxies', () => {
    expect(
      isSameOriginRequest(
        fakeRequest(
          {
            origin: 'https://app.example.com',
            host: '127.0.0.1:8787',
            'x-forwarded-proto': 'https',
            'x-forwarded-host': 'app.example.com',
          },
          { remoteAddress: '127.0.0.1' },
        ),
      ),
    ).toBe(true);

    expect(
      isSameOriginRequest(
        fakeRequest(
          {
            origin: 'https://app.example.com',
            host: '127.0.0.1:8787',
            'x-forwarded-proto': 'https',
            'x-forwarded-host': 'app.example.com',
          },
          { remoteAddress: '203.0.113.9' },
        ),
      ),
    ).toBe(false);
  });

  test('returns false when host cannot form a valid URL', () => {
    expect(
      isSameOriginRequest(
        fakeRequest({ origin: 'http://127.0.0.1:8787', host: 'bad host with spaces' }),
      ),
    ).toBe(false);
  });
});

describe('isLoopbackAddress', () => {
  test.each([
    ['127.0.0.1', true],
    ['127.0.0.2', true],
    ['::1', true],
    ['[::1]', true],
    ['0:0:0:0:0:0:0:1', true],
    ['::1%lo0', true],
    ['::ffff:127.0.0.1', true],
    ['[::ffff:127.0.0.1]', true],
    ['::ffff:7f00:1', true],
    ['localhost', false],
    ['127.foo', false],
    ['0.0.0.0', false],
    ['::', false],
    ['192.168.1.10', false],
    ['::ffff:10.0.0.1', false],
    ['cairn.example.com', false],
  ])('isLoopbackAddress(%s) = %s', (address, expected) => {
    expect(isLoopbackAddress(address)).toBe(expected);
  });
});

describe('isLoopbackHostHeader', () => {
  test.each([
    [undefined, true],
    ['', true],
    ['localhost:8787', true],
    ['127.0.0.1:8787', true],
    ['127.0.0.2:8787', true],
    ['[::1]:8787', true],
    ['[::ffff:127.0.0.1]:8787', true],
    ['foo.localhost:8787', true],
    ['cairn.example.com', false],
    ['192.168.1.10:8787', false],
    ['bad host', false],
  ])('isLoopbackHostHeader(%s) = %s', (host, expected) => {
    expect(isLoopbackHostHeader(host)).toBe(expected);
  });
});
