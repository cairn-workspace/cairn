import type { RawEvent } from '@cairn/oar-runtime';
import { nowMs } from '../../../lib/ids.js';
import { TOOL_ACCESS_PROBE_PROMPT } from '../../../prompts/coordinator.js';

export interface ToolAccessProbeSession {
  readonly toolCallAt: number | null;
  readonly rawEventListeners: Set<(record: RawEvent) => void>;
  readonly live: {
    prompt(text: string): Promise<{ readonly kind: string }>;
    waitForIdle(): Promise<void>;
  };
}

export const TOOL_CALL_VOUCHES_MS = 15 * 60_000;

export const NO_TOOLS_ERROR =
  'quota: this model answered without any tools, which happens when its usage limit is reached. Nothing was done. Choose another model, or try again later.';

export function calledToolLately(managed: Pick<ToolAccessProbeSession, 'toolCallAt'>): boolean {
  return managed.toolCallAt !== null && nowMs() - managed.toolCallAt < TOOL_CALL_VOUCHES_MS;
}

export async function probeCoordinatorToolAccess(
  managed: ToolAccessProbeSession,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  let calledTool = false;
  let resolveProbe!: () => void;
  const probeDone = new Promise<void>((resolve) => {
    resolveProbe = resolve;
  });
  const onAbort = (): void => {
    resolveProbe();
  };
  const onProbeRaw = (record: RawEvent): void => {
    if (record.kind === 'frame' && record.agentPath.length === 0) {
      for (const event of record.body.events) {
        if (event.kind === 'tool_call_started') {
          calledTool = true;
        } else if (event.kind === 'turn_ended' || event.kind === 'input_dropped') {
          resolveProbe();
        }
      }
    } else if (
      record.kind === 'response' &&
      (record.body.kind === 'rejected' ||
        record.body.kind === 'exited' ||
        record.body.kind === 'released')
    ) {
      resolveProbe();
    }
  };
  managed.rawEventListeners.add(onProbeRaw);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const outcome = await managed.live.prompt(TOOL_ACCESS_PROBE_PROMPT);
    if (outcome.kind === 'rejected') return false;
    await probeDone;
    await managed.live.waitForIdle();
    return calledTool;
  } catch {
    return false;
  } finally {
    signal.removeEventListener('abort', onAbort);
    managed.rawEventListeners.delete(onProbeRaw);
  }
}
