import type { RawEvent } from '@cairn/oar-runtime';
import { nowMs } from '../../../lib/ids.js';
import type { CompactionSummarize } from '../../conversations/compaction-summary.js';
import { openCoordinatorOarSession } from '../oar-coordinator-runtime.js';
import type { ManagedThreadSession, SupervisorState } from './types.js';

const SCRATCH_ANSWER_TIMEOUT_MS = 120_000;

export interface ScratchSession {
  ask(prompt: string): Promise<string | null>;
  close(): Promise<void>;
}

export async function openScratchSession(
  state: SupervisorState,
  managed: ManagedThreadSession,
  purpose: string,
): Promise<ScratchSession> {
  let text = '';
  let settle: ((answer: string | null) => void) | null = null;
  const onRawEvent = (record: RawEvent): void => {
    if (record.kind !== 'frame' || record.agentPath.length > 0) return;
    for (const event of record.body.events) {
      if (event.kind === 'text_delta') text += event.text;
      else if (event.kind === 'tool_call_started') text = '';
      else if (event.kind === 'turn_ended') {
        settle?.(event.outcome.kind === 'completed' ? text.trim() : null);
      }
    }
  };
  const created = await state.deps.store.createSessionIfAbsent({
    teamId: managed.teamId,
    kind: 'coordinator',
    runtime: managed.runtime,
    parentChiefThreadId: managed.threadId,
    dispatchClientMessageId: `${managed.threadId}:${purpose}:${nowMs()}`,
  });
  const live = await openCoordinatorOarSession({
    sessionId: created.session.id,
    runtime: managed.runtime,
    registry: state.registry,
    store: state.deps.store,
    lifecycleStore: state.lifecycleStore,
    cwd: managed.cwd,
    ...(managed.model !== undefined ? { model: managed.model } : {}),
    ...(managed.effort !== undefined ? { effort: managed.effort } : {}),
    ...(managed.env !== undefined ? { env: managed.env } : {}),
    ...(managed.accountEnv !== undefined ? { accountEnv: managed.accountEnv } : {}),
    mcpServers: managed.mcpMount.mcpServers,
    forceFreshNativeSession: true,
    onRawEvent,
    onProviderFailure: () => settle?.(null),
  });
  let closed: Promise<void> | null = null;
  const scratch: ScratchSession = {
    async ask(prompt) {
      if (closed !== null) return null;
      text = '';
      let timer: ReturnType<typeof setTimeout> | undefined;
      const answer = new Promise<string | null>((resolve) => {
        settle = resolve;
        timer = setTimeout(() => resolve(null), SCRATCH_ANSWER_TIMEOUT_MS);
        timer.unref?.();
      });
      try {
        const outcome = await live.prompt(prompt);
        return outcome.kind === 'rejected' ? null : await answer;
      } finally {
        clearTimeout(timer);
        settle = null;
      }
    },
    close() {
      closed ??= (async () => {
        state.scratchSessions.delete(scratch);
        settle?.(null);
        await live.dispose().catch(() => {});
      })();
      return closed;
    },
  };
  state.scratchSessions.add(scratch);
  return scratch;
}

export function summarizeWithOwnModel(
  state: SupervisorState,
  managed: ManagedThreadSession,
): CompactionSummarize {
  return async (prompt) => {
    const scratch = await openScratchSession(state, managed, 'summary');
    try {
      return await scratch.ask(prompt);
    } finally {
      await scratch.close();
    }
  };
}
