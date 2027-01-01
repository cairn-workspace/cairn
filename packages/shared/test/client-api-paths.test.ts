import { describe, expect, it } from 'vitest';
import * as api from '../src/protocol/client-api/index.js';

describe('client-api SSOT path builders', () => {
  it('builds auth, remote, machine, and computer paths with URL encoding', () => {
    expect(api.remotePairPath()).toBe('/api/remote/pair');
    expect(api.authPasswordPath()).toBe('/api/auth/password');
    expect(api.hostMigrationMovePath()).toBe('/api/server/host-migration/move');
    expect(api.authSignoutPath()).toBe('/api/auth/signout?revokeDevice=1');
    expect(api.authSignoutPath(false)).toBe('/api/auth/signout');
    expect(api.authStreamTicketPath()).toBe('/api/auth/stream-ticket');
    expect(api.remotePairingPath()).toBe('/api/remote/pairing');
    expect(api.remoteDevicesPath()).toBe('/api/remote/devices');
    expect(api.remoteDevicePath('dev/1')).toBe('/api/remote/devices/dev%2F1');
    expect(api.remoteTailscalePath()).toBe('/api/remote/tailscale');
    expect(api.remoteRoutesPath()).toBe('/api/remote/routes');
    expect(api.remoteTailnetPeersPath()).toBe('/api/remote/tailnet/peers');
    expect(api.remoteTailnetJobsPath()).toBe('/api/remote/tailnet/jobs');
    expect(api.remoteLanHostsPath()).toBe('/api/remote/lan/hosts');
    expect(api.machineEnrollmentsPath('t/1')).toBe('/api/teams/t%2F1/machine-enrollments');
    expect(api.machineEnrollConfirmPath()).toBe('/api/machine/enroll/confirm');
    expect(api.machineEnrollmentRejectPath('t1', 'e/2')).toBe(
      '/api/teams/t1/machine-enrollments/e%2F2/reject',
    );
    expect(api.machinePath('m/1')).toBe('/api/machines/m%2F1');
    expect(api.machinePtyTokenPath('m1')).toBe('/api/machines/m1/pty-token');
    expect(api.machinePtySessionPath('m1', 's/2')).toBe('/api/machines/m1/pty/s%2F2');
    expect(api.machineDiskCleanupPath('t1', 'm1')).toBe('/api/teams/t1/machines/m1/cleanup');
    expect(api.computersPath()).toBe('/api/computers');
    expect(api.computerScreenPath('t1', 'c1')).toBe('/api/teams/t1/computers/c1/screen');
    expect(api.computerControlPath('t1', 'c1')).toBe('/api/teams/t1/computers/c1/control');
    expect(api.transcriptionsSessionPath('t1')).toBe('/api/teams/t1/transcriptions/session');
    expect(api.machineSpeechModelPath('m1', 'whisper/v3')).toBe(
      '/api/machines/m1/speech-models/whisper%2Fv3',
    );
  });

  it('builds team, model, provider, OAR, schedule, and integration paths', () => {
    expect(api.teamPath('t1')).toBe('/api/teams/t1');
    expect(api.teamGitSettingsPath('t1')).toBe('/api/teams/t1/git-settings');
    expect(api.teamWorktreesPath('t1')).toBe('/api/teams/t1/worktrees');
    expect(api.teamWorktreePath('t1', 'm1', 'w/1')).toBe('/api/teams/t1/worktrees/m1/w%2F1');
    expect(api.teamWebSearchPath('t1')).toBe('/api/teams/t1/web-search');
    expect(api.teamTopModelsPath('t1')).toBe('/api/teams/t1/top-models');
    expect(api.machineAccountsPath('t1', 'm1')).toBe('/api/teams/t1/machines/m1/accounts');
    expect(api.teamProviderOrderPath('t1')).toBe('/api/teams/t1/provider-order');
    expect(api.teamProviderRuntimesCheckUpdatesPath('t1')).toBe(
      '/api/teams/t1/providers/runtimes/check-updates',
    );
    expect(api.teamProviderRuntimeUpdatePath('t1', 'claude')).toBe(
      '/api/teams/t1/providers/runtimes/claude/update',
    );
    expect(api.teamProvidersPath('t1')).toBe('/api/teams/t1/providers');
    expect(api.teamProviderPath('t1', 'p1')).toBe('/api/teams/t1/providers/p1');
    expect(api.teamProviderTestPath('t1', 'p1')).toBe('/api/teams/t1/providers/p1/test');
    expect(api.teamSubscriptionModelTestPath('t1', 'openai')).toBe(
      '/api/teams/t1/subscription-models/openai/test',
    );
    expect(api.teamCoordinatorRoutingRulePath('t1')).toBe(
      '/api/teams/t1/routing-rules/coordinator',
    );
    expect(
      api.oarSessionsPath({ kind: 'coordinator', parentChiefThreadId: 'th/1', limit: 100 }),
    ).toBe('/api/oar/sessions?kind=coordinator&parentChiefThreadId=th%2F1&limit=100');
    expect(api.oarSessionPath('s1')).toBe('/api/oar/sessions/s1');
    expect(api.oarSessionRecordsPath('s1', { viewKind: 'worker', limit: 50, beforeSeq: 12 })).toBe(
      '/api/oar/sessions/s1/records?viewKind=worker&limit=50&beforeSeq=12',
    );
    expect(api.oarSessionRecordsPath('s1', { viewKind: 'worker', afterSeq: 42, limit: 1000 })).toBe(
      '/api/oar/sessions/s1/records?viewKind=worker&limit=1000&afterSeq=42',
    );
    expect(api.oarSessionInputPath('s1')).toBe('/api/oar/sessions/s1/input');
    expect(api.oarSessionInputPath('s1', 'msg/1')).toBe('/api/oar/sessions/s1/input/msg%2F1');
    expect(api.oarSessionStopPath('s1')).toBe('/api/oar/sessions/s1/stop');
    expect(api.oarSessionHandoffTargetsPath('s1')).toBe('/api/oar/sessions/s1/handoff-targets');
    expect(api.oarSessionHandoffPath('s1')).toBe('/api/oar/sessions/s1/handoff');
    expect(api.oarSessionModelPath('s1')).toBe('/api/oar/sessions/s1/model');
    expect(api.oarSessionAccountPath('s1')).toBe('/api/oar/sessions/s1/account');
    expect(api.streamConversationsPath('c1')).toBe('/api/streams/c1/conversations');
    expect(api.chiefThreadPath('t1', 'th1')).toBe('/api/teams/t1/chief?threadId=th1');
    expect(api.chiefThreadModelPath('t1', 'th1')).toBe('/api/teams/t1/chief/threads/th1/model');
    expect(api.schedulesPath('t1')).toBe('/api/schedules?team=t1');
    expect(api.schedulesPath()).toBe('/api/schedules');
    expect(api.schedulePath('sc1')).toBe('/api/schedules/sc1');
    expect(api.scheduleRunPath('sc1')).toBe('/api/schedules/sc1/run');
    expect(api.schedulesActivityPath()).toBe('/api/schedules/activity');
    expect(api.schedulesActivityPath({ projectId: 'p1', status: 'failed', limit: 20 })).toBe(
      '/api/schedules/activity?projectId=p1&status=failed&limit=20',
    );
    expect(api.projectTriggersSyncPath('p1')).toBe('/api/projects/p1/triggers/sync');
    expect(api.teamMcpConnectorsPath('t1')).toBe('/api/teams/t1/mcp-connectors');
    expect(api.teamMcpConnectorPath('t1', 'c1')).toBe('/api/teams/t1/mcp-connectors/c1');
    expect(api.teamMcpGithubDevicePath('t1', 'a1')).toBe(
      '/api/teams/t1/mcp-connectors/github/device/a1',
    );
    expect(api.teamMcpComposioKeyPath('t1')).toBe('/api/teams/t1/mcp-connectors/composio/key');
    expect(api.teamMcpOauthStartPath('t1')).toBe('/api/teams/t1/mcp-connectors/oauth/start');
    expect(api.teamSecretsPath('t1')).toBe('/api/teams/t1/secrets');
    expect(api.teamSecretPath('t1', 'sec1')).toBe('/api/teams/t1/secrets/sec1');
    expect(api.teamImPath('t1')).toBe('/api/teams/t1/im');
    expect(api.teamImSlackPath('t1')).toBe('/api/teams/t1/im/slack');
    expect(api.teamImWechatLoginPath('t1')).toBe('/api/teams/t1/im/wechat/login');
    expect(api.teamImWechatLoginPath('t1', 'l1')).toBe('/api/teams/t1/im/wechat/login/l1');
    expect(api.teamImConnectionPath('t1', 'conn1')).toBe('/api/teams/t1/im/connections/conn1');
    expect(api.teamImConnectionReconnectPath('t1', 'conn1')).toBe(
      '/api/teams/t1/im/connections/conn1/reconnect',
    );
    expect(api.teamImPairingRequestDecisionPath('t1', 'req1', 'approve')).toBe(
      '/api/teams/t1/im/pairing-requests/req1/approve',
    );
    expect(api.teamGlobalInstructionsPath('t1')).toBe('/api/teams/t1/global-instructions');
    expect(api.teamSkillPath('t1', 'sk1')).toBe('/api/teams/t1/skills/sk1');
    expect(api.teamSkillStatePath('t1', 'sk1')).toBe('/api/teams/t1/skills/sk1/state');
    expect(api.teamSkillsImportPath('t1')).toBe('/api/teams/t1/skills/import');
    expect(api.teamSkillFilePath('t1', 'sk1')).toBe('/api/teams/t1/skills/sk1/file');
  });

  it('rejects empty required path parameters', () => {
    expect(() => api.machinePath('')).toThrow(/Missing required path parameter/);
    expect(() => api.teamPath('')).toThrow(/Missing required path parameter/);
    expect(() => api.oarSessionPath('')).toThrow(/Missing required path parameter/);
  });
});
