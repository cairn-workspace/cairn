export const MACHINE_API_ROUTES = {
  wildcard: '/api/machine/*',
  enrollPrefix: '/api/machine/enroll',
  credentialPrefix: '/api/machine/credential/',
  enroll: '/api/machine/enroll',
  enrollStart: '/api/machine/enroll/start',
  enrollPoll: '/api/machine/enroll/poll',
  enrollConfirm: '/api/machine/enroll/confirm',
  me: '/api/machine/me',
  locale: '/api/machine/locale',
  presence: '/api/machine/presence',
  sync: '/api/machine/sync',
  stream: '/api/machine/stream',
  outsideUsage: '/api/machine/outside-usage',
  offline: '/api/machine/offline',
  mcpProxy: '/api/machine/mcp-proxy/:slug',
  computerCall: '/api/machine/computer/:callId',
  computerAttachment: '/api/machine/computer/:callId/attachment',
  computerSecrets: '/api/machine/computer/:callId/secrets',
  computerSkills: '/api/machine/computer-skills',
  computerSkillsFiles: '/api/machine/computer-skills/files',
  tool: '/api/machine/tool/:requestId',
  workspaceFile: '/api/machine/workspace-file/:requestId',
  workspaceFileRaw: '/api/machine/workspace-file-raw/:requestId',
  workspaceTestMerge: '/api/machine/workspace-test-merge/:requestId',
  accountsChange: '/api/machine/accounts/change/:requestId',
  accountsSyncEvent: '/api/machine/accounts/sync/event',
  accountsLoginEvent: '/api/machine/accounts/login/event',
  modelCheck: '/api/machine/model-check/:requestId',
  antigravityVerify: '/api/machine/antigravity/verify',
  antigravityUsageClaim: '/api/machine/antigravity/usage/:requestId/claim',
  antigravityUsageResult: '/api/machine/antigravity/usage/:requestId/result',
  credentialBind: '/api/machine/credential/bind',
  credentialChallenge: '/api/machine/credential/challenge',
  credentialToken: '/api/machine/credential/token',
  workspacesReclaimable: '/api/machines/:id/workspaces/reclaimable',
  oarRuntimesAntigravity: '/api/machine/oar/runtimes/antigravity',
  oarQuestions: '/api/machine/oar/questions',
  oarApprovals: '/api/machine/oar/approvals',
  oarSecrets: '/api/machine/oar/secrets',
  oarApp: '/api/machine/oar/app',
  apps: '/api/machine/apps',
  appOutput: '/api/machine/app-output/:requestId',
  oarSendLater: '/api/machine/oar/send-later',
  oarSubscribePr: '/api/machine/oar/subscribe-pr',
  oarWatchUrl: '/api/machine/oar/watch-url',
  oarUnwatchUrl: '/api/machine/oar/unwatch-url',
  oarConnectors: '/api/machine/oar/connectors',
  oarConnectorsCall: '/api/machine/oar/connectors/call',
  oarWebSearch: '/api/machine/oar/web-search',
  oarCredential: '/api/machine/oar/credential',
  oarAttachments: '/api/machine/oar/attachments',
  oarAttachmentsRead: '/api/machine/oar/attachments/read',
  oarMentionsRead: '/api/machine/oar/mentions/read',
  oarSessions: '/api/machine/oar/sessions',
  oarSessionHelpers: '/api/machine/oar/sessions/:id/helpers',
  oarSessionWaitSlot: '/api/machine/oar/sessions/:id/wait-slot',
  oarSessionAppend: '/api/machine/oar/sessions/:id/append',
  oarSessionControlResult: '/api/machine/oar/sessions/:id/control-result',
  oarSessionCheckpoint: '/api/machine/oar/sessions/:id/checkpoint',
  oarSessionStatus: '/api/machine/oar/sessions/:id/status',
} as const;

export const machineApiPath = {
  mcpProxy: (slug: string) => `/api/machine/mcp-proxy/${encodeURIComponent(slug)}`,
  workspacesReclaimable: (machineId: string, query = '') =>
    `/api/machines/${encodeURIComponent(machineId)}/workspaces/reclaimable${query}`,
  computerCall: (callId: string) => `/api/machine/computer/${callId}`,
  computerAttachment: (callId: string) => `/api/machine/computer/${callId}/attachment`,
  computerSecrets: (callId: string) => `/api/machine/computer/${callId}/secrets`,
  appOutput: (requestId: string) => `/api/machine/app-output/${encodeURIComponent(requestId)}`,
  tool: (requestId: string) => `/api/machine/tool/${encodeURIComponent(requestId)}`,
  workspaceFile: (requestId: string) =>
    `/api/machine/workspace-file/${encodeURIComponent(requestId)}`,
  workspaceFileRaw: (requestId: string) =>
    `/api/machine/workspace-file-raw/${encodeURIComponent(requestId)}`,
  workspaceTestMerge: (requestId: string) =>
    `/api/machine/workspace-test-merge/${encodeURIComponent(requestId)}`,
  accountsChange: (requestId: string) =>
    `/api/machine/accounts/change/${encodeURIComponent(requestId)}`,
  modelCheck: (requestId: string) => `/api/machine/model-check/${encodeURIComponent(requestId)}`,
  antigravityUsageClaim: (requestId: string) =>
    `/api/machine/antigravity/usage/${encodeURIComponent(requestId)}/claim`,
  antigravityUsageResult: (requestId: string) =>
    `/api/machine/antigravity/usage/${encodeURIComponent(requestId)}/result`,
  oarSessionHelpers: (sessionId: string) =>
    `/api/machine/oar/sessions/${encodeURIComponent(sessionId)}/helpers`,
  oarSessionWaitSlot: (sessionId: string) =>
    `/api/machine/oar/sessions/${encodeURIComponent(sessionId)}/wait-slot`,
  oarSessionAppend: (sessionId: string) =>
    `/api/machine/oar/sessions/${encodeURIComponent(sessionId)}/append`,
  oarSessionControlResult: (sessionId: string) =>
    `/api/machine/oar/sessions/${encodeURIComponent(sessionId)}/control-result`,
  oarSessionStatus: (sessionId: string) =>
    `/api/machine/oar/sessions/${encodeURIComponent(sessionId)}/status`,
} as const;

export interface MachineEndpoint {
  readonly path: string;
  readonly note?: string;
}

export const MACHINE_ENDPOINTS: readonly MachineEndpoint[] = [
  { path: MACHINE_API_ROUTES.enroll, note: '注册（02 §5.2）' },
  { path: MACHINE_API_ROUTES.enrollStart, note: '浏览器授权流（02 §5.2 路径一）' },
  { path: MACHINE_API_ROUTES.enrollPoll },
  { path: MACHINE_API_ROUTES.me, note: '机器自述' },
  { path: MACHINE_API_ROUTES.presence, note: '心跳（断网时并行失败，进程不退出，r3 §1.5）' },
  { path: MACHINE_API_ROUTES.stream, note: 'wake SSE 低延迟派发（02 §1.2/§5.4）' },
];

export const CLAIM_POLL_INTERVAL_MS = 75_000;

export const CLAIM_BACKOFF_CAP_MS = 30_000;

export const LOCAL_HOST_PROOF_REFUSAL =
  'this enrollment does not prove it is the local host runner';
export const HOST_NAME_NEEDS_LOOPBACK_REFUSAL =
  "only the server's own computer may enroll under its host name, through the server's loopback address";
export const LOCAL_MACHINE_NEEDS_OWNER_REFUSAL = 'local machine requires owner approval';
export const HOST_NAME_TAKEN_REFUSAL = 'another enrolled machine already holds this host name';

export const REMOTE_TOOL_TIMEOUT_MS = 10_000;

export const ONLINE_SEQUENCE_CANON = [
  'Loading pi runtime…',
  'Online (machineId=…); polling <url>',
  'Idle-sleep prevention active (caffeinate)',
  '[recover] no pending steps found',
  '[wake] push channel connected',
] as const;
