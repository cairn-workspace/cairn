import type {
  AccountSyncTarget,
  AccountVendor,
  ClaudeCodeReport,
  ClaudeRateLimitWindow,
  ComputerCallState,
  ComputerControlHolder,
  ComputerImage,
  ComputerState,
  ComputerTool,
  DetectedMcpEntry,
  GlobalInstructionConflict,
  MachineCapabilities,
  MachineOfflineReason,
  MachineSyncHealth,
  MachineWorktreeItem,
  McpConnectorAuthKind,
  McpConnectorOAuthMeta,
  McpConnectorStatus,
  McpConnectorTool,
  McpConnectorTransport,
  OutsideUsageHour,
  ProviderApi,
  ProviderCompat,
  ProviderModel,
  RequiredCapabilities,
  RouteUse,
  SecretDelivery,
  ServiceTier,
} from '@cairn/shared';
import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { project, team } from './core.js';
import { bool, epochMs, json } from './helpers.js';

export const machine = sqliteTable(
  'machine',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    name: text('name').notNull(),
    online: bool('online').notNull().default(false),
    offlineReason: text('offlineReason').$type<MachineOfflineReason | null>(),
    tokenHash: text('tokenHash'),
    apiKeyId: text('apiKeyId'),
    latestCliVersion: text('latestCliVersion'),
    kind: text('kind').notNull().default('remote'),
    claudeCodeReport: json<ClaudeCodeReport | null>('claudeCodeReport'),
    claudeRateLimits: json<ClaudeRateLimitWindow[] | null>('claudeRateLimits'),
    lastSeenAt: epochMs('lastSeenAt'),
    capabilities: json<MachineCapabilities | null>('capabilities'),
    hostKey: text('hostKey'),
    devicePublicKey: text('devicePublicKey'),
    retiredAt: epochMs('retiredAt'),
    acceptsAutoDispatch: bool('acceptsAutoDispatch').notNull().default(true),
    syncHealth: json<MachineSyncHealth | null>('syncHealth'),
    detectedMcp: json<DetectedMcpEntry[] | null>('detectedMcp'),
    roleNote: text('roleNote'),
    tags: json<string[] | null>('tags'),
    worktrees: json<MachineWorktreeItem[] | null>('worktrees'),
  },
  (t) => [
    index('machine_online_lastSeenAt_idx').on(t.online, t.lastSeenAt),
    index('machine_team_hostKey_idx').on(t.teamId, t.hostKey),
  ],
);

export const outsideUsage = sqliteTable(
  'outside_usage',
  {
    machineId: text('machineId')
      .notNull()
      .references(() => machine.id, { onDelete: 'cascade' }),
    tool: text('tool').notNull(),
    provider: text('provider').notNull().default(''),
    date: text('date').notNull(),
    model: text('model').notNull(),
    project: text('project').notNull(),
    input: integer('input').notNull(),
    output: integer('output').notNull(),
    cacheRead: integer('cacheRead').notNull(),
    cacheWrite: integer('cacheWrite').notNull(),
    reportedAt: integer('reportedAt').notNull().default(0),
    costUsd: real('costUsd'),
    thinking: integer('thinking'),
    cacheWrite5m: integer('cacheWrite5m'),
    cacheWrite1h: integer('cacheWrite1h'),
    speed: text('speed'),
    serviceTier: text('serviceTier'),
    originKey: text('originKey').notNull().default(''),
    hours: json<Record<string, OutsideUsageHour> | null>('hours'),
  },
  (t) => [
    primaryKey({
      columns: [t.machineId, t.tool, t.provider, t.date, t.model, t.project, t.originKey],
    }),
    index('outside_usage_date_idx').on(t.date),
  ],
);

export const runnerBootstrapJob = sqliteTable(
  'runner_bootstrap_job',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id, { onDelete: 'cascade' }),
    peerId: text('peerId').notNull(),
    peerName: text('peerName').notNull(),
    os: text('os').notNull(),
    address: text('address').notNull(),
    loginUser: text('loginUser').notNull(),
    hostKeys: text('hostKeys'),
    status: text('status')
      .$type<
        'installing' | 'enrolling' | 'starting' | 'online' | 'failed' | 'cancelled' | 'interrupted'
      >()
      .notNull(),
    step: text('step').$type<'installing' | 'enrolling' | 'starting'>().notNull(),
    errorKind: text('errorKind'),
    message: text('message'),
    consentUrl: text('consentUrl'),
    installPath: text('installPath'),
    version: text('version'),
    service: text('service'),
    machineId: text('machineId'),
    enrollmentId: text('enrollmentId'),
    enrollmentSecretCipher: text('enrollmentSecretCipher'),
    enrollmentExpiresAt: epochMs('enrollmentExpiresAt'),
    enrollmentClaimed: bool('enrollmentClaimed').notNull().default(false),
    createdAt: epochMs('createdAt').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
  },
  (t) => [
    index('runner_bootstrap_job_team_updated_idx').on(t.teamId, t.updatedAt),
    uniqueIndex('runner_bootstrap_job_active_peer_idx')
      .on(t.peerId)
      .where(sql`${t.status} in ('installing', 'enrolling', 'starting')`),
  ],
);

export const computer = sqliteTable(
  'computer',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    scope: text('scope').$type<'private'>().notNull().default('private'),
    scopeKey: text('scopeKey').notNull(),
    machineId: text('machineId')
      .notNull()
      .references(() => machine.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<'orb' | 'browser' | 'desktop' | 'machine'>().notNull().default('orb'),
    providerRef: text('providerRef').notNull(),
    state: text('state').$type<ComputerState>().notNull().default('stopped'),
    runningSince: epochMs('runningSince'),
    executionStepId: text('executionStepId'),
    executionLeaseExpiresAt: epochMs('executionLeaseExpiresAt'),
    executionFence: integer('executionFence').notNull().default(0),
    controlHolder: text('controlHolder').$type<ComputerControlHolder>().notNull().default('none'),
    controlLeaseId: text('controlLeaseId'),
    controlLeaseExpiresAt: epochMs('controlLeaseExpiresAt'),
    controlFence: integer('controlFence').notNull().default(0),
    screenGeneration: integer('screenGeneration').notNull().default(0),
    handoffReason: text('handoffReason').$type<'login' | 'model'>(),
    handoffStepId: text('handoffStepId'),
    handoffRequestedAt: epochMs('handoffRequestedAt'),
    createdAt: epochMs('createdAt').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
  },
  (t) => [
    uniqueIndex('computer_scope_key_idx').on(t.scopeKey),
    index('computer_team_kind_idx').on(t.teamId, t.kind),
    index('computer_machineId_idx').on(t.machineId),
  ],
);

export const computerCall = sqliteTable(
  'computer_call',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    stepId: text('stepId').notNull(),
    toolCallId: text('toolCallId').notNull(),
    machineId: text('machineId')
      .notNull()
      .references(() => machine.id, { onDelete: 'cascade' }),
    computerId: text('computerId').references(() => computer.id, { onDelete: 'set null' }),
    tool: text('tool').$type<ComputerTool>().notNull(),
    replaySafe: bool('replaySafe').notNull(),
    params: json<Record<string, unknown>>('params').notNull(),
    state: text('state').$type<ComputerCallState>().notNull().default('dispatched'),
    lastSeq: integer('lastSeq').notNull().default(0),
    outputHead: text('outputHead').notNull().default(''),
    outputTail: text('outputTail').notNull().default(''),
    outputChars: integer('outputChars').notNull().default(0),
    resultText: text('resultText'),
    resultImages: json<ComputerImage[] | null>('resultImages'),
    exitCode: integer('exitCode'),
    errorMessage: text('errorMessage'),
    errorDelivery: text('errorDelivery').$type<'not_delivered' | 'unknown'>(),
    workspace: text('workspace'),
    deadlineAt: epochMs('deadlineAt').notNull(),
    createdAt: epochMs('createdAt').notNull(),
    startedAt: epochMs('startedAt'),
    finishedAt: epochMs('finishedAt'),
  },
  (t) => [
    index('computer_call_step_idx').on(t.stepId),
    index('computer_call_machine_state_idx').on(t.machineId, t.state),
  ],
);

export const skillAudit = sqliteTable('skill_audit', {
  id: text('id').primaryKey(),
  skillId: text('skillId').notNull(),
  actorType: text('actorType').notNull(),
  actorId: text('actorId').notNull(),
  action: text('action').notNull(),
  bytes: integer('bytes').notNull(),
  createdAt: epochMs('createdAt').notNull(),
});

export const skillState = sqliteTable('skill_state', {
  skillId: text('skillId').primaryKey(),
  useCount: integer('useCount').notNull().default(0),
  lastUsedAt: epochMs('lastUsedAt'),
  locked: integer('locked', { mode: 'boolean' }).notNull().default(false),
  trackedSince: epochMs('trackedSince').notNull(),
  archivedAt: epochMs('archivedAt'),
  archivedDir: text('archivedDir'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  origin: text('origin').$type<'cairn' | 'local'>().notNull().default('cairn'),
  sourceHarness: text('sourceHarness'),
  sourceMachineId: text('sourceMachineId'),
  machineIds: json<string[]>('machineIds'),
});

export const provider = sqliteTable(
  'provider',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    kind: text('kind').notNull().default('custom'),
    providerId: text('providerId').notNull(),
    label: text('label').notNull(),
    accountName: text('accountName'),
    baseUrl: text('baseUrl').notNull(),
    api: text('api').$type<ProviderApi>().notNull(),
    authHeader: bool('authHeader').notNull().default(true),
    compat: json<ProviderCompat>('compat').notNull(),
    models: json<ProviderModel[]>('models').notNull().default(sql`'[]'`),
    apiKeyCipher: text('apiKeyCipher'),
    createdBy: text('createdBy').notNull(),
    createdAt: epochMs('createdAt').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
  },
  (t) => [index('provider_team_providerId_idx').on(t.teamId, t.providerId)],
);

export const secret = sqliteTable(
  'secret',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    projectId: text('projectId').references(() => project.id),
    name: text('name').notNull(),
    description: text('description'),
    valueCipher: text('valueCipher'),
    delivery: text('delivery').$type<SecretDelivery>().notNull().default('plaintext'),
    httpOrigin: text('httpOrigin'),
    httpHeader: text('httpHeader'),
    httpTemplate: text('httpTemplate'),
    policyRevision: integer('policyRevision').notNull().default(1),
    envSeal: text('envSeal'),
    usernameCipher: text('usernameCipher'),
    updatedAt: epochMs('updatedAt'),
  },
  (t) => [
    index('secret_teamId_idx').on(t.teamId),
    check(
      'secret_delivery_policy',
      sql`(${t.delivery} = 'http' AND ${t.httpOrigin} IS NOT NULL AND ${t.httpHeader} IS NOT NULL AND ${t.httpTemplate} IS NOT NULL) OR (${t.delivery} = 'plaintext' AND ${t.httpOrigin} IS NULL AND ${t.httpHeader} IS NULL AND ${t.httpTemplate} IS NULL)`,
    ),
  ],
);

export const secretAudit = sqliteTable(
  'secret_audit',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    sessionId: text('sessionId').notNull(),
    projectId: text('projectId'),
    machineId: text('machineId'),
    outcome: text('outcome').$type<'granted' | 'denied'>().notNull(),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [
    index('secret_audit_team_created_idx').on(t.teamId, t.createdAt),
    index('secret_audit_session_idx').on(t.sessionId),
  ],
);

export const apiKey = sqliteTable('api_key', {
  id: text('id').primaryKey(),
  teamId: text('teamId')
    .notNull()
    .references(() => team.id),
  name: text('name'),
  gitAccess: bool('gitAccess').notNull().default(false),
  mcpAccess: bool('mcpAccess').notNull().default(false),
  machineAccess: bool('machineAccess').notNull().default(false),
  toolGrants: json<{ read: string[]; write: string[] }>('toolGrants').notNull(),
  keyHash: text('keyHash').notNull(),
  masked: text('masked').notNull(),
  createdAt: epochMs('createdAt').notNull(),
  claimGeneration: integer('claimGeneration'),
});

export const pairedDevice = sqliteTable(
  'paired_device',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    name: text('name').notNull(),
    tokenHash: text('tokenHash').notNull(),
    masked: text('masked').notNull(),
    createdAt: epochMs('createdAt').notNull(),
    lastSeenAt: epochMs('lastSeenAt'),
  },
  (t) => [uniqueIndex('paired_device_tokenHash_unique').on(t.tokenHash)],
);

export const pairingGrant = sqliteTable(
  'pairing_grant',
  {
    id: text('id').primaryKey(),
    codeHash: text('codeHash').notNull(),
    expiresAt: epochMs('expiresAt').notNull(),
    createdAt: epochMs('createdAt').notNull(),
    revokedAt: epochMs('revokedAt'),
    redeemedAt: epochMs('redeemedAt'),
  },
  (t) => [uniqueIndex('pairing_grant_codeHash_unique').on(t.codeHash)],
);

export const browserSession = sqliteTable(
  'browser_session',
  {
    id: text('id').primaryKey(),
    tokenHash: text('tokenHash').notNull(),
    kind: text('kind').notNull(),
    deviceId: text('deviceId').references(() => pairedDevice.id, { onDelete: 'cascade' }),
    expiresAt: epochMs('expiresAt').notNull(),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [uniqueIndex('browser_session_tokenHash_unique').on(t.tokenHash)],
);

export const routingRule = sqliteTable(
  'routing_rule',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    use: text('use').$type<RouteUse>().notNull(),
    provider: text('provider').notNull(),
    modelId: text('modelId').notNull(),
    thinkingLevel: text('thinkingLevel'),
    serviceTier: text('serviceTier').$type<ServiceTier | null>(),
    machineId: text('machineId').references(() => machine.id),
    requiredCapabilities: json<RequiredCapabilities | null>('requiredCapabilities'),
    seededFromAgentId: text('seededFromAgentId'),
    createdAt: epochMs('createdAt').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
  },
  (t) => [uniqueIndex('routing_rule_team_use_unique').on(t.teamId, t.use)],
);

export const workPolicy = sqliteTable(
  'work_policy',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id),
    use: text('use').$type<'session' | 'review'>().notNull(),
    tools: json<string[]>('tools').notNull(),
    mcpServers: json<string[]>('mcpServers').notNull(),
    skillsAllowlist: json<string[] | null>('skillsAllowlist'),
    defaultSkill: text('defaultSkill'),
    secrets: json<string[]>('secrets').notNull(),
    seededFromAgentId: text('seededFromAgentId'),
    createdAt: epochMs('createdAt').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
  },
  (t) => [uniqueIndex('work_policy_team_use_unique').on(t.teamId, t.use)],
);

export const mcpConnector = sqliteTable(
  'mcp_connector',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id, { onDelete: 'cascade' }),
    slug: text('slug').notNull(),
    label: text('label').notNull(),
    catalogId: text('catalogId'),
    transport: text('transport').$type<McpConnectorTransport>().notNull().default('http'),
    url: text('url'),
    command: text('command'),
    args: json<string[]>('args'),
    origin: text('origin').$type<'cairn' | 'local'>().notNull().default('cairn'),
    sourceHarness: text('sourceHarness'),
    sourceMachineId: text('sourceMachineId'),
    machineAvailability:
      json<Record<string, { available: boolean; reason?: string | null; checkedAt: number }>>(
        'machineAvailability',
      ),
    headerNames: json<string[]>('headerNames').notNull(),
    valuesCipher: text('valuesCipher'),
    authKind: text('authKind').$type<McpConnectorAuthKind>().notNull().default('none'),
    oauthMeta: json<McpConnectorOAuthMeta>('oauthMeta'),
    oauthCipher: text('oauthCipher'),
    authRevision: integer('authRevision').notNull().default(0),
    tokenGeneration: integer('tokenGeneration').notNull().default(0),
    status: text('status').$type<McpConnectorStatus>().notNull(),
    statusReason: text('statusReason'),
    toolCount: integer('toolCount'),
    toolsJson: json<McpConnectorTool[]>('toolsJson'),
    iconUrl: text('iconUrl'),
    composioSession: text('composioSession'),
    composioAccount: text('composioAccount'),
    checkedAt: epochMs('checkedAt'),
    createdAt: epochMs('createdAt').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
  },
  (t) => [
    uniqueIndex('mcp_connector_team_slug_idx').on(t.teamId, t.slug),
    check(
      'mcp_connector_status',
      sql`${t.status} in ('unchecked', 'connected', 'needs_auth', 'error', 'revoked')`,
    ),
    check('mcp_connector_transport', sql`${t.transport} in ('http', 'stdio')`),
    check(
      'mcp_connector_auth_kind',
      sql`${t.authKind} in ('none', 'static', 'oauth', 'github-app', 'composio')`,
    ),
  ],
);

export const githubConnection = sqliteTable(
  'github_connection',
  {
    githubUserId: integer('githubUserId'),
    githubName: text('githubName'),
    teamId: text('teamId')
      .primaryKey()
      .references(() => team.id, { onDelete: 'cascade' }),
    login: text('login').notNull(),
    accessTokenCipher: text('accessTokenCipher').notNull(),
    refreshTokenCipher: text('refreshTokenCipher'),
    accessTokenExpiresAt: epochMs('accessTokenExpiresAt'),
    refreshTokenExpiresAt: epochMs('refreshTokenExpiresAt'),
    appClientId: text('appClientId'),
    connectionGeneration: text('connectionGeneration'),
    refreshLeaseUntil: epochMs('refreshLeaseUntil'),
    disconnectedReason: text('disconnectedReason'),
    webhookTokenHash: text('webhookTokenHash'),
    webhookMasked: text('webhookMasked'),
    webhookDeliveries: json<string[]>('webhookDeliveries'),
    webhookLastUsedAt: epochMs('webhookLastUsedAt'),
    scope: text('scope').notNull(),
    createdAt: epochMs('createdAt').notNull(),
  },
  (t) => [uniqueIndex('github_connection_webhookTokenHash_unique').on(t.webhookTokenHash)],
);

export const teamGlobalInstructions = sqliteTable('team_global_instructions', {
  teamId: text('teamId')
    .primaryKey()
    .references(() => team.id, { onDelete: 'cascade' }),
  content: text('content'),
  contentHash: text('contentHash'),
  updatedAt: epochMs('updatedAt'),
  updatedByMachineId: text('updatedByMachineId'),
  conflicts: json<GlobalInstructionConflict[]>('conflicts').notNull().default(sql`'[]'`),
  forceApplyMachineIds: json<string[]>('forceApplyMachineIds').notNull().default(sql`'[]'`),
});

export const accountSync = sqliteTable(
  'account_sync',
  {
    id: text('id').primaryKey(),
    teamId: text('teamId')
      .notNull()
      .references(() => team.id, { onDelete: 'cascade' }),
    vendor: text('vendor').$type<AccountVendor>().notNull(),
    identityKey: text('identityKey').notNull(),
    sourceMachineId: text('sourceMachineId').notNull(),
    accountId: text('accountId').notNull(),
    auto: bool('auto').notNull().default(false),
    sourceHoldsToken: bool('sourceHoldsToken').notNull().default(false),
    targets: json<AccountSyncTarget[]>('targets').notNull().default(sql`'[]'`),
    excludedMachineIds: json<string[]>('excludedMachineIds').notNull().default(sql`'[]'`),
    createdAt: epochMs('createdAt').notNull(),
    updatedAt: epochMs('updatedAt').notNull(),
  },
  (t) => [uniqueIndex('account_sync_team_identity_idx').on(t.teamId, t.vendor, t.identityKey)],
);
