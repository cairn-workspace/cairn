import type { Session, TurnOutcome } from '@botiverse/oar';
import { mapOarRawEvent } from '@cairn/oar-runtime';
import {
  isTerminalOarAppendError,
  OarStreamRecordPump,
  responseErrorCodeOf,
} from '@cairn/oar-runtime/record-pump';
import {
  sleep as defaultSleep,
  type HarnessRuntime,
  type HelperWorkspaceMode,
  type MachineOarHelperRegisterBody,
  type OarSessionStatus,
  type StreamAppendRequest,
  type StreamAppendResponse,
  type StreamCreateSessionResponse,
} from '@cairn/shared';

const RETRY_BASE_MS = 200;
const RETRY_CAP_MS = 5_000;
const CLOSED_BY_SERVER = new Set(['session_closed', 'session_not_found', 'stale_run_epoch']);

export interface HelperUploadTransport {
  post<T>(path: string, body: unknown): Promise<T>;
}

export type UploadableSession = Pick<Session, 'id' | 'rawEvents' | 'events' | 'status'>;

export interface HelperUploadOptions {
  readonly transport: HelperUploadTransport;
  readonly parentSessionId: string;
  readonly parentRunEpoch: number;
  readonly helperKey: string;
  readonly runtime: string;
  readonly workspaceMode: HelperWorkspaceMode;
  readonly session: UploadableSession;
  readonly onClosedByServer: () => void;
  readonly onError?: ((error: unknown) => void) | undefined;
  readonly sleep?: (ms: number) => Promise<unknown>;
}

export interface HelperUpload {
  end(): void;
  settled(): Promise<void>;
}

function endedStatus(outcome: TurnOutcome['kind'] | undefined): OarSessionStatus {
  if (outcome === 'completed') return 'completed';
  return outcome === 'failed' ? 'failed' : 'interrupted';
}

export function uploadHelperSession(options: HelperUploadOptions): HelperUpload {
  const { session, transport, parentRunEpoch: runEpoch } = options;
  const sleep = options.sleep ?? defaultSleep;
  let sessionId: string | undefined;
  let closed = false;
  let ended = false;
  let turnOpen = true;
  let lastOutcome: TurnOutcome['kind'] | undefined;

  const refused = (error: unknown): void => {
    if (closed) return;
    closed = true;
    const code = responseErrorCodeOf(error);
    if (code !== undefined && CLOSED_BY_SERVER.has(code)) options.onClosedByServer();
    else options.onError?.(error);
  };

  const registered = async (): Promise<string> => {
    if (sessionId !== undefined) return sessionId;
    const body: MachineOarHelperRegisterBody = {
      parentRunEpoch: runEpoch,
      helperKey: options.helperKey,
      runtime: options.runtime as HarnessRuntime,
      runtimeSessionId: session.id,
      workspaceMode: options.workspaceMode,
    };
    const created = await transport.post<StreamCreateSessionResponse>(
      `/api/machine/oar/sessions/${encodeURIComponent(options.parentSessionId)}/helpers`,
      body,
    );
    sessionId = created.session.id;
    return sessionId;
  };

  const pump = new OarStreamRecordPump({
    sessionId: session.id,
    runEpoch,
    append: async (request: StreamAppendRequest): Promise<StreamAppendResponse> => {
      const id = await registered();
      return transport.post(`/api/machine/oar/sessions/${encodeURIComponent(id)}/append`, {
        ...request,
        sessionId: id,
      });
    },
    onTerminalFailure: refused,
  });

  const sendStatus = async (status: OarSessionStatus): Promise<void> => {
    let backoff = RETRY_BASE_MS;
    while (!closed) {
      try {
        const id = await registered();
        await transport.post(`/api/machine/oar/sessions/${encodeURIComponent(id)}/status`, {
          sessionId: id,
          status,
          runEpoch,
        });
        return;
      } catch (error) {
        if (isTerminalOarAppendError(error)) return refused(error);
        await sleep(backoff);
        backoff = Math.min(backoff * 2, RETRY_CAP_MS);
      }
    }
  };

  let reports: Promise<void> = Promise.resolve();
  const report = (status: OarSessionStatus): void => {
    reports = reports.then(async () => {
      if (closed) return;
      try {
        await pump.waitForIdle();
      } catch {
        return;
      }
      await sendStatus(status);
    });
  };

  const end = (status: OarSessionStatus): void => {
    if (ended) return;
    ended = true;
    stopRecords();
    stopEvents();
    report(status);
  };

  const stopRecords = session.rawEvents(
    (record) => {
      try {
        pump.enqueue(mapOarRawEvent(record));
      } catch (error) {
        pump.fail(error);
      }
    },
    { sessionId: session.id, afterSeq: -1 },
  );
  const stopEvents = session.events(
    (event) => {
      if (ended || event.sessionId !== session.id || event.agentPath.length > 0) return;
      if (event.kind === 'turn_ended') {
        turnOpen = false;
        lastOutcome = event.outcome.kind;
        report(lastOutcome === 'failed' ? 'needs_attention' : 'warm_idle');
      } else if (event.kind === 'exited' && turnOpen) {
        lastOutcome = 'failed';
        turnOpen = false;
      } else if (!turnOpen && session.status().value.kind === 'running') {
        turnOpen = true;
        report('active');
      }
    },
    { cursor: { sessionId: session.id, afterSeq: -1 } },
  );

  return {
    end: () => end(turnOpen ? 'interrupted' : endedStatus(lastOutcome)),
    settled: () => reports,
  };
}
