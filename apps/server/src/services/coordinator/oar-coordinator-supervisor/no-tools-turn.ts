import type { McpServer } from '@cairn/oar-runtime';
import {
  createCoordinatorRuntimeRegistry,
  createOarRuntimeClient,
  extractProviderFailureFromRawEvent,
} from '../oar-coordinator-runtime.js';
import type { NoToolsOarTurnOptions, NoToolsOarTurnResult } from './types.js';

export async function runNoToolsOarTurn(
  options: NoToolsOarTurnOptions,
): Promise<NoToolsOarTurnResult> {
  const registry = options.registry ?? createCoordinatorRuntimeRegistry();
  const runtime = options.runtimeOverride ?? registry.get(options.runtime ?? 'pi');
  const client = createOarRuntimeClient(runtime, 'coordinator-no-tools');
  const installation = await client.probeInstallation();
  if (installation.kind !== 'available') {
    throw new Error(`No-tools OAR runtime is unavailable: ${installation.kind}`);
  }
  const inlineAppend =
    options.appendSystemPrompt !== undefined &&
    runtime.refusedSessionOptions?.appendSystemPrompt !== undefined;
  const sessionOptions = {
    cwd: options.cwd ?? process.cwd(),
    mcpServers: [] as McpServer[],
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(!inlineAppend && options.appendSystemPrompt !== undefined
      ? { appendSystemPrompt: options.appendSystemPrompt }
      : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  };
  const promptText = inlineAppend
    ? `${options.appendSystemPrompt}\n\n${options.prompt}`
    : options.prompt;
  const oarSession = await client.openSession(installation, sessionOptions);
  let assistantText = '';
  let sawToolCall = false;
  let status: 'completed' | 'failed' | 'aborted' = 'completed';
  let error: string | undefined;

  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const unsubscribe = oarSession.rawEvents(
    (record) => {
      const failure = extractProviderFailureFromRawEvent(record);
      if (failure && error === undefined) {
        error = `${failure.failure}: ${failure.reason ?? 'turn failed'}`;
      }
      if (record.kind === 'frame' && record.agentPath.length === 0) {
        for (const event of record.body.events) {
          if (event.kind === 'text_delta') {
            if (sawToolCall) {
              assistantText = '';
              sawToolCall = false;
            }
            assistantText += event.text;
          } else if (event.kind === 'tool_call_started' || event.kind === 'tool_call_ended') {
            sawToolCall = true;
          } else if (event.kind === 'turn_ended') {
            if (event.outcome.kind === 'completed') {
              status = 'completed';
            } else if (event.outcome.kind === 'aborted') {
              status = 'aborted';
            } else {
              status = 'failed';
              error ??= `${event.outcome.failure}: ${event.outcome.reason}`;
            }
            resolveDone();
          } else if (event.kind === 'input_dropped') {
            status = 'failed';
            error ??= event.reason;
            resolveDone();
          }
        }
      } else if (record.kind === 'response') {
        if (record.body.kind === 'rejected') {
          status = 'failed';
          error ??= `${record.body.code}: ${record.body.reason}`;
          resolveDone();
        } else if (record.body.kind === 'exited' || record.body.kind === 'released') {
          status = 'failed';
          error ??= record.body.reason ?? `runtime ${record.body.kind}`;
          resolveDone();
        }
      }
    },
    { sessionId: oarSession.id, afterSeq: -1 },
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        if (error === undefined) {
          status = 'aborted';
          error = `no-tools turn timed out after ${options.timeoutMs}ms`;
        }
        resolveDone();
      }, options.timeoutMs);
      timer.unref?.();
    }
    const outcome = await oarSession.prompt(promptText);
    if (outcome.kind === 'rejected') {
      status = 'failed';
      error = `${outcome.code}: ${outcome.reason}`;
      resolveDone();
    }
    await done;
    return {
      assistantText,
      runtimeSessionId: oarSession.id,
      status,
      ...(error !== undefined ? { error } : {}),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    unsubscribe();
    await oarSession.dispose();
  }
}
