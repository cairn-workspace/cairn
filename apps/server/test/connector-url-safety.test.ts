import { Response as UndiciResponse } from 'undici';
import { describe, expect, test } from 'vitest';
import {
  assertBrokerUrlSafe,
  isBlockedHostname,
  isPrivateOrTailnetHost,
  undiciResponseToWebResponse,
} from '../src/integrations/connector-url-safety.js';
import { assertAllowedMcpConnectorUrl } from '../src/integrations/mcp-servers-store.js';
import { HttpError } from '../src/lib/errors.js';

function catchHttpError(fn: () => void): HttpError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(HttpError);
    return err as HttpError;
  }
  throw new Error('expected HttpError to be thrown');
}

describe('connector URL safety and trailing-dot FQDN normalization', () => {
  test('isBlockedHostname and isPrivateOrTailnetHost normalize trailing dots', () => {
    expect(isBlockedHostname('localhost.')).toBe(true);
    expect(isBlockedHostname('LOCALHOST..')).toBe(true);
    expect(isBlockedHostname('sub.localhost.')).toBe(true);
    expect(isBlockedHostname('metadata.google.internal.')).toBe(true);
    expect(isBlockedHostname('metadata.goog.')).toBe(true);
    expect(isBlockedHostname('svc.local.')).toBe(true);
    expect(isBlockedHostname('api.internal.')).toBe(true);
    expect(isPrivateOrTailnetHost('box.ts.net.')).toBe(true);
    expect(isBlockedHostname('mcp.linear.app.')).toBe(false);
  });

  test('assertAllowedMcpConnectorUrl rejects trailing-dot blocked hosts with 403', () => {
    for (const url of [
      'https://localhost./mcp',
      'https://metadata.google.internal./mcp',
      'https://svc.local./mcp',
      'https://db.internal./mcp',
    ]) {
      const err = catchHttpError(() => assertAllowedMcpConnectorUrl(url, {}));
      expect(err.status).toBe(403);
    }
  });

  test('assertAllowedMcpConnectorUrl rejects embedded credentials, fragments, and invalid URLs with 400 HttpError', () => {
    const credErr = catchHttpError(() =>
      assertAllowedMcpConnectorUrl('https://user:pass@example.com/mcp', {}),
    );
    expect(credErr.status).toBe(400);

    const fragErr = catchHttpError(() =>
      assertAllowedMcpConnectorUrl('https://example.com/mcp#section', {}),
    );
    expect(fragErr.status).toBe(400);

    const invalidErr = catchHttpError(() => assertAllowedMcpConnectorUrl('bad-url', {}));
    expect(invalidErr.status).toBe(400);
  });

  test('assertAllowedMcpConnectorUrl honors allowlist regardless of trailing dot', () => {
    expect(() =>
      assertAllowedMcpConnectorUrl('https://localhost./mcp', {
        CAIRN_ALLOW_PRIVATE_MCP_HOSTS: 'localhost',
      }),
    ).not.toThrow();
    expect(() =>
      assertAllowedMcpConnectorUrl('http://localhost./mcp', {
        CAIRN_ALLOW_PRIVATE_MCP_HOSTS: 'localhost.',
      }),
    ).not.toThrow();
  });

  test('assertBrokerUrlSafe blocks trailing-dot metadata host with 403 before DNS lookup', async () => {
    let lookupCalled = false;
    await expect(
      assertBrokerUrlSafe('https://metadata.google.internal./mcp', {
        allowedHosts: [],
        dnsLookupFn: async () => {
          lookupCalled = true;
          return [{ address: '93.184.216.34', family: 4 }];
        },
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(lookupCalled).toBe(false);
  });

  test('undiciResponseToWebResponse streams body, preserves headers, and handles 204 null-body responses', async () => {
    const undiciRes = new UndiciResponse('hello-stream', {
      status: 201,
      statusText: 'Created',
      headers: [
        ['content-type', 'text/plain'],
        ['x-multi', 'a'],
        ['x-multi', 'b'],
      ],
    });
    const webRes = undiciResponseToWebResponse(undiciRes);
    expect(webRes.status).toBe(201);
    expect(webRes.statusText).toBe('Created');
    expect(webRes.headers.get('content-type')).toBe('text/plain');
    expect(webRes.headers.get('x-multi')).toContain('a');
    expect(webRes.headers.get('x-multi')).toContain('b');
    expect(await webRes.text()).toBe('hello-stream');

    const emptyRes = undiciResponseToWebResponse(new UndiciResponse(null, { status: 204 }));
    expect(emptyRes.status).toBe(204);
    expect(emptyRes.body).toBeNull();
  });
});
