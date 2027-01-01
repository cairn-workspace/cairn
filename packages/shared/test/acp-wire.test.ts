import { describe, expect, it } from 'vitest';
import {
  ACP_PROVIDER_PREFIX,
  acpAgentIdFromProvider,
  acpProviderId,
  formatAcpWireModel,
  isAcpProviderId,
  parseAcpWireModel,
} from '../src/protocol/acp-wire.js';

describe('acp-wire', () => {
  it('identifies, builds, and extracts ACP provider IDs', () => {
    expect(ACP_PROVIDER_PREFIX).toBe('acp:');
    expect(acpProviderId('doubao')).toBe('acp:doubao');

    expect(isAcpProviderId('acp:doubao')).toBe(true);
    for (const invalid of [null, undefined, '', 'acp:', 'acp:doubao/pro', 'doubao']) {
      expect(isAcpProviderId(invalid)).toBe(false);
    }

    expect(acpAgentIdFromProvider('acp:doubao')).toBe('doubao');
    for (const invalid of [null, undefined, '', 'acp:', 'acp:doubao/pro', 'doubao']) {
      expect(acpAgentIdFromProvider(invalid)).toBeNull();
    }
  });

  it('formats ACP wire models without duplicating prefixes or default/empty suffixes', () => {
    expect(formatAcpWireModel('doubao')).toBe('doubao');
    expect(formatAcpWireModel('doubao', null)).toBe('doubao');
    expect(formatAcpWireModel('doubao', '   ')).toBe('doubao');
    expect(formatAcpWireModel('doubao', 'default')).toBe('doubao');
    expect(formatAcpWireModel('doubao', 'doubao')).toBe('doubao');
    expect(formatAcpWireModel('doubao', 'doubao/pro')).toBe('doubao/pro');
    expect(formatAcpWireModel('doubao', '  pro-v2  ')).toBe('doubao/pro-v2');
  });

  it('parses ACP wire models across prefixed, unprefixed, default, nested-slash, and invalid inputs', () => {
    for (const invalid of [null, undefined, '', '   ', 'acp:', 'acp:   ', '/model', 'acp:/model']) {
      expect(parseAcpWireModel(invalid)).toBeNull();
    }

    expect(parseAcpWireModel('doubao')).toEqual({ agentId: 'doubao' });
    expect(parseAcpWireModel('acp:doubao')).toEqual({ agentId: 'doubao' });
    expect(parseAcpWireModel('doubao/')).toEqual({ agentId: 'doubao' });
    expect(parseAcpWireModel('doubao/default')).toEqual({ agentId: 'doubao' });
    expect(parseAcpWireModel('acp: doubao / default ')).toEqual({ agentId: 'doubao' });
    expect(parseAcpWireModel('acp:doubao/pro')).toEqual({ agentId: 'doubao', modelId: 'pro' });
    expect(parseAcpWireModel('doubao/pro/v2')).toEqual({ agentId: 'doubao', modelId: 'pro/v2' });
  });
});
