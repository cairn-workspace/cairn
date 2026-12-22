import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import * as dispatch from '../src/services/oar/oar-worker-dispatch.js';

const oarDir = resolve(import.meta.dirname, '../src/services/oar');

function countLines(filePath: string): number {
  const text = readFileSync(filePath, 'utf8');
  if (text === '') return 0;
  const breaks = text.split('\n').length - 1;
  return text.endsWith('\n') ? breaks : breaks + 1;
}

describe('oar-worker-dispatch split contract (#6116)', () => {
  test('keeps oar-worker-dispatch.ts as a thin facade and bounds each sub-module', () => {
    expect(countLines(join(oarDir, 'oar-worker-dispatch.ts'))).toBeLessThanOrEqual(250);
    const subModules = [
      'worker-dispatch-routing.ts',
      'worker-dispatch-runner-selection.ts',
      'worker-dispatch-event-plan.ts',
      'worker-dispatch-followup-store.ts',
      'worker-dispatch-core.ts',
      'worker-dispatch-presence-and-quota.ts',
      'worker-dispatch-followup-relay.ts',
    ];
    for (const file of subModules) {
      expect(countLines(join(oarDir, file)), file).toBeLessThanOrEqual(1100);
    }
  });

  test('preserves all public runtime exports on oar-worker-dispatch.ts', () => {
    const expectedExports = [
      'OAR_METERED_DISPATCH_ACTION',
      'meteredDispatchPlanSchema',
      'parseMeteredDispatchPlan',
      'providerIdOfModel',
      'allowedPiProviderIds',
      'coordinatorPiProviderIds',
      'resolveMeteredFallback',
      'resolveHarnessEffort',
      'pickedWorkerModel',
      'workerRunModel',
      'resolveWorkerRouteCandidates',
      'taskDefaultModel',
      'resolveWorkerRoute',
      'workerDispatchEnv',
      'workerDispatchSecretNames',
      'runnersInProtocolWindow',
      'workerAccountOnRunner',
      'resolveOarWorkerRunner',
      'isRunnerEligibleForDispatch',
      'disposeWarmWorkersWithoutRunner',
      'DEFAULT_QUOTA_COOLDOWN_MS',
      'providerQuotaCooldownUntil',
      'teamWideProviderQuotaCooldownUntil',
      'grantWorkerAttachments',
      'resolveOarWorkerPlacement',
      'buildLazySkillsIndexBlock',
      'buildOarWorkerEventPlan',
      'buildOarWorkerEvent',
      'workspaceOnRunner',
      'sessionWorkspaceOnRunner',
      'runnerRef',
      'isDeterministicDispatchError',
      'recordDeterministicDispatchFailure',
      'dispatchOarWorker',
      'resumeParkedOarWorkersForMachine',
      'redispatchMeteredWorker',
      'reconcileOarWorkerPresence',
      'resumeQuotaParkedWorker',
      'setOarInputDeliveryTimeoutMsForTest',
      'trackPendingOarWorkerInput',
      'confirmPendingOarWorkerInput',
      'clearPendingOarWorkerInput',
      'listUnconfirmedOarWorkerInputsForMachine',
      'resendUnconfirmedOarWorkerInputsForMachine',
      'LIVE_OAR_INPUT_STATUSES',
      'isLiveOarInputStatus',
      'resolveFollowupEpochRestartInTransaction',
      'emitFollowupEpochRestartUserEcho',
      'markFollowupEpochRestarted',
      'retargetFollowupsForEpochRestart',
      'enqueueOarWorkerFollowup',
      'cancelPendingOarSessionFollowups',
      'hasPendingQuestionFollowup',
      'deliverParkedQuestionOutcome',
      'markOarFollowupsDeliveredForEpoch',
      'reopenTodoForFollowup',
      'drainOarSessionFollowups',
      'noteOarFollowupUserEchoFromRecord',
      'markOarFollowupInputRejected',
      'markOarFollowupDeliveredFromRecord',
      'failedEpochRetryOwed',
      'resumeRelayedFollowupsOnTerminalStatus',
      'drainQueuedOarFollowupsForMachine',
      'relayOarWorkerInputSync',
      'appendFollowupToParkedOfflineSession',
      'relayOarWorkerInput',
    ] as const;
    for (const key of expectedExports) {
      expect(key in dispatch, `missing export: ${key}`).toBe(true);
    }
  });
});
