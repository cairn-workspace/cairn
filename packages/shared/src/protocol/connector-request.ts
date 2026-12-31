import { z } from 'zod';
import { directoryKey, REMOTE_MCP_DIRECTORY } from '../tools/connector-directory.js';
import { MCP_CATALOG } from '../tools/mcp-connector.js';
import type { RemoteToolDef } from './chief-tools.js';
import { TOOL_NAMES } from './tool-names.js';

export const REQUEST_CONNECTOR_TOOL = TOOL_NAMES.requestConnector;
export const CONNECTOR_REQUEST_DESCRIPTION_MAX_CHARS = 300;

export const REQUEST_CONNECTOR_TOOL_DEF = {
  name: REQUEST_CONNECTOR_TOOL,
  description:
    'Post a card in the chat naming an app or connector that is not connected yet and offering to connect it. Use it when the task needs an app (for example Linear, Notion, Slack, GitHub, Figma, Sentry, or another MCP connector) that is not connected, instead of failing, working around it, or sending the owner to settings. Returns at once; you are woken when the owner connects the app or declines, then continue the work that needed it.',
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
        description: `What you will do once the app is connected, in the owner's language, at most ${CONNECTOR_REQUEST_DESCRIPTION_MAX_CHARS} characters.`,
      },
    },
    required: ['connector', 'description'],
  },
} satisfies RemoteToolDef;

export const connectorRequestParamsSchema = z.strictObject({
  connector: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(CONNECTOR_REQUEST_DESCRIPTION_MAX_CHARS),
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
  slug: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  logoUrl: z.string().nullable().optional(),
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
  card: Pick<ConnectorCardContent, 'name'>,
  label: string,
): string {
  return `The owner connected ${label || card.name}. Continue the work that needed it: tasks you dispatch now have access to this connector.`;
}

export function connectorRequestDeclined(card: Pick<ConnectorCardContent, 'name'>): string {
  return `The owner chose not to connect ${card.name} now. Go on with what is possible without it or say what stays blocked, and do not ask again unless they bring it up.`;
}
