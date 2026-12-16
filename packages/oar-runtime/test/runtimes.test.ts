import { describe, expect, it } from 'vitest';
import { type AvailableInstallation, resolveDefaultCybionRuntime } from '../src/runtimes.js';

const INSTALLATION: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/cybion',
  version: 'test',
};

describe('resolveDefaultCybionRuntime', () => {
  it('returns an unconfigured stub when env vars are missing or partial', async () => {
    const empty = resolveDefaultCybionRuntime({});
    expect(empty.id).toBe('cybion');
    expect('withPlacement' in empty).toBe(false);
    expect(empty.installation).toBeDefined();
    await expect(empty.installation?.()).resolves.toEqual({
      kind: 'unsupported',
      code: 'unsupported_host',
      reason:
        'Cybion requires CAIRN_CYBION_BASE_URL and CAIRN_CYBION_API_KEY (or CYBION_BASE_URL / CYBION_API_KEY)',
    });
    await expect(empty.session(INSTALLATION, { cwd: process.cwd() })).rejects.toThrow(
      'Cybion requires CAIRN_CYBION_BASE_URL and CAIRN_CYBION_API_KEY',
    );

    const onlyUrl = resolveDefaultCybionRuntime({
      CAIRN_CYBION_BASE_URL: 'https://cybion.example.test',
    });
    expect('withPlacement' in onlyUrl).toBe(false);

    const onlyKey = resolveDefaultCybionRuntime({
      CAIRN_CYBION_API_KEY: 'secret-key',
    });
    expect('withPlacement' in onlyKey).toBe(false);
  });

  it('constructs a real cybion runtime from CAIRN_CYBION_* env vars', () => {
    const configured = resolveDefaultCybionRuntime({
      CAIRN_CYBION_BASE_URL: ' https://cybion.example.test ',
      CAIRN_CYBION_API_KEY: ' key-123 ',
    });
    expect(configured.id).toBe('cybion');
    expect('withPlacement' in configured).toBe(true);
  });

  it('falls back to CYBION_* env vars when CAIRN_CYBION_* vars are absent or blank', () => {
    const fallback = resolveDefaultCybionRuntime({
      CAIRN_CYBION_BASE_URL: '   ',
      CAIRN_CYBION_API_KEY: '',
      CYBION_BASE_URL: 'https://fallback.example.test',
      CYBION_API_KEY: 'fallback-key',
    });
    expect(fallback.id).toBe('cybion');
    expect('withPlacement' in fallback).toBe(true);
  });
});
