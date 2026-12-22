import { describe, expect, test } from 'vitest';
import {
  parseCliOneLiner,
  parseCurlCommand,
  parseCursorDeeplink,
  parseJsonOrFragment,
} from '../src/services/integrations/mcp-paste-formats.js';
import { PasteParseError } from '../src/services/integrations/mcp-paste-types.js';

describe('mcp-paste-formats', () => {
  test('parseCursorDeeplink parses valid base64 JSON and rejects malformed inputs', () => {
    const config = Buffer.from(
      JSON.stringify({ url: 'https://mcp.example.com/sse?a=1&b=2' }),
      'utf8',
    ).toString('base64url');
    const ok = parseCursorDeeplink(
      `cursor://anysphere.cursor-deeplink/mcp/install?name=demo&config=${config}`,
    );
    expect(ok.primary.sourceFormat).toBe('cursor-deeplink');
    expect(ok.primary.name).toBe('demo');
    expect(ok.primary.kind).toBe('http');
    expect(ok.servers).toHaveLength(1);

    expect(() => parseCursorDeeplink('not a valid url')).toThrow(PasteParseError);
    expect(() =>
      parseCursorDeeplink('cursor://anysphere.cursor-deeplink/mcp/install?name=demo'),
    ).toThrow(PasteParseError);
    expect(() =>
      parseCursorDeeplink('cursor://anysphere.cursor-deeplink/mcp/install?name=demo&config=%20'),
    ).toThrow(PasteParseError);
    const badJson = Buffer.from('not-json', 'utf8').toString('base64');
    expect(() =>
      parseCursorDeeplink(
        `cursor://anysphere.cursor-deeplink/mcp/install?name=demo&config=${badJson}`,
      ),
    ).toThrow(PasteParseError);
  });

  test('parseCliOneLiner parses HTTP/SSE/stdio flags, env, headers, and error cases', () => {
    const secrets: Record<string, string> = {};
    const httpRes = parseCliOneLiner(
      [
        'claude',
        'mcp',
        'add',
        '--transport=sse',
        '--scope=project',
        '--scope',
        'user',
        '-H',
        'Authorization: Bearer raw_tok_123',
        'linear',
        'https://mcp.linear.app/mcp',
      ],
      secrets,
    );
    expect(httpRes.primary.kind).toBe('http');
    expect(httpRes.primary.name).toBe('linear');
    expect(httpRes.primary.url).toBe('https://mcp.linear.app/mcp');
    expect(httpRes.primary.headers).toBeDefined();
    expect(Object.keys(secrets).length).toBeGreaterThan(0);

    const stdioRes = parseCliOneLiner([
      'claude',
      'mcp',
      'add',
      '-e',
      'API_KEY=secret',
      '--env',
      'BARE_KEY',
      'fs',
      '--',
      'npx',
      '-y',
      '@modelcontextprotocol/server-filesystem',
    ]);
    expect(stdioRes.primary.kind).toBe('stdio');
    expect(stdioRes.primary.name).toBe('fs');
    expect(stdioRes.primary.command).toBe('npx');
    expect(stdioRes.primary.args).toEqual(['-y', '@modelcontextprotocol/server-filesystem']);
    expect(stdioRes.primary.env).toHaveProperty('API_KEY');
    expect(stdioRes.primary.env).toHaveProperty('BARE_KEY');

    expect(() => parseCliOneLiner(['claude', 'mcp', 'add', '-t'])).toThrow(PasteParseError);
    expect(() => parseCliOneLiner(['claude', 'mcp', 'add', '-s'])).toThrow(PasteParseError);
    expect(() => parseCliOneLiner(['claude', 'mcp', 'add', '-e'])).toThrow(PasteParseError);
    expect(() => parseCliOneLiner(['claude', 'mcp', 'add', '-H'])).toThrow(PasteParseError);
    expect(() => parseCliOneLiner(['claude', 'mcp', 'add', '-H', 'NoColon'])).toThrow(
      PasteParseError,
    );
    expect(() => parseCliOneLiner(['claude', 'mcp', 'add', 'onlyname'])).toThrow(PasteParseError);
  });

  test('parseCurlCommand extracts URL and header variants and rejects invalid inputs', () => {
    const secrets: Record<string, string> = {};
    const res = parseCurlCommand(
      [
        'curl',
        '-s',
        '-X',
        'POST',
        '-H',
        'Authorization: Bearer abc123',
        '--header=X-Org: acme',
        '-HX-Mode: fast',
        '--',
        'https://mcp.example.com/rpc',
      ],
      secrets,
    );
    expect(res.primary.kind).toBe('http');
    expect(res.primary.sourceFormat).toBe('curl');
    expect(res.primary.url).toBe('https://mcp.example.com/rpc');
    expect(res.primary.headers).toMatchObject({ 'X-Org': 'acme', 'X-Mode': 'fast' });

    expect(() => parseCurlCommand(['curl', '-H'])).toThrow(PasteParseError);
    expect(() => parseCurlCommand(['curl', '-H', 'BadHeader'])).toThrow(PasteParseError);
    expect(() => parseCurlCommand(['curl', '-H', 'Accept: application/json'])).toThrow(
      PasteParseError,
    );
  });

  test('parseJsonOrFragment parses JSONC, fragments, mcpServers, single/keyed objects, and errors', () => {
    const jsonc = `{
      // line comment
      "mcpServers": {
        /* block comment */
        "alpha": { "url": "https://alpha.example.com/mcp", "headers": { "X-Note": "a\\"b // not comment" }, },
        "beta": { "command": "npx", "args": ["-y", "demo-mcp",], },
      },
    }`;
    const wrappedSecrets: Record<string, string> = {};
    const wrapped = parseJsonOrFragment(jsonc, wrappedSecrets);
    expect(wrapped.servers).toHaveLength(2);
    expect(wrapped.primary.name).toBe('alpha');
    expect(wrapped.primary.sourceFormat).toBe('json');

    const frag = parseJsonOrFragment('"fragSvc": { "url": "https://frag.example.com/mcp" }');
    expect(frag.primary.sourceFormat).toBe('json-fragment');
    expect(frag.primary.name).toBe('fragSvc');

    const single = parseJsonOrFragment(
      JSON.stringify({ name: 'named', serverUrl: 'https://single.example.com/mcp' }),
    );
    expect(single.servers).toHaveLength(1);
    expect(single.primary.name).toBe('named');
    expect(single.primary.url).toBe('https://single.example.com/mcp');

    const keyedSecrets: Record<string, string> = {};
    const keyed = parseJsonOrFragment(
      JSON.stringify({ svc: { url: 'https://keyed.example.com/mcp' } }),
      keyedSecrets,
    );
    expect(keyed.servers).toHaveLength(1);
    expect(keyed.primary.name).toBe('svc');

    expect(() => parseJsonOrFragment('{not-json')).toThrow(PasteParseError);
    expect(() => parseJsonOrFragment('[]')).toThrow(PasteParseError);
    expect(() => parseJsonOrFragment('{"mcpServers": []}')).toThrow(PasteParseError);
    expect(() => parseJsonOrFragment('{"mcpServers": {}}')).toThrow(PasteParseError);
    expect(() => parseJsonOrFragment('{}')).toThrow(PasteParseError);
  });
});
