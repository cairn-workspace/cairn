import { type TranscriptRow, transcriptPromptRowId } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage } from '../../db/schema.js';
import { noteRelayVisibleSpeech } from '../coordinator/coordinator-relay-responsiveness.js';
import { emitTurnRow, emitTurnTextDelta } from '../oar/agent-turn-kernel.js';
import { turnFileSource } from '../projects/file-source.js';
import {
  type MachineDeps,
  ownedStep,
  type ownedStepRow,
  stepMessageCreatedAt,
} from './machine-deps.js';

export type { MachinePresenceFacet } from '../system/events.js';
export { machineRunningCount, machineRunningCounts } from '../tasks/dispatch-eligibility.js';
export {
  isChiefConversation,
  type MachineDeps,
  ownedStep,
  ownedStepRow,
  publishStepStatus,
  type StepRow,
  upsertChiefRow,
  upsertMessage,
} from './machine-deps.js';
export {
  authorizeEnrollmentMachine,
  beginMachineStarting,
  demoteMigratedLocalMachines,
  enrollMachine,
  localEnrollmentRefusal,
  seedLocalMachine,
} from './machine-identity.js';
export {
  MACHINE_STALE_OFFLINE_MS,
  machineOnlineWakeups,
  markConnected,
  markOffline,
  markPresence,
  sweepStaleMachines,
} from './machine-presence.js';
export {
  findApiKeyByPlain,
  normalizeAccountsForDiff,
  toMachineRecord,
} from './machine-records.js';

export function fetchStop(
  deps: { db: Db },
  machine: { id: string | null },
  stepId: string,
): { discard: boolean | null } {
  void machine;

  const stopped = deps.db
    .select({ id: chiefMessage.id })
    .from(chiefMessage)
    .where(eq(chiefMessage.id, `chief-stop-${stepId}`))
    .get();
  return { discard: stopped === undefined ? null : true };
}

function hasVisibleAssistantTranscriptContent(content: unknown): boolean {
  if (typeof content === 'string') return content.trim() !== '';
  if (Array.isArray(content)) return content.some(hasVisibleAssistantTranscriptContent);
  if (content === null || typeof content !== 'object') return false;
  const record = content as { kind?: unknown; type?: unknown; text?: unknown; content?: unknown };
  if (
    record.type === 'thinking' ||
    record.kind === 'toolcall' ||
    record.kind === 'thinking' ||
    record.kind === 'bg_task' ||
    record.kind === 'agent_todo'
  ) {
    return false;
  }
  if (typeof record.text === 'string') return record.text.trim() !== '';
  if (typeof record.content === 'string') return record.content.trim() !== '';
  return false;
}

export function reportTranscriptDelta(
  deps: MachineDeps,
  machineId: string | null,
  stepId: string,
  text: string,
): void {
  const row = ownedStep(deps, machineId, stepId);
  if (text === '') return;
  if (text.trim() !== '') noteRelayVisibleSpeech(deps.db, row, machineId);
  emitTurnTextDelta(deps, row, text);
}

export function storeTranscriptRow(
  deps: MachineDeps,
  owned: ReturnType<typeof ownedStepRow>,
  stepId: string,
  row: TranscriptRow,
  proof?: { workspace?: string | undefined; generation?: number | undefined },
): void {
  if (row.role === 'assistant' && hasVisibleAssistantTranscriptContent(row.content)) {
    noteRelayVisibleSpeech(deps.db, owned, owned.machineId);
  }
  const origin =
    row.role === 'user' && row.id === transcriptPromptRowId(stepId) ? 'task-prompt' : null;
  emitTurnRow(
    deps,
    owned,
    {
      id: row.id,
      role: row.role,
      content: row.content,
      createdAt: stepMessageCreatedAt(owned, row.createdAt),
    },
    {
      origin,
      fileSource: turnFileSource(deps.db, owned, row.role, proof),
    },
  );
}
