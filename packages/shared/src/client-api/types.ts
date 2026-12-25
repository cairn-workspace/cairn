export type CairnHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type CairnApiTransport = <T = unknown>(
  method: CairnHttpMethod,
  path: string,
  body?: unknown,
) => Promise<T>;

export interface CairnRequestContext {
  readonly newClientMessageId?: () => string;
  readonly timeZone?: () => string | undefined;
}

export interface CairnParamSpec {
  readonly in: 'path' | 'query' | 'body';
  readonly type: 'string' | 'number' | 'boolean' | 'json';
  readonly required?: boolean;
  readonly description: string;
  readonly cliFlag?: string;
  readonly autoTeamId?: boolean;
}

export type CairnOpInput = Record<string, unknown>;

export interface CairnApiOpDef {
  readonly id: string;
  readonly domain: string;
  readonly action: string;
  readonly method: CairnHttpMethod;
  readonly routeTemplate: string;
  readonly summary: string;
  readonly uiOnly?: true;
  readonly params: Readonly<Record<string, CairnParamSpec>>;
  buildPath(input: CairnOpInput): string;
  buildBody?(input: CairnOpInput, ctx?: CairnRequestContext): unknown;
}

export interface OutgoingMessageInput {
  readonly content: string;
  readonly clientMessageId?: string;
  readonly projectId?: string | null;
  readonly arrival?: unknown;
  readonly tz?: string;
}

export function enc(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Missing required path parameter "${label}".`);
  }
  return encodeURIComponent(value);
}

export function appendQuery(
  path: string,
  entries: readonly (readonly [string, string | number | boolean | undefined | null])[],
): string {
  const parts: string[] = [];
  for (const [key, value] of entries) {
    if (value === undefined || value === null || value === '') continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.length === 0 ? path : `${path}?${parts.join('&')}`;
}

export function defaultClientMessageId(): string {
  return `cairn-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function defaultTimeZone(): string | undefined {
  try {
    const resolved = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    return resolved || undefined;
  } catch {
    return undefined;
  }
}

export function buildOutgoingMessageBody(
  input: OutgoingMessageInput,
  ctx?: CairnRequestContext,
): Record<string, unknown> {
  const clientMessageId =
    input.clientMessageId && input.clientMessageId.length > 0
      ? input.clientMessageId
      : (ctx?.newClientMessageId?.() ?? defaultClientMessageId());
  const tz = input.tz ?? ctx?.timeZone?.() ?? defaultTimeZone();
  return {
    content: input.content,
    clientMessageId,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.arrival !== undefined ? { arrival: input.arrival } : {}),
    ...(tz ? { tz } : {}),
  };
}

export function normalizeRouteTemplate(path: string): string {
  return path.split('?', 1)[0]?.replace(/:[A-Za-z_][A-Za-z0-9_]*/g, ':param') ?? path;
}

export function conversationStreamPath(conversationId: string): string {
  return `/api/conversations/${enc(conversationId, 'conversationId')}/stream`;
}

export function attachmentPath(attachmentId: string, width?: number): string {
  const base = `/api/attachments/${enc(attachmentId, 'attachmentId')}`;
  return width !== undefined ? `${base}?w=${encodeURIComponent(String(width))}` : base;
}

export function accountLimitResetPath(
  teamId: string,
  machineId: string,
  vendor: string,
  accountId: string,
): string {
  return `/api/teams/${enc(teamId, 'teamId')}/machines/${enc(machineId, 'machineId')}/accounts/${enc(vendor, 'vendor')}/${enc(accountId, 'accountId')}/limit-reset`;
}

export function oarApprovalPath(sessionId: string, requestId: string): string {
  return `/api/oar/sessions/${enc(sessionId, 'sessionId')}/approvals/${enc(requestId, 'requestId')}`;
}

export function teamTracingPath(teamId: string): string {
  return `/api/teams/${enc(teamId, 'teamId')}/tracing`;
}

export function teamTracingTestPath(teamId: string): string {
  return `${teamTracingPath(teamId)}/test`;
}
