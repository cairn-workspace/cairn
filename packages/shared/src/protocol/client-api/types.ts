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

export const TEAM_ID_PARAM: CairnParamSpec = {
  in: 'path',
  type: 'string',
  required: true,
  cliFlag: 'team',
  autoTeamId: true,
  description: 'Team ID (defaults to instance team)',
};

export const AGENT_TOOL_GROUP_IDS = [
  'read-settings',
  'switch-runtime',
  'workspace-ops',
  'confirm-actions',
] as const;

export type AgentToolGroupId = (typeof AGENT_TOOL_GROUP_IDS)[number];

export const AGENT_POLICY_RISKS = ['low', 'confirm', 'forbid'] as const;

export type AgentPolicyRisk = (typeof AGENT_POLICY_RISKS)[number];

export interface CairnAgentPolicy {
  readonly group: AgentToolGroupId;
  readonly risk: AgentPolicyRisk;
  readonly readOnly?: boolean;
}

export const DEFAULT_AGENT_TOOL_GROUPS: Readonly<Record<AgentToolGroupId, boolean>> = {
  'read-settings': true,
  'switch-runtime': true,
  'workspace-ops': true,
  'confirm-actions': true,
};

export interface AgentToolPolicySummary {
  groupCounts: Record<AgentToolGroupId, number>;
  riskCounts: Record<AgentPolicyRisk, number>;
  blockedOps: string[];
}

export interface AgentToolSettingsEnvelope {
  groups: Record<AgentToolGroupId, boolean>;
  policySummary: AgentToolPolicySummary;
}

export interface CairnApiOpDef {
  readonly id: string;
  readonly domain: string;
  readonly action: string;
  readonly method: CairnHttpMethod;
  readonly routeTemplate: string;
  readonly summary: string;
  readonly uiOnly?: true;
  readonly agentPolicy: CairnAgentPolicy;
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
  readonly replyUiContext?: string;
  readonly deferQuestions?: boolean;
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
    ...(input.replyUiContext ? { replyUiContext: input.replyUiContext } : {}),
    ...(input.deferQuestions === true ? { deferQuestions: true } : {}),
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

export function accountRoutingModePath(teamId: string, machineId: string, vendor: string): string {
  return `/api/teams/${enc(teamId, 'teamId')}/machines/${enc(machineId, 'machineId')}/accounts/${enc(vendor, 'vendor')}/routing-mode`;
}

export function providerBatchImportPath(teamId: string): string {
  return `/api/teams/${enc(teamId, 'teamId')}/providers/batch-import`;
}

export function chiefCompactionSummaryPath(
  teamId: string,
  threadId: string,
  markerId: string,
): string {
  return `/api/teams/${enc(teamId, 'teamId')}/chief/threads/${enc(threadId, 'threadId')}/compactions/${enc(markerId, 'markerId')}`;
}

export function accountLoginsRefreshPath(teamId: string): string {
  return `/api/teams/${enc(teamId, 'teamId')}/account-logins/refresh`;
}

export function accountQuotaEnsureFreshPath(teamId: string): string {
  return `/api/teams/${enc(teamId, 'teamId')}/accounts/quota/ensure-fresh`;
}

export function oarApprovalPath(sessionId: string, requestId: string): string {
  return `/api/oar/sessions/${enc(sessionId, 'sessionId')}/approvals/${enc(requestId, 'requestId')}`;
}

export function oarRecordPath(sessionId: string, globalSeq: number): string {
  return `/api/oar/sessions/${enc(sessionId, 'sessionId')}/records/${enc(String(globalSeq), 'globalSeq')}`;
}

export function machineBrowserEnsurePath(teamId: string, machineId: string): string {
  return `/api/teams/${encodeURIComponent(teamId)}/machines/${encodeURIComponent(machineId)}/browser/ensure`;
}

export function machineDesktopInstallPath(machineId: string): string {
  return `/api/machines/${enc(machineId, 'machineId')}/desktop/install`;
}

export function machineOwnBrowserCheckPath(machineId: string): string {
  return `/api/machines/${enc(machineId, 'machineId')}/own-browser/check`;
}
