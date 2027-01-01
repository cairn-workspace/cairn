import { appendQuery, enc } from './types.js';

export const remotePairPath = () => '/api/remote/pair';
export const authPasswordPath = () => '/api/auth/password';
export const hostMigrationMovePath = () => '/api/server/host-migration/move';
export const authSignoutPath = (revokeDevice = true) =>
  revokeDevice ? '/api/auth/signout?revokeDevice=1' : '/api/auth/signout';
export const authStreamTicketPath = () => '/api/auth/stream-ticket';
export const remotePairingPath = () => '/api/remote/pairing';
export const remoteDevicesPath = () => '/api/remote/devices';
export const remoteDevicePath = (id: string) => `/api/remote/devices/${enc(id, 'id')}`;
export const remoteTailscalePath = () => '/api/remote/tailscale';
export const remoteRoutesPath = () => '/api/remote/routes';
export const remoteTailnetPeersPath = () => '/api/remote/tailnet/peers';
export const remoteTailnetJobsPath = () => '/api/remote/tailnet/jobs';
export const remoteLanHostsPath = () => '/api/remote/lan/hosts';
export const machineEnrollmentsPath = (teamId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/machine-enrollments`;
export const machineEnrollConfirmPath = () => '/api/machine/enroll/confirm';
export const machineEnrollmentRejectPath = (teamId: string, enrollId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/machine-enrollments/${enc(enrollId, 'enrollId')}/reject`;
export const machinePath = (machineId: string) => `/api/machines/${enc(machineId, 'machineId')}`;
export const machinePtyTokenPath = (machineId: string) =>
  `/api/machines/${enc(machineId, 'machineId')}/pty-token`;
export const machinePtySessionPath = (machineId: string, sessionKey: string) =>
  `/api/machines/${enc(machineId, 'machineId')}/pty/${enc(sessionKey, 'sessionKey')}`;
export const machineDiskCleanupPath = (teamId: string, machineId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/machines/${enc(machineId, 'machineId')}/cleanup`;
export const computersPath = () => '/api/computers';
export const computerScreenPath = (teamId: string, computerId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/computers/${enc(computerId, 'computerId')}/screen`;
export const computerControlPath = (teamId: string, computerId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/computers/${enc(computerId, 'computerId')}/control`;
export const computerBrowserActionPath = (teamId: string, computerId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/computers/${enc(computerId, 'computerId')}/browser-action`;
export const transcriptionsSessionPath = (teamId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/transcriptions/session`;
export const machineSpeechModelPath = (machineId: string, modelId: string) =>
  `/api/machines/${enc(machineId, 'machineId')}/speech-models/${enc(modelId, 'modelId')}`;
export const teamPath = (teamId: string) => `/api/teams/${enc(teamId, 'teamId')}`;
export const teamGitSettingsPath = (teamId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/git-settings`;
export const teamWorktreesPath = (teamId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/worktrees`;
export const teamWorktreePath = (teamId: string, machineId: string, worktreeId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/worktrees/${enc(machineId, 'machineId')}/${enc(worktreeId, 'worktreeId')}`;
export const teamWebSearchPath = (teamId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/web-search`;
export const teamTopModelsPath = (teamId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/top-models`;
export const teamTopModelsOrganizePath = (teamId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/top-models/organize`;
export const teamTopModelsOrganizeStatusPath = (teamId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/top-models/organize/status`;
export const teamTopModelsSettingsPath = (teamId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/top-models/settings`;
export const machineAccountsPath = (teamId: string, machineId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/machines/${enc(machineId, 'machineId')}/accounts`;
export const teamProviderOrderPath = (teamId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/provider-order`;
export const teamProviderRuntimesCheckUpdatesPath = (teamId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/providers/runtimes/check-updates`;
export const teamProviderRuntimeUpdatePath = (teamId: string, runtime: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/providers/runtimes/${enc(runtime, 'runtime')}/update`;
export const teamHarnessVersionsPath = (teamId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/harness-versions`;
export const teamProvidersPath = (teamId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/providers`;
export const teamProviderPath = (teamId: string, providerId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/providers/${enc(providerId, 'providerId')}`;
export const teamProviderTestPath = (teamId: string, providerId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/providers/${enc(providerId, 'providerId')}/test`;
export const teamSubscriptionModelTestPath = (teamId: string, vendor: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/subscription-models/${enc(vendor, 'vendor')}/test`;
export const teamCoordinatorRoutingRulePath = (teamId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/routing-rules/coordinator`;
export const oarSessionsPath = (query?: {
  kind?: string;
  parentChiefThreadId?: string;
  parentSessionId?: string;
  limit?: number;
}) =>
  appendQuery('/api/oar/sessions', [
    ['kind', query?.kind],
    ['parentChiefThreadId', query?.parentChiefThreadId],
    ['parentSessionId', query?.parentSessionId],
    ['limit', query?.limit],
  ]);
export const oarSessionPath = (sessionId: string) =>
  `/api/oar/sessions/${enc(sessionId, 'sessionId')}`;
export const oarSessionRecordsPath = (
  sessionId: string,
  query?: { viewKind?: string; limit?: number; beforeSeq?: number; afterSeq?: number; fold?: '1' },
) =>
  appendQuery(`/api/oar/sessions/${enc(sessionId, 'sessionId')}/records`, [
    ['viewKind', query?.viewKind],
    ['limit', query?.limit],
    ['beforeSeq', query?.beforeSeq],
    ['afterSeq', query?.afterSeq],
    ['fold', query?.fold],
  ]);
export const oarSessionInputPath = (sessionId: string, clientMessageId?: string) =>
  clientMessageId
    ? `/api/oar/sessions/${enc(sessionId, 'sessionId')}/input/${enc(clientMessageId, 'clientMessageId')}`
    : `/api/oar/sessions/${enc(sessionId, 'sessionId')}/input`;
export const oarSessionStopPath = (sessionId: string) =>
  `/api/oar/sessions/${enc(sessionId, 'sessionId')}/stop`;
export const oarSessionHandoffTargetsPath = (sessionId: string) =>
  `/api/oar/sessions/${enc(sessionId, 'sessionId')}/handoff-targets`;
export const oarSessionHandoffPath = (sessionId: string) =>
  `/api/oar/sessions/${enc(sessionId, 'sessionId')}/handoff`;
export const oarSessionModelPath = (sessionId: string) =>
  `/api/oar/sessions/${enc(sessionId, 'sessionId')}/model`;
export const oarSessionContextBreakdownPath = (sessionId: string) =>
  `/api/oar/sessions/${enc(sessionId, 'sessionId')}/context-breakdown`;
export const oarSessionAccountPath = (sessionId: string) =>
  `/api/oar/sessions/${enc(sessionId, 'sessionId')}/account`;
export const streamConversationsPath = (connectionId: string) =>
  `/api/streams/${enc(connectionId, 'connectionId')}/conversations`;
export const chiefThreadPath = (teamId: string, threadId: string) =>
  appendQuery(`/api/teams/${enc(teamId, 'teamId')}/chief`, [['threadId', threadId]]);
export const chiefThreadModelPath = (teamId: string, threadId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/chief/threads/${enc(threadId, 'threadId')}/model`;
export const chiefThreadContextBreakdownPath = (teamId: string, threadId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/chief/threads/${enc(threadId, 'threadId')}/context-breakdown`;
export const schedulesPath = (teamId?: string) => appendQuery('/api/schedules', [['team', teamId]]);
export const schedulePath = (id: string) => `/api/schedules/${enc(id, 'id')}`;
export const scheduleRunPath = (id: string) => `/api/schedules/${enc(id, 'id')}/run`;
export const schedulesActivityPath = (opts?: {
  projectId?: string;
  scheduleId?: string;
  status?: string;
  limit?: number;
}) =>
  appendQuery('/api/schedules/activity', [
    ['scheduleId', opts?.scheduleId],
    ['projectId', opts?.projectId],
    ['status', opts?.status],
    ['limit', opts?.limit],
  ]);
export const projectTriggersSyncPath = (projectId: string) =>
  `/api/projects/${enc(projectId, 'projectId')}/triggers/sync`;
export const teamGithubConnectionPath = (teamId: string, opts?: { refresh?: boolean }) =>
  appendQuery(`/api/teams/${enc(teamId, 'teamId')}/github/connection`, [
    ['refresh', opts?.refresh ? '1' : undefined],
  ]);
export const teamMcpConnectorsPath = (teamId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/mcp-connectors`;
export const teamMcpConnectorPath = (teamId: string, connectorId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/mcp-connectors/${enc(connectorId, 'connectorId')}`;
export const teamMcpGithubDevicePath = (teamId: string, attemptId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/mcp-connectors/github/device/${enc(attemptId, 'attemptId')}`;
export const teamMcpComposioKeyPath = (teamId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/mcp-connectors/composio/key`;
export const teamMcpOauthStartPath = (teamId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/mcp-connectors/oauth/start`;
export const teamSecretsPath = (teamId: string) => `/api/teams/${enc(teamId, 'teamId')}/secrets`;
export const teamSecretPath = (teamId: string, id: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/secrets/${enc(id, 'id')}`;
export const teamImPath = (teamId: string) => `/api/teams/${enc(teamId, 'teamId')}/im`;
export const teamImSlackPath = (teamId: string) => `/api/teams/${enc(teamId, 'teamId')}/im/slack`;
export const teamImWechatLoginPath = (teamId: string, loginId?: string) =>
  loginId
    ? `/api/teams/${enc(teamId, 'teamId')}/im/wechat/login/${enc(loginId, 'loginId')}`
    : `/api/teams/${enc(teamId, 'teamId')}/im/wechat/login`;
export const teamImConnectionPath = (teamId: string, id: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/im/connections/${enc(id, 'id')}`;
export const teamImConnectionReconnectPath = (teamId: string, id: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/im/connections/${enc(id, 'id')}/reconnect`;
export const teamImPairingRequestDecisionPath = (teamId: string, id: string, decision: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/im/pairing-requests/${enc(id, 'id')}/${enc(decision, 'decision')}`;
export const teamGlobalInstructionsPath = (teamId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/global-instructions`;
export const teamSkillPath = (teamId: string, skillId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/skills/${enc(skillId, 'skillId')}`;
export const teamSkillStatePath = (teamId: string, skillId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/skills/${enc(skillId, 'skillId')}/state`;
export const teamSkillsImportPath = (teamId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/skills/import`;
export const teamSkillFilePath = (teamId: string, skillId: string) =>
  `/api/teams/${enc(teamId, 'teamId')}/skills/${enc(skillId, 'skillId')}/file`;
