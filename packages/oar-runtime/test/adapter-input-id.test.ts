import { describe, expect, test } from 'vitest';
import {
  forwardOarWorkerInputs,
  type OarControlOutcome,
  type OarDeliverResult,
  type OarRuntimeSession,
  type OarWorkerInput,
  type OarWorkerInputSource,
} from '../src/adapter.js';
import type { OarStreamRecordPump } from '../src/record-pump.js';
import type { OarStreamRecordPart } from '../src/stream-mapper.js';

const ACCEPTED: OarControlOutcome = { kind: 'accepted' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

class InputIdValidatingSession implements OarRuntimeSession {
  readonly id = 'native-input-id';
  readonly deliverOptions: Array<{ inputId?: string | undefined }> = [];

  rawEvents(): () => void {
    return () => {};
  }

  async prompt(): Promise<OarControlOutcome> {
    return ACCEPTED;
  }

  async deliver(_input: string, options?: { inputId?: string }): Promise<OarDeliverResult> {
    this.deliverOptions.push({ inputId: options?.inputId });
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

describe('worker follow-up input identity', () => {
  test('keeps an arbitrary Cairn clientMessageId out of the runtime UUID inputId while preserving delivery correlation', async () => {
    const session = new InputIdValidatingSession();
    const input: OarWorkerInput = {
      text: 'please ship through the wrapper',
      clientMessageId: 'auto-fAMmdTiReeiI7p0zCl34h',
    };
    let calls = 0;
    const inputs = {
      nextUnless: async () => {
        calls += 1;
        return calls === 1 ? input : null;
      },
      putBack: () => {},
    } as unknown as OarWorkerInputSource;
    const pump = {
      waitForIdle: async () => {},
      enqueue: () => {},
    } as unknown as OarStreamRecordPump;
    const appended: OarStreamRecordPart[] = [];

    await forwardOarWorkerInputs({
      session,
      pump,
      inputs,
      terminalSeen: new Promise(() => {}),
      isTerminal: () => false,
      rejectInput: () => {
        throw new Error('input must not be rejected');
      },
      enqueue: (parts) => appended.push(...parts),
    });

    expect(session.deliverOptions).toHaveLength(1);
    expect(session.deliverOptions[0]?.inputId).toBeUndefined();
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

  test('does not emit a delivery-proving user echo when the runtime deliver call throws', async () => {
    class ThrowingSession extends InputIdValidatingSession {
      override async deliver(): Promise<OarDeliverResult> {
        throw new Error('runtime deliver exploded');
      }
    }
    const input: OarWorkerInput = {
      text: 'please ship through the wrapper',
      clientMessageId: 'auto-fAMmdTiReeiI7p0zCl34h',
    };
    let calls = 0;
    const inputs = {
      nextUnless: async () => {
        calls += 1;
        return calls === 1 ? input : null;
      },
      putBack: () => {},
    } as unknown as OarWorkerInputSource;
    const pump = {
      waitForIdle: async () => {},
      enqueue: () => {},
    } as unknown as OarStreamRecordPump;
    const appended: OarStreamRecordPart[] = [];

    await expect(
      forwardOarWorkerInputs({
        session: new ThrowingSession(),
        pump,
        inputs,
        terminalSeen: new Promise(() => {}),
        isTerminal: () => false,
        rejectInput: () => {},
        enqueue: (parts) => appended.push(...parts),
      }),
    ).rejects.toThrow('runtime deliver exploded');

    expect(appended.filter((part) => part.kind === 'user')).toHaveLength(0);
    expect(appended.filter((part) => part.kind === 'lifecycle')).toHaveLength(0);
  });
});
