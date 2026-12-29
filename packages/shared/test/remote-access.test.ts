import { describe, expect, test } from 'vitest';
import { pairingLink, parsePairFragment } from '../src/tools/remote-access.js';

describe('pairingLink and parsePairFragment signal extension', () => {
  test('encodes and decodes signal and sig fragments while preserving backwards compatibility', () => {
    const legacy = pairingLink({
      origin: 'https://host.example',
      code: 'CODE-1',
      environmentId: 'env-1',
    });
    expect(legacy).toBe('https://host.example/app#pair=CODE-1&env=env-1');
    expect(parsePairFragment('#pair=CODE-1&env=env-1')).toEqual({
      code: 'CODE-1',
      environmentId: 'env-1',
    });

    const withSignal = pairingLink({
      origin: 'http://127.0.0.1:8787',
      code: 'CODE-2',
      environmentId: 'env-2',
      signal: 'wss://signal.example.com',
      sig: 'room-token-secret',
    });
    const parsedUrl = new URL(withSignal);
    expect(parsePairFragment(parsedUrl.hash)).toEqual({
      code: 'CODE-2',
      environmentId: 'env-2',
      signal: 'wss://signal.example.com',
      signalToken: 'room-token-secret',
    });

    const withoutSig = pairingLink({
      origin: 'https://host.example',
      code: 'CODE-3',
      environmentId: 'env-3',
      signal: 'wss://signal.example.com',
      sig: null,
    });
    expect(parsePairFragment(new URL(withoutSig).hash)).toEqual({
      code: 'CODE-3',
      environmentId: 'env-3',
      signal: 'wss://signal.example.com',
    });

    const emptySignal = pairingLink({
      origin: 'https://host.example',
      code: 'CODE-4',
      environmentId: 'env-4',
      signal: '',
      sig: 'ignored-without-signal',
    });
    expect(emptySignal).toBe('https://host.example/app#pair=CODE-4&env=env-4');
  });
});
