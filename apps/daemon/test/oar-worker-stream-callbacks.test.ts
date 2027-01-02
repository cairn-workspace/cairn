import type { MachineStreamEvent } from '@cairn/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  type OarWorkerMachineStreamClient,
  startOarWorkerMachineStream,
} from '../src/engine/oar/worker-stream.js';
import type { OarWorkerStreamCallbackOptions } from '../src/engine/oar/worker-stream-events.js';

function createStubStreamClient(
  events: readonly MachineStreamEvent[],
): OarWorkerMachineStreamClient {
  return {
    async stream(signal, onEvent, onConnected) {
      onConnected?.();
      for (const event of events) {
        onEvent(event);
      }
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    },
    async appendOarSessionRecords(sessionId, body) {
      return {
        sessionId,
        runEpoch: body.runEpoch,
        accepted: body.records.length,
        duplicates: 0,
        lastGlobalSeq: body.records.length,
      };
    },
    async reportOarSessionStatus() {
      return { ok: true };
    },
  };
}

describe('startOarWorkerMachineStream callback forwarding (#6726)', () => {
  it('forwards every OarWorkerStreamCallbackOptions callback including runner.update, machine.worktrees.remove, and machine.disk.cleanup', async () => {
    const called: string[] = [];
    const rec = (name: keyof OarWorkerStreamCallbackOptions) =>
      vi.fn(() => {
        called.push(name);
      });

    const callbacks: Required<OarWorkerStreamCallbackOptions> = {
      onHello: rec('onHello'),
      onComputerScreen: rec('onComputerScreen'),
      onComputerClipboard: rec('onComputerClipboard'),
      onBrowserAction: rec('onBrowserAction'),
      onBrowserEnsure: rec('onBrowserEnsure'),
      onBrowserFileChooserRespond: rec('onBrowserFileChooserRespond'),
      onMachineTool: rec('onMachineTool'),
      onWorkspaceFileRead: rec('onWorkspaceFileRead'),
      onWorkspaceTestMerge: rec('onWorkspaceTestMerge'),
      onAccountLoginStart: rec('onAccountLoginStart'),
      onAccountLoginCode: rec('onAccountLoginCode'),
      onAccountLoginCancel: rec('onAccountLoginCancel'),
      onRuntimeUpdate: rec('onRuntimeUpdate'),
      onRunnerUpdate: rec('onRunnerUpdate'),
      onRuntimeCheckUpdates: rec('onRuntimeCheckUpdates'),
      onRuntimeReconcile: rec('onRuntimeReconcile'),
      onAcpAgentAdd: rec('onAcpAgentAdd'),
      onAcpAgentRemove: rec('onAcpAgentRemove'),
      onDesktopInstall: rec('onDesktopInstall'),
      onDesktopPermissionSettings: rec('onDesktopPermissionSettings'),
      onDesktopStartDriver: rec('onDesktopStartDriver'),
      onOwnBrowserCheck: rec('onOwnBrowserCheck'),
      onPtyOpen: rec('onPtyOpen'),
      onPtyClose: rec('onPtyClose'),
      onSpeechModel: rec('onSpeechModel'),
      onTranscribeOpen: rec('onTranscribeOpen'),
      onWorkerInput: rec('onWorkerInput'),
      onModelCheck: rec('onModelCheck'),
      onWorktreesRemove: rec('onWorktreesRemove'),
      onDiskCleanup: rec('onDiskCleanup'),
      onAppStart: rec('onAppStart'),
      onAppStop: rec('onAppStop'),
      onAppKeep: rec('onAppKeep'),
      onAppOutput: rec('onAppOutput'),
      onAccountSetActive: rec('onAccountSetActive'),
      onAccountPatch: rec('onAccountPatch'),
      onAccountOrder: rec('onAccountOrder'),
      onAccountDelete: rec('onAccountDelete'),
      onAccountRedeemLimitReset: rec('onAccountRedeemLimitReset'),
      onAccountRefreshQuota: rec('onAccountRefreshQuota'),
      onAccountsRefresh: rec('onAccountsRefresh'),
      onAccountEnsureQuotaFresh: rec('onAccountEnsureQuotaFresh'),
      onAccountSync: rec('onAccountSync'),
      onScriptWatchStart: rec('onScriptWatchStart'),
      onScriptWatchStop: rec('onScriptWatchStop'),
      onWake: rec('onWake'),
      onShutdown: rec('onShutdown'),
      onRepoint: rec('onRepoint'),
    };

    const hex64 = 'a'.repeat(64);
    const uuid = '11111111-1111-4111-8111-111111111111';
    const events: MachineStreamEvent[] = [
      { type: 'hello', connectionId: 'conn-1' },
      {
        type: 'computer.screen',
        channel: {
          id: hex64,
          computerId: 'comp-1',
          scopeKey: 's1',
          generation: 1,
          kind: 'view',
          expiresAt: 1,
          controlLeaseId: null,
          controlFence: 0,
        },
      },
      { type: 'computer.clipboard', text: 'hi' },
      { type: 'browser.action', requestId: uuid, scopeKey: 's1', action: { action: 'reload' } },
      { type: 'browser.ensure', requestId: 'req-ensure-1', scopeKey: 'browser:machine-m1' },
      { type: 'browser.filechooser.respond', requestId: 'r1', scopeKey: 's1', canceled: true },
      { type: 'machine.tool', requestId: 'req-1', tool: 'read_file', args: {}, scopeKey: 's1' },
      { type: 'workspace.file.read', requestId: uuid, workspace: 'ws-1', path: 'a' },
      {
        type: 'workspace.test_merge',
        requestId: uuid,
        workspace: 'ws-1',
        baseBranch: 'main',
        source: { kind: 'origin' },
      },
      { type: 'machine.account.login.start', loginId: 'l1', vendor: 'claude' },
      { type: 'machine.account.login.code', loginId: 'l1', code: '123456' },
      { type: 'machine.account.login.cancel', loginId: 'l1' },
      { type: 'runtime.update', runtime: 'claude' },
      { type: 'runner.update', targetVersion: '1.2.3' },
      { type: 'runtime.check-updates' },
      { type: 'runtime.reconcile' },
      { type: 'acp.agent.add', agent: { id: 'a1', name: 'A1', command: 'node', args: [] } },
      { type: 'acp.agent.remove', agentId: 'a1' },
      { type: 'machine.desktop.install' },
      { type: 'machine.desktop.permission_settings' },
      { type: 'machine.desktop.start_driver' },
      { type: 'machine.own_browser.check' },
      {
        type: 'machine.pty.open',
        channel: { id: hex64, machineId: 'm1', sessionKey: 'p1', warmIdleMs: 1000, expiresAt: 1 },
      },
      { type: 'machine.pty.close', sessionKey: 'p1' },
      { type: 'machine.speech_model', modelId: 'whisper-base', action: 'install' },
      {
        type: 'machine.transcribe.open',
        channel: {
          id: hex64,
          machineId: 'm1',
          sampleRate: 16000,
          channels: 1,
          hints: [],
          expiresAt: 1,
        },
      },
      { type: 'oar.worker.input', sessionId: 's1', runEpoch: 1, text: 'go' },
      {
        type: 'machine.model.check',
        requestId: 'mc1',
        vendor: 'claude',
        model: 'claude-sonnet-4-5',
      },
      { type: 'machine.worktrees.remove', requestId: 'wt1', worktreeId: 'w1' },
      { type: 'machine.disk.cleanup', requestId: 'dc1', groups: ['logs'] },
      {
        type: 'machine.app.start',
        todoId: 't1',
        sessionId: 's1',
        startedAt: 1,
        app: { name: 'Shop', command: 'node server.js', cwd: '/tmp' },
      },
      { type: 'machine.app.stop', todoId: 't1' },
      { type: 'machine.app.keep', todoId: 't1' },
      { type: 'machine.app.output', requestId: 'ao1', todoId: 't1' },
      { type: 'machine.account.set_active', vendor: 'claude', accountId: 'a1' },
      { type: 'machine.account.patch', vendor: 'claude', accountId: 'a1', label: 'Primary' },
      { type: 'machine.account.order', vendor: 'claude', accountIds: ['a1'] },
      { type: 'machine.account.delete', vendor: 'claude', accountId: 'a1' },
      {
        type: 'machine.account.redeem_limit_reset',
        vendor: 'claude',
        accountId: 'a1',
        idempotencyKey: 'k1',
      },
      { type: 'machine.account.refresh_quota', vendor: 'antigravity', accountId: 'a1' },
      { type: 'machine.accounts.refresh' },
      { type: 'machine.account.ensure_quota_fresh', vendor: 'antigravity', trigger: 'panel_open' },
      { type: 'machine.account.sync.prepare', transferId: 'tr-1', vendor: 'claude' },
      {
        type: 'machine.watch.script.start',
        watchId: 'w1',
        command: 'true',
        cwd: '/tmp',
        intervalMs: 5_000,
        probeTimeoutMs: 5_000,
        deadlineAt: 9999999999999,
        maxConsecutiveErrors: 5,
      },
      { type: 'machine.watch.script.stop', watchId: 'w1' },
      { type: 'wake' },
      {
        type: 'machine.repoint',
        serverUrl: 'https://new-server.example.com:8787',
        machineId: 'm-new',
        token: 'a'.repeat(64),
        teamId: 'team-1',
      },
      { type: 'shutdown' },
    ];

    const controller = new AbortController();
    const handle = startOarWorkerMachineStream({
      client: createStubStreamClient(events),
      signal: controller.signal,
      ...callbacks,
    });
    await handle.done;

    const missing = (Object.keys(callbacks) as Array<keyof OarWorkerStreamCallbackOptions>).filter(
      (k) => !called.includes(k),
    );
    expect(missing).toEqual([]);
  });
});
