import { appendQuery, enc } from './types.js';

const teamBase = (teamId: string) => `/api/teams/${enc(teamId, 'teamId')}`;
const machineBase = (machineId: string) => `/api/machines/${enc(machineId, 'machineId')}`;
const oarSessionBase = (sessionId: string) => `/api/oar/sessions/${enc(sessionId, 'sessionId')}`;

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
export const machineEnrollmentsPath = (teamId: string) => `${teamBase(teamId)}/machine-enrollments`;
export const machineEnrollConfirmPath = () => '/api/machine/enroll/confirm';
export const machineEnrollmentRejectPath = (teamId: string, enrollId: string) =>
  `${teamBase(teamId)}/machine-enrollments/${enc(enrollId, 'enrollId')}/reject`;
export const machinePath = (machineId: string) => machineBase(machineId);
export const machinePtyTokenPath = (machineId: string) => `${machineBase(machineId)}/pty-token`;
export const machinePtySessionPath = (machineId: string, sessionKey: string) =>
  `${machineBase(machineId)}/pty/${enc(sessionKey, 'sessionKey')}`;
export const machineDiskCleanupPath = (teamId: string, machineId: string) =>
  `${teamBase(teamId)}/machines/${enc(machineId, 'machineId')}/cleanup`;
export const computersPath = () => '/api/computers';
export const computerScreenPath = (teamId: string, computerId: string) =>
  `${teamBase(teamId)}/computers/${enc(computerId, 'computerId')}/screen`;
export const computerControlPath = (teamId: string, computerId: string) =>
  `${teamBase(teamId)}/computers/${enc(computerId, 'computerId')}/control`;
export const transcriptionsSessionPath = (teamId: string) =>
  `${teamBase(teamId)}/transcriptions/session`;
export const machineSpeechModelPath = (machineId: string, modelId: string) =>
  `${machineBase(machineId)}/speech-models/${enc(modelId, 'modelId')}`;
export const teamPath = (teamId: string) => teamBase(teamId);
export const teamGitSettingsPath = (teamId: string) => `${teamBase(teamId)}/git-settings`;
export const teamWorktreesPath = (teamId: string) => `${teamBase(teamId)}/worktrees`;
export const teamWorktreePath = (teamId: string, machineId: string, worktreeId: string) =>
  `${teamBase(teamId)}/worktrees/${enc(machineId, 'machineId')}/${enc(worktreeId, 'worktreeId')}`;
export const teamWebSearchPath = (teamId: string) => `${teamBase(teamId)}/web-search`;
export const teamTopModelsPath = (teamId: string) => `${teamBase(teamId)}/top-models`;
export const machineAccountsPath = (teamId: string, machineId: string) =>
  `${teamBase(teamId)}/machines/${enc(machineId, 'machineId')}/accounts`;
export const teamProviderOrderPath = (teamId: string) => `${teamBase(teamId)}/provider-order`;
export const teamProviderRuntimesCheckUpdatesPath = (teamId: string) =>
  `${teamBase(teamId)}/providers/runtimes/check-updates`;
export const teamProviderRuntimeUpdatePath = (teamId: string, runtime: string) =>
  `${teamBase(teamId)}/providers/runtimes/${enc(runtime, 'runtime')}/update`;
export const teamProvidersPath = (teamId: string) => `${teamBase(teamId)}/providers`;
export const teamProviderPath = (teamId: string, providerId: string) =>
  `${teamBase(teamId)}/providers/${enc(providerId, 'providerId')}`;
export const teamProviderTestPath = (teamId: string, providerId: string) =>
  `${teamBase(teamId)}/providers/${enc(providerId, 'providerId')}/test`;
export const teamSubscriptionModelTestPath = (teamId: string, vendor: string) =>
  `${teamBase(teamId)}/subscription-models/${enc(vendor, 'vendor')}/test`;
export const teamCoordinatorRoutingRulePath = (teamId: string) =>
  `${teamBase(teamId)}/routing-rules/coordinator`;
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
export const oarSessionPath = (sessionId: string) => oarSessionBase(sessionId);
export const oarSessionRecordsPath = (
  sessionId: string,
  query?: { viewKind?: string; limit?: number; beforeSeq?: number },
) =>
  appendQuery(`${oarSessionBase(sessionId)}/records`, [
    ['viewKind', query?.viewKind],
    ['limit', query?.limit],
    ['beforeSeq', query?.beforeSeq],
  ]);
export const oarSessionInputPath = (sessionId: string, clientMessageId?: string) => {
  const base = `${oarSessionBase(sessionId)}/input`;
  return clientMessageId ? `${base}/${enc(clientMessageId, 'clientMessageId')}` : base;
};
export const oarSessionStopPath = (sessionId: string) => `${oarSessionBase(sessionId)}/stop`;
export const oarSessionHandoffTargetsPath = (sessionId: string) =>
  `${oarSessionBase(sessionId)}/handoff-targets`;
export const oarSessionHandoffPath = (sessionId: string) => `${oarSessionBase(sessionId)}/handoff`;
export const oarSessionModelPath = (sessionId: string) => `${oarSessionBase(sessionId)}/model`;
export const oarSessionAccountPath = (sessionId: string) => `${oarSessionBase(sessionId)}/account`;
export const streamConversationsPath = (connectionId: string) =>
  `/api/streams/${enc(connectionId, 'connectionId')}/conversations`;
export const chiefThreadPath = (teamId: string, threadId: string) =>
  appendQuery(`${teamBase(teamId)}/chief`, [['threadId', threadId]]);
export const chiefThreadModelPath = (teamId: string, threadId: string) =>
  `${teamBase(teamId)}/chief/threads/${enc(threadId, 'threadId')}/model`;
export const schedulesPath = (teamId?: string) => appendQuery('/api/schedules', [['team', teamId]]);
export const schedulePath = (id: string) => `/api/schedules/${enc(id, 'id')}`;
export const scheduleRunPath = (id: string) => `/api/schedules/${enc(id, 'id')}/run`;
export const schedulesActivityPath = (opts?: {
  projectId?: string;
  status?: string;
  limit?: number;
}) =>
  appendQuery('/api/schedules/activity', [
    ['projectId', opts?.projectId],
    ['status', opts?.status],
    ['limit', opts?.limit],
  ]);
export const projectTriggersSyncPath = (projectId: string) =>
  `/api/projects/${enc(projectId, 'projectId')}/triggers/sync`;
export const teamMcpConnectorsPath = (teamId: string) => `${teamBase(teamId)}/mcp-connectors`;
export const teamMcpConnectorPath = (teamId: string, connectorId: string) =>
  `${teamBase(teamId)}/mcp-connectors/${enc(connectorId, 'connectorId')}`;
export const teamMcpGithubDevicePath = (teamId: string, attemptId: string) =>
  `${teamBase(teamId)}/mcp-connectors/github/device/${enc(attemptId, 'attemptId')}`;
export const teamMcpComposioKeyPath = (teamId: string) =>
  `${teamBase(teamId)}/mcp-connectors/composio/key`;
export const teamMcpOauthStartPath = (teamId: string) =>
  `${teamBase(teamId)}/mcp-connectors/oauth/start`;
export const teamSecretsPath = (teamId: string) => `${teamBase(teamId)}/secrets`;
export const teamSecretPath = (teamId: string, id: string) =>
  `${teamBase(teamId)}/secrets/${enc(id, 'id')}`;
export const teamImPath = (teamId: string) => `${teamBase(teamId)}/im`;
export const teamImSlackPath = (teamId: string) => `${teamBase(teamId)}/im/slack`;
export const teamImWechatLoginPath = (teamId: string, loginId?: string) => {
  const base = `${teamBase(teamId)}/im/wechat/login`;
  return loginId ? `${base}/${enc(loginId, 'loginId')}` : base;
};
export const teamImConnectionPath = (teamId: string, id: string) =>
  `${teamBase(teamId)}/im/connections/${enc(id, 'id')}`;
export const teamImConnectionReconnectPath = (teamId: string, id: string) =>
  `${teamBase(teamId)}/im/connections/${enc(id, 'id')}/reconnect`;
export const teamImPairingRequestDecisionPath = (teamId: string, id: string, decision: string) =>
  `${teamBase(teamId)}/im/pairing-requests/${enc(id, 'id')}/${enc(decision, 'decision')}`;
export const teamGlobalInstructionsPath = (teamId: string) =>
  `${teamBase(teamId)}/global-instructions`;
export const teamSkillPath = (teamId: string, skillId: string) =>
  `${teamBase(teamId)}/skills/${enc(skillId, 'skillId')}`;
export const teamSkillStatePath = (teamId: string, skillId: string) =>
  `${teamBase(teamId)}/skills/${enc(skillId, 'skillId')}/state`;
export const teamSkillsImportPath = (teamId: string) => `${teamBase(teamId)}/skills/import`;
export const teamSkillFilePath = (teamId: string, skillId: string) =>
  `${teamBase(teamId)}/skills/${enc(skillId, 'skillId')}/file`;
