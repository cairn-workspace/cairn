import { z } from 'zod';
import { httpsUrlSchema } from './external-url.js';
import { isLoopbackHost } from './loopback.js';

export const MCP_OAUTH_RELAY_CALLBACK_PATH = '/api/oauth/callback';

export const mcpOAuthRelayCallbackInfoSchema = z.object({
  port: z.number().int().positive(),
  path: z.string().min(1),
  state: z.string().min(1),
});
export type McpOAuthRelayCallbackInfo = z.infer<typeof mcpOAuthRelayCallbackInfoSchema>;

export const mcpOAuthRelayResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('connected'),
    connectorId: z.string().min(1),
  }),
  z.object({
    status: z.literal('error'),
    reason: z.string().min(1),
  }),
]);
export type McpOAuthRelayResult = z.infer<typeof mcpOAuthRelayResultSchema>;

export const mcpOAuthRelayStartResponseSchema = z.object({
  flowId: z.string().regex(/^[0-9a-f]{32}$/),
  expiresAt: z.number().int().positive(),
  authorizationUrl: httpsUrlSchema,
  callback: mcpOAuthRelayCallbackInfoSchema,
});
export type McpOAuthRelayStartResponse = z.infer<typeof mcpOAuthRelayStartResponseSchema>;

export const mcpOAuthRelayStatusResponseSchema = z.object({
  flowId: z.string().regex(/^[0-9a-f]{32}$/),
  expiresAt: z.number().int().positive(),
  authorizationUrl: httpsUrlSchema,
  callback: mcpOAuthRelayCallbackInfoSchema,
  completed: z.boolean(),
  result: mcpOAuthRelayResultSchema.nullable(),
});
export type McpOAuthRelayStatusResponse = z.infer<typeof mcpOAuthRelayStatusResponseSchema>;

export const mcpOAuthRelayCompleteBodySchema = z
  .object({
    flowId: z.string().regex(/^[0-9a-f]{32}$/),
    query: z.string().min(1).max(8192),
  })
  .strict();
export type McpOAuthRelayCompleteBody = z.infer<typeof mcpOAuthRelayCompleteBodySchema>;

export const mcpOAuthRelayCancelBodySchema = z
  .object({
    flowId: z.string().regex(/^[0-9a-f]{32}$/),
  })
  .strict();
export type McpOAuthRelayCancelBody = z.infer<typeof mcpOAuthRelayCancelBodySchema>;

export function isLoopbackHostHeaderStrict(host: string | undefined): boolean {
  if (host === undefined) return false;
  const trimmed = host.trim();
  if (trimmed === '' || trimmed.includes('/') || trimmed.includes('@')) return false;
  const parsed = URL.parse(`http://${trimmed}`);
  if (parsed === null || parsed.username !== '' || parsed.password !== '') return false;
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return false;
  return isLoopbackHost(parsed.hostname);
}

export function validateLoopbackCallbackRequest(input: {
  host: string | undefined;
  method: string;
  pathname: string;
  expectedPath: string;
}): boolean {
  const method = input.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (!isLoopbackHostHeaderStrict(input.host)) return false;
  return input.pathname === input.expectedPath;
}

export function isDirectOAuthOrigin(origin: string): boolean {
  const parsed = URL.parse(origin);
  if (parsed === null) return false;
  if (parsed.protocol === 'https:') return true;
  return parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname);
}

export type ExtractRelayedCallbackResult =
  | { ok: true; query: string }
  | {
      ok: false;
      reason:
        | 'invalid_url'
        | 'non_loopback_host'
        | 'port_mismatch'
        | 'path_mismatch'
        | 'missing_state'
        | 'state_mismatch';
    };

export function extractRelayedCallbackQuery(
  rawUrl: string,
  expected: { port?: number; path?: string; state: string },
): ExtractRelayedCallbackResult {
  const trimmed = rawUrl.trim();
  if (trimmed === '') return { ok: false, reason: 'invalid_url' };
  const parsed = URL.parse(trimmed);
  if (parsed === null) return { ok: false, reason: 'invalid_url' };
  if (parsed.protocol !== 'http:' || !isLoopbackHost(parsed.hostname)) {
    return { ok: false, reason: 'non_loopback_host' };
  }
  if (expected.port !== undefined) {
    const actualPort = Number(parsed.port === '' ? '80' : parsed.port);
    if (actualPort !== expected.port) return { ok: false, reason: 'port_mismatch' };
  }
  if (expected.path !== undefined && parsed.pathname !== expected.path) {
    return { ok: false, reason: 'path_mismatch' };
  }
  const state = parsed.searchParams.get('state');
  if (state === null || state === '') return { ok: false, reason: 'missing_state' };
  if (state !== expected.state) return { ok: false, reason: 'state_mismatch' };
  return { ok: true, query: parsed.searchParams.toString() };
}
