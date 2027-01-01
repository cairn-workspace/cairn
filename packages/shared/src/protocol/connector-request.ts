import { z } from 'zod';
import { directoryKey, REMOTE_MCP_DIRECTORY } from '../tools/connector-directory.js';
import { MCP_CATALOG } from '../tools/mcp-connector.js';
import type { RemoteToolDef } from './chief-tools.js';
import { TOOL_NAMES } from './tool-names.js';

export const REQUEST_CONNECTOR_TOOL = TOOL_NAMES.requestConnector;
export const CONNECTOR_REQUEST_DESCRIPTION_MAX_CHARS = 300;
export const CONNECTOR_REQUEST_REASONS = ['connect', 'permissions', 'reauth'] as const;
export type ConnectorRequestReason = (typeof CONNECTOR_REQUEST_REASONS)[number];

export function safeConnectorActionUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username !== '' || parsed.password !== '') return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== 'github.com' && !host.endsWith('.github.com')) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export const REQUEST_CONNECTOR_TOOL_DEF = {
  name: REQUEST_CONNECTOR_TOOL,
  description:
    'Post an interactive ConnectorCard in chat when an active task or Coordinator hits a blocking missing connector (reason: "connect"), missing GitHub App permissions (reason: "permissions" with actionUrl and missingPermissions), or expired OAuth/integration token (reason: "reauth"). Use this instead of failing, working around it, or sending plain-text instructions to open Settings. Returns at once; you are woken when the owner completes or declines the card, then continue the work that needed it.',
  parameters: {
    type: 'object',
    properties: {
      connector: {
        type: 'string',
        description:
          'App id, slug, or display name from the connector directory (for example "linear", "notion", "github", "slack", "figma", or "sentry").',
      },
      description: {
        type: 'string',
        description: `What you will do once the app is connected, authorized, or granted permissions, in the owner's language, at most ${CONNECTOR_REQUEST_DESCRIPTION_MAX_CHARS} characters.`,
      },
      reason: {
        type: 'string',
        enum: [...CONNECTOR_REQUEST_REASONS],
        description:
          'Optional prompt reason: "connect" (default, app not connected), "permissions" (missing GitHub App permissions), or "reauth" (expired OAuth/account token).',
      },
      missingPermissions: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional list of missing permission scopes when reason is "permissions" (for example ["actions:read", "checks:read"]).',
      },
      actionUrl: {
        type: 'string',
        description:
          'Optional validated https://github.com URL (such as updatePermissionsUrl) for one-click permission approval when reason is "permissions".',
      },
    },
    required: ['connector', 'description'],
  },
} satisfies RemoteToolDef;

export const connectorRequestParamsSchema = z.strictObject({
  connector: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(CONNECTOR_REQUEST_DESCRIPTION_MAX_CHARS),
  reason: z.enum(CONNECTOR_REQUEST_REASONS).optional(),
  missingPermissions: z.array(z.string().trim().min(1).max(80)).max(24).optional(),
  actionUrl: z.string().trim().min(1).max(500).optional(),
});
export type ConnectorRequestParams = z.infer<typeof connectorRequestParamsSchema>;

export interface ResolvedDirectoryConnector {
  slug: string;
  name: string;
  logoUrl: string | null;
}

function normalizeConnectorSlug(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((part) => part.length > 0)
    .join('-')
    .slice(0, 32);
  return slug || 'app';
}

export function resolveDirectoryConnector(query: string): ResolvedDirectoryConnector {
  const trimmed = query.trim();
  const key = directoryKey(trimmed);
  const slug = normalizeConnectorSlug(trimmed);
  const catalogMatch = MCP_CATALOG.find(
    (entry) =>
      entry.id.toLowerCase() === slug ||
      directoryKey(entry.id) === key ||
      directoryKey(entry.name) === key,
  );
  const remoteMatch = REMOTE_MCP_DIRECTORY.find(
    (entry) =>
      entry.id.toLowerCase() === slug ||
      directoryKey(entry.id) === key ||
      directoryKey(entry.name) === key ||
      (entry.domain !== undefined && directoryKey(entry.domain.split('.')[0] ?? '') === key),
  );
  if (catalogMatch !== undefined) {
    return {
      slug: catalogMatch.id,
      name: catalogMatch.name,
      logoUrl: remoteMatch?.logoUrl ?? null,
    };
  }
  if (remoteMatch !== undefined) {
    return {
      slug: remoteMatch.id,
      name: remoteMatch.name,
      logoUrl: remoteMatch.logoUrl ?? null,
    };
  }
  return {
    slug,
    name: trimmed,
    logoUrl: null,
  };
}

export const connectorCardContentSchema = z.object({
  kind: z.literal(REQUEST_CONNECTOR_TOOL),
  requestId: z.string().min(1),
  status: z.enum(['waiting', 'connected', 'declined']),
  reason: z.enum(CONNECTOR_REQUEST_REASONS).optional(),
  slug: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  logoUrl: z.string().nullable().optional(),
  missingPermissions: z.array(z.string().min(1)).optional(),
  actionUrl: z.string().min(1).optional(),
  connected: z
    .object({
      connectorId: z.string().min(1),
      label: z.string().min(1),
    })
    .optional(),
  askedFor: z.array(z.string().min(1)),
  settledAt: z.number().int().optional(),
});
export type ConnectorCardContent = z.infer<typeof connectorCardContentSchema>;

export function connectorCardOf(content: unknown): ConnectorCardContent | null {
  let value = content;
  if (typeof content === 'string') {
    if (!content.startsWith('{')) return null;
    try {
      value = JSON.parse(content);
    } catch {
      return null;
    }
  }
  if (
    !value ||
    typeof value !== 'object' ||
    (value as Record<string, unknown>).kind !== REQUEST_CONNECTOR_TOOL
  ) {
    return null;
  }
  const card = connectorCardContentSchema.safeParse(value);
  return card.success ? card.data : null;
}

export const connectorRequestAnswerSchema = z.discriminatedUnion('decision', [
  z.strictObject({
    decision: z.literal('connect'),
    requestId: z.string().min(1),
    connectorId: z.string().min(1).optional(),
  }),
  z.strictObject({
    decision: z.literal('cancel'),
    requestId: z.string().min(1),
  }),
]);
export type ConnectorRequestAnswer = z.infer<typeof connectorRequestAnswerSchema>;

export const CONNECTOR_REQUEST_POSTED =
  'The card is in the conversation. Do not wait for it: go on with work that does not need this app, or end your turn. You are woken with the outcome when the owner connects the app or declines, however much later that is.';

export function connectorRequestConnected(
  card: Pick<ConnectorCardContent, 'name' | 'reason'>,
  label: string,
): string {
  const target = label || card.name;
  if (card.reason === 'permissions') {
    return `The owner accepted the updated ${target} permissions. Continue the work that needed it.`;
  }
  if (card.reason === 'reauth') {
    return `The owner re-authenticated ${target}. Continue the work that needed it: tasks you dispatch now have fresh access to this connector.`;
  }
  return `The owner connected ${target}. Continue the work that needed it: tasks you dispatch now have access to this connector.`;
}

export function connectorRequestDeclined(
  card: Pick<ConnectorCardContent, 'name' | 'reason'>,
): string {
  if (card.reason === 'permissions') {
    return `The owner chose not to update ${card.name} permissions now. Go on with what is possible without it or say what stays blocked, and do not ask again unless they bring it up.`;
  }
  if (card.reason === 'reauth') {
    return `The owner chose not to re-authenticate ${card.name} now. Go on with what is possible without it or say what stays blocked, and do not ask again unless they bring it up.`;
  }
  return `The owner chose not to connect ${card.name} now. Go on with what is possible without it or say what stays blocked, and do not ask again unless they bring it up.`;
}
