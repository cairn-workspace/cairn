import { z } from 'zod';
import { UI_SHARED } from '../i18n/ui/shared.js';
import { isLoopbackHost } from '../loopback.js';
import { epochMs, recordId } from './common.js';
import { REMOTE_MCP_DIRECTORY } from './connector-directory.js';
import { isSecretHeaderName } from './secret.js';

export type McpConnectorAuth = 'none' | 'token' | 'oauth' | 'github-app' | 'composio';

export interface McpCatalogOption {
  id: string;
  label: string;
  kind: 'header' | 'query';
  name: string;
  input: 'flag' | 'text';
}

interface McpCatalogEntryBase {
  id: string;
  name: string;
  description: string;
  docsUrl: string;
  auth: readonly McpConnectorAuth[];
  tokenLabel?: string;
  tokenHelpUrl?: string;
  tokenHelp?: string;
  oauthScope?: string;
  oauthOptions?: Readonly<Record<string, string>>;
  options: readonly McpCatalogOption[];
}

export type McpCatalogEntry = McpCatalogEntryBase & { url: string };

export const MCP_CATALOG: readonly McpCatalogEntry[] = [
  {
    id: 'github',
    name: 'GitHub',
    description: UI_SHARED['mcp.github.description'].zh,
    url: 'https://api.githubcopilot.com/mcp/',
    docsUrl: 'https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md',
    auth: ['token', 'github-app'],
    tokenLabel: UI_SHARED['mcp.github.token_label'].zh,
    tokenHelpUrl: 'https://github.com/settings/personal-access-tokens/new',
    tokenHelp: UI_SHARED['mcp.github.token_help'].zh,
    options: [
      {
        id: 'readonly',
        label: UI_SHARED['mcp.github.option.readonly'].zh,
        kind: 'header',
        name: 'X-MCP-Readonly',
        input: 'flag',
      },
      {
        id: 'toolsets',
        label: UI_SHARED['mcp.github.option.toolsets'].zh,
        kind: 'header',
        name: 'X-MCP-Toolsets',
        input: 'text',
      },
    ],
  },
  {
    id: 'cloudflare',
    name: 'Cloudflare',
    description: UI_SHARED['mcp.cloudflare.description'].zh,
    url: 'https://mcp.cloudflare.com/mcp',
    docsUrl: 'https://github.com/cloudflare/mcp',
    auth: ['oauth', 'token'],
    tokenLabel: UI_SHARED['mcp.cloudflare.token_label'].zh,
    tokenHelpUrl: 'https://dash.cloudflare.com/profile/api-tokens',
    options: [],
  },
  {
    id: 'linear',
    name: 'Linear',
    description: UI_SHARED['mcp.linear.description'].zh,
    url: 'https://mcp.linear.app/mcp',
    docsUrl: 'https://linear.app/docs/mcp',
    auth: ['oauth', 'token'],
    tokenLabel: UI_SHARED['mcp.linear.token_label'].zh,
    tokenHelpUrl: 'https://linear.app/settings/account/security',
    options: [],
  },
  {
    id: 'notion',
    name: 'Notion',
    description: UI_SHARED['mcp.notion.description'].zh,
    url: 'https://mcp.notion.com/mcp',
    docsUrl: 'https://developers.notion.com/docs/get-started-with-mcp',
    auth: ['oauth'],
    options: [],
  },
  {
    id: 'sentry',
    name: 'Sentry',
    description: UI_SHARED['mcp.sentry.description'].zh,
    url: 'https://mcp.sentry.dev/mcp',
    docsUrl: 'https://docs.sentry.io/product/sentry-mcp/',
    auth: ['oauth'],
    options: [],
  },
  {
    id: 'supabase',
    name: 'Supabase',
    description: UI_SHARED['mcp.supabase.description'].zh,
    url: 'https://mcp.supabase.com/mcp',
    docsUrl: 'https://supabase.com/docs/guides/getting-started/mcp',
    auth: ['oauth', 'token'],
    tokenLabel: UI_SHARED['mcp.supabase.token_label'].zh,
    tokenHelpUrl: 'https://supabase.com/dashboard/account/tokens',
    oauthScope: 'organizations:read projects:read database:read analytics:read',
    oauthOptions: { readonly: 'true' },
    options: [
      {
        id: 'project',
        label: UI_SHARED['mcp.supabase.option.project'].zh,
        kind: 'query',
        name: 'project_ref',
        input: 'text',
      },
      {
        id: 'readonly',
        label: UI_SHARED['mcp.supabase.option.readonly'].zh,
        kind: 'query',
        name: 'read_only',
        input: 'flag',
      },
    ],
  },
  {
    id: 'context7',
    name: 'Context7',
    description: UI_SHARED['mcp.context7.description'].zh,
    url: 'https://mcp.context7.com/mcp',
    docsUrl: 'https://github.com/upstash/context7',
    auth: ['none', 'token'],
    tokenLabel: UI_SHARED['mcp.context7.token_label'].zh,
    tokenHelpUrl: 'https://context7.com/dashboard',
    options: [],
  },
  {
    id: 'huggingface',
    name: 'Hugging Face',
    description: UI_SHARED['mcp.huggingface.description'].zh,
    url: 'https://huggingface.co/mcp',
    docsUrl: 'https://github.com/huggingface/hf-mcp-server',
    auth: ['none', 'oauth', 'token'],
    tokenLabel: UI_SHARED['mcp.huggingface.token_label'].zh,
    tokenHelpUrl: 'https://huggingface.co/settings/tokens',
    oauthScope: 'openid profile read-mcp',
    options: [],
  },
];

export function mcpCatalogEntry(id: string): McpCatalogEntry | undefined {
  const native = MCP_CATALOG.find((entry) => entry.id === id);
  if (native) return native;
  const remote = REMOTE_MCP_DIRECTORY.find((app) => app.id === id);
  if (!remote) return undefined;
  return {
    id: remote.id,
    name: remote.name,
    description: remote.description,
    url: remote.url,
    docsUrl: remote.website,
    auth: remote.auth === 'none' ? ['none'] : ['oauth'],
    options: [],
  };
}

const OPTION_HEADER_NAMES = new Set(
  MCP_CATALOG.flatMap((entry) =>
    entry.options.filter((o) => o.kind === 'header').map((o) => o.name.toLowerCase()),
  ),
);

const MIN_REDACTED_LENGTH = 8;

export function mcpConnectorSecretValues(headers: Record<string, string> | undefined): string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (OPTION_HEADER_NAMES.has(name.toLowerCase())) continue;
    const credential = /^\S+\s+(\S+)$/.exec(value)?.[1];
    for (const secret of [value, credential]) {
      if (secret === undefined || secret.length < MIN_REDACTED_LENGTH) continue;
      values.add(JSON.stringify(secret).slice(1, -1));
      values.add(secret);
    }
  }
  return [...values];
}

export const MCP_RESERVED_SLUGS: readonly string[] = ['cairn', 'cairn-mail'];

export const mcpConnectorSlugSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'slug is lowercase letters, digits and dashes, at most 40')
  .refine((slug) => !MCP_RESERVED_SLUGS.includes(slug), 'slug is reserved');

const headerValue = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[^\p{Cc}]*$/u, 'no control characters');

const connectorHeadersSchema = z
  .record(z.string().refine(isSecretHeaderName, 'header name is not allowed'), headerValue)
  .refine((headers) => Object.keys(headers).length <= 20, 'at most 20 headers');

const PRIVATE_IPV4_OR_CGNAT =
  /^(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3})$/;
const PRIVATE_IPV6 = /^(fc|fd|fe[89ab])[0-9a-f]{0,2}:/i;

function isPrivateOrLocalMcpHost(hostname: string): boolean {
  const bare = (
    hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
  ).toLowerCase();
  if (
    isLoopbackHost(bare) ||
    bare.endsWith('.ts.net') ||
    bare.endsWith('.local') ||
    (bare.endsWith('.internal') && bare !== 'metadata.google.internal')
  ) {
    return true;
  }
  return PRIVATE_IPV4_OR_CGNAT.test(bare) || PRIVATE_IPV6.test(bare);
}

export type McpConnectorUrlIssue =
  | 'invalid_url'
  | 'unsupported_protocol'
  | 'http_public_host'
  | 'credentials_or_fragment';

export function validateMcpConnectorUrl(
  value: string,
): { ok: true; url: URL } | { ok: false; issue: McpConnectorUrlIssue } {
  if (!URL.canParse(value)) return { ok: false, issue: 'invalid_url' };
  const url = new URL(value);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, issue: 'unsupported_protocol' };
  }
  if (url.username !== '' || url.password !== '' || url.hash !== '') {
    return { ok: false, issue: 'credentials_or_fragment' };
  }
  if (url.protocol === 'https:') return { ok: true, url };
  if (isPrivateOrLocalMcpHost(url.hostname)) return { ok: true, url };
  return { ok: false, issue: 'http_public_host' };
}

export const mcpConnectorUrlSchema = z
  .string()
  .refine(
    (value) => validateMcpConnectorUrl(value).ok,
    'url must be https (or http for a private/local host) without credentials or fragment',
  );

export const MCP_CONNECTOR_STATUSES = [
  'unchecked',
  'connected',
  'needs_auth',
  'error',
  'revoked',
] as const;
export const mcpConnectorStatusSchema = z.enum(MCP_CONNECTOR_STATUSES);
export type McpConnectorStatus = z.infer<typeof mcpConnectorStatusSchema>;

export const MCP_CONNECTOR_AUTH_KINDS = [
  'none',
  'static',
  'oauth',
  'github-app',
  'composio',
] as const;
export const mcpConnectorAuthKindSchema = z.enum(MCP_CONNECTOR_AUTH_KINDS);
export type McpConnectorAuthKind = z.infer<typeof mcpConnectorAuthKindSchema>;

export const mcpConnectorToolSchema = z
  .object({
    name: z.string(),
    title: z.string().optional(),
    description: z.string().optional(),
    inputSchema: z.unknown().optional(),
    annotations: z
      .object({
        title: z.string().optional(),
        readOnlyHint: z.boolean().optional(),
        destructiveHint: z.boolean().optional(),
        idempotentHint: z.boolean().optional(),
        openWorldHint: z.boolean().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
export type McpConnectorTool = z.infer<typeof mcpConnectorToolSchema>;

export const cachedConnectorToolsSchema = z.array(mcpConnectorToolSchema);

export const CONNECTOR_TOOL_PREFIX = 'connector_';
export const CONNECTOR_TOOL_NAME_MAX = 64;

export function connectorToolName(slug: string, tool: string): string {
  return `${CONNECTOR_TOOL_PREFIX}${slug}__${tool}`;
}

export function parseConnectorToolName(name: string): { slug: string; tool: string } | null {
  if (!name.startsWith(CONNECTOR_TOOL_PREFIX)) return null;
  const rest = name.slice(CONNECTOR_TOOL_PREFIX.length);
  const split = rest.indexOf('__');
  if (split <= 0 || split + 2 >= rest.length) return null;
  return { slug: rest.slice(0, split), tool: rest.slice(split + 2) };
}

export interface McpConnectorOAuthMeta {
  issuer: string;
  authorizationServerUrl: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  tokenAuthMethods: string[];
  resource: string;
  redirectUri: string;
  scope: string | null;
}

export const MCP_CONNECTOR_TRANSPORTS = ['http', 'stdio'] as const;
export const MCP_CONNECTOR_SCOPES = ['global', 'project'] as const;
export type McpConnectorScope = (typeof MCP_CONNECTOR_SCOPES)[number];
export const mcpConnectorScopeSchema = z.enum(MCP_CONNECTOR_SCOPES);

export const MCP_CONNECTOR_ORIGINS = ['cairn', 'local'] as const;
export type McpConnectorOrigin = (typeof MCP_CONNECTOR_ORIGINS)[number];
export const mcpConnectorOriginSchema = z.enum(MCP_CONNECTOR_ORIGINS);

export const mcpConnectorMachineAvailabilitySchema = z.object({
  available: z.boolean(),
  reason: z.string().nullable().optional(),
  checkedAt: epochMs,
});
export type McpConnectorMachineAvailability = z.infer<typeof mcpConnectorMachineAvailabilitySchema>;
export type McpConnectorTransport = (typeof MCP_CONNECTOR_TRANSPORTS)[number];

export const mcpConnectorRecordSchema = z.object({
  id: recordId,
  teamId: recordId,
  slug: z.string(),
  label: z.string(),
  catalogId: z.string().nullable(),
  transport: z.enum(MCP_CONNECTOR_TRANSPORTS),
  url: z.string().nullable(),
  command: z.string().nullable().optional(),
  args: z.array(z.string()).nullable().optional(),
  envKeys: z.array(z.string()).optional(),
  scope: mcpConnectorScopeSchema.optional(),
  projectId: recordId.nullable().optional(),
  enabled: z.boolean().optional(),
  machineIds: z.array(recordId).nullable().optional(),
  origin: mcpConnectorOriginSchema.optional(),
  sourceHarness: z.string().nullable().optional(),
  sourceMachineId: recordId.nullable().optional(),
  machineAvailability: z.record(z.string(), mcpConnectorMachineAvailabilitySchema).optional(),
  headerNames: z.array(z.string()),
  authKind: mcpConnectorAuthKindSchema,
  account: z.string().nullable(),
  status: mcpConnectorStatusSchema,
  statusReason: z.string().nullable(),
  toolCount: z.number().int().nullable(),
  checkedAt: epochMs.nullable(),
  createdAt: epochMs,
  updatedAt: epochMs,
});
export type McpConnectorRecord = z.infer<typeof mcpConnectorRecordSchema>;

const catalogOptionsSchema = z.record(
  z.string(),
  z
    .string()
    .max(200)
    .regex(/^[^\p{Cc}]*$/u, 'no control characters'),
);

const stdioEnvSchema = z.record(
  z
    .string()
    .min(1)
    .max(200)
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  z.string().max(32_768),
);

export const createMcpConnectorBodySchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('catalog'),
    catalogId: z.string(),
    slug: mcpConnectorSlugSchema,
    token: headerValue.optional(),
    options: catalogOptionsSchema.optional(),
    scope: mcpConnectorScopeSchema.optional(),
    projectId: recordId.nullable().optional(),
    enabled: z.boolean().optional(),
    machineIds: z.array(recordId).nullable().optional(),
  }),
  z.strictObject({
    kind: z.literal('custom'),
    slug: mcpConnectorSlugSchema,
    label: z.string().trim().min(1).max(80),
    url: mcpConnectorUrlSchema,
    headers: connectorHeadersSchema.optional(),
    scope: mcpConnectorScopeSchema.optional(),
    projectId: recordId.nullable().optional(),
    enabled: z.boolean().optional(),
    machineIds: z.array(recordId).nullable().optional(),
  }),
  z.strictObject({
    kind: z.literal('stdio'),
    slug: mcpConnectorSlugSchema,
    label: z.string().trim().min(1).max(80),
    command: z.string().trim().min(1).max(500),
    args: z.array(z.string().max(2000)).max(200).optional(),
    env: stdioEnvSchema.optional(),
    scope: mcpConnectorScopeSchema.optional(),
    projectId: recordId.nullable().optional(),
    enabled: z.boolean().optional(),
    machineIds: z.array(recordId).nullable().optional(),
  }),
]);
export type CreateMcpConnectorBody = z.infer<typeof createMcpConnectorBodySchema>;

export const patchMcpConnectorBodySchema = z
  .strictObject({
    label: z.string().trim().min(1).max(80).optional(),
    token: headerValue.optional(),
    options: catalogOptionsSchema.optional(),
    url: mcpConnectorUrlSchema.optional(),
    headers: connectorHeadersSchema.optional(),
    command: z.string().trim().min(1).max(500).optional(),
    args: z.array(z.string().max(2000)).max(200).optional(),
    env: stdioEnvSchema.optional(),
    scope: mcpConnectorScopeSchema.optional(),
    projectId: recordId.nullable().optional(),
    enabled: z.boolean().optional(),
    machineIds: z.array(recordId).nullable().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, { message: 'empty patch' });
export type PatchMcpConnectorBody = z.infer<typeof patchMcpConnectorBodySchema>;

export const startMcpConnectorOAuthBodySchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('catalog'),
    catalogId: z.string(),
    slug: mcpConnectorSlugSchema,
    options: catalogOptionsSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('custom'),
    slug: mcpConnectorSlugSchema,
    label: z.string().trim().min(1).max(80),
    url: mcpConnectorUrlSchema,
  }),
  z.strictObject({
    kind: z.literal('reconnect'),
    connectorId: recordId,
  }),
]);
export type StartMcpConnectorOAuthBody = z.infer<typeof startMcpConnectorOAuthBodySchema>;

export const githubConnectorAvailabilitySchema = z.object({
  available: z.boolean(),
  installUrl: z.string().nullable(),
  connectionReady: z.boolean(),
});
export type GithubConnectorAvailability = z.infer<typeof githubConnectorAvailabilitySchema>;

export const startGithubConnectorDeviceBodySchema = z.strictObject({
  connectorId: recordId.optional(),
});
export type StartGithubConnectorDeviceBody = z.infer<typeof startGithubConnectorDeviceBodySchema>;

export const bindGithubConnectorBodySchema = startGithubConnectorDeviceBodySchema;
export type BindGithubConnectorBody = z.infer<typeof bindGithubConnectorBodySchema>;

export const githubConnectorDeviceStartSchema = z.object({
  attemptId: z.string(),
  userCode: z.string(),
  verificationUri: z.string(),
  intervalSeconds: z.number().int().positive(),
  expiresInSeconds: z.number().int().positive(),
});
export type GithubConnectorDeviceStart = z.infer<typeof githubConnectorDeviceStartSchema>;

export const githubConnectorDevicePollSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('pending'), intervalSeconds: z.number().int().positive() }),
  z.object({ status: z.literal('complete'), connector: mcpConnectorRecordSchema }),
  z.object({ status: z.literal('expired') }),
  z.object({ status: z.literal('denied') }),
  z.object({ status: z.literal('failed') }),
]);
export type GithubConnectorDevicePoll = z.infer<typeof githubConnectorDevicePollSchema>;
