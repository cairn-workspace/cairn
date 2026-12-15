import { describe, expect, it } from 'vitest';
import {
  mcpConnectorSecretValues,
  mcpConnectorUrlSchema,
  validateMcpConnectorUrl,
} from '../src/records/mcp-connector.js';

function redact(text: string, values: string[]): string {
  return values.reduce((out, value) => out.split(value).join('[REDACTED]'), text);
}

describe('mcpConnectorSecretValues', () => {
  it('redacts credentials, their bearer token and JSON-escaped form, never catalog options or short values', () => {
    expect(
      mcpConnectorSecretValues({
        Authorization: 'Bearer tok-1234567',
        'X-Key': 'ab"cd\\efgh',
        'x-mcp-readonly': 'true',
        'X-MCP-Toolsets': 'repos,issues,pull_requests',
        'X-Api-Version': '2',
      }).sort(),
    ).toEqual(['Bearer tok-1234567', 'ab"cd\\efgh', 'ab\\"cd\\\\efgh', 'tok-1234567'].sort());
  });

  it('lists the escaped form first so a value ending in a backslash leaves valid JSON', () => {
    const line = JSON.stringify({ text: 'saw abcdefgh\\ here' });
    const out = redact(line, mcpConnectorSecretValues({ 'X-Key': 'abcdefgh\\' }));
    expect(JSON.parse(out)).toEqual({ text: 'saw [REDACTED] here' });
  });
});

describe('mcpConnectorUrlSchema', () => {
  it.each([
    'https://mcp.example.com/mcp',
    'http://127.0.0.1:8080/mcp',
    'http://localhost:3000/mcp',
    'http://[::1]:3000/mcp',
    'http://100.64.12.34:9000/mcp',
    'http://100.127.255.1:9000/mcp',
    'http://10.0.0.5:8080/mcp',
    'http://172.16.1.5:8080/mcp',
    'http://192.168.1.20:8080/mcp',
    'http://studio-mac.tail4c2a.ts.net:8080/mcp',
    'http://studio-mac.local:8080/mcp',
    'http://[fd7a:115c:a1e0::1]:8080/mcp',
  ])('accepts %s', (url) => {
    expect(mcpConnectorUrlSchema.safeParse(url).success).toBe(true);
  });

  it.each([
    ['http://example.com/mcp', 'http_public_host'],
    ['http://100.128.0.1:8080/mcp', 'http_public_host'],
    ['http://metadata.google.internal/computeMetadata/v1/', 'http_public_host'],
    ['ftp://127.0.0.1:8080/mcp', 'unsupported_protocol'],
    ['localhost:3000', 'unsupported_protocol'],
    ['not-a-url', 'invalid_url'],
    ['https://user:pass@mcp.example.com/mcp', 'credentials_or_fragment'],
    ['https://mcp.example.com/mcp#frag', 'credentials_or_fragment'],
  ] as const)('rejects %s with %s', (url, issue) => {
    expect(mcpConnectorUrlSchema.safeParse(url).success).toBe(false);
    expect(validateMcpConnectorUrl(url)).toEqual({ ok: false, issue });
  });
});
