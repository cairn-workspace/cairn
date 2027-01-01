import { describe, expect, it } from 'vitest';
import {
  CONNECTOR_REQUEST_DESCRIPTION_MAX_CHARS,
  connectorCardOf,
  connectorRequestAnswerSchema,
  connectorRequestConnected,
  connectorRequestDeclined,
  connectorRequestParamsSchema,
  REQUEST_CONNECTOR_TOOL,
  resolveDirectoryConnector,
  safeConnectorActionUrl,
} from '../src/protocol/connector-request.js';

describe('connector-request', () => {
  it('validates safeConnectorActionUrl strictly against HTTPS GitHub hosts without credentials', () => {
    expect(safeConnectorActionUrl('  https://github.com/settings/installations/123  ')).toBe(
      'https://github.com/settings/installations/123',
    );
    expect(safeConnectorActionUrl('https://API.GitHub.com/apps/cairn')).toBe(
      'https://api.github.com/apps/cairn',
    );
    expect(safeConnectorActionUrl(123)).toBeNull();
    expect(safeConnectorActionUrl('   ')).toBeNull();
    expect(safeConnectorActionUrl('not a url')).toBeNull();
    expect(safeConnectorActionUrl('http://github.com/settings')).toBeNull();
    expect(safeConnectorActionUrl('javascript:alert(1)')).toBeNull();
    expect(safeConnectorActionUrl('https://user@github.com/settings')).toBeNull();
    expect(safeConnectorActionUrl('https://user:pass@github.com/settings')).toBeNull();
    expect(safeConnectorActionUrl('https://evilgithub.com/settings')).toBeNull();
    expect(safeConnectorActionUrl('https://github.com.evil.com/settings')).toBeNull();
  });

  it('resolves known connectors and normalizes unknown connector slugs', () => {
    const github = resolveDirectoryConnector('GitHub');
    expect(github.slug).toBe('github');
    expect(github.name.toLowerCase()).toContain('github');

    const linear = resolveDirectoryConnector('linear');
    expect(linear.slug).toBe('linear');

    const unknown = resolveDirectoryConnector('  My Custom App!  ');
    expect(unknown).toEqual({
      slug: 'my-custom-app',
      name: 'My Custom App!',
      logoUrl: null,
    });

    const symbolsOnly = resolveDirectoryConnector('!!!');
    expect(symbolsOnly).toEqual({
      slug: 'app',
      name: '!!!',
      logoUrl: null,
    });
  });

  it('parses ConnectorCardContent from objects and JSON strings while rejecting invalid payloads', () => {
    const validCard = {
      kind: REQUEST_CONNECTOR_TOOL,
      requestId: 'req-1',
      status: 'waiting' as const,
      reason: 'permissions' as const,
      slug: 'github',
      name: 'GitHub',
      description: 'Need checks:read',
      askedFor: ['github'],
    };
    expect(connectorCardOf(validCard)).toEqual(validCard);
    expect(connectorCardOf(JSON.stringify(validCard))).toEqual(validCard);
    expect(connectorCardOf('plain text')).toBeNull();
    expect(connectorCardOf('{bad json')).toBeNull();
    expect(connectorCardOf(null)).toBeNull();
    expect(connectorCardOf({ ...validCard, kind: 'other_tool' })).toBeNull();
    expect(connectorCardOf({ ...validCard, status: 'bogus' })).toBeNull();
  });

  it('validates request/answer schemas and formats connected and declined copy by reason', () => {
    expect(
      connectorRequestParamsSchema.parse({
        connector: '  github  ',
        description: '  Read PR checks  ',
        reason: 'permissions',
        missingPermissions: ['checks:read'],
      }),
    ).toEqual({
      connector: 'github',
      description: 'Read PR checks',
      reason: 'permissions',
      missingPermissions: ['checks:read'],
    });
    expect(
      connectorRequestParamsSchema.safeParse({
        connector: 'github',
        description: 'x'.repeat(CONNECTOR_REQUEST_DESCRIPTION_MAX_CHARS + 1),
      }).success,
    ).toBe(false);
    expect(
      connectorRequestParamsSchema.safeParse({
        connector: 'github',
        description: 'ok',
        extra: true,
      }).success,
    ).toBe(false);

    expect(
      connectorRequestAnswerSchema.parse({
        decision: 'connect',
        requestId: 'r1',
        connectorId: 'c1',
      }),
    ).toEqual({ decision: 'connect', requestId: 'r1', connectorId: 'c1' });
    expect(
      connectorRequestAnswerSchema.safeParse({ decision: 'cancel', requestId: 'r1', extra: 1 })
        .success,
    ).toBe(false);

    expect(
      connectorRequestConnected({ name: 'GitHub', reason: 'permissions' }, 'Org GH'),
    ).toContain('accepted the updated Org GH permissions');
    expect(connectorRequestConnected({ name: 'Slack', reason: 'reauth' }, '')).toContain(
      're-authenticated Slack',
    );
    expect(connectorRequestConnected({ name: 'Linear', reason: 'connect' }, '')).toContain(
      'connected Linear',
    );

    expect(connectorRequestDeclined({ name: 'GitHub', reason: 'permissions' })).toContain(
      'not to update GitHub permissions',
    );
    expect(connectorRequestDeclined({ name: 'Slack', reason: 'reauth' })).toContain(
      'not to re-authenticate Slack',
    );
    expect(connectorRequestDeclined({ name: 'Linear', reason: 'connect' })).toContain(
      'not to connect Linear',
    );
  });
});
