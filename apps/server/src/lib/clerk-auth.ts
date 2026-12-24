import { type JWTVerifyGetKey, jwtVerify } from 'jose';
import { createAuthJwks, isJwksUnavailableError, normalizedEmail } from './jwks-verifier.js';

export interface ClerkAuthConfig {
  publishableKey: string;
  issuer: string;
  jwksUrl: string;
  ownerSubs: readonly string[];
  ownerEmails: readonly string[];
  authorizedParties?: readonly string[];
}

export type ClerkVerdict =
  | { kind: 'owner'; sub: string; email: string | null }
  | { kind: 'not-allowed' }
  | { kind: 'invalid' }
  | { kind: 'unavailable' };

export type ClerkVerifier = (token: string | undefined) => Promise<ClerkVerdict>;

export function createClerkVerifier(
  config: ClerkAuthConfig,
  keys: JWTVerifyGetKey = createAuthJwks(config.jwksUrl),
): ClerkVerifier {
  const subs = new Set(config.ownerSubs.map((sub) => sub.trim()).filter((sub) => sub !== ''));
  const emails = new Set(config.ownerEmails.map(normalizedEmail).filter((email) => email !== ''));
  const authorizedParties = new Set(
    (config.authorizedParties ?? [])
      .map((origin) => origin.trim().replace(/(?<!\/)\/+$/, ''))
      .filter(Boolean),
  );
  const issuer = config.issuer.replace(/(?<!\/)\/+$/, '');

  return async (token) => {
    if (token === undefined || token === '') return { kind: 'invalid' };
    try {
      const { payload } = await jwtVerify(token, keys, {
        issuer,
        algorithms: ['RS256'],
        requiredClaims: ['exp', 'sub'],
      });
      if (payload.aud !== undefined) return { kind: 'invalid' };
      const azp =
        typeof payload.azp === 'string' ? payload.azp.trim().replace(/(?<!\/)\/+$/, '') : null;
      if (authorizedParties.size > 0 && azp !== null && !authorizedParties.has(azp)) {
        return { kind: 'invalid' };
      }
      const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
      if (sub === '') return { kind: 'invalid' };
      const rawEmail = typeof payload.email === 'string' ? normalizedEmail(payload.email) : null;
      const emailVerified = payload.email_verified === true;
      const verifiedEmail = rawEmail !== null && emailVerified ? rawEmail : null;
      const subAllowed = subs.has(sub);
      const emailAllowed = verifiedEmail !== null && emails.has(verifiedEmail);
      if (!subAllowed && !emailAllowed) return { kind: 'not-allowed' };
      return { kind: 'owner', sub, email: verifiedEmail };
    } catch (error) {
      if (isJwksUnavailableError(error)) {
        return { kind: 'unavailable' };
      }
      return { kind: 'invalid' };
    }
  };
}
