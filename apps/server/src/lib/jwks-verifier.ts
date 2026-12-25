import {
  AUTH_JWKS_KEY_CACHE_MS,
  AUTH_JWKS_KEY_FETCH_TIMEOUT_MS,
  AUTH_JWKS_KEY_REFETCH_COOLDOWN_MS,
} from '@cairn/shared';
import { createRemoteJWKSet, errors, type JWTVerifyGetKey } from 'jose';

export function normalizedEmail(value: string): string {
  return value.trim().toLowerCase();
}

export function createAuthJwks(jwksUrl: string): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(jwksUrl), {
    timeoutDuration: AUTH_JWKS_KEY_FETCH_TIMEOUT_MS,
    cacheMaxAge: AUTH_JWKS_KEY_CACHE_MS,
    cooldownDuration: AUTH_JWKS_KEY_REFETCH_COOLDOWN_MS,
  });
}

export function isJwksUnavailableError(error: unknown): boolean {
  return (
    error instanceof errors.JWKSTimeout ||
    !(error instanceof errors.JOSEError) ||
    (error.code === 'ERR_JOSE_GENERIC' && error.message.includes('JSON Web Key Set'))
  );
}
