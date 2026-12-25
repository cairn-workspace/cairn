import type { JWTVerifyGetKey } from 'jose';
import { createAuthJwks, createJwksJwtVerifier, normalizedEmail } from './jwks-verifier.js';

export interface CloudflareAccessConfig {
  teamDomain: string;
  aud: string;
  ownerEmails: readonly string[];
}

export type AccessVerdict =
  | { kind: 'owner'; email: string; expiresAt: number }
  | { kind: 'not-allowed' }
  | { kind: 'invalid' }
  | { kind: 'unavailable' };

export type AccessVerifier = (assertion: string | undefined) => Promise<AccessVerdict>;

export function createAccessVerifier(
  config: CloudflareAccessConfig,
  keys: JWTVerifyGetKey = createAuthJwks(`https://${config.teamDomain}/cdn-cgi/access/certs`),
): AccessVerifier {
  const owners = new Set(config.ownerEmails.map(normalizedEmail));
  return createJwksJwtVerifier<AccessVerdict>({
    keys,
    verifyOptions: {
      issuer: `https://${config.teamDomain}`,
      audience: config.aud,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'email'],
    },
    onVerified: (payload) => {
      const email = typeof payload.email === 'string' ? normalizedEmail(payload.email) : '';
      if (!owners.has(email)) return { kind: 'not-allowed' };
      return { kind: 'owner', email, expiresAt: (payload.exp ?? 0) * 1000 };
    },
  });
}
