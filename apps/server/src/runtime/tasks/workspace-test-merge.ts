import { randomUUID } from 'node:crypto';
import type {
  MachineWorkspaceTestMergeReply,
  WorkspaceTestMergeResult,
  WorkspaceTestMergeSource,
} from '@cairn/shared';
import type { TestMergeHub } from '../../services/oar/oar-worker-dispatch-deps.js';

export type TestMergeOutcome = WorkspaceTestMergeResult | { status: 'offline' };

interface PendingTestMerge {
  machineId: string;
  connectionId: string;
  finish(result: TestMergeOutcome): void;
}

const pendingByHub = new WeakMap<TestMergeHub, Map<string, PendingTestMerge>>();
const TEST_MERGE_TIMEOUT_MS = 150_000;

export function requestWorkspaceTestMerge(
  hub: TestMergeHub,
  target: { teamId: string; machineId: string; workspace: string },
  input: { baseBranch: string; source: WorkspaceTestMergeSource },
): Promise<TestMergeOutcome> {
  const { machineId, teamId, workspace } = target;
  const connectionId = hub.connectionId(machineId);
  if (connectionId === undefined) return Promise.resolve({ status: 'offline' });
  let pending = pendingByHub.get(hub);
  if (pending === undefined) {
    pending = new Map();
    pendingByHub.set(hub, pending);
  }
  const active = pending;
  const requestId = randomUUID();
  return new Promise((resolve) => {
    const finish = (result: TestMergeOutcome) => {
      if (!active.delete(requestId)) return;
      clearTimeout(timer);
      unsubscribe();
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ status: 'unavailable', detail: 'test merge timed out' }),
      TEST_MERGE_TIMEOUT_MS,
    );
    const unsubscribe = hub.onDisconnect((id) => {
      if (id === machineId) finish({ status: 'offline' });
    });
    active.set(requestId, { machineId, connectionId, finish });
    if (
      !hub.pushWorkspaceTestMerge(teamId, machineId, connectionId, {
        type: 'workspace.test_merge',
        requestId,
        workspace,
        baseBranch: input.baseBranch,
        source: input.source,
      })
    )
      finish({ status: 'offline' });
  });
}

export function acceptWorkspaceTestMerge(
  hub: TestMergeHub,
  machineId: string,
  requestId: string,
  { connectionId, result }: MachineWorkspaceTestMergeReply,
): boolean {
  const pending = pendingByHub.get(hub)?.get(requestId);
  if (
    pending?.machineId !== machineId ||
    pending.connectionId !== connectionId ||
    hub.connectionId(machineId) !== connectionId
  )
    return false;
  pending.finish(result);
  return true;
}
