import { canonicalHarnessWireModel } from '@cairn/shared';
import { summarizeUpToNow } from '../../conversations/compaction-summary.js';
import { coordinatorHarnessKey, hasWarmLeftSession } from '../left-harness-sessions.js';
import type { WrittenSummary } from '../shadow-compaction.js';
import { recordCompactionAndSchedule } from './compaction.js';
import { handoffIsCut } from './prompts.js';
import { openScratchSession, type ScratchSession } from './scratch-session.js';
import { ensureManagedSession, threadSessionMetadata } from './session-lifecycle.js';
import type { CoordinatorSessionInput, ManagedThreadSession, SupervisorState } from './types.js';

const MODEL_CHANGE_SETTLE_MS = 3_000;

export interface ModelChange {
  readonly from: CoordinatorSessionInput;
  to: CoordinatorSessionInput;
  timer: ReturnType<typeof setTimeout> | null;
  scratch: ScratchSession | null;
  written: WrittenSummary | null;
}

function keyOf(state: SupervisorState, input: CoordinatorSessionInput): string {
  const runtime = input.runtime ?? state.defaultRuntime;
  return coordinatorHarnessKey(
    runtime,
    input.model === undefined
      ? undefined
      : canonicalHarnessWireModel(runtime, input.model, input.provider),
  );
}

export function dropModelChange(state: SupervisorState, threadId: string): WrittenSummary | null {
  const change = state.modelChanges.get(threadId);
  if (change === undefined) return null;
  state.modelChanges.delete(threadId);
  if (change.timer !== null) clearTimeout(change.timer);
  void change.scratch?.close();
  return change.written;
}

function schedule(state: SupervisorState, change: ModelChange): void {
  if (change.timer !== null) clearTimeout(change.timer);
  change.timer = setTimeout(() => {
    change.timer = null;
    void writeSummary(state, change).catch((error: unknown) => {
      state.deps.logger?.warn(
        {
          event: 'oar_coordinator_model_change_summary_failed',
          threadId: change.from.threadId,
          error,
        },
        'no summary for the model change; the conversation is handed over as it is',
      );
    });
  }, state.deps.modelChangeSettleMs ?? MODEL_CHANGE_SETTLE_MS);
  change.timer.unref?.();
}

export function noteModelPicked(
  state: SupervisorState,
  from: CoordinatorSessionInput,
  to: CoordinatorSessionInput,
): void {
  const known = state.modelChanges.get(from.threadId);
  if (keyOf(state, to) === keyOf(state, known?.from ?? from)) {
    dropModelChange(state, from.threadId);
    return;
  }
  const change = known ?? { from, to, timer: null, scratch: null, written: null };
  change.to = to;
  state.modelChanges.set(from.threadId, change);
  if (change.scratch === null && change.written === null) schedule(state, change);
}

async function writeSummary(state: SupervisorState, change: ModelChange): Promise<void> {
  const { threadId, teamId } = change.from;
  const isCurrent = () => state.modelChanges.get(threadId) === change && !state.disposingAll;
  if (!isCurrent()) return;
  if (state.threads.get(threadId)?.inFlight) {
    schedule(state, change);
    return;
  }
  const metadata = threadSessionMetadata(state, change.from);
  if (hasWarmLeftSession(metadata, keyOf(state, change.to), Date.now())) return;
  if (!handoffIsCut(state.deps.db, threadId)) return;
  const managed = await ensureManagedSession(state, change.from);
  if (!isCurrent()) return;
  const scratch = await openScratchSession(state, managed, 'summary');
  if (!isCurrent()) {
    await scratch.close();
    return;
  }
  change.scratch = scratch;
  try {
    change.written = await summarizeUpToNow(
      {
        db: state.deps.db,
        logger: state.deps.logger,
        summarize: (prompt) => scratch.ask(prompt),
      },
      { teamId, threadId },
    );
  } finally {
    change.scratch = null;
    await scratch.close();
  }
}

export function useModelChangeSummary(state: SupervisorState, managed: ManagedThreadSession): void {
  const written = dropModelChange(state, managed.threadId);
  if (written === null || managed.pendingHandoff === null) return;
  if (managed.pendingHandoff.since !== null) return;
  recordCompactionAndSchedule(state, managed, 'model_change', written);
}
