import { describe, expect, test } from 'vitest';
import {
  buildBulkCreateBody,
  parseAssignments,
  validateBulkAssignments,
} from '../src/resources/bulk-secret-dialog.js';
import { validateSecretName } from '../src/resources/secret-dialog.js';

describe('parseAssignments', () => {
  test('strips leading export keyword before validating variable names', () => {
    const parsed = parseAssignments('export API_KEY=secret-123\n  export NODE_ENV="production"');
    expect(parsed.badLines).toEqual([]);
    expect(parsed.entries).toEqual([
      { name: 'API_KEY', value: 'secret-123' },
      { name: 'NODE_ENV', value: 'production' },
    ]);
  });
});

describe('validateBulkAssignments', () => {
  test('flags system-reserved env names (PATH, CAIRN_*, OTEL_*) before submit', () => {
    const { entries } = parseAssignments(
      'SERVICE_URL=https://api.example.com\nPATH=/usr/local/bin\nCAIRN_HOME=/tmp\nPATH=/bin',
    );
    const result = validateBulkAssignments(entries, () => false);
    expect(result.reservedNames).toEqual(['PATH', 'CAIRN_HOME']);
    expect(result.emptySecretNames).toEqual([]);
  });

  test('flags empty secrets separately from reserved names', () => {
    const { entries } = parseAssignments('OPENAI_API_KEY=\nNODE_ENV=');
    const result = validateBulkAssignments(entries, (name) => name.endsWith('_KEY'));
    expect(result.reservedNames).toEqual([]);
    expect(result.emptySecretNames).toEqual(['OPENAI_API_KEY']);
  });
});

describe('buildBulkCreateBody', () => {
  test('attaches projectId when a project scope is selected and omits it for team-wide scope', () => {
    expect(
      buildBulkCreateBody({ name: 'SERVICE_URL', value: 'https://a.test' }, () => false, 'proj_123'),
    ).toEqual({
      name: 'SERVICE_URL',
      value: 'https://a.test',
      kind: 'env',
      projectId: 'proj_123',
    });

    expect(
      buildBulkCreateBody({ name: 'API_KEY', value: 'sk-1' }, () => true, ''),
    ).toEqual({
      name: 'API_KEY',
      value: 'sk-1',
      kind: 'secret',
    });
  });
});

describe('validateSecretName', () => {
  test('distinguishes invalid env format from system-reserved env names', () => {
    expect(validateSecretName('APP_ENV')).toBeNull();
    expect(validateSecretName('bad-name')).toBe('invalid');
    expect(validateSecretName('PATH')).toBe('reserved');
    expect(validateSecretName('CAIRN_TOKEN')).toBe('reserved');
    expect(validateSecretName('OTEL_EXPORTER_OTLP_ENDPOINT')).toBe('reserved');
    expect(validateSecretName('PATH', { check: false })).toBeNull();
  });
});
