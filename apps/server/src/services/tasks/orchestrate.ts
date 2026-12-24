import { buildOrchestratePrompt, canOrchestrate } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { machine } from '../../db/schema.js';
import { conflict, notFound, taskArchived } from '../../lib/errors.js';
import { t } from '../../lib/ui.js';
import {
  existingProjectChannelThread,
  pickedProjectOf,
  sendChiefMessage,
} from '../coordinator/service.js';
import { machineRowDisplayName } from '../machines/machine-display.js';
import { isCorrectionTask } from '../memory/correction.js';
import { CORRECTION_PROMPT } from '../merge-gate/correction.js';
import { assertProjectWritable } from '../projects/project-writable.js';
import type { ConversationStreamHub } from '../system/events.js';
import { getTodo, type TodoDeps } from './todos.js';

export interface OrchestrateDeps extends TodoDeps {
  convHub?: ConversationStreamHub;
}

export function orchestrateTodo(deps: OrchestrateDeps, todoId: string) {
  const record = getTodo(deps, todoId);
  if (!record) throw notFound(`todo ${todoId}`);
  if (record.archivedAt != null) throw taskArchived();
  assertProjectWritable(deps.db, record.teamId, record.projectId);
  if (!canOrchestrate(record.phase)) {
    throw conflict(t('http.todo.orchestrate_phase', { phase: record.phase }));
  }
  const channel =
    pickedProjectOf(deps.db, record.teamId, record.projectId) !== null
      ? existingProjectChannelThread(deps, record.teamId, record.projectId)
      : null;
  const pinnedMachineId = record.routeOverride?.machineId;
  const pinnedMachineRow =
    pinnedMachineId === undefined
      ? undefined
      : deps.db
          .select({ name: machine.name, capabilities: machine.capabilities })
          .from(machine)
          .where(and(eq(machine.id, pinnedMachineId), eq(machine.teamId, record.teamId)))
          .get();
  const pinnedMachineName =
    pinnedMachineId === undefined
      ? undefined
      : pinnedMachineRow === undefined
        ? pinnedMachineId
        : machineRowDisplayName(pinnedMachineRow);
  const pinnedModelOverride = record.routeOverride?.model;
  const pinnedModel =
    pinnedModelOverride !== undefined
      ? `${pinnedModelOverride.provider}/${pinnedModelOverride.modelId}`
      : undefined;
  const content = buildOrchestratePrompt({
    id: record.id,
    seqNum: record.seqNum,
    spec: record.spec,
    failed: record.phase === 'failed',
    sourceKind: record.sourceKind,
    sourceRef: record.sourceRef,
    request: record.request ?? null,
    ...(pinnedMachineName !== undefined ? { pinnedMachineName } : {}),
    ...(pinnedModel !== undefined ? { pinnedModel } : {}),
  });
  const result = sendChiefMessage(
    deps,
    record.teamId,
    {
      threadId: channel?.id ?? null,
      projectId: record.projectId,
      content: isCorrectionTask(deps.db, todoId) ? `${CORRECTION_PROMPT}\n\n${content}` : content,
    },
    { ownerWords: false },
  );
  deps.convHub?.publishMessage(result.thread.id, { ...result.message });
  const updated = getTodo(deps, todoId);
  if (updated) deps.hub.publishTodoDoc(record.teamId, updated);
  return result;
}
