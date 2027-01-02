import { describe, expect, it, onTestFinished } from 'vitest';
import {
  executeWebFetch,
  isBlockedIpAddress,
  WEB_FETCH_USER_AGENT,
} from '../src/integrations/web-fetch.js';
import { buildCoordinatorMcpTools } from '../src/runtime/coordinator/oar-coordinator-mcp.js';
import { bootServer } from './helpers.js';

describe('web_fetch SSRF, privacy, and Coordinator shared lookup tools', () => {
  it('blocks private, loopback, link-local, metadata, and IPv6 local addresses', () => {
    for (const ip of [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.5.4',
      '192.168.1.10',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      '::ffff:127.0.0.1',
    ]) {
      expect(isBlockedIpAddress(ip), ip).toBe(true);
    }
    expect(isBlockedIpAddress('93.184.216.34')).toBe(false);
    expect(isBlockedIpAddress('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);
  });

  it('rejects localhost, file://, embedded credentials, and DNS resolving to loopback', async () => {
    await expect(executeWebFetch({ url: 'http://localhost:8785/api/health' })).rejects.toThrow(
      /Blocked/,
    );
    await expect(executeWebFetch({ url: 'http://box.local/secret' })).rejects.toThrow(/Blocked/);
    await expect(executeWebFetch({ url: 'file:///etc/passwd' })).rejects.toThrow(/protocol/i);
    await expect(executeWebFetch({ url: 'https://user:pass@example.com' })).rejects.toThrow(
      /credentials/i,
    );
    await expect(
      executeWebFetch(
        { url: 'https://evil.example/start' },
        {
          dnsLookupImpl: async () => [{ address: '127.0.0.1' }],
        },
      ),
    ).rejects.toThrow(/Blocked/);
  });

  it('re-validates redirects and strips PII/auth headers while extracting clean HTML text', async () => {
    let seenHeaders: Record<string, string> | undefined;
    const result = await executeWebFetch(
      { url: 'https://docs.example.com/start', maxChars: 600 },
      {
        dnsLookupImpl: async () => [{ address: '93.184.216.34' }],
        fetchImpl: async (url, init) => {
          seenHeaders = init?.headers as Record<string, string> | undefined;
          if (String(url) === 'https://docs.example.com/start') {
            return new Response(null, {
              status: 302,
              headers: { location: 'https://docs.example.com/final' },
            });
          }
          return new Response(
            '<html><head><title>Hello &amp; Docs</title><style>body{color:red}</style></head>' +
              '<body><script>secret()</script><script>alert(1)</script ><h1>Heading</h1>' +
              '<p>Clean body text. &amp;lt;script&amp;gt;</p></body></html>',
            { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
          );
        },
      },
    );
    expect(result.finalUrl).toBe('https://docs.example.com/final');
    expect(result.title).toBe('Hello & Docs');
    expect(result.content).toContain('Heading');
    expect(result.content).toContain('Clean body text.');
    expect(result.content).toContain('&lt;script&gt;');
    expect(result.content).not.toContain('secret()');
    expect(result.content).not.toContain('alert(1)');
    expect(result.content).not.toContain('color:red');
    expect((seenHeaders as Record<string, string>)['User-Agent']).toBe(WEB_FETCH_USER_AGENT);
    expect((seenHeaders as Record<string, string>).Cookie).toBeUndefined();
    expect((seenHeaders as Record<string, string>).Authorization).toBeUndefined();

    await expect(
      executeWebFetch(
        { url: 'https://docs.example.com/redir' },
        {
          dnsLookupImpl: async (host) =>
            host === 'internal.example'
              ? [{ address: '10.0.0.8' }]
              : [{ address: '93.184.216.34' }],
          fetchImpl: async () =>
            new Response(null, {
              status: 302,
              headers: { location: 'http://internal.example/admin' },
            }),
        },
      ),
    ).rejects.toThrow(/Blocked/);
  });

  it('allows proxy Fake-IP (198.18.0.0/15) only when HTTP(S)_PROXY is configured and classifies errors cleanly', async () => {
    await expect(
      executeWebFetch(
        { url: 'https://raw.githubusercontent.com/microsoft/playwright-mcp/main/README.md' },
        {
          env: {},
          dnsLookupImpl: async () => [{ address: '198.18.0.241' }],
          fetchImpl: async () => new Response('should not run', { status: 200 }),
        },
      ),
    ).rejects.toThrow(/fake_ip_without_proxy/);

    const proxied = await executeWebFetch(
      { url: 'https://raw.githubusercontent.com/microsoft/playwright-mcp/main/README.md' },
      {
        env: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
        dnsLookupImpl: async () => [{ address: '198.18.0.241' }],
        fetchImpl: async () =>
          new Response('# Playwright MCP', {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          }),
      },
    );
    expect(proxied.status).toBe(200);
    expect(proxied.content).toContain('# Playwright MCP');

    // Even with a proxy, literal private/Fake-IP hosts and real private DNS answers stay blocked.
    await expect(
      executeWebFetch(
        { url: 'http://198.18.0.241/secret' },
        { env: { HTTP_PROXY: 'http://127.0.0.1:7890' } },
      ),
    ).rejects.toThrow(/Blocked private or loopback IP/);

    await expect(
      executeWebFetch(
        { url: 'https://internal.example/secret' },
        {
          env: { HTTPS_PROXY: 'http://127.0.0.1:7890' },
          dnsLookupImpl: async () => [{ address: '192.168.1.10' }],
        },
      ),
    ).rejects.toThrow(/private_host/);
  });

  it('mounts read-only web_search and web_fetch directly on Coordinator MCP', async () => {
    const s = bootServer({ authToken: 'owner-tok-web' });
    onTestFinished(() => s.dispose());
    const tools = buildCoordinatorMcpTools({
      db: s.db,
      teamId: s.team.id,
      sessionId: 'coord-web-1',
      projectId: null,
      store: {} as never,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      attachmentsDir: s.attachmentsDir,
      webSearchFetch: async () =>
        new Response('<html><head><title>Fetched</title></head><body>OK body</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    });
    const ws = tools.find((t) => t.name === 'web_search');
    const wf = tools.find((t) => t.name === 'web_fetch');
    expect(ws?.alwaysLoad).toBe(true);
    expect(ws?.annotations?.readOnlyHint).toBe(true);
    expect(wf?.alwaysLoad).toBe(true);
    expect(wf?.annotations?.readOnlyHint).toBe(true);
  });
});
