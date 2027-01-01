import type { RawEvent } from '@cairn/oar-runtime';
import {
  accountVendorOfHarnessRuntime,
  canonicalHarnessWireModel,
  parseStoredCapabilities,
} from '@cairn/shared';
import { nowMs } from '../../../lib/ids.js';
import { isRunnerVendorAccountUsable } from '../../../machines/runner-account-eligibility.js';
import type { CompactionSummarize } from '../../../runtime/conversations/compaction-summary.js';
import { uncachedTokenTotals } from '../../../runtime/oar/oar-token-totals.js';
import {
  assertCoordinatorAccountLaunchEnv,
  localMachineRow,
  selectCoordinatorAccount,
} from '../coordinator-account.js';
import {
  type OarOneShotOutput,
  type OarOneShotRequest,
  recordChiefTurnUsageDelta,
} from '../coordinator-oneshot.js';
import { ensureCoordinatorWorkspace } from '../coordinator-workspace.js';
import {
  type CoordinatorHarnessRuntime,
  openCoordinatorOarSession,
} from '../oar-coordinator-runtime.js';
import type { ManagedThreadSession, ScratchSession, SupervisorState } from './types.js';

const SCRATCH_ANSWER_TIMEOUT_MS = 120_000;

export type { ScratchSession };

export async function openForkedScratchSession(
  state: SupervisorState,
  managed: ManagedThreadSession,
  purpose: string,
): Promise<ScratchSession | null> {
  let forked: Awaited<ReturnType<typeof managed.live.forkSession>>;
  try {
    forked = await managed.live.forkSession();
  } catch (error) {
    state.deps.logger?.warn?.(
      { event: 'oar_coordinator_shadow_fork_failed', threadId: managed.threadId, purpose, error },
      'shadow compaction fork failed; falling back to scratch session',
    );
    return null;
  }
  if (!forked.ok) return null;
  const session = forked.session;
  let text = '';
  let settle: ((answer: string | null) => void) | null = null;
  const unsubscribe = session.rawEvents((record: RawEvent) => {
    if (record.kind !== 'frame' || record.agentPath.length > 0) return;
    for (const event of record.body.events) {
      if (event.kind === 'text_delta') text += event.text;
      else if (event.kind === 'tool_call_started') text = '';
      else if (event.kind === 'usage' && event.usage.tokens !== undefined) {
        const raw = event.usage.tokens;
        recordChiefTurnUsageDelta(state.deps.db, {
          teamId: managed.teamId,
          threadId: managed.threadId,
          stepId: `${session.id}:${purpose}`,
          model: managed.model ?? managed.runtime,
          accountId: managed.accountId ?? '',
          usage: {
            input: raw.input,
            output: raw.output,
            cacheRead: raw.cacheRead ?? 0,
            cacheWrite: raw.cacheWrite ?? 0,
          },
        });
      } else if (event.kind === 'turn_ended') {
        settle?.(event.outcome.kind === 'completed' ? text.trim() : null);
      }
    }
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
        const outcome = await session.prompt(prompt);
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
        unsubscribe();
        await session.dispose().catch(() => {});
      })();
      return closed;
    },
  };
  state.scratchSessions.add(scratch);
  return scratch;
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
      else if (event.kind === 'usage' && event.usage.tokens !== undefined) {
        const raw = event.usage.tokens;
        recordChiefTurnUsageDelta(state.deps.db, {
          teamId: managed.teamId,
          threadId: managed.threadId,
          stepId: `${created.session.id}:${purpose}`,
          model: managed.model ?? managed.runtime,
          accountId: managed.accountId ?? '',
          usage: {
            input: raw.input,
            output: raw.output,
            cacheRead: raw.cacheRead ?? 0,
            cacheWrite: raw.cacheWrite ?? 0,
          },
        });
      } else if (event.kind === 'turn_ended') {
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

function isManagedAccountExhausted(
  state: SupervisorState,
  managed: ManagedThreadSession,
  now: number = nowMs(),
): boolean {
  const vendor = accountVendorOfHarnessRuntime(managed.runtime);
  if (vendor === null || managed.accountId === undefined) return false;
  const row = localMachineRow(state.deps.db, managed.teamId, vendor);
  const pool = parseStoredCapabilities(row?.capabilities)?.accounts?.[vendor];
  const entry = pool?.accounts.find((a) => a.id === managed.accountId);
  if (entry === undefined) return false;
  return !isRunnerVendorAccountUsable(entry, now, { vendor, model: managed.model });
}

export function summarizeWithOwnModel(
  state: SupervisorState,
  managed: ManagedThreadSession,
): CompactionSummarize {
  return async (prompt) => {
    if (isManagedAccountExhausted(state, managed)) return null;
    const scratch = await openScratchSession(state, managed, 'summary');
    try {
      return await scratch.ask(prompt);
    } finally {
      await scratch.close();
    }
  };
}

export async function runStandaloneOarOneShot(
  state: SupervisorState,
  req: OarOneShotRequest,
): Promise<OarOneShotOutput | null> {
  let text = '';
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let settle: ((answer: string | null) => void) | null = null;
  const onRawEvent = (record: RawEvent): void => {
    if (record.kind !== 'frame' || record.agentPath.length > 0) return;
    for (const event of record.body.events) {
      if (event.kind === 'text_delta') text += event.text;
      else if (event.kind === 'tool_call_started') text = '';
      else if (event.kind === 'usage' && event.usage.tokens !== undefined) {
        const raw = event.usage.tokens;
        const totals = uncachedTokenTotals({
          input: raw.input,
          output: raw.output,
          cacheRead: raw.cacheRead ?? 0,
          cacheWrite: raw.cacheWrite ?? 0,
        });
        input += Math.max(0, totals.input);
        output += Math.max(0, totals.output);
        cacheRead += Math.max(0, totals.cacheRead);
        cacheWrite += Math.max(0, totals.cacheWrite);
      } else if (event.kind === 'turn_ended') {
        settle?.(event.outcome.kind === 'completed' ? text.trim() : null);
      }
    }
  };
  const runtime = req.runtime as CoordinatorHarnessRuntime;
  const wireModel = canonicalHarnessWireModel(runtime, req.modelId, req.provider);
  const account = selectCoordinatorAccount(
    {
      db: state.deps.db,
      homeDir: state.deps.homeDir,
      store: state.deps.store,
    },
    { teamId: req.teamId, runtime, model: wireModel },
  );
  if (account.kind === 'exhausted') return null;
  const accountEnv =
    account.kind === 'selected' ? assertCoordinatorAccountLaunchEnv(account) : undefined;
  const created = await state.deps.store.createSessionIfAbsent({
    teamId: req.teamId,
    kind: 'coordinator',
    runtime,
    ...(account.kind === 'selected' ? { machineId: account.machineId } : {}),
    ...(req.threadId ? { parentChiefThreadId: req.threadId } : {}),
    dispatchClientMessageId: `oneshot:${req.purpose}:${nowMs()}`,
  });
  const live = await openCoordinatorOarSession({
    sessionId: created.session.id,
    runtime,
    role: 'oneshot',
    registry: state.registry,
    store: state.deps.store,
    lifecycleStore: state.lifecycleStore,
    cwd: ensureCoordinatorWorkspace(state.deps.streamsDir, 'oneshot'),
    model: wireModel,
    ...(accountEnv !== undefined ? { accountEnv } : {}),
    mcpServers: [],
    forceFreshNativeSession: true,
    allowRefusedDisallowedTools: true,
    onRawEvent,
    onProviderFailure: () => settle?.(null),
  });
  const timeoutMs = req.timeoutMs ?? SCRATCH_ANSWER_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = new Promise<string | null>((resolve) => {
      settle = resolve;
      timer = setTimeout(() => resolve(null), timeoutMs);
      timer.unref?.();
    });
    const combinedPrompt = req.systemPrompt
      ? `${req.systemPrompt}

${req.prompt}`
      : req.prompt;
    const outcome = await live.prompt(combinedPrompt);
    const finalText = outcome.kind === 'rejected' ? null : await answer;
    if (finalText === null || finalText.trim() === '') return null;
    const hasUsage = input + output + cacheRead + cacheWrite > 0;
    return {
      text: finalText,
      ...(account.kind === 'selected' ? { accountId: account.account.id } : {}),
      ...(hasUsage ? { usage: { input, output, cacheRead, cacheWrite } } : {}),
    };
  } finally {
    clearTimeout(timer);
    settle = null;
    await live.dispose().catch(() => {});
  }
}
