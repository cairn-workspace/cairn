import { describe, expect, test } from 'vitest';
import {
  forwardOarWorkerInputs,
  type OarControlOutcome,
  type OarDeliverResult,
  type OarRuntimeSession,
  type OarWorkerInput,
  OarWorkerInputSource,
} from '../src/engine/adapter.js';
import { OarStreamRecordPump } from '../src/engine/record-pump.js';
import type { OarStreamRecordPart } from '../src/engine/stream-mapper.js';

const ACCEPTED: OarControlOutcome = { kind: 'accepted' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

class InputIdValidatingSession implements OarRuntimeSession {
  readonly id = 'native-input-id';
  readonly deliverOptions: Array<{ inputId?: string | undefined }> = [];

  constructor(private readonly onDeliver?: () => void) {}

  rawEvents(): () => void {
    return () => {};
  }

  async prompt(): Promise<OarControlOutcome> {
    return ACCEPTED;
  }

  async deliver(_input: string, options?: { inputId?: string }): Promise<OarDeliverResult> {
    this.deliverOptions.push({ inputId: options?.inputId });
    this.onDeliver?.();
    if (options?.inputId !== undefined && !UUID.test(options.inputId)) {
      throw new Error('inputId must be a UUID');
    }
    return {
      landed: 'steered',
      inputId: options?.inputId ?? 'runtime-generated',
      result: ACCEPTED,
    };
  }

  async abort(): Promise<OarControlOutcome> {
    return ACCEPTED;
  }

  async dispose(): Promise<void> {}
}

function inputSourceOf(inputs: readonly OarWorkerInput[]): OarWorkerInputSource {
  let calls = 0;
  return new OarWorkerInputSource({
    next: async () => {
      const input = inputs[calls] ?? null;
      calls += 1;
      return input;
    },
  });
}

function pumpDouble(): OarStreamRecordPump {
  return new OarStreamRecordPump({
    sessionId: 'sess-input-id',
    runEpoch: 1,
    append: async (input) => ({
      sessionId: input.sessionId,
      runEpoch: input.runEpoch,
      accepted: input.records.length,
      duplicates: 0,
      lastGlobalSeq: 0,
    }),
  });
}

describe('worker follow-up input identity', () => {
  test('maps an arbitrary Cairn clientMessageId to a stable runtime UUID while keeping the owner echo before delivery', async () => {
    const order: string[] = [];
    const session = new InputIdValidatingSession(() => order.push('deliver'));
    const input: OarWorkerInput = {
      text: 'please ship through the wrapper',
      clientMessageId: 'auto-fAMmdTiReeiI7p0zCl34h',
    };
    const appended: OarStreamRecordPart[] = [];

    await forwardOarWorkerInputs({
      session,
      pump: pumpDouble(),
      inputs: inputSourceOf([input]),
      terminalSeen: new Promise(() => {}),
      isTerminal: () => false,
      rejectInput: () => {
        throw new Error('input must not be rejected');
      },
      enqueue: (parts) => {
        appended.push(...parts);
        for (const part of parts) {
          if (part.kind === 'user') order.push('user echo');
          if (part.kind === 'lifecycle') order.push('input_delivery');
        }
      },
    });

    expect(session.deliverOptions).toHaveLength(1);
    expect(session.deliverOptions[0]?.inputId).toMatch(UUID);
    expect(session.deliverOptions[0]?.inputId).toBe('4df02ad9-e1f3-5a1e-8753-affec3fe8cd1');
    expect(session.deliverOptions[0]?.inputId).not.toBe(input.clientMessageId);
    expect(order).toEqual(['user echo', 'deliver', 'input_delivery']);
    const user = appended.find((part) => part.kind === 'user');
    expect(user).toMatchObject({
      payload: {
        text: input.text,
        clientMessageId: input.clientMessageId,
      },
    });
    const delivery = appended.find(
      (part) =>
        part.kind === 'lifecycle' &&
        (part.payload as { event?: unknown }).event === 'input_delivery',
    );
    expect(delivery).toMatchObject({
      payload: {
        event: 'input_delivery',
        clientMessageId: input.clientMessageId,
        outcome: 'landed',
      },
    });
  });

  test('uses the same runtime UUID when the same clientMessageId is retried', async () => {
    const session = new InputIdValidatingSession();
    const input: OarWorkerInput = {
      text: 'please ship through the wrapper',
      clientMessageId: 'auto-fAMmdTiReeiI7p0zCl34h',
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await forwardOarWorkerInputs({
        session,
        pump: pumpDouble(),
        inputs: inputSourceOf([input]),
        terminalSeen: new Promise(() => {}),
        isTerminal: () => false,
        rejectInput: () => {},
        enqueue: () => {},
      });
    }

    expect(session.deliverOptions).toHaveLength(2);
    expect(session.deliverOptions[0]?.inputId).toMatch(UUID);
    expect(session.deliverOptions[1]?.inputId).toBe(session.deliverOptions[0]?.inputId);
  });

  test('keeps the user echo visible but emits no delivery confirmation when the runtime deliver call throws', async () => {
    class ThrowingSession extends InputIdValidatingSession {
      override async deliver(): Promise<OarDeliverResult> {
        throw new Error('runtime deliver exploded');
      }
    }
    const input: OarWorkerInput = {
      text: 'please ship through the wrapper',
      clientMessageId: 'auto-fAMmdTiReeiI7p0zCl34h',
    };
    const appended: OarStreamRecordPart[] = [];

    await expect(
      forwardOarWorkerInputs({
        session: new ThrowingSession(),
        pump: pumpDouble(),
        inputs: inputSourceOf([input]),
        terminalSeen: new Promise(() => {}),
        isTerminal: () => false,
        rejectInput: () => {},
        enqueue: (parts) => appended.push(...parts),
      }),
    ).rejects.toThrow('runtime deliver exploded');

    expect(appended.filter((part) => part.kind === 'user')).toHaveLength(1);
    expect(appended.filter((part) => part.kind === 'lifecycle')).toHaveLength(0);
  });
});
