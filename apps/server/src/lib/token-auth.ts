import { timingSafeEqual } from 'node:crypto';
import {
  BROWSER_AUTH_HEADER,
  BROWSER_SESSION_PATH,
  isBrowserAuthExempt,
  OWNER_PASSWORD_PATH,
} from '@cairn/shared';
import type { Context, Hono, MiddlewareHandler } from 'hono';
import { AUTH_COOKIE, type ResolvedBrowserSession } from '../services/machines/browser-session.js';
import {
  type AmbientOwnerOptions,
  ambientFetchSiteAllowed,
  ambientOwnerOf,
} from './ambient-owner.js';
import { sha256Hex } from './crypto.js';
import { type OwnerChannel, ownerChannelAdmits } from './owner-channel.js';
import { requestOrigin } from './request-origin.js';

export { isOpenRemotePath } from '@cairn/shared';

const STREAM_PATH_PATTERNS = [
  /^\/api\/teams\/[^/]+\/stream$/,
  /^\/api\/conversations\/[^/]+\/stream$/,
  /^\/api\/oar\/sessions\/[^/]+\/events$/,
];

const SIGNAL_TICKET_PATHS: readonly string[] = [
  '/api/remote/signal/events',
  '/api/remote/signal/messages',
  '/api/remote/signal/peer',
];
const SIGNAL_SEND_PATH = '/api/remote/signal/send';

const SIGN_IN_CONFIG_PATH = '/api/auth/clerk/config';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function makeVerifier(token: string): (provided: string) => boolean {
  const expected = Buffer.from(sha256Hex(token));
  return (provided) => {
    const actual = Buffer.from(sha256Hex(provided));
    return actual.byteLength === expected.byteLength && timingSafeEqual(actual, expected);
  };
}

export function matchesAuthToken(expected: string, provided: string): boolean {
  return makeVerifier(expected)(provided);
}

export interface TokenAuthOptions extends AmbientOwnerOptions {
  resolveDeviceId?: (provided: string) => string | null;
  resolveSession?: (cookie: string) => ResolvedBrowserSession | null;
  redeemTicket?: (ticket: string) => ResolvedBrowserSession | null;
  resolveSignalTicket?: (ticket: string) => ResolvedBrowserSession | null;
  ownerChannel?: OwnerChannel;
  accessExchange?: () => boolean;
  webOrigin?: string;
  trustedProxies?: ReadonlySet<string>;
}

export type CallerAuth = { via: 'session' | 'access' | 'device' | 'tailnet' | 'loopback' };

declare module 'hono' {
  interface ContextVariableMap {
    pairedDeviceId: string;
    callerAuth: CallerAuth;
  }
}

function browserOriginProofMiddleware(
  trustedWebOrigin?: string,
  trustedProxies?: ReadonlySet<string>,
): MiddlewareHandler {
  return async (c, next) => {
    c.header('cache-control', 'no-store');
    const site = c.req.header('sec-fetch-site');
    if (
      c.req.header(BROWSER_AUTH_HEADER) !== '1' ||
      (site !== undefined && site !== 'same-origin')
    ) {
      return c.body(null, 403);
    }
    const origin = c.req.header('origin');
    if (origin !== undefined && origin !== requestOrigin(c, trustedWebOrigin, trustedProxies)) {
      return c.body(null, 403);
    }
    return next();
  };
}

export function sameOriginPageWrite(
  c: Context,
  trustedWebOrigin?: string,
  trustedProxies?: ReadonlySet<string>,
): boolean {
  const site = c.req.header('sec-fetch-site');
  if (site === 'same-origin' || site === 'none') return true;
  if (site !== undefined) return false;
  const origin = c.req.header('origin');
  if (origin === undefined) return false;
  try {
    const actual = new URL(origin).origin;
    return actual === requestOrigin(c, trustedWebOrigin, trustedProxies);
  } catch {
    return false;
  }
}

function cookieValue(c: Context, name: string): string | undefined {
  const header = c.req.header('cookie');
  if (header === undefined) return undefined;
  for (const part of header.split(';')) {
    const [rawName, ...rest] = part.trim().split('=');
    if (rawName !== name) continue;
    try {
      return decodeURIComponent(rest.join('='));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function applySession(c: Context, session: ResolvedBrowserSession): Response | null {
  if (session.kind === 'owner' || session.kind === 'external') {
    c.set('callerAuth', { via: session.kind === 'external' ? 'access' : 'session' });
    return null;
  }
  if (session.deviceId === null) return c.json({ error: 'Unauthorized' }, 401);
  c.set('pairedDeviceId', session.deviceId);
  c.set('callerAuth', { via: 'device' });
  return null;
}

export function pairedDeviceIdOf(c: Context): string | null {
  return c.get('pairedDeviceId') ?? null;
}

export function isAuthenticatedCaller(c: Context): boolean {
  return c.get('callerAuth') !== undefined || pairedDeviceIdOf(c) !== null;
}

export function registerTokenAuth(
  app: Hono,
  token: string | null,
  options: TokenAuthOptions = {},
): void {
  const requireBrowserOriginProof = browserOriginProofMiddleware(
    options.webOrigin,
    options.trustedProxies,
  );
  app.use(BROWSER_SESSION_PATH, requireBrowserOriginProof);
  app.on('POST', '/api/remote/pair', requireBrowserOriginProof);
  app.on('POST', OWNER_PASSWORD_PATH, requireBrowserOriginProof);
  if (token === null) return;
  const verifyOwner = makeVerifier(token);
  app.use('*', async (c, next) => {
    const verify = (provided: string): boolean => {
      if (verifyOwner(provided)) {
        c.set('callerAuth', { via: 'session' });
        return true;
      }
      const deviceId = options.resolveDeviceId?.(provided) ?? null;
      if (deviceId === null) return false;
      c.set('pairedDeviceId', deviceId);
      c.set('callerAuth', { via: 'device' });
      return true;
    };
    const url = new URL(c.req.url);
    const pathname = url.pathname;
    if (isBrowserAuthExempt(pathname)) {
      if (pathname === SIGN_IN_CONFIG_PATH && ambientFetchSiteAllowed(c)) {
        const ambient = await ambientOwnerOf(c, options);
        if (ambient !== null) c.set('callerAuth', { via: ambient });
      }
      return next();
    }
    const admit = () => {
      if (!READ_METHODS.has(c.req.method.toUpperCase())) {
        return (
          ownerChannelAdmits(c, options.ownerChannel, options.accessExchange?.() === true) ?? next()
        );
      }
      return next();
    };
    const authorization = c.req.header('authorization');
    if (authorization !== undefined) {
      const match = /^Bearer\s+(.+)$/i.exec(authorization);
      if (match !== null && verify(match[1] ?? '')) return admit();
      if (match !== null && /^\/api\/machines\/[^/]+\/workspaces\/reclaimable$/.test(pathname)) {
        return next();
      }
    }
    if (STREAM_PATH_PATTERNS.some((pattern) => pattern.test(pathname))) {
      const ticket = url.searchParams.get('ticket');
      const session = ticket === null ? null : (options.redeemTicket?.(ticket) ?? null);
      if (session !== null) {
        const denied = applySession(c, session);
        if (denied !== null) return denied;
        return admit();
      }
    }
    if (SIGNAL_TICKET_PATHS.includes(pathname)) {
      const ticket =
        url.searchParams.get('ticket') ?? c.req.header('x-cairn-signal-ticket') ?? null;
      const session = ticket === null ? null : (options.resolveSignalTicket?.(ticket) ?? null);
      if (session !== null) {
        const denied = applySession(c, session);
        if (denied !== null) return denied;
        return admit();
      }
    }
    if (pathname === SIGNAL_SEND_PATH && c.req.method.toUpperCase() === 'POST') {
      const headerTicket = c.req.header('x-cairn-signal-ticket') ?? null;
      if (headerTicket !== null) {
        const session = options.resolveSignalTicket?.(headerTicket) ?? null;
        if (session !== null) {
          const denied = applySession(c, session);
          if (denied !== null) return denied;
          return admit();
        }
      }
      return next();
    }
    const ambient = ambientFetchSiteAllowed(c) ? await ambientOwnerOf(c, options) : null;
    if (ambient !== null) {
      if (
        !READ_METHODS.has(c.req.method.toUpperCase()) &&
        !sameOriginPageWrite(c, options.webOrigin, options.trustedProxies)
      ) {
        return c.json({ error: 'same-origin proof required' }, 403);
      }
      c.set('callerAuth', { via: ambient });
      return admit();
    }
    const cookie = cookieValue(c, AUTH_COOKIE);
    if (cookie !== undefined) {
      const session = options.resolveSession?.(cookie) ?? null;
      if (session !== null) {
        const denied = applySession(c, session);
        if (denied !== null) return denied;
        if (
          !READ_METHODS.has(c.req.method.toUpperCase()) &&
          !sameOriginPageWrite(c, options.webOrigin, options.trustedProxies)
        ) {
          return c.json({ error: 'same-origin proof required' }, 403);
        }
        return admit();
      }
    }
    if (c.req.path === '/api/auth/session') return c.body(null, 401);
    return c.json({ error: 'Unauthorized' }, 401);
  });
}
