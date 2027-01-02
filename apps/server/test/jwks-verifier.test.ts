import { errors, generateKeyPair, SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { createJwksJwtVerifier, normalizedEmail } from '../src/lib/jwks-verifier.js';

describe('lib/jwks-verifier', () => {
  it('normalizes email addresses by trimming and lowercasing', () => {
    expect(normalizedEmail('  Alice.Dev@Example.COM \n')).toBe('alice.dev@example.com');
  });

  it('verifies valid JWTs and classifies invalid vs unavailable errors', async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const token = await new SignJWT({ sub: 'u1', email: 'a@b.test' })
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer('https://issuer.test')
      .setAudience('cairn-app')
      .setExpirationTime('5m')
      .sign(privateKey);

    const verifier = createJwksJwtVerifier({
      keys: async () => publicKey,
      verifyOptions: { issuer: 'https://issuer.test', audience: 'cairn-app' },
      onVerified: (payload) => ({ kind: 'ok' as const, sub: payload.sub }),
    });

    expect(await verifier(undefined)).toEqual({ kind: 'invalid' });
    expect(await verifier('')).toEqual({ kind: 'invalid' });
    expect(await verifier(token)).toEqual({ kind: 'ok', sub: 'u1' });
    expect(await verifier(`${token}tampered`)).toEqual({ kind: 'invalid' });

    const timeoutVerifier = createJwksJwtVerifier({
      keys: async () => {
        throw new errors.JWKSTimeout();
      },
      verifyOptions: {},
      onVerified: () => ({ kind: 'ok' as const }),
    });
    expect(await timeoutVerifier(token)).toEqual({ kind: 'unavailable' });

    const networkVerifier = createJwksJwtVerifier({
      keys: async () => {
        throw new TypeError('fetch failed');
      },
      verifyOptions: {},
      onVerified: () => ({ kind: 'ok' as const }),
    });
    expect(await networkVerifier(token)).toEqual({ kind: 'unavailable' });

    const jwksGenericVerifier = createJwksJwtVerifier({
      keys: async () => {
        throw new errors.JOSEError('Expected 200 OK from the JSON Web Key Set HTTP response');
      },
      verifyOptions: {},
      onVerified: () => ({ kind: 'ok' as const }),
    });
    expect(await jwksGenericVerifier(token)).toEqual({ kind: 'unavailable' });
  });
});
