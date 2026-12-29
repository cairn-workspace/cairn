import type { OarRuntimeSession } from '../adapter-control.js';
import type {
  DeliverMergeInput,
  DeliverMergeResult,
  DeliverOptions,
  InputImage,
  RawEvent,
} from '../harnesses/runtimes.js';

export const DEFAULT_INTERRUPT_STEER_MAX_WAIT_MS = 5_000;

export function mergeDeliveredInputs(inputs: readonly DeliverMergeInput[]): DeliverMergeResult {
  const combinedText = inputs.map((item) => item.input).join('\n\n');
  const images = inputs.flatMap((item) => item.images ?? []);
  return {
    input: combinedText,
    ...(images.length > 0 ? { images } : {}),
  };
}

export function buildInterruptDeliverOptions(args?: {
  readonly inputId?: string;
  readonly images?: readonly InputImage[];
  readonly maxWaitMs?: number;
  readonly merge?: (inputs: readonly DeliverMergeInput[]) => DeliverMergeResult;
}): DeliverOptions {
  return {
    when: 'interrupt',
    maxWaitMs: args?.maxWaitMs ?? DEFAULT_INTERRUPT_STEER_MAX_WAIT_MS,
    merge: args?.merge ?? mergeDeliveredInputs,
    ...(args?.inputId !== undefined ? { inputId: args.inputId } : {}),
    ...(args?.images !== undefined && args.images.length > 0 ? { images: args.images } : {}),
  };
}

export interface CutInOptions {
  readonly inputId?: string;
  readonly images?: readonly InputImage[];
  readonly maxWaitMs?: number;
}

const isRootRecord = (session: OarRuntimeSession, record: RawEvent): boolean =>
  record.sessionId === session.id && record.agentPath.length === 0;

function watchTurn(session: OarRuntimeSession, sinceSeq: number) {
  const openTools = new Set<string>();
  const written = new Map<string, string>();
  const dropped: string[] = [];
  let over = false;
  let noTools: () => void = () => {};
  let ended: () => void = () => {};
  const toolsDone = new Promise<void>((resolve) => {
    noTools = resolve;
  });
  const turnOver = new Promise<void>((resolve) => {
    ended = resolve;
  });
  const end = () => {
    over = true;
    ended();
  };
  const read = (record: RawEvent): void => {
    if (!isRootRecord(session, record)) return;
    if (record.kind === 'request') {
      if (record.body.kind === 'steer' && record.body.inputId !== undefined)
        written.set(record.body.inputId, record.body.input);
      return;
    }
    if (record.kind === 'response') {
      if (record.body.kind === 'exited' || record.body.kind === 'released') end();
      return;
    }
    if (record.kind !== 'frame' || record.seq < sinceSeq) return;
    for (const event of record.body.events) {
      if (event.kind === 'tool_call_started') openTools.add(event.callId);
      else if (event.kind === 'tool_call_ended') openTools.delete(event.callId);
      else if (event.kind === 'turn_ended') end();
      else if (event.kind === 'input_dropped' && event.inputId !== undefined) {
        const text = written.get(event.inputId);
        if (text !== undefined) dropped.push(text);
      }
    }
  };
  for (const record of session.records?.() ?? []) read(record);
  const stop = session.rawEvents((record) => {
    read(record);
    if (openTools.size === 0) noTools();
  });
  if (openTools.size === 0) noTools();
  return { toolsDone, turnOver, isOver: () => over, dropped, stop };
}

export async function cutIn(
  session: OarRuntimeSession,
  text: string,
  options: CutInOptions = {},
): ReturnType<OarRuntimeSession['deliver']> {
  const running = session.status?.().value;
  if (session.steer === undefined || running?.kind !== 'running') {
    return session.deliver(text, buildInterruptDeliverOptions(options));
  }
  const input = {
    ...(options.inputId !== undefined ? { inputId: options.inputId } : {}),
    ...(options.images !== undefined && options.images.length > 0
      ? { images: options.images }
      : {}),
  };
  const turn = watchTurn(session, running.sinceSeq);
  let patience: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      turn.toolsDone,
      turn.turnOver,
      new Promise<void>((resolve) => {
        patience = setTimeout(resolve, options.maxWaitMs ?? DEFAULT_INTERRUPT_STEER_MAX_WAIT_MS);
      }),
    ]);
    if (!turn.isOver()) {
      const aborted = await session.abort();
      if (aborted.kind === 'accepted') await turn.turnOver;
    }
    return await session.deliver([...turn.dropped, text].join('\n\n'), input);
  } finally {
    clearTimeout(patience);
    turn.stop();
  }
}
